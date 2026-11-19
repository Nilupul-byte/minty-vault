// Router: best single pool vs a split, against brute force.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { hash160, hexToBin, secp256k1 } from '@bitauth/libauth';
import { guanacoRedeemScript, MAX_POOLS_PER_TRADE, parsePoolScript, poolModel, type Pool } from '../src/pools.js';
import { bestRoute, legFor } from '../src/router.js';

const PKH = hash160(secp256k1.derivePublicKeyCompressed(new Uint8Array(32).fill(0x33)) as Uint8Array);
const TOKEN = 'a1'.repeat(32);
let n = 0;
const utxo = (sats: bigint, tokens: bigint) => ({ txid: (++n).toString(16).padStart(64, '0'), vout: 0, satoshis: sats, token: { category: TOKEN, amount: tokens } });
const cauldron = (sats: bigint, tokens: bigint): Pool => ({ ownerPkh: PKH, utxo: utxo(sats, tokens) });
const guanaco = (level: number, sats: bigint, tokens: bigint): Pool => ({ ownerPkh: PKH, redeemScript: guanacoRedeemScript(PKH, level), utxo: utxo(sats, tokens) });

const BCH = 100_000_000n;

describe('bestRoute', () => {
  it('a small order goes through one pool; a large one splits across equal pools', () => {
    const pools = [cauldron(10n * BCH, 10n ** 12n), cauldron(10n * BCH, 10n ** 12n)];
    const small = bestRoute(pools, 'buy', 100_000n)!;
    expect(small.legs).toHaveLength(1);
    const big = bestRoute(pools, 'buy', 2n * BCH)!;
    expect(big.legs).toHaveLength(2);
    expect(big.out > big.singleOut).toBe(true);
    // ~half each
    const [a, b] = big.legs.map(l => Number(l.amount));
    expect(Math.abs(a - b) / (a + b)).toBeLessThan(0.05);
  });

  it('the split is within 0.1% of the best split found by brute force (2 pools, different depth and fee)', () => {
    const pools = [cauldron(30n * BCH, 3n * 10n ** 12n), guanaco(1, 8n * BCH, 8n * 10n ** 11n)];
    for (const side of ['buy', 'sell'] as const) {
      const size = side === 'buy' ? 5n * BCH : 4n * 10n ** 11n;
      const r = bestRoute(pools, side, size)!;
      let brute = 0n;
      for (let pct = 0n; pct <= 1000n; pct++) {
        const parts = side === 'buy' && pct > 0n && pct < 1000n ? size - 300n : size;
        const x = (parts * pct) / 1000n, y = parts - x;
        const la = legFor(pools[0], side, x), lb = legFor(pools[1], side, y);
        let out = (la?.out ?? 0n) + (lb?.out ?? 0n);
        if (side === 'sell' && la && lb) out -= 300n;
        if ((x > 0n && !la) || (y > 0n && !lb)) continue;
        if (out > brute) brute = out;
      }
      expect(Number(r.out)).toBeGreaterThanOrEqual(Number(brute) * 0.999);
    }
  });

  it('a lower-fee pool wins a mid-size order even if shallower', () => {
    const deep = cauldron(20n * BCH, 2n * 10n ** 12n);   // 0.3%
    const cheap = guanaco(0, 10n * BCH, 10n ** 12n);      // 0.01% + 546-sat min protocol fee
    const r = bestRoute([deep, cheap], 'buy', 2_000_000n)!;
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0].pool).toBe(cheap);
  });

  it('the protocol fee counts against a buy budget: the leg never spends more than asked', () => {
    const g = guanaco(2, 10n * BCH, 10n ** 12n);
    const leg = legFor(g, 'buy', 3_000_000n)!;
    expect(leg.cost <= 3_000_000n).toBe(true);
    expect(leg.amount + leg.protocolFee).toBe(leg.cost);
  });

  it('no pool that can fill it -> null', () => {
    expect(bestRoute([cauldron(10_000n, 10n)], 'buy', 1n)).toBeNull();
    expect(bestRoute([], 'sell', 10n)).toBeNull();
  });

  it('fragmented liquidity (12 equal pools): a big order uses up to MAX_POOLS_PER_TRADE (10) and beats 3', () => {
    const pools = Array.from({ length: 12 }, () => cauldron(18n * BCH, 18n * 10n ** 11n));
    const r10 = bestRoute(pools, 'buy', 5n * BCH)!;
    const r3 = bestRoute(pools, 'buy', 5n * BCH, { maxLegs: 3 })!;
    expect(MAX_POOLS_PER_TRADE).toBe(10);
    expect(r10.legs.length).toBeGreaterThan(3);
    expect(r10.legs.length).toBeLessThanOrEqual(10);
    expect(r10.out > r3.out).toBe(true);
    expect(Number(r10.out - r3.out) / Number(r3.out)).toBeGreaterThan(0.01); // >1% better here
    // A small order still goes through one pool (extra legs cost more than they save).
    expect(bestRoute(pools, 'buy', 1_000_000n)!.legs).toHaveLength(1);
  });

  it('never routes through two pools of the oldest Guanaco script (its fee must be the last output)', () => {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/guanaco-mainnet.json', import.meta.url), 'utf-8')) as { pools: Array<{ redeemScript: string }> };
    const last = fx.pools.map(x => hexToBin(x.redeemScript)).find(r => parsePoolScript(r)?.model.protocol?.index === 'last')!;
    const old = (): Pool => ({ ownerPkh: parsePoolScript(last)!.ownerPkh, redeemScript: last, utxo: utxo(20n * BCH, 20n * 10n ** 11n) });
    const pools = [old(), old(), old(), cauldron(BCH, 10n ** 11n)];
    for (const side of ['buy', 'sell'] as const) {
      const r = bestRoute(pools, side, side === 'buy' ? 10n * BCH : 10n * 10n ** 11n)!;
      expect(r.legs.filter(l => poolModel(l.pool).protocol?.index === 'last')).toHaveLength(1);
    }
  });
});
