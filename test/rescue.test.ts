// "If Minty disappears": the rescue file is self-contained and verifiable, its
// unlock recipe matches real withdraw transactions, and a wallet can be
// rebuilt from the chain alone via the genesis parameter backup.
import { describe, it, expect } from 'vitest';
import { MockNetworkProvider, SignatureTemplate, type NetworkProvider, type Utxo } from 'cashscript';
import { binToHex, decodeTransaction, encodeCashAddress, hash160, hexToBin, secp256k1 } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { buildGenesis, buildWithdraw, paramsToJson, type WalletBase } from '../src/wallet.js';
import { buildRescueFile, findWalletsOnChain, verifyRescueFile } from '../src/rescue.js';

const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), OP = key(0x55);
const addr = (pkh: Uint8Array, prefix: 'bitcoincash' | 'bchtest' = 'bitcoincash') => (encodeCashAddress({ prefix, type: 'p2pkh', payload: pkh }) as { address: string }).address;
const BASE: WalletBase = {
  withdrawLockingBytecode: hexToBin(`76a914${binToHex(USER.pkh)}88ac`), tradingKey: MINTY.pub,
  allowlistRoot: allowlistRoot(['a1'.repeat(32)]), allowAnyToken: true, maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n,
  maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE, maxLossPerWindowSats: 25_000_000n, maxTradesPerWindow: 200n, windowSeconds: 86_400n,
};
const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
const op: Utxo = { txid: '7f'.repeat(32), vout: 0, satoshis: 100_000n };
const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: addr(OP.pkh, 'bchtest') }); // the mock provider is chipnet
const record = paramsToJson(g.params);
const file = buildRescueFile(record, provider, { network: 'mainnet', label: 'W1', withdrawAddress: addr(USER.pkh), operatorAddress: addr(OP.pkh) });

describe('rescue file', () => {
  it('is self-contained and verifies: params rebuild the embedded script and address', () => {
    expect(file.contract.redeemScriptHex.length).toBeGreaterThan(500);
    expect(file.walletAddress).toBe(g.contracts.fund.address);
    expect(verifyRescueFile(file, provider)).toMatchObject({ ok: true });
  });

  it('a tampered or mismatched file is refused', () => {
    const bad = { ...file, params: { ...file.params, maxWithdrawFee: '999999' } };
    expect(verifyRescueFile(bad as typeof file, provider)).toMatchObject({ ok: false });
    const wrongScript = { ...file, contract: { ...file.contract, redeemScriptHex: file.contract.redeemScriptHex.replace(/.$/, '0') } };
    expect(verifyRescueFile(wrongScript, provider).ok).toBe(false);
  });

  it('its unlock recipe is exactly what a real withdraw uses: OP_<index> then the redeem script', () => {
    const coin: Utxo = { txid: '01'.repeat(32), vout: 0, satoshis: 500_000n };
    const tx = decodeTransaction(hexToBin(buildWithdraw({ provider, params: g.params, contracts: g.contracts, utxos: [coin] }).build()));
    if (typeof tx === 'string') throw new Error(tx);
    const unlock = binToHex(tx.inputs[0].unlockingBytecode);
    expect(file.contract.withdraw.functionIndex).toBe(3); // trade, merge, withdrawSome, withdraw
    expect(unlock.startsWith('53')).toBe(true); // OP_3
    expect(unlock.endsWith(file.contract.redeemScriptHex)).toBe(true);
  });
});

describe('rescue without the file (on-chain backup)', () => {
  it('rebuilds the exact wallet from the operator history + the user address', async () => {
    const genesisHex = g.tx.build();
    const fake = {
      performRequest: async (m: string) => (m === 'blockchain.address.get_history' ? [{ tx_hash: 'aa'.repeat(32) }] : null),
      getRawTransaction: async () => genesisHex,
    } as unknown as NetworkProvider;
    const found = await findWalletsOnChain(fake, addr(OP.pkh), addr(USER.pkh));
    expect(found).toHaveLength(1);
    expect(paramsToJson(found[0])).toEqual(record);
    const other = await findWalletsOnChain(fake, addr(OP.pkh), addr(MINTY.pkh));
    expect(other).toHaveLength(0);
  });
});
