// "If Minty disappears": everything a user needs to get their funds out
// without us, in one self-contained rescue file, plus a way to find a wallet
// from the chain alone if the file is lost too.
//
// The file carries the wallet's parameters AND the compiled redeem script and
// the exact unlocking recipe for the keyless withdraw() path, so it can be
// spent with generic Bitcoin Cash tooling even if this repo is gone.
import type { Contract, NetworkProvider } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, decodeTransaction, hexToBin, type Transaction } from '@bitauth/libauth';
import { walletContracts, decodeParamsBackup, paramsFromJson, type WalletJson, type WalletParams } from './wallet.js';

export const RESCUE_FORMAT = 'minty-rescue-1';

function fundOf(record: WalletJson, provider: NetworkProvider): Contract {
  return walletContracts(paramsFromJson(record), provider).fund;
}

/** OP_N for a small function selector (CashScript pushes the selector as a script number). */
const selectorOp = (i: number) => (i === 0 ? '00' : (0x50 + i).toString(16));

export function buildRescueFile(record: WalletJson, provider: NetworkProvider, extra: { network: string; label?: string; withdrawAddress: string; operatorAddress?: string; genesisTxid?: string }) {
  const fund = fundOf(record, provider);
  const withdrawIndex = fund.artifact.abi.findIndex(f => f.name === 'withdraw');
  return {
    format: RESCUE_FORMAT,
    network: extra.network,
    ...(extra.label ? { wallet: extra.label } : {}),
    walletAddress: fund.address,
    withdrawAddress: extra.withdrawAddress,
    params: record,
    contract: {
      name: fund.name,
      compiler: fund.artifact.compiler,
      redeemScriptHex: fund.bytecode,
      lockingBytecodeHex: binToHex((cashAddressToLockingBytecode(fund.address) as { bytecode: Uint8Array }).bytecode),
      withdraw: {
        functionIndex: withdrawIndex,
        unlockingScript: `OP_${withdrawIndex} <redeemScript>  (hex prefix ${selectorOp(withdrawIndex)}, then a push of redeemScriptHex)`,
        rule: 'Each wallet coin at input i may be spent by anyone if output i pays withdrawLockingBytecode with the same tokens and at most maxWithdrawFee sats less.',
      },
    },
    ...(extra.operatorAddress ? { operatorAddress: extra.operatorAddress } : {}),
    ...(extra.genesisTxid ? { genesisTxid: extra.genesisTxid } : {}),
    howToRescue: [
      'You do not need Minty or any key to get your funds out.',
      `Option 1: npm run rescue -- <this file> --network ${extra.network} --broadcast  (minty-vault repo)`,
      'Option 2: build a transaction spending each wallet coin with the unlocking script above, each paying your withdrawal address with its own tokens.',
      'Lost this file? npm run rescue -- --find <your withdrawal address> --operator <operatorAddress> rebuilds your wallets from the chain.',
    ],
  };
}

export type RescueFile = ReturnType<typeof buildRescueFile>;

/** Rebuilds the wallet from a rescue file and checks the embedded script matches (detects a wrong/tampered file). */
export function verifyRescueFile(file: RescueFile, provider: NetworkProvider): { ok: true; fund: Contract } | { ok: false; reason: string } {
  if (file.format !== RESCUE_FORMAT) return { ok: false, reason: 'unknown rescue file format' };
  const fund = fundOf(file.params, provider);
  if (fund.bytecode !== file.contract.redeemScriptHex) return { ok: false, reason: 'params do not rebuild the embedded redeem script' };
  if (fund.address !== file.walletAddress) return { ok: false, reason: 'params do not rebuild the wallet address' };
  return { ok: true, fund };
}

type Rpc = { performRequest(m: string, ...a: unknown[]): Promise<unknown> };

/**
 * Finds wallets paying out to `withdrawAddress` from the chain alone: each
 * wallet's genesis (sent by Minty's operator address) carries an OP_RETURN
 * "MNTY" parameter backup; the state category is that tx's first input txid.
 */
export async function findWalletsOnChain(provider: NetworkProvider, operatorAddress: string, withdrawAddress: string): Promise<WalletParams[]> {
  const rpc = provider as unknown as Rpc;
  const want = binToHex((cashAddressToLockingBytecode(withdrawAddress) as { bytecode: Uint8Array }).bytecode);
  const history = await rpc.performRequest('blockchain.address.get_history', operatorAddress) as Array<{ tx_hash: string }>;
  const found: WalletParams[] = [];
  for (const h of history) {
    const raw = await provider.getRawTransaction(h.tx_hash);
    const tx = decodeTransaction(hexToBin(raw)) as Transaction | string;
    if (typeof tx === 'string') continue;
    for (const o of tx.outputs) {
      const base = decodeParamsBackup(o.lockingBytecode);
      if (!base || binToHex(base.withdrawLockingBytecode) !== want) continue;
      found.push({ ...base, stateCategory: binToHex(tx.inputs[0].outpointTransactionHash) });
    }
  }
  return found;
}
