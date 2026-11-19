// Best-route search across pools (Cauldron + Guanaco), like a DEX aggregator.
//
// Every pool is a constant-product curve with its own fee (and, for current
// Guanaco pools, a protocol-fee output). For an order the router compares:
//   - the whole order through each single pool (lower fee can beat depth for
//     small orders, depth wins for large ones), and
//   - splitting it across 2..maxLegs pools (default MAX_POOLS_PER_TRADE), allocated greedily in small
//     slices to whichever pool gives the most for the next slice. Each curve
//     gets worse the more you push into it (concave), so this converges on
//     the split where every used pool ends at the same marginal price.
// With MintyVault v1.2 a split is ONE atomic transaction (all pools fill or
// none do). Each extra pool still adds ~300 bytes (its input, its output and
// maybe a Guanaco fee output), so every extra leg is charged `legCost` sats:
// buys take it out of the budget, sells out of the proceeds. The route is only
// split when that still comes out ahead.
//
// Pure: no network. The signer re-runs it on fresh chain reads.
import { MAX_POOLS_PER_TRADE, poolModel, quotePool, type Pool, type TradeSide } from './pools.js';

export interface RouteLeg {
  pool: Pool;
  /** buildTrade's amount: buy = sats into the pool, sell = tokens. */
  amount: bigint;
  /** buy: tokens received. sell: sats after the protocol fee (before the miner fee). */
  out: bigint;
  protocolFee: bigint;
  /** buy: BCH this leg costs before the miner fee (amount + protocol fee). sell: tokens. */
  cost: bigint;
}

export interface Route {
  side: TradeSide;
  legs: RouteLeg[];
  /** Sum of the legs' out, minus extra legs' cost on a sell. */
  out: bigint;
  /** What the best single pool would give, for showing the improvement. */
  singleOut: bigint;
}

export interface RouteOptions {
  /** Extra miner fee of one more pool in the trade (sats). Default 300. */
  legCost?: bigint;
  /** Most pools one order is split across. Default MAX_POOLS_PER_TRADE (10). */
  maxLegs?: number;
  /** Slices for the greedy split. Default 40. */
  steps?: number;
  /** Only the deepest N pool coins are considered (keeps the search fast). Default 16. */
  maxPools?: number;
  /** Split only if it beats the best single pool by at least this (bps). Default 10 (0.1%). */
  minSplitGainBps?: bigint;
}

/** Biggest pool input whose protocol fee still fits in `budget` (buy). */
function buyAmountFor(pool: Pool, budget: bigint): bigint {
  const fits = (x: bigint) => { try { return x + quotePool(pool, 'buy', x).protocolFee <= budget; } catch { return false; } };
  if (fits(budget)) return budget;
  let lo = 0n, hi = budget;
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (fits(mid)) lo = mid; else hi = mid; }
  return lo;
}

/** One pool, one leg. null if the pool can't take it. `size` = BCH budget (buy) or tokens (sell). */
export function legFor(pool: Pool, side: TradeSide, size: bigint): RouteLeg | null {
  if (size <= 0n) return null;
  try {
    if (side === 'buy') {
      const amount = buyAmountFor(pool, size);
      if (amount <= 0n) return null;
      const q = quotePool(pool, 'buy', amount);
      return { pool, amount, out: q.out, protocolFee: q.protocolFee, cost: amount + q.protocolFee };
    }
    const q = quotePool(pool, 'sell', size);
    const out = q.out - q.protocolFee;
    return out > 0n ? { pool, amount: size, out, protocolFee: q.protocolFee, cost: size } : null;
  } catch {
    return null;
  }
}

/** Best route for an order. `size` = BCH to spend (buy) or tokens to sell. null if no pool can fill it. */
export function bestRoute(allPools: Pool[], side: TradeSide, size: bigint, opts: RouteOptions = {}): Route | null {
  const pools = [...allPools].sort((a, b) => (b.utxo.satoshis > a.utxo.satoshis ? 1 : b.utxo.satoshis < a.utxo.satoshis ? -1 : 0)).slice(0, opts.maxPools ?? 16);
  const legCost = opts.legCost ?? 300n;
  const maxLegs = Math.min(opts.maxLegs ?? MAX_POOLS_PER_TRADE, pools.length);
  // The oldest Guanaco script pays its fee at the LAST output, so one trade can
  // hold at most one of them (the builder refuses two): never route into a second.
  const oldest = pools.map(p => { try { return poolModel(p).protocol?.index === 'last'; } catch { return false; } });
  const steps = BigInt(opts.steps ?? 40);

  let best: Route | null = null;
  for (const p of pools) {
    const leg = legFor(p, side, size);
    if (leg && (!best || leg.out > best.out)) best = { side, legs: [leg], out: leg.out, singleOut: leg.out };
  }
  if (!best) return null;
  const singleOut = best.out;

  for (let k = 2; k <= maxLegs; k++) {
    const total = side === 'buy' ? size - BigInt(k - 1) * legCost : size;
    if (total <= 0n) continue;
    const alloc = new Map<number, bigint>();
    const outOf = new Map<number, bigint>();
    const slice = total / steps;
    if (slice <= 0n) continue;
    let ok = true;
    for (let s = 0n; s < steps; s++) {
      const add = s === steps - 1n ? total - slice * (steps - 1n) : slice;
      let pick = -1, gain = -1n, pickOut = 0n;
      for (let j = 0; j < pools.length; j++) {
        if (!alloc.has(j) && alloc.size >= k) continue;
        if (!alloc.has(j) && oldest[j] && [...alloc.keys()].some(i => oldest[i])) continue;
        const leg = legFor(pools[j], side, (alloc.get(j) ?? 0n) + add);
        if (!leg) continue;
        const g = leg.out - (outOf.get(j) ?? 0n);
        if (g > gain) { gain = g; pick = j; pickOut = leg.out; }
      }
      if (pick < 0) { ok = false; break; }
      alloc.set(pick, (alloc.get(pick) ?? 0n) + add);
      outOf.set(pick, pickOut);
    }
    if (!ok || alloc.size !== k) continue; // fewer legs used = already covered by a smaller k
    const legs = [...alloc].map(([j, amt]) => legFor(pools[j], side, amt)!).sort((a, b) => (b.cost > a.cost ? 1 : -1));
    let out = legs.reduce((t, l) => t + l.out, 0n);
    if (side === 'sell') out -= BigInt(k - 1) * legCost;
    // A split makes the tx bigger and touches more pool coins (more chance one
    // moved before we broadcast), so it must pay by a margin.
    const needed = (singleOut * (10_000n + (opts.minSplitGainBps ?? 10n))) / 10_000n;
    if (out > best.out && out >= needed) best = { side, legs, out, singleOut };
  }
  return best;
}
