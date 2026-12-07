// Minty Smart Wallet (MintyVault v1.3): trades, change coin, merge, withdraw, budget. Every tx runs all its scripts
// (vault coin, Cauldron pool, state NFT) in libauth's BCH 2026 VM.
import { describe, it, expect } from 'vitest';
import { MockNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import {
  createVirtualMachineBch2026, decodeTransaction, hexToBin, binToHex, hash160, secp256k1, sha256,
  cashAddressToLockingBytecode, encodeCashAddress,
} from '@bitauth/libauth';
import { allowlistProof, allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
const allowlistProofBytes = () => allowlistProof(['a1'.repeat(32), 'b2'.repeat(32)], 'a1'.repeat(32)).proof;
const allowlistLeaf = () => allowlistProof(['a1'.repeat(32), 'b2'.repeat(32)], 'a1'.repeat(32)).leafIndex;
import { poolLockingBytecode, poolTradeUnlocker, type Pool } from '../src/pools.js';
import {
  buildGenesis, buildMerge, buildTrade, buildWithdraw, decodeParamsBackup, encodeState, decodeState, INITIAL_STATE, paramsFromJson, paramsToJson,
  STATE_NFT_SATS, TOKEN_COIN_SATS, type WalletBase, type WalletContracts, type WalletParams,
  settleFee, spendable,
} from '../src/wallet.js';
import { unchecked } from './unchecked.js';

const vm = createVirtualMachineBch2026();
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { priv, pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), OWNER = key(0x33), THIEF = key(0x44), OP = key(0x55);
const TOKEN = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const ALLOWLIST = [TOKEN, OTHER];
const T0 = 1_800_000_000;
const OP_ADDR = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address;
const THIEF_LOCK = hexToBin(`76a914${binToHex(THIEF.pkh)}88ac`);

const BASE: WalletBase = {
  withdrawLockingBytecode: hexToBin(`76a914${binToHex(USER.pkh)}88ac`),
  tradingKey: MINTY.pub,
  allowlistRoot: allowlistRoot(ALLOWLIST),
  allowAnyToken: false,
  maxTradeLossSats: 1_000_000n,
  maxSellBps: 10_000n,
  maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 5_000_000n,
  maxTradesPerWindow: 50n,
  windowSeconds: 86_400n,
};

let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');
const txidOf = (hex: string) => binToHex(sha256.hash(sha256.hash(hexToBin(hex))).reverse());
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;

interface World { provider: MockNetworkProvider; params: WalletParams; c: WalletContracts; state: Utxo; pools: Record<string, Pool> }

function world(over: Partial<WalletBase> = {}): World {
  const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
  const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
  const g = buildGenesis({ provider, base: { ...BASE, ...over }, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: OP_ADDR });
  const state: Utxo = { txid: txidOf(g.tx.build()), vout: 1, satoshis: STATE_NFT_SATS, token: { category: op.txid, amount: 0n, nft: { capability: 'mutable', commitment: INITIAL_STATE } } };
  const pool = (cat: string): Pool => ({ ownerPkh: OWNER.pkh, utxo: { txid: fakeTxid(), vout: 0, satoshis: 50_000_000n, token: { category: cat, amount: 1_000_000_000n } } });
  return { provider, params: g.params, c: g.contracts, state, pools: { [TOKEN]: pool(TOKEN), [OTHER]: pool(OTHER) } };
}

function src(lock: Uint8Array, u: Utxo) {
  return {
    lockingBytecode: lock, valueSatoshis: u.satoshis,
    ...(u.token ? { token: {
      category: hexToBin(u.token.category), amount: u.token.amount,
      ...(u.token.nft ? { nft: { capability: u.token.nft.capability, commitment: hexToBin(u.token.nft.commitment) } } : {}),
    } } : {}),
  };
}
function verify(hex: string, sources: ReturnType<typeof src>[]): true | string {
  const tx = decodeTransaction(hexToBin(hex));
  if (typeof tx === 'string') return tx;
  const r = vm.verify({ transaction: tx, sourceOutputs: sources });
  if (r !== true && process.env.SHOW_VM) console.log('VM:', String(r).slice(0, 160));
  return r === true ? true : String(r);
}
// v1.3 single-pool layout: pool 0, wallet coin 1, state 2, change 3.
const tradeSources = (w: World, v: Utxo, pool: Pool) =>
  [src(poolLockingBytecode(pool.ownerPkh), pool.utxo), src(w.c.fundLockingBytecode, v), src(lockOf(w.c.state.tokenAddress), w.state)];
const coin = (sats: bigint, token?: Utxo['token']): Utxo => ({ txid: fakeTxid(), vout: 0, satoshis: sats, ...(token ? { token } : {}) });

function trade(w: World, v: Utxo, side: 'buy' | 'sell', category: string, amount: bigint) {
  return buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: v, stateUtxo: w.state, pool: w.pools[category], side, amount, minOut: 1n, tradingSigner: MINTY.signer, allowlist: ALLOWLIST, locktime: T0 });
}

/** Applies a verified trade: returns the new vault coins (token coin, change coin). */
function apply(w: World, t: ReturnType<typeof trade>, category: string): { coin0: Utxo; change?: Utxo } {
  const hex = t.tx.build();
  const txid = txidOf(hex);
  const tx = decodeTransaction(hexToBin(hex));
  if (typeof tx === 'string') throw new Error(tx);
  w.pools[category] = { ownerPkh: OWNER.pkh, utxo: { txid, ...t.legs[0].next } };
  w.state = { txid, ...t.nextStateOutput };
  return { coin0: { txid, ...t.nextVaultOutput }, ...(t.changeOutput ? { change: { txid, ...t.changeOutput } } : {}) };
}

describe('change coin', () => {
  it('a buy leaves a dust token coin + a BCH-only change coin; budget counts only BCH that left', () => {
    const w = world();
    const v = coin(2_000_000n);
    const t = trade(w, v, 'buy', TOKEN, 300_000n);
    expect(verify(t.tx.build(), tradeSources(w, v, w.pools[TOKEN]))).toBe(true);
    expect(t.nextVaultOutput.satoshis).toBe(TOKEN_COIN_SATS);
    expect(t.changeOutput!.satoshis).toBe(2_000_000n - 300_000n - t.minerFee - TOKEN_COIN_SATS);
    expect(t.stateAfter.spent).toBe(300_000n + t.minerFee);
    const tx = decodeTransaction(hexToBin(t.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    expect(binToHex(tx.outputs[3].lockingBytecode)).toBe(binToHex(w.c.fundLockingBytecode));
    expect(tx.outputs[3].token).toBeUndefined();
  });

  it('the user scenario: buy token A, then token B right away with the change coin (0-conf chain)', () => {
    const w = world();
    const v = coin(2_000_000n);
    const t1 = trade(w, v, 'buy', TOKEN, 300_000n);
    const { change } = apply(w, t1, TOKEN);
    const t2 = trade(w, change!, 'buy', OTHER, 200_000n);
    expect(verify(t2.tx.build(), tradeSources(w, change!, w.pools[OTHER]))).toBe(true);
    expect(t2.nextVaultOutput.token?.category).toBe(OTHER);
    expect(t2.changeOutput).toBeTruthy();
    expect(t2.stateAfter.count).toBe(2n);
  });

  it('a sell returns the BCH as a change coin; the token coin keeps its dust; budget untouched', () => {
    const w = world();
    const { coin0 } = apply(w, trade(w, coin(2_000_000n), 'buy', TOKEN, 300_000n), TOKEN);
    const spentBefore = decodeState(w.state.token!.nft!.commitment).spent;
    const t = trade(w, coin0, 'sell', TOKEN, coin0.token!.amount / 2n);
    expect(verify(t.tx.build(), tradeSources(w, coin0, w.pools[TOKEN]))).toBe(true);
    expect(t.nextVaultOutput.satoshis).toBe(TOKEN_COIN_SATS);
    expect(t.changeOutput!.satoshis).toBe(t.sats - t.minerFee);
    expect(t.stateAfter.spent).toBe(spentBefore);
  });

  it('selling everything turns the coin back into a BCH-only coin (no change output needed)', () => {
    const w = world();
    const { coin0 } = apply(w, trade(w, coin(2_000_000n), 'buy', TOKEN, 300_000n), TOKEN);
    const t = trade(w, coin0, 'sell', TOKEN, coin0.token!.amount);
    expect(verify(t.tx.build(), tradeSources(w, coin0, w.pools[TOKEN]))).toBe(true);
    expect(t.nextVaultOutput.token).toBeUndefined();
    expect(t.changeOutput).toBeUndefined();
  });

  it('a stolen key cannot send the "change" elsewhere: the VM counts it as lost and refuses', () => {
    const w = world();
    const v = coin(2_000_000n);
    const t = trade(w, v, 'buy', TOKEN, 300_000n);
    const tx = decodeTransaction(hexToBin(t.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    tx.outputs[3].lockingBytecode = THIEF_LOCK;
    const r = vm.verify({ transaction: tx, sourceOutputs: tradeSources(w, v, w.pools[TOKEN]) });
    expect(String(r)).toMatch(/input index 1/); // the wallet coin's loss check fails first
  });

  it('change that carries a token is not counted as returned BCH', () => {
    const w = world();
    const v = coin(2_000_000n);
    const t = trade(w, v, 'buy', TOKEN, 300_000n);
    const tx = decodeTransaction(hexToBin(t.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    // Move all bought tokens from the wallet output (1) to the change (3): it is no longer BCH-only.
    tx.outputs[3].token = tx.outputs[1].token;
    tx.outputs[1].token = undefined;
    const r = vm.verify({ transaction: tx, sourceOutputs: tradeSources(w, v, w.pools[TOKEN]) });
    if (process.env.SHOW_VM) console.log('VM token-change:', String(r).slice(0, 160));
    expect(String(r)).toMatch(/input index 1/);
  });
});

describe('merge (trading key)', () => {
  const mergeSources = (w: World, a: Utxo, b: Utxo) => [src(w.c.fundLockingBytecode, a), src(w.c.fundLockingBytecode, b)];

  it('combines two BCH-only coins into one, back into the wallet', () => {
    const w = world();
    const a = coin(400_000n), b = coin(250_000n);
    const tb = buildMerge({ provider: w.provider, params: w.params, contracts: w.c, a, b, tradingSigner: MINTY.signer });
    expect(verify(tb.build(), mergeSources(w, a, b))).toBe(true);
  });

  it('refuses: payout elsewhere, a token coin, or a third coin', () => {
    const w = world();
    const a = coin(400_000n), b = coin(250_000n);
    const tx = decodeTransaction(hexToBin(buildMerge({ provider: w.provider, params: w.params, contracts: w.c, a, b, tradingSigner: MINTY.signer }).build()));
    if (typeof tx === 'string') throw new Error(tx);
    const stolen = { ...tx, outputs: [{ ...tx.outputs[0], lockingBytecode: THIEF_LOCK }] };
    const rs = vm.verify({ transaction: stolen, sourceOutputs: mergeSources(w, a, b) });
    if (process.env.SHOW_VM) console.log('VM merge-stolen:', String(rs).slice(0, 160));
    expect(String(rs)).toMatch(/input index 0/);

    const tokenCoin = coin(10_000n, { category: TOKEN, amount: 5n });
    const t2 = new TransactionBuilder({ provider: w.provider })
      .addInput(spendable(a, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer)).addInput(spendable(tokenCoin, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer))
      .addOutput({ to: w.c.fund.tokenAddress, amount: 409_000n, token: { category: TOKEN, amount: 5n } });
    expect(verify(unchecked(t2), mergeSources(w, a, tokenCoin))).not.toBe(true);

    const c3 = coin(100_000n);
    const t3 = new TransactionBuilder({ provider: w.provider })
      .addInput(spendable(a, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer)).addInput(spendable(b, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer)).addInput(spendable(c3, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer))
      .addOutput({ to: w.c.fund.address, amount: 749_000n });
    expect(verify(unchecked(t3), [...mergeSources(w, a, b), src(w.c.fundLockingBytecode, c3)])).not.toBe(true);
  });

  it('refuses a merge signed by anyone but the trading key (audit fix: no anonymous fee-burn griefing)', () => {
    const w = world();
    const a = coin(400_000n), b = coin(250_000n);
    const tb = buildMerge({ provider: w.provider, params: w.params, contracts: w.c, a, b, tradingSigner: THIEF.signer });
    expect(verify(tb.build(), mergeSources(w, a, b))).toMatch(/input index 0/);
  });

  it('refuses a merge that burns more than the fee cap', () => {
    const w = world();
    const a = coin(400_000n), b = coin(250_000n);
    const tb = new TransactionBuilder({ provider: w.provider })
      .addInput(spendable(a, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer)).addInput(spendable(b, w.c.fund.lockingBytecode), w.c.fund.unlock.merge(MINTY.signer))
      .addOutput({ to: w.c.fund.address, amount: 600_000n });
    expect(verify(tb.build(), mergeSources(w, a, b))).not.toBe(true);
  });
});

describe('keyless withdraw', () => {
  it('a small token coin is withdrawn whole: the fee comes from the BCH coin', () => {
    const w = world();
    const coins = [coin(1_000n, { category: TOKEN, amount: 20n }), coin(500_000n)];
    const tb = buildWithdraw({ provider: w.provider, params: w.params, contracts: w.c, utxos: coins });
    expect(verify(tb.build(), coins.map(u => src(w.c.fundLockingBytecode, u)))).toBe(true);
    const tx = decodeTransaction(hexToBin(tb.build()));
    if (typeof tx === 'string') throw new Error(tx);
    expect(tx.outputs[0].valueSatoshis).toBe(1_000n);
    expect(tx.outputs[0].token?.amount).toBe(20n);
  });

  it('a wallet holding only token coins (3,000 sats each) can still withdraw them', () => {
    const w = world();
    const coins = [coin(TOKEN_COIN_SATS, { category: TOKEN, amount: 5n }), coin(TOKEN_COIN_SATS, { category: OTHER, amount: 7n })];
    const tb = buildWithdraw({ provider: w.provider, params: w.params, contracts: w.c, utxos: coins });
    expect(verify(tb.build(), coins.map(u => src(w.c.fundLockingBytecode, u)))).toBe(true);
  });
});

describe('audit fixes', () => {
  it('state NFT output must keep its tokenAmount (ParyonUSD explicit check)', () => {
    // Build the honest trade, then rebuild it by hand with a state input that
    // carries 5 fungible units (impossible on-chain today: the category has no
    // supply) and an output that keeps 5 (passes) or drops one (must fail at
    // the state contract). SDK burn guard off so the VM is the judge.
    const w = world();
    const v = coin(2_000_000n);
    const honest = trade(w, v, 'buy', TOKEN, 100_000n);
    const tx = decodeTransaction(hexToBin(honest.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    const st5: Utxo = { ...w.state, token: { ...w.state.token!, amount: 5n } };
    const run = (outAmount: bigint) => {
      const tb = new TransactionBuilder({ provider: w.provider, allowImplicitFungibleTokenBurn: true })
        .addInput(spendable(w.pools[TOKEN].utxo, poolLockingBytecode(OWNER.pkh)), poolTradeUnlocker(OWNER.pkh))
        .addInput(spendable(v, w.c.fund.lockingBytecode), w.c.fund.unlock.trade(new Uint8Array(allowlistProofBytes()), allowlistLeaf()))
        .addInput(spendable(st5, w.c.state.lockingBytecode), w.c.state.unlock.trade(MINTY.signer))
        .addOutput({ to: tx.outputs[0].lockingBytecode, amount: tx.outputs[0].valueSatoshis, token: { category: TOKEN, amount: tx.outputs[0].token!.amount } })
        .addOutput({ to: w.c.fund.tokenAddress, amount: tx.outputs[1].valueSatoshis, token: { category: TOKEN, amount: tx.outputs[1].token!.amount } })
        .addOutput({ to: w.c.state.tokenAddress, amount: st5.satoshis, token: { ...honest.nextStateOutput.token!, amount: outAmount } })
        .addOutput({ to: w.c.fund.address, amount: tx.outputs[3].valueSatoshis })
        .setLocktime(T0);
      return verify(tb.build(), [src(poolLockingBytecode(OWNER.pkh), w.pools[TOKEN].utxo), src(w.c.fundLockingBytecode, v), src(lockOf(w.c.state.tokenAddress), st5)]);
    };
    expect(run(5n)).toBe(true);
    expect(run(4n)).toMatch(/input index 2/);
  });

  it('trades still work after January 2038 (5-byte window start)', () => {
    const LATE = 2_200_000_000; // 2039
    const w = world();
    const v = coin(2_000_000n);
    const t = buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: v, stateUtxo: w.state, pool: w.pools[TOKEN], side: 'buy', amount: 100_000n, minOut: 1n, tradingSigner: MINTY.signer, allowlist: ALLOWLIST, locktime: LATE });
    expect(verify(t.tx.build(), tradeSources(w, v, w.pools[TOKEN]))).toBe(true);
    expect(BigInt(LATE) >= 2n ** 31n).toBe(true); // would not fit a 4-byte Script number
  });

  it('genesis carries an on-chain parameter backup that decodes to the exact wallet', () => {
    const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
    const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
    const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: OP_ADDR });
    const tx = decodeTransaction(hexToBin(g.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    const backup = tx.outputs.map(o => decodeParamsBackup(o.lockingBytecode)).find(Boolean);
    expect(backup).toBeTruthy();
    expect(paramsToJson({ ...backup!, stateCategory: op.txid })).toEqual(paramsToJson(g.params));
    expect(tx.outputs.find(o => o.lockingBytecode[0] === 0x6a)!.lockingBytecode.length).toBeLessThanOrEqual(223);
  });
});

describe('genesis and budget (ported from the v1 suite)', () => {
  it('genesis mints exactly one mutable state NFT into the state contract, plus the parameter backup', () => {
    const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
    const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
    const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: OP_ADDR });
    const tx = decodeTransaction(hexToBin(g.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    expect(g.params.stateCategory).toBe(op.txid);
    expect(binToHex(tx.outputs[1].lockingBytecode)).toBe(binToHex(lockOf(g.contracts.state.tokenAddress)));
    expect(tx.outputs[1].token?.nft?.capability).toBe('mutable');
    expect(binToHex(tx.outputs[1].token!.nft!.commitment)).toBe(INITIAL_STATE);
    expect(tx.outputs.filter(o => o.token).length).toBe(1);
    expect(() => buildGenesis({ provider, base: BASE, operatorUtxo: { ...op, vout: 1 }, operatorSigner: OP.signer, operatorAddress: OP_ADDR })).toThrow(/index 0/);
  });

  it('refuses a trade over the window budget, and caps trades per window', () => {
    const w = world({ maxLossPerWindowSats: 1_000_000n, maxTradesPerWindow: 2n });
    const { change } = apply(w, trade(w, coin(3_000_000n), 'buy', TOKEN, 900_000n), TOKEN);
    expect(() => trade(w, change!, 'buy', TOKEN, 200_000n)).toThrow(/budget/);
    const w2 = world({ maxTradesPerWindow: 2n });
    let c = coin(3_000_000n);
    c = apply(w2, trade(w2, c, 'buy', TOKEN, 10_000n), TOKEN).change!;
    c = apply(w2, trade(w2, c, 'buy', TOKEN, 10_000n), TOKEN).change!;
    expect(() => trade(w2, c, 'buy', TOKEN, 10_000n)).toThrow(/trade count/);
  });

  it('a later window (locktime >= start + window) resets the budget', () => {
    const w = world({ maxLossPerWindowSats: 1_000_000n });
    const { change } = apply(w, trade(w, coin(3_000_000n), 'buy', TOKEN, 900_000n), TOKEN);
    const t = buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: change!, stateUtxo: w.state, pool: w.pools[TOKEN], side: 'buy', amount: 900_000n, minOut: 1n, tradingSigner: MINTY.signer, allowlist: ALLOWLIST, locktime: T0 + 86_400 });
    expect(verify(t.tx.build(), tradeSources(w, change!, w.pools[TOKEN]))).toBe(true);
    expect(t.stateAfter).toMatchObject({ start: BigInt(T0 + 86_400), count: 1n });
  });

  it('the VM rejects a block-height locktime and a wrong signing key (state contract, input 2)', () => {
    const w = world();
    const v = coin(2_000_000n);
    const h = buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: v, stateUtxo: w.state, pool: w.pools[TOKEN], side: 'buy', amount: 10_000n, minOut: 1n, tradingSigner: MINTY.signer, allowlist: ALLOWLIST, locktime: 400_000, skipScriptCheck: true });
    expect(verify(h.tx.build(), tradeSources(w, v, w.pools[TOKEN]))).toMatch(/input index 2/);
    const k = buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: v, stateUtxo: w.state, pool: w.pools[TOKEN], side: 'buy', amount: 10_000n, minOut: 1n, tradingSigner: THIEF.signer, allowlist: ALLOWLIST, locktime: T0, skipScriptCheck: true });
    expect(verify(k.tx.build(), tradeSources(w, v, w.pools[TOKEN]))).toMatch(/input index 2: .*signature/);
    // Without the opt-out, the builder itself refuses to hand out a tx the VM rejects.
    expect(() => buildTrade({ provider: w.provider, params: w.params, contracts: w.c, vaultUtxo: v, stateUtxo: w.state, pool: w.pools[TOKEN], side: 'buy', amount: 10_000n, minOut: 1n, tradingSigner: THIEF.signer, allowlist: ALLOWLIST, locktime: T0 })).toThrow(/script check/);
  });

  it('a wallet coin cannot trade with another wallet\'s state NFT (the wallet coin refuses)', () => {
    const w = world();
    const other = world();
    const v = coin(2_000_000n);
    const t = trade(other, v, 'buy', TOKEN, 10_000n); // signed for the other wallet's state
    const tx = decodeTransaction(hexToBin(t.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    const sources = [src(poolLockingBytecode(OWNER.pkh), other.pools[TOKEN].utxo), src(w.c.fundLockingBytecode, v), src(lockOf(other.c.state.tokenAddress), other.state)];
    expect(String(vm.verify({ transaction: tx, sourceOutputs: sources }))).toMatch(/input index 1/);
  });

  it('a second wallet coin cannot ride along in a trade (only the coin right before the state NFT may trade)', () => {
    const w = world();
    const v = coin(2_000_000n);
    const extra = coin(5_000_000n);
    const t = trade(w, v, 'buy', TOKEN, 10_000n);
    const tx = decodeTransaction(hexToBin(t.tx.build()));
    if (typeof tx === 'string') throw new Error(tx);
    const tb = new TransactionBuilder({ provider: w.provider })
      .addInput(spendable(w.pools[TOKEN].utxo, poolLockingBytecode(OWNER.pkh)), poolTradeUnlocker(OWNER.pkh))
      .addInput(spendable(v, w.c.fund.lockingBytecode), w.c.fund.unlock.trade(allowlistProofBytes(), allowlistLeaf()))
      .addInput(spendable(w.state, w.c.state.lockingBytecode), w.c.state.unlock.trade(MINTY.signer))
      .addInput(spendable(extra, w.c.fund.lockingBytecode), w.c.fund.unlock.trade(new Uint8Array(), 0n));
    tx.outputs.forEach(o => tb.addOutput({ to: o.lockingBytecode, amount: o.valueSatoshis, ...(o.token ? { token: { category: binToHex(o.token.category), amount: o.token.amount, ...(o.token.nft ? { nft: { capability: o.token.nft.capability, commitment: binToHex(o.token.nft.commitment) } } : {}) } } : {}) }));
    tb.addOutput({ to: THIEF_LOCK, amount: extra.satoshis - 1_000n });
    tb.setLocktime(T0);
    // Refused either by the extra coin (no state NFT after it) or, first, by the trading coin:
    // the extra input moves the change slot (tx.inputs.length), so the change no longer counts.
    expect(verify(tb.build(), [...tradeSources(w, v, w.pools[TOKEN]), src(w.c.fundLockingBytecode, extra)])).toMatch(/input index (1|3)/);
  });
});

describe('miner fee sizing', () => {
  it('a fee that adds an output still covers the bigger tx (found by fuzz P1 under cashscript 0.14)', () => {
    // A trade's change output exists only when the change is big enough: with
    // the 5,000-sat draft fee it is absent (1,000 bytes), with the real fee it
    // appears (1,044 bytes). One draft would pay ~0.96 sat/byte.
    const sizeAt = (fee: bigint) => (fee < 3_000n ? 1_044n : 1_000n);
    const fee = settleFee(sizeAt, 1n, 5_000n);
    expect(fee).toBeGreaterThanOrEqual(sizeAt(fee));
    expect(fee).toBe(1_046n);
  });
});
