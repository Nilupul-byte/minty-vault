// Property-based fuzzing of MintyVault v1.2 with fast-check. Trades go
// through 1 to 3 random pools (Cauldron and Guanaco, random fee levels) at once. Every generated
// transaction runs all its scripts in libauth's BCH 2026 VM. The properties
// are the rules that must ALWAYS hold, whatever the inputs:
//
//  P1  Honest trades of any size the caps allow are valid, conserve tokens,
//      and the state records exactly the BCH that left the wallet.
//  P2  Moving ANY amount of a trade's vault value to a non-vault output is
//      rejected (with the honest budget commitment left in place).
//  P3  Any state commitment other than the exact correct one is rejected.
//  P4  A withdrawal with any output redirected away from the owner is rejected.
//  P5  A merge is valid iff its fee is within the cap and it is signed by the
//      trading key.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { MockNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import {
  createVirtualMachineBch2026, decodeTransaction, hexToBin, binToHex, hash160, secp256k1,
  cashAddressToLockingBytecode, encodeCashAddress, type Transaction,
} from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { guanacoRedeemScript, poolLock, type Pool } from '../src/pools.js';
import {
  buildGenesis, buildTrade, buildWithdraw, decodeState, encodeState, INITIAL_STATE,
  STATE_NFT_SATS, type WalletBase,
  spendable,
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
const T0 = 1_800_000_000;
const OP_ADDR = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address;
const THIEF_LOCK = hexToBin(`76a914${binToHex(THIEF.pkh)}88ac`);
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;

const BASE: WalletBase = {
  withdrawLockingBytecode: hexToBin(`76a914${binToHex(USER.pkh)}88ac`), tradingKey: MINTY.pub,
  allowlistRoot: allowlistRoot([TOKEN]), allowAnyToken: false,
  maxTradeLossSats: 2_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 50_000_000n, maxTradesPerWindow: 1000n, windowSeconds: 86_400n,
};

let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');

function setup() {
  const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
  const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
  const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: OP_ADDR });
  const state: Utxo = { txid: fakeTxid(), vout: 1, satoshis: STATE_NFT_SATS, token: { category: op.txid, amount: 0n, nft: { capability: 'mutable', commitment: INITIAL_STATE } } };
  return { provider, params: g.params, c: g.contracts, state };
}
const W = setup();

function src(lock: Uint8Array, u: Utxo) {
  return {
    lockingBytecode: lock, valueSatoshis: u.satoshis,
    ...(u.token ? { token: { category: hexToBin(u.token.category), amount: u.token.amount, ...(u.token.nft ? { nft: { capability: u.token.nft.capability, commitment: hexToBin(u.token.nft.commitment) } } : {}) } } : {}),
  };
}
const ok = (tx: Transaction, sources: ReturnType<typeof src>[]) => vm.verify({ transaction: tx, sourceOutputs: sources }) === true;
const decode = (hex: string) => { const t = decodeTransaction(hexToBin(hex)); if (typeof t === 'string') throw new Error(t); return t; };

/** Arbitrary honest trade inputs within the caps. */
const tradeArb = fc.record({
  side: fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
  coinSats: fc.bigInt({ min: 50_000n, max: 20_000_000n }),
  coinTokens: fc.bigInt({ min: 1n, max: 10_000_000n }),
  poolSats: fc.bigInt({ min: 1_000_000n, max: 10_000_000_000n }),
  poolTokens: fc.bigInt({ min: 1_000_000n, max: 10_000_000_000n }),
  buyFrac: fc.integer({ min: 1, max: 1000 }),   // per mille of the per-trade cap
  sellBps: fc.integer({ min: 1, max: 10_000 }),
  // Extra pools: guanaco fee level (-1 = Cauldron), depth multiplier (per mille of pool 0), share of the order (per mille)
  extra: fc.array(fc.record({ level: fc.integer({ min: -1, max: 6 }), depth: fc.integer({ min: 50, max: 3000 }), share: fc.integer({ min: 1, max: 900 }) }), { maxLength: 2 }),
  firstLevel: fc.integer({ min: -1, max: 6 }),
});

type TradeIn = { side: 'buy' | 'sell'; coinSats: bigint; coinTokens: bigint; poolSats: bigint; poolTokens: bigint; buyFrac: number; sellBps: number; extra: Array<{ level: number; depth: number; share: number }>; firstLevel: number };

function buildRandom(r: TradeIn) {
  const mk = (level: number, sats: bigint, tokens: bigint): Pool => ({
    ownerPkh: OWNER.pkh, ...(level >= 0 ? { redeemScript: guanacoRedeemScript(OWNER.pkh, level) } : {}),
    utxo: { txid: fakeTxid(), vout: 0, satoshis: sats, token: { category: TOKEN, amount: tokens } },
  });
  const pools = [mk(r.firstLevel, r.poolSats, r.poolTokens), ...r.extra.map(e => mk(e.level, (r.poolSats * BigInt(e.depth)) / 1000n + 1_000n, (r.poolTokens * BigInt(e.depth)) / 1000n + 1_000n))];
  const v: Utxo = r.side === 'buy'
    ? { txid: fakeTxid(), vout: 0, satoshis: r.coinSats }
    : { txid: fakeTxid(), vout: 0, satoshis: 3_000n, token: { category: TOKEN, amount: r.coinTokens } };
  const total = r.side === 'buy'
    ? (BASE.maxTradeLossSats * BigInt(r.buyFrac)) / 1000n
    : (r.coinTokens * BigInt(r.sellBps)) / 10_000n;
  // Split the order across the pools by the random shares.
  const shares = [1000, ...r.extra.map(e => e.share)].map(BigInt);
  const sum = shares.reduce((t, x) => t + x, 0n);
  const amounts = shares.map(x => (total * x) / sum);
  amounts[0] += total - amounts.reduce((t, x) => t + x, 0n);
  const legs = pools.map((pool, i) => ({ pool, amount: amounts[i] })).filter(l => l.amount > 0n);
  try {
    const t = buildTrade({ provider: W.provider, params: W.params, contracts: W.c, vaultUtxo: v, stateUtxo: W.state, legs, side: r.side, minOut: 0n, tradingSigner: MINTY.signer, allowlist: [TOKEN], locktime: T0, skipScriptCheck: true });
    const used = t.legs.map(l => l.pool);
    return { t, v, pools: used, sources: [...used.map(p => src(poolLock(p), p.utxo)), src(W.c.fundLockingBytecode, v), src(lockOf(W.c.state.tokenAddress), W.state)] };
  } catch {
    return null; // builder refused (too small, over cap, dust): nothing to check
  }
}

const RUNS = Number(process.env.FUZZ_RUNS ?? 150);

describe('MintyVault v1.2 properties (fast-check, VM-verified)', () => {
  it('P1 honest trades are valid, conserve tokens, and the budget records exactly the BCH that left', () => {
    let checked = 0;
    fc.assert(fc.property(tradeArb, r => {
      const b = buildRandom(r);
      if (!b) return true;
      checked++;
      const tx = decode(b.t.tx.build());
      expect(ok(tx, b.sources)).toBe(true);
      const tokIn = (b.v.token?.amount ?? 0n) + b.pools.reduce((t, p) => t + p.utxo.token!.amount, 0n);
      const tokOut = tx.outputs.reduce((s, o) => s + (o.token && binToHex(o.token.category) === TOKEN ? o.token.amount : 0n), 0n);
      expect(tokOut).toBe(tokIn);
      const vaultLock = binToHex(W.c.fundLockingBytecode);
      const L = b.t.layout;
      const back = tx.outputs.filter((o, i) => (i === L.wallet || i === L.change) && binToHex(o.lockingBytecode) === vaultLock).reduce((s, o) => s + o.valueSatoshis, 0n);
      const lost = b.v.satoshis - back;
      expect(decodeState(binToHex(tx.outputs[L.state].token!.nft!.commitment)).spent).toBe(lost > 0n ? lost : 0n);
      return true;
    }), { numRuns: RUNS });
    expect(checked).toBeGreaterThan(RUNS / 4);
  });

  it('P2 diverting any amount of vault value to a non-vault output is rejected', () => {
    fc.assert(fc.property(tradeArb, fc.bigInt({ min: 1n, max: 10_000_000n }), fc.boolean(), (r, steal, fromChange) => {
      const b = buildRandom(r);
      if (!b) return true;
      const tx = decode(b.t.tx.build());
      const L = b.t.layout;
      const idx = fromChange && b.t.changeOutput ? L.change : L.wallet;
      const take = steal < tx.outputs[idx].valueSatoshis - 546n ? steal : tx.outputs[idx].valueSatoshis - 546n;
      if (take <= 0n) return true;
      tx.outputs[idx].valueSatoshis -= take;
      // Insert before the Guanaco fee outputs: they shift with N, so the pools stay satisfied
      // and only the wallet's own rules can reject this.
      tx.outputs.splice(L.change + (b.t.changeOutput ? 1 : 0), 0, { lockingBytecode: THIEF_LOCK, valueSatoshis: take });
      return !ok(tx, b.sources);
    }), { numRuns: RUNS });
  });

  it('P3 any state commitment other than the exact one is rejected', () => {
    fc.assert(fc.property(tradeArb, fc.bigInt({ min: 0n, max: 2n ** 40n }), fc.bigInt({ min: 0n, max: 1000n }), (r, spent, count) => {
      const b = buildRandom(r);
      if (!b) return true;
      const tx = decode(b.t.tx.build());
      const S = b.t.layout.state;
      const right = binToHex(tx.outputs[S].token!.nft!.commitment);
      const forged = encodeState({ start: BigInt(T0), spent, count });
      if (forged === right) return true;
      tx.outputs[S].token!.nft!.commitment = hexToBin(forged);
      return !ok(tx, b.sources);
    }), { numRuns: RUNS });
  });

  it('P4 a withdrawal with any output redirected away from the owner is rejected', () => {
    fc.assert(fc.property(fc.array(fc.bigInt({ min: 10_000n, max: 50_000_000n }), { minLength: 1, maxLength: 6 }), fc.nat(), (values, pick) => {
      const coins: Utxo[] = values.map(v => ({ txid: fakeTxid(), vout: 0, satoshis: v }));
      const tb = buildWithdraw({ provider: W.provider, params: W.params, contracts: W.c, utxos: coins });
      const sources = coins.map(u => src(W.c.fundLockingBytecode, u));
      const tx = decode(tb.build());
      expect(ok(tx, sources)).toBe(true);
      tx.outputs[pick % tx.outputs.length].lockingBytecode = THIEF_LOCK;
      return !ok(tx, sources);
    }), { numRuns: RUNS });
  });

  it('P5 a merge is valid iff fee <= cap and signed by the trading key', () => {
    fc.assert(fc.property(fc.bigInt({ min: 5_000n, max: 10_000_000n }), fc.bigInt({ min: 5_000n, max: 10_000_000n }), fc.bigInt({ min: 0n, max: 10_000n }), fc.boolean(), (a, b2, fee, honestKey) => {
      if (a + b2 - fee < 600n) return true; // below P2SH32 dust: not a buildable tx, nothing to check
      const ca: Utxo = { txid: fakeTxid(), vout: 0, satoshis: a };
      const cb: Utxo = { txid: fakeTxid(), vout: 0, satoshis: b2 };
      const tb = new TransactionBuilder({ provider: W.provider })
        .addInput(spendable(ca, W.c.fund.lockingBytecode), W.c.fund.unlock.merge((honestKey ? MINTY : THIEF).signer))
        .addInput(spendable(cb, W.c.fund.lockingBytecode), W.c.fund.unlock.merge((honestKey ? MINTY : THIEF).signer))
        .addOutput({ to: W.c.fund.address, amount: a + b2 - fee });
      const valid = ok(decode(unchecked(tb)), [src(W.c.fundLockingBytecode, ca), src(W.c.fundLockingBytecode, cb)]);
      return valid === (honestKey && fee <= BASE.maxWithdrawFee);
    }), { numRuns: RUNS });
  });
});

