// Cauldron V2 pool template and AMM quotes. The full wallet <-> pool trades
// (both scripts run in the VM) are in wallet.test.ts and fuzz.test.ts.
import { describe, it, expect } from 'vitest';
import { hash160, secp256k1 } from '@bitauth/libauth';
import { poolRedeemScript, quoteBuy, quoteSell, summonOpReturn } from '../src/pools.js';

const OWNER_PKH = hash160(secp256k1.derivePublicKeyCompressed(new Uint8Array(32).fill(0x33)) as Uint8Array);

describe('Cauldron template', () => {
  it('matches the 68-byte V2 template with the owner pkh at offset 5', () => {
    const r = poolRedeemScript(OWNER_PKH);
    expect(r.length).toBe(68);
    expect(Buffer.from(r.slice(5, 25))).toEqual(Buffer.from(OWNER_PKH));
  });
  it('SUMMON tag is OP_RETURN "SUMMON" <pkh>', () => {
    expect(Buffer.from(summonOpReturn(OWNER_PKH)).toString('hex')).toBe('6a0653554d4d4f4e14' + Buffer.from(OWNER_PKH).toString('hex'));
  });
});

describe('quotes', () => {
  it('buy and sell quotes are the best the pool allows (one unit more fails)', () => {
    for (const [ps, pt, amt] of [[50_000_000n, 1_000_000_000n, 123_456n], [7_000n, 3_000n, 1_000n], [10n ** 10n, 2n * 10n ** 10n, 999n]] as const) {
      const b = quoteBuy(ps, pt, amt);
      const k = ps * pt;
      const ok = (os: bigint, ot: bigint) => { const d = ps > os ? ps - os : os - ps; return (os - (d * 3n) / 1000n) * ot >= k; };
      expect(ok(b.poolOutSats, b.poolOutTokens)).toBe(true);
      expect(ok(b.poolOutSats, b.poolOutTokens - 1n)).toBe(false);
      const sAmt = pt / 10n || 1n;
      const sl = quoteSell(ps, pt, sAmt);
      expect(ok(sl.poolOutSats, sl.poolOutTokens)).toBe(true);
      expect(ok(sl.poolOutSats - 1n, sl.poolOutTokens)).toBe(false);
    }
  });
});
