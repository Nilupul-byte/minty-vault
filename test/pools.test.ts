// Guanaco + Cauldron pools: every distinct Guanaco pool script seen on mainnet
// (test/fixtures/guanaco-mainnet.json) is parsed, and a full wallet trade
// through it (buy and sell) runs in the BCH 2026 VM against the REAL script.
// Tightness: taking one token more, or paying the protocol one sat less,
// makes the pool's own script fail.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { MockNetworkProvider, SignatureTemplate, type Utxo } from 'cashscript';
import { binToHex, encodeCashAddress, hash160, hexToBin, secp256k1, sha256 } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import {
  GUANACO_FEE_LEVELS, guanacoRedeemScript, parsePoolScript, poolLabel, poolLock, poolRedeemScript, quotePool, type Pool,
} from '../src/pools.js';
import { guanacoCandidates } from '../src/discovery.js';
import { buildGenesis, buildTrade, INITIAL_STATE, scriptCheck, STATE_NFT_SATS, type WalletBase } from '../src/wallet.js';
import { cashAddressToLockingBytecode } from '@bitauth/libauth';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/guanaco-mainnet.json', import.meta.url), 'utf-8')) as
  { pools: Array<{ genesisTxid: string; lockingBytecode: string; redeemScript: string }> };

const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), OP = key(0x55);
const TOKEN = 'a1'.repeat(32);
const T0 = 1_800_000_000;
let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');
const txidOf = (hex: string) => binToHex(sha256.hash(sha256.hash(hexToBin(hex))).reverse());
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;

// Big caps and a deep pool: some old Guanaco scripts need the protocol fee to
// be >= 546 sats exactly, i.e. a large trade at a low fee tier.
const BASE: WalletBase = {
  withdrawLockingBytecode: hexToBin(`76a914${binToHex(USER.pkh)}88ac`),
  tradingKey: MINTY.pub, allowlistRoot: allowlistRoot([TOKEN]), allowAnyToken: false,
  maxTradeLossSats: 100_00000000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 1000_00000000n, maxTradesPerWindow: 50n, windowSeconds: 86_400n,
};
function world() {
  const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
  const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
  const opAddr = (encodeCashAddress({ prefix: 'bitcoincash', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address;
  const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: opAddr });
  const state: Utxo = { txid: txidOf(g.tx.build()), vout: 1, satoshis: STATE_NFT_SATS, token: { category: op.txid, amount: 0n, nft: { capability: 'mutable', commitment: INITIAL_STATE } } };
  return { provider, params: g.params, c: g.contracts, state };
}
const poolFrom = (redeemHex: string): Pool => {
  const redeem = hexToBin(redeemHex);
  return { ownerPkh: parsePoolScript(redeem)!.ownerPkh, redeemScript: redeem, utxo: { txid: fakeTxid(), vout: 0, satoshis: 100_00000000n, token: { category: TOKEN, amount: 10n ** 12n } } };
};
/** A buy size whose protocol fee clears 546 sats even at the lowest tier. */
const bigBuy = (p: Pool) => { const m = parsePoolScript(p.redeemScript!)!.model; return (5_600n * 10n * m.feeDen) / m.feeNum + 1_000_000n; };

describe('pool scripts', () => {
  it('every mainnet Guanaco script parses, and its hash is the pool address it was seen at', () => {
    const kinds = new Map<string, number>();
    for (const f of fixture.pools) {
      const redeem = hexToBin(f.redeemScript);
      const lock = 'aa20' + binToHex(sha256.hash(sha256.hash(redeem))) + '87';
      expect(lock).toBe(f.lockingBytecode);
      const p = parsePoolScript(redeem);
      expect(p, f.genesisTxid).not.toBeNull();
      // Guanaco's first pools reused Cauldron's exact V2 script.
      const k = p!.model.kind === 'cauldron' ? 'cauldron-v2' : p!.model.protocol ? `fee-${p!.model.protocol.exact ? 'eq' : 'gte'}-${p!.model.protocol.index}${p!.model.protocol.floor546 ? '-floor' : ''}` : 'no-protocol';
      kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    expect([...kinds.keys()].sort()).toEqual(['cauldron-v2', 'fee-eq-last', 'fee-eq-mirror', 'fee-eq-mirror-floor', 'fee-gte-mirror', 'no-protocol']);
  });

  it('discovery candidates cover every mainnet pool script (so an owner\'s pools are all found)', () => {
    for (const f of fixture.pools) {
      const owner = parsePoolScript(hexToBin(f.redeemScript))!.ownerPkh;
      expect(guanacoCandidates(owner).map(c => binToHex(c.lockingBytecode)), f.genesisTxid).toContain(f.lockingBytecode);
      for (const c of guanacoCandidates(owner)) expect(parsePoolScript(c.redeemScript), binToHex(c.redeemScript)).not.toBeNull();
    }
  });

  it('Cauldron V2 parses as cauldron; garbage does not parse', () => {
    expect(parsePoolScript(poolRedeemScript(USER.pkh))!.model).toEqual({ kind: 'cauldron', feeNum: 3n, feeDen: 1000n });
    expect(parsePoolScript(hexToBin('51'))).toBeNull();
    const bad = poolRedeemScript(USER.pkh); bad[bad.length - 3] ^= 1;
    expect(parsePoolScript(bad)).toBeNull();
  });

  it('guanacoRedeemScript rebuilds the current mainnet script for each fee level seen', () => {
    let matched = 0;
    for (const f of fixture.pools) {
      const p = parsePoolScript(hexToBin(f.redeemScript))!;
      const lvl = GUANACO_FEE_LEVELS.findIndex(([a, b]) => a * p.model.feeDen === b * p.model.feeNum);
      if (lvl < 0 || !p.model.protocol || p.model.protocol.exact) continue;
      if (binToHex(guanacoRedeemScript(p.ownerPkh, lvl)) === f.redeemScript) matched++;
    }
    expect(matched).toBeGreaterThanOrEqual(4);
    expect(poolLabel(poolFrom(binToHex(guanacoRedeemScript(USER.pkh, 2))))).toBe('Guanaco 0.3%');
  });
});

describe('wallet trades through every real Guanaco script (VM)', () => {
  for (const [i, f] of fixture.pools.entries()) {
    it(`pool script #${i + 1} (${binToHex(hexToBin(f.genesisTxid)).slice(0, 8)}): buy, sell, and tightness`, () => {
      const w = world();
      const pool = poolFrom(f.redeemScript);
      const model = parsePoolScript(pool.redeemScript!)!.model;
      const amount = bigBuy(pool);
      const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: amount * 2n + 1_000_000n };
      const args = { provider: w.provider, params: w.params, contracts: w.c, stateUtxo: w.state, tradingSigner: MINTY.signer, allowlist: [TOKEN], locktime: T0, minOut: 1n };
      // buildTrade runs every input script in the VM and throws if any fails.
      const buy = buildTrade({ ...args, vaultUtxo: v, pool, side: 'buy', amount });
      expect(buy.tokens).toBe(quotePool(pool, 'buy', amount).out);
      expect(buy.protocolFee > 0n).toBe(!!model.protocol);
      // The protocol fee counts as BCH the trade spent.
      expect(buy.stateAfter.spent).toBe(amount + buy.protocolFee + buy.minerFee);

      const sources = [
        { lockingBytecode: poolLock(pool), utxo: pool.utxo },
        { lockingBytecode: w.c.fundLockingBytecode, utxo: v },
        { lockingBytecode: lockOf(w.c.state.tokenAddress), utxo: w.state },
      ];
      // One more token out of the pool (into the wallet coin): only the pool (input 0) refuses.
      const greedy = buildTrade({ ...args, vaultUtxo: v, pool, side: 'buy', amount });
      greedy.tx.outputs[0].token!.amount -= 1n;
      greedy.tx.outputs[1].token!.amount += 1n;
      expect(scriptCheck(greedy.tx.build(), sources)).toMatch(/input index 0/);
      if (model.protocol) {
        // One sat less to the protocol (kept in the vault coin): only the pool refuses.
        const cheap = buildTrade({ ...args, vaultUtxo: v, pool, side: 'buy', amount });
        const feeIdx = cheap.tx.outputs.findIndex(o => typeof o.to !== 'string' && binToHex(o.to) === binToHex(model.protocol!.lockingBytecode));
        cheap.tx.outputs[feeIdx].amount -= 1n;
        cheap.tx.outputs[3].amount += 1n;
        expect(scriptCheck(cheap.tx.build(), sources)).toMatch(/input index 0/);
      }

      // Sell part of what was bought, through the pool's next coin.
      const hex = buy.tx.build();
      const txid = txidOf(hex);
      const pool2: Pool = { ...pool, utxo: { txid, ...buy.legs[0].next } };
      const coin: Utxo = { txid, ...buy.nextVaultOutput };
      const sell = buildTrade({ ...args, stateUtxo: { txid, ...buy.nextStateOutput }, vaultUtxo: coin, pool: pool2, side: 'sell', amount: buy.tokens / 2n });
      expect(sell.sats > 0n).toBe(true);
      expect(sell.vaultSatsDelta).toBe(sell.sats - sell.protocolFee - sell.minerFee);
    });
  }

  it('a current-version Guanaco pool takes small trades too (fee output floored at dust)', () => {
    const w = world();
    const pool = poolFrom(binToHex(guanacoRedeemScript(USER.pkh, 2)));
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 200_000n };
    const t = buildTrade({ provider: w.provider, params: w.params, contracts: w.c, stateUtxo: w.state, vaultUtxo: v, pool, side: 'buy', amount: 50_000n, minOut: 1n, tradingSigner: MINTY.signer, allowlist: [TOKEN], locktime: T0 });
    expect(t.protocolFee).toBe(546n);
    expect(t.venue).toBe('Guanaco 0.3%');
  });
});
