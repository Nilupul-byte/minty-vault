// AMM pools the wallet can trade against: Cauldron V2 and Guanaco. Both are
// constant-product pools that pair input i with output i and take the trade
// branch when the unlocking script pushes nothing but the redeem script, so a
// wallet trade can use either one at input/output 1.
//
// Cauldron V2 (Riften Labs' public template, gitlab.com/riftenlabs/lib/
// rust-riftenlabs-defi, src/cauldron/mod.rs), decoded:
//   outputs[i].tokenCategory == inputs[i].tokenCategory
//   tx.version == 2
//   outputs[i].lockingBytecode == inputs[i].lockingBytecode
//   fee = |in.value - out.value| * 3 / 1000                  (0.3%)
//   (out.value - fee) * out.tokenAmount >= in.value * in.tokenAmount
//
// Guanaco (guanaco.fi) uses the same skeleton and owner key path, with
// two families of scripts, read off real mainnet pools (test/fixtures/):
//   A. as Cauldron, with a fee tier instead of 0.3% (0.01% to 1%);
//   B. a fee tier, of which a tenth (the protocol fee) must be paid to
//      Guanaco's address in a separate output, the rest stays in the pool:
//        pf = fee / 10   (some versions: max(pf, 546))
//        outputs[N - 1 - i]  (or outputs[N - 1])  pays Guanaco >= pf (or == pf)
//        (out.value - (fee - pf)) * out.tokenAmount >= in.value * in.tokenAmount
// The protocol output's position counts from the END of the outputs, so a
// wallet trade adds it, then a zero-value OP_RETURN filler, after its own
// outputs (see buildTrade). No change to the wallet contract is needed: the
// protocol fee simply counts as BCH spent by the trade.
//
// A pool is only used if its script parses into one of these exact shapes.
// Every trade is also run through the BCH VM before broadcast (wallet.ts), so
// a misread pool can only fail to trade, never trade wrongly.
import type { Unlocker, Utxo } from 'cashscript';
import { binToHex, encodeDataPush, hexToBin, sha256 } from '@bitauth/libauth';

export type TradeSide = 'buy' | 'sell';
export type PoolKind = 'cauldron' | 'guanaco';

export interface Pool {
  ownerPkh: Uint8Array;
  utxo: Utxo; // must carry the pool's token (category = the traded token)
  /** Full redeem script. Omitted = Cauldron V2 for ownerPkh. */
  redeemScript?: Uint8Array;
}

export interface ProtocolFee {
  /** Where the protocol fee must go (Guanaco's P2PKH). */
  lockingBytecode: Uint8Array;
  /** Fee is max(fee/10, 546) instead of fee/10. */
  floor546: boolean;
  /** Output must equal the fee exactly (else: at least the fee). */
  exact: boolean;
  /** 'mirror': output N-1-i for the pool at input i. 'last': output N-1. */
  index: 'mirror' | 'last';
}

export interface PoolModel {
  kind: PoolKind;
  feeNum: bigint;
  feeDen: bigint;
  protocol?: ProtocolFee;
}

// ---- Scripts ----

const HEAD = '746376a914'; // OP_DEPTH OP_IF (owner: P2PKH) ... + <owner pkh>
const COMMON = '88ac67c0d1c0ce88c25288c0cdc0c788';
const CAULDRON_TAIL = COMMON + 'c0c6c0d095c0c6c0cc9490539502e80396c0cc7c94c0d3957ca268';

/** Guanaco's protocol fee address (P2PKH) in the current pool version. */
export const GUANACO_PROTOCOL_PKH = '748e3dffdc1ab726e8d7d8d381e56034871fe623';
/** Guanaco fee tiers by level (from guanaco.fi): numerator / denominator. */
export const GUANACO_FEE_LEVELS: ReadonlyArray<readonly [bigint, bigint]> = [
  [1n, 10_000n], [5n, 10_000n], [3n, 1_000n], [1n, 100n], [1n, 1_000n], [2n, 1_000n], [5n, 1_000n],
];

function pushNumber(n: bigint): string {
  if (n >= 1n && n <= 16n) return (0x50 + Number(n)).toString(16);
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const le = hex.match(/../g)!.reverse().join('');
  const bytes = (parseInt(le.slice(-2), 16) & 0x80) ? le + '00' : le;
  return (bytes.length / 2).toString(16).padStart(2, '0') + bytes;
}

export function poolRedeemScript(ownerPkh: Uint8Array): Uint8Array {
  if (ownerPkh.length !== 20) throw new Error('owner pkh must be 20 bytes');
  return hexToBin(HEAD + binToHex(ownerPkh) + CAULDRON_TAIL);
}

/** The current Guanaco pool script (family B, protocol fee >= fee/10 at output N-1-i) for a fee level 0..6. */
export function guanacoRedeemScript(ownerPkh: Uint8Array, level: number): Uint8Array {
  const tier = GUANACO_FEE_LEVELS[level];
  if (!tier || ownerPkh.length !== 20) throw new Error('bad Guanaco pool parameters');
  const [num, den] = tier;
  const fee = (num === 1n ? '' : pushNumber(num) + '95') + pushNumber(den) + '96';
  return hexToBin(HEAD + binToHex(ownerPkh) + COMMON + 'c0c6c0cc9490' + fee +
    '765a96c48cc09476cc5279a269cd1976a914' + GUANACO_PROTOCOL_PKH + '88ac8894c0c6c0d095c0cc527994c0d395a17768');
}

const P2SH32 = (redeem: Uint8Array) => new Uint8Array([0xaa, 0x20, ...sha256.hash(sha256.hash(redeem)), 0x87]);

/** Cauldron V2 pool locking bytecode for an owner (kept for callers that only know Cauldron). */
export function poolLockingBytecode(ownerPkh: Uint8Array): Uint8Array {
  return P2SH32(poolRedeemScript(ownerPkh));
}

export function poolRedeem(pool: Pool): Uint8Array {
  return pool.redeemScript ?? poolRedeemScript(pool.ownerPkh);
}
export function poolLock(pool: Pool): Uint8Array {
  return P2SH32(poolRedeem(pool));
}

/** OP_RETURN "SUMMON" <ownerPkh>: tells Cauldron's indexer a new pool was created in this tx. */
export function summonOpReturn(ownerPkh: Uint8Array): Uint8Array {
  return hexToBin('6a0653554d4d4f4e14' + binToHex(ownerPkh));
}
/** OP_RETURN "GUANAC" <ownerPkh>: the tag Guanaco puts on a pool's creation tx. */
export const GUANACO_TAG_PREFIX = '6a064755414e4143';

/** Trade-path unlocker: just the redeem script push (stack empty -> trade branch). */
export function poolTradeUnlocker(pool: Pool | Uint8Array): Unlocker {
  const p: Pool = pool instanceof Uint8Array ? { ownerPkh: pool, utxo: undefined as unknown as Utxo } : pool;
  const redeem = poolRedeem(p);
  return {
    generateLockingBytecode: () => P2SH32(redeem),
    generateUnlockingBytecode: () => encodeDataPush(redeem),
  };
}

// ---- Parsing a redeem script into a model ----

const PUSH = '(5[1-9a-f]|60|01[0-9a-f]{2}|02[0-9a-f]{4})';
const FEE = `(?:${PUSH}95)?${PUSH}96`;
const RE_A = new RegExp(`^${COMMON}c0c6c0d095c0c6c0cc9490${FEE}c0cc7c94c0d3957ca268$`);
const RE_B = new RegExp(
  `^${COMMON}c0c6c0cc9490${FEE}765a96(760222029f63022202677668)?(c48cc094|c45194c094|c45194)(76cc5279a269|76cc527988)` +
  `cd1976a914([0-9a-f]{40})88ac88(75)?94c0c6c0d095c0cc527994c0d395(a17768|7b757ca268)$`,
);

function readPush(h: string | undefined): bigint | null {
  if (h === undefined) return null;
  const op = parseInt(h.slice(0, 2), 16);
  if (op >= 0x51 && op <= 0x60) return BigInt(op - 0x50);
  const le = h.slice(2).match(/../g)!;
  if (parseInt(le[le.length - 1], 16) & 0x80) return null; // negative: never a fee tier
  return BigInt('0x' + [...le].reverse().join(''));
}

/** Owner and model of a pool script, or null if it isn't a pool shape we know. */
export function parsePoolScript(redeem: Uint8Array): { ownerPkh: Uint8Array; model: PoolModel } | null {
  const h = binToHex(redeem);
  if (!h.startsWith(HEAD) || h.length < HEAD.length + 40) return null;
  const ownerPkh = hexToBin(h.slice(HEAD.length, HEAD.length + 40));
  const tail = h.slice(HEAD.length + 40);
  if (tail === CAULDRON_TAIL) return { ownerPkh, model: { kind: 'cauldron', feeNum: 3n, feeDen: 1000n } };
  let m = RE_A.exec(tail);
  if (m) {
    const num = m[1] === undefined ? 1n : readPush(m[1]), den = readPush(m[2]);
    if (!num || !den) return null;
    return { ownerPkh, model: { kind: 'guanaco', feeNum: num, feeDen: den } };
  }
  m = RE_B.exec(tail);
  if (m) {
    const [, n, d, min, idx, val, pkh, drop] = m;
    const num = n === undefined ? 1n : readPush(n), den = readPush(d);
    if (!num || !den) return null;
    // The floor variant leaves an extra item that only the trailing DROP removes.
    if (!!min !== !!drop) return null;
    return {
      ownerPkh,
      model: {
        kind: 'guanaco', feeNum: num, feeDen: den,
        protocol: { lockingBytecode: hexToBin(`76a914${pkh}88ac`), floor546: !!min, exact: val === '76cc527988', index: idx === 'c45194' ? 'last' : 'mirror' },
      },
    };
  }
  return null;
}

const modelCache = new Map<string, PoolModel | null>();
export function poolModel(pool: Pool): PoolModel {
  if (!pool.redeemScript) return { kind: 'cauldron', feeNum: 3n, feeDen: 1000n };
  const key = binToHex(pool.redeemScript);
  if (!modelCache.has(key)) modelCache.set(key, parsePoolScript(pool.redeemScript)?.model ?? null);
  const m = modelCache.get(key);
  if (!m) throw new Error('unknown pool script');
  return m;
}

export function poolLabel(pool: Pool): string {
  const m = poolModel(pool);
  if (m.kind === 'cauldron') return 'Cauldron';
  const pct = (Number(m.feeNum) / Number(m.feeDen)) * 100;
  return `Guanaco ${+pct.toFixed(3)}%`;
}

// ---- Quotes ----

export const DUST = 546n;

/**
 * Most pools one trade fills across, atomically (router default + builder cap).
 * 10 since 2026-11-20: on mainnet, mid-cap tokens spread liquidity over many
 * similar pools, and 10 legs beat 3 by ~1-3% at 1 BCH and ~5-14% at 5 BCH
 * (docs/history/design-log.md). The router only adds a pool when the better
 * price beats its ~300-sat extra miner fee, so small orders stay single-pool.
 * The contracts have no limit of their own (pools are inputs 0..w-1).
 */
export const MAX_POOLS_PER_TRADE = 10;
/** A pool must keep at least this much BCH (token-output dust). */
const POOL_MIN_SATS = 800n;

function lpOk(m: PoolModel, S: bigint, T: bigint, S2: bigint, T2: bigint): boolean {
  const d = S > S2 ? S - S2 : S2 - S;
  const fee = (d * m.feeNum) / m.feeDen;
  const pf = m.protocol ? fee / 10n : 0n;
  return (S2 - (fee - pf)) * T2 >= S * T;
}

/**
 * Sats the protocol-fee output must carry when the pool's BCH goes S -> S2
 * (0 = this pool has no protocol fee). Always a standard (>= 546) output.
 */
export function protocolFeeFor(m: PoolModel, S: bigint, S2: bigint): bigint {
  if (!m.protocol) return 0n;
  const d = S > S2 ? S - S2 : S2 - S;
  const pf = ((d * m.feeNum) / m.feeDen) / 10n;
  const need = m.protocol.floor546 && pf < DUST ? DUST : pf;
  if (m.protocol.exact) {
    if (need < DUST) throw new Error('trade too small for this pool (its fee output would be below dust)');
    return need;
  }
  return need < DUST ? DUST : need;
}

export interface PoolQuote {
  /** buy: tokens received. sell: sats the pool pays out (before the protocol fee and miner fee). */
  out: bigint;
  poolOutSats: bigint;
  poolOutTokens: bigint;
  /** Paid by the trader on top (buy) or out of the proceeds (sell). */
  protocolFee: bigint;
}

/** Buy: pay `sats` into the pool, get the most tokens the pool allows. */
export function quotePoolBuy(m: PoolModel, S: bigint, T: bigint, sats: bigint): PoolQuote {
  if (sats <= 0n) throw new Error('buy amount must be positive');
  const S2 = S + sats;
  if (!lpOk(m, S, T, S2, T)) throw new Error('amount too small to buy anything');
  let lo = 1n, hi = T; // smallest token amount the pool can keep
  if (lpOk(m, S, T, S2, lo)) hi = lo;
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (lpOk(m, S, T, S2, mid)) hi = mid; else lo = mid; }
  const out = T - hi;
  if (out <= 0n) throw new Error('amount too small to buy anything');
  return { out, poolOutSats: S2, poolOutTokens: hi, protocolFee: protocolFeeFor(m, S, S2) };
}

/** Sell: put `tokens` into the pool, take the most sats the pool allows. */
export function quotePoolSell(m: PoolModel, S: bigint, T: bigint, tokens: bigint): PoolQuote {
  if (tokens <= 0n) throw new Error('sell amount must be positive');
  const T2 = T + tokens;
  let lo = 0n, hi = S - POOL_MIN_SATS + 1n; // largest payout that works
  if (hi <= 0n) throw new Error('pool too small');
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (lpOk(m, S, T, S - mid, T2)) lo = mid; else hi = mid; }
  if (lo <= 0n) throw new Error('amount too small to sell for anything');
  return { out: lo, poolOutSats: S - lo, poolOutTokens: T2, protocolFee: protocolFeeFor(m, S, S - lo) };
}

export function quotePool(pool: Pool, side: TradeSide, amount: bigint): PoolQuote {
  const m = poolModel(pool);
  const S = pool.utxo.satoshis, T = pool.utxo.token!.amount;
  return side === 'buy' ? quotePoolBuy(m, S, T, amount) : quotePoolSell(m, S, T, amount);
}

// Cauldron-only helpers (older call sites and tests).
const CAULDRON: PoolModel = { kind: 'cauldron', feeNum: 3n, feeDen: 1000n };
export const POOL_FEE_PER_MILLE = 3n;
export function quoteBuy(poolSats: bigint, poolTokens: bigint, sats: bigint) {
  const q = quotePoolBuy(CAULDRON, poolSats, poolTokens, sats);
  return { tokens: q.out, poolOutSats: q.poolOutSats, poolOutTokens: q.poolOutTokens };
}
export function quoteSell(poolSats: bigint, poolTokens: bigint, tokens: bigint) {
  const q = quotePoolSell(CAULDRON, poolSats, poolTokens, tokens);
  return { sats: q.out, poolOutSats: q.poolOutSats, poolOutTokens: q.poolOutTokens };
}

/** Spot price in sats per token unit. */
export function spotPrice(poolSats: bigint, poolTokens: bigint): number {
  return Number(poolSats) / Number(poolTokens);
}
