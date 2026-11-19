// MintyVault v1.2: one trade through several pools at once, atomically.
// Every tx runs all its scripts in the BCH 2026 VM. The chained scenario runs
// on MockNetworkProvider's UTXO set: each trade is built from coins read back
// from the mock chain and submitted to it, so spent coins really disappear.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { MockNetworkProvider, SignatureTemplate, type Utxo } from 'cashscript';
import {
  binToHex, cashAddressToLockingBytecode, createVirtualMachineBch2026, decodeTransaction, encodeCashAddress, hash160, hexToBin,
  lockingBytecodeToCashAddress, secp256k1, sha256,
} from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { guanacoRedeemScript, parsePoolScript, poolLock, poolModel, quotePool, type Pool } from '../src/pools.js';
import { bestRoute } from '../src/router.js';
import {
  buildGenesis, buildTrade, buildWithdraw, decodeState, scriptCheck, MAX_POOLS, type WalletBase, type WalletTrade,
} from '../src/wallet.js';

const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), OWNER = key(0x33), THIEF = key(0x44), OP = key(0x55);
const TOKEN = 'a1'.repeat(32);
const T0 = 1_800_000_000;
const THIEF_LOCK = hexToBin(`76a914${binToHex(THIEF.pkh)}88ac`);
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;
const txidOf = (hex: string) => binToHex(sha256.hash(sha256.hash(hexToBin(hex))).reverse());
let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');

const BASE: WalletBase = {
  withdrawLockingBytecode: hexToBin(`76a914${binToHex(USER.pkh)}88ac`), tradingKey: MINTY.pub,
  allowlistRoot: allowlistRoot([TOKEN]), allowAnyToken: false,
  maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 50_000_000n, maxTradesPerWindow: 100n, windowSeconds: 86_400n,
};

const CAULDRON = (sats: bigint, tokens: bigint): Pool => ({ ownerPkh: OWNER.pkh, utxo: { txid: fakeTxid(), vout: 0, satoshis: sats, token: { category: TOKEN, amount: tokens } } });
const GUANACO = (level: number, sats: bigint, tokens: bigint): Pool => ({ ownerPkh: OWNER.pkh, redeemScript: guanacoRedeemScript(OWNER.pkh, level), utxo: { txid: fakeTxid(), vout: 0, satoshis: sats, token: { category: TOKEN, amount: tokens } } });

function world() {
  const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05', updateUtxoSet: true });
  const op: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 100_000n };
  const opAddr = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address;
  provider.addUtxo(opAddr, op);
  const g = buildGenesis({ provider, base: BASE, operatorUtxo: op, operatorSigner: OP.signer, operatorAddress: opAddr });
  const hex = g.tx.build();
  const gTxid = txidOf(hex);
  const state: Utxo = { txid: gTxid, vout: 1, satoshis: 1_000n, token: { category: op.txid, amount: 0n, nft: { capability: 'mutable', commitment: '00'.repeat(15) } } };
  return { provider, params: g.params, c: g.contracts, state, genesisHex: hex };
}
type World = ReturnType<typeof world>;

const sourcesOf = (w: World, t: { legs: Array<{ pool: Pool }> }, v: Utxo, st: Utxo) => [
  ...t.legs.map(l => ({ lockingBytecode: poolLock(l.pool), utxo: l.pool.utxo })),
  { lockingBytecode: w.c.fundLockingBytecode, utxo: v },
  { lockingBytecode: lockOf(w.c.state.tokenAddress), utxo: st },
];
const decode = (hex: string) => { const t = decodeTransaction(hexToBin(hex)); if (typeof t === 'string') throw new Error(t); return t; };
const common = (w: World) => ({ provider: w.provider, params: w.params, contracts: w.c, tradingSigner: MINTY.signer, allowlist: [TOKEN], locktime: T0 });

describe('one trade, several pools (v1.2)', () => {
  it('buy through Cauldron + Guanaco in ONE tx: valid, one token coin, every pool tight', () => {
    const w = world();
    const legs = [{ pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 3_000_000n }, { pool: GUANACO(1, 5n * 10n ** 8n, 5n * 10n ** 11n), amount: 1_500_000n }];
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 10_000_000n };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n });
    // Builder put the fee-taking Guanaco pool first.
    expect(t.legs.map(l => l.venue)).toEqual(['Guanaco 0.05%', 'Cauldron']);
    expect(t.layout).toEqual({ wallet: 2, state: 3, change: 4 });
    expect(t.tokens).toBe(t.legs.reduce((s, l) => s + l.out, 0n));
    expect(t.nextVaultOutput.token?.amount).toBe(t.tokens); // a single token coin
    const tx = decode(t.tx.build());
    // Guanaco pool at input 0 -> its fee output is the last one (N-1-0).
    expect(binToHex(tx.outputs[tx.outputs.length - 1].lockingBytecode)).toBe(binToHex(poolModel(t.legs[0].pool).protocol!.lockingBytecode));
    expect(tx.outputs[tx.outputs.length - 1].valueSatoshis).toBe(t.protocolFee);
    // The budget counts the whole trade once: BCH in + protocol fee + miner fee.
    expect(t.stateAfter).toMatchObject({ spent: 4_500_000n + t.protocolFee + t.minerFee, count: 1n });

    // Tightness per pool: one token too many from either pool fails THAT pool's script.
    for (const i of [0, 1]) {
      const g = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n });
      g.tx.outputs[i].token!.amount -= 1n;
      g.tx.outputs[t.layout.wallet].token!.amount += 1n;
      expect(scriptCheck(g.tx.build(), sourcesOf(w, t, v, w.state))).toMatch(new RegExp(`input index ${i}`));
    }
  });

  it('three pools (two Guanaco tiers + Cauldron): buy then sell, both atomic', () => {
    const w = world();
    const pools = [CAULDRON(2n * 10n ** 9n, 2n * 10n ** 12n), GUANACO(2, 10n ** 9n, 10n ** 12n), GUANACO(0, 4n * 10n ** 8n, 4n * 10n ** 11n)];
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 10_000_000n };
    const buy = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: pools.map((pool, i) => ({ pool, amount: [2_000_000n, 1_000_000n, 600_000n][i] })), side: 'buy', minOut: 1n });
    const tx = decode(buy.tx.build());
    // Fee outputs for Guanaco pools at inputs 0 and 1 sit at N-1 and N-2.
    const N = tx.outputs.length;
    expect(binToHex(tx.outputs[N - 1].lockingBytecode)).toBe(binToHex(poolModel(buy.legs[0].pool).protocol!.lockingBytecode));
    expect(binToHex(tx.outputs[N - 2].lockingBytecode)).toBe(binToHex(poolModel(buy.legs[1].pool).protocol!.lockingBytecode));
    expect(buy.legs[2].venue).toBe('Cauldron');

    const txid = txidOf(buy.tx.build());
    const coin: Utxo = { txid, ...buy.nextVaultOutput };
    const st: Utxo = { txid, ...buy.nextStateOutput };
    const pools2 = buy.legs.map(l => ({ ...l.pool, utxo: { txid, ...l.next } }));
    const third = buy.tokens / 3n;
    const sell = buildTrade({ ...common(w), vaultUtxo: coin, stateUtxo: st, legs: pools2.map(pool => ({ pool, amount: third })), side: 'sell', minOut: 1n });
    expect(sell.tokens).toBe(third * 3n);
    expect(sell.vaultSatsDelta).toBe(sell.sats - sell.protocolFee - sell.minerFee);
    expect(decodeState(sell.nextStateOutput.token!.nft!.commitment).count).toBe(2n);
  });

  it('an old Guanaco script (fee at the LAST output) mixes with a current one', () => {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/guanaco-mainnet.json', import.meta.url), 'utf-8')) as { pools: Array<{ redeemScript: string }> };
    const last = fx.pools.map(p => hexToBin(p.redeemScript)).find(r => parsePoolScript(r)?.model.protocol?.index === 'last')!;
    const old: Pool = { ownerPkh: parsePoolScript(last)!.ownerPkh, redeemScript: last, utxo: { txid: fakeTxid(), vout: 0, satoshis: 10n ** 11n, token: { category: TOKEN, amount: 10n ** 13n } } };
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 4_000_000_000n };
    const big = (5_600n * 10n * poolModel(old).feeDen) / poolModel(old).feeNum + 1_000_000n; // its fee output must reach dust exactly
    const p = { ...BASE, maxTradeLossSats: 10n ** 10n, maxLossPerWindowSats: 10n ** 11n };
    const w2 = { ...w, params: { ...w.params, ...p } };
    const g = buildGenesis({ provider: w.provider, base: p, operatorUtxo: { txid: fakeTxid(), vout: 0, satoshis: 100_000n }, operatorSigner: OP.signer, operatorAddress: (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address });
    const st: Utxo = { txid: txidOf(g.tx.build()), vout: 1, satoshis: 1_000n, token: { category: g.params.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment: '00'.repeat(15) } } };
    const t = buildTrade({ ...common(w2), params: g.params, contracts: g.contracts, vaultUtxo: v, stateUtxo: st, legs: [{ pool: GUANACO(2, 10n ** 10n, 10n ** 12n), amount: 5_000_000n }, { pool: old, amount: big }], side: 'buy', minOut: 1n });
    expect(t.legs[0].pool).toBe(old); // the 'last' version goes first
    expect(() => buildTrade({ ...common(w2), params: g.params, contracts: g.contracts, vaultUtxo: v, stateUtxo: st, legs: [{ pool: old, amount: big }, { pool: { ...old, utxo: { ...old.utxo, txid: fakeTxid() } }, amount: big }], side: 'buy', minOut: 1n })).toThrow(/oldest Guanaco/);
  });

  it('atomic: if any one pool leg is wrong, the whole trade is invalid (nothing fills)', () => {
    const w = world();
    const legs = [{ pool: GUANACO(2, 10n ** 9n, 10n ** 12n), amount: 1_000_000n }, { pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }];
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 5_000_000n };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n });
    const tx = decode(t.tx.build());
    tx.outputs[1].token!.amount -= 1n; // the Cauldron leg takes one token too many
    tx.outputs[t.layout.wallet].token!.amount += 1n;
    const r = createVirtualMachineBch2026().verify({ transaction: tx, sourceOutputs: sourcesOf(w, t, v, w.state).map(s => ({ lockingBytecode: s.lockingBytecode, valueSatoshis: s.utxo.satoshis, ...(s.utxo.token ? { token: { category: hexToBin(s.utxo.token.category), amount: s.utxo.token.amount, ...(s.utxo.token.nft ? { nft: { capability: s.utxo.token.nft.capability, commitment: hexToBin(s.utxo.token.nft.commitment) } } : {}) } } : {}) })) });
    expect(String(r)).toMatch(/input index 1/);
  });

  it('ten pools (Cauldron + every Guanaco tier + the oldest script) in ONE tx: buy then sell, VM-valid, fees line up', () => {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/guanaco-mainnet.json', import.meta.url), 'utf-8')) as { pools: Array<{ redeemScript: string }> };
    const lastScript = fx.pools.map(x => hexToBin(x.redeemScript)).find(r => parsePoolScript(r)?.model.protocol?.index === 'last')!;
    const oldest: Pool = { ownerPkh: parsePoolScript(lastScript)!.ownerPkh, redeemScript: lastScript, utxo: { txid: fakeTxid(), vout: 0, satoshis: 10n ** 11n, token: { category: TOKEN, amount: 10n ** 14n } } };
    const pools = [
      CAULDRON(10n ** 9n, 10n ** 12n), CAULDRON(8n * 10n ** 8n, 8n * 10n ** 11n), CAULDRON(6n * 10n ** 8n, 6n * 10n ** 11n),
      ...[0, 1, 2, 3, 4, 5].map(l => GUANACO(l, 5n * 10n ** 8n, 5n * 10n ** 11n)),
      oldest,
    ];
    expect(pools).toHaveLength(MAX_POOLS);
    const p = { ...BASE, maxTradeLossSats: 10n ** 10n, maxLossPerWindowSats: 10n ** 11n };
    const g = buildGenesis({ provider: new MockNetworkProvider({ vmTarget: 'BCH_2026_05' }), base: p, operatorUtxo: { txid: fakeTxid(), vout: 0, satoshis: 100_000n }, operatorSigner: OP.signer, operatorAddress: (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address });
    const w = { ...world(), params: g.params, c: g.contracts };
    const st: Utxo = { txid: txidOf(g.tx.build()), vout: 1, satoshis: 1_000n, token: { category: g.params.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment: '00'.repeat(15) } } };
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 2n * 10n ** 9n };
    // Oldest script's fee must reach dust: give it a big enough leg.
    const oldAmt = (5_600n * 10n * poolModel(oldest).feeDen) / poolModel(oldest).feeNum + 1_000_000n;
    const buy = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: st, legs: pools.map(pool => ({ pool, amount: pool === oldest ? oldAmt : 2_000_000n })), side: 'buy', minOut: 1n });
    expect(buy.legs).toHaveLength(10);
    expect(buy.legs[0].pool).toBe(oldest); // 'last'-fee script first, so its fee lands at N-1
    expect(scriptCheck(buy.tx.build(), sourcesOf(w, buy, v, st))).toBe(true);
    const tx = decode(buy.tx.build());
    const N = tx.outputs.length;
    // Every fee-taking pool at input i gets its fee at output N-1-i (the oldest one: N-1).
    buy.legs.forEach((l, i) => {
      const m = poolModel(l.pool);
      if (m.protocol) expect(binToHex(tx.outputs[N - 1 - i].lockingBytecode)).toBe(binToHex(m.protocol.lockingBytecode));
    });
    expect(buy.layout).toEqual({ wallet: 10, state: 11, change: 12 });
    expect(buy.tx.build().length / 2).toBeLessThan(6_000); // ~200-280 B per extra leg (measured), far under the 100 kB standard limit

    // Sell everything back through the same ten pools (their new coins).
    const txid = txidOf(buy.tx.build());
    const coin: Utxo = { txid, ...buy.nextVaultOutput };
    const st2: Utxo = { txid, ...buy.nextStateOutput };
    const pools2 = buy.legs.map(l => ({ ...l.pool, utxo: { txid, ...l.next } }));
    const each = buy.tokens / 10n;
    const amounts = pools2.map(pl => (pl.redeemScript === lastScript ? buy.tokens - each * 9n : each));
    const sell = buildTrade({ ...common(w), vaultUtxo: coin, stateUtxo: st2, legs: pools2.map((pool, i) => ({ pool, amount: amounts[i] })), side: 'sell', minOut: 1n });
    expect(scriptCheck(sell.tx.build(), sourcesOf(w, sell, coin, st2))).toBe(true);
    expect(sell.tokens).toBe(buy.tokens);
    expect(decodeState(sell.nextStateOutput.token!.nft!.commitment).count).toBe(2n);
  });

  it('builder limits: 1..10 pools, one token, no pool coin twice', () => {
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 5_000_000n };
    const p = () => CAULDRON(10n ** 9n, 10n ** 12n);
    expect(MAX_POOLS).toBe(10);
    expect(() => buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: Array.from({ length: 11 }, () => ({ pool: p(), amount: 10_000n })), side: 'buy', minOut: 1n })).toThrow(/1 to 10 pools/);
    const same = p();
    expect(() => buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: [{ pool: same, amount: 10_000n }, { pool: same, amount: 10_000n }], side: 'buy', minOut: 1n })).toThrow(/twice/);
    const other: Pool = { ownerPkh: OWNER.pkh, utxo: { txid: fakeTxid(), vout: 0, satoshis: 10n ** 9n, token: { category: 'b2'.repeat(32), amount: 10n ** 12n } } };
    expect(() => buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: [{ pool: p(), amount: 10_000n }, { pool: other, amount: 10_000n }], side: 'buy', minOut: 1n })).toThrow(/same fungible token/);
  });
});

describe('v1.2 layout attacks (stolen trading key)', () => {
  const setup = () => {
    const w = world();
    const legs = [{ pool: GUANACO(1, 10n ** 9n, 10n ** 12n), amount: 1_000_000n }, { pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }];
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 8_000_000n };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n });
    return { w, v, t, tx: decode(t.tx.build()), sources: sourcesOf(w, t, v, w.state) };
  };
  const verify = (tx: ReturnType<typeof decode>, sources: ReturnType<typeof sourcesOf>) => {
    const r = createVirtualMachineBch2026().verify({ transaction: tx, sourceOutputs: sources.map(s => ({ lockingBytecode: s.lockingBytecode, valueSatoshis: s.utxo.satoshis, ...(s.utxo.token ? { token: { category: hexToBin(s.utxo.token.category), amount: s.utxo.token.amount, ...(s.utxo.token.nft ? { nft: { capability: s.utxo.token.nft.capability, commitment: hexToBin(s.utxo.token.nft.commitment) } } : {}) } } : {}) })) });
    return r === true ? true : String(r);
  };

  it('honest baseline is valid', () => {
    const { tx, sources } = setup();
    expect(verify(tx, sources)).toBe(true);
  });

  it('change moved away from its slot no longer counts: the wallet coin refuses', () => {
    // Fee-free pools, so only the wallet's own rule is under test.
    const w = world();
    const legs = [{ pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }, { pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }];
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 8_000_000n };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n });
    const tx = decode(t.tx.build());
    const sources = sourcesOf(w, t, v, w.state);
    expect(verify(tx, sources)).toBe(true);
    // Same change coin, one slot later (a zero-value OP_RETURN takes its place).
    tx.outputs.splice(t.layout.change, 0, { lockingBytecode: hexToBin('6a'), valueSatoshis: 0n });
    expect(verify(tx, sources)).toMatch(new RegExp(`input index ${t.layout.wallet}`));
  });

  it('change redirected to a thief: the wallet coin refuses (loss over the cap)', () => {
    const { tx, sources, t } = setup();
    tx.outputs[t.layout.change].lockingBytecode = THIEF_LOCK;
    expect(verify(tx, sources)).toMatch(new RegExp(`input index ${t.layout.wallet}`));
  });

  it('the state NFT not right after the wallet coin: refused', () => {
    const { tx, sources, t } = setup();
    // Swap the state input with the Cauldron pool input (and their outputs).
    const S = t.layout.state, P = 1;
    [tx.inputs[S], tx.inputs[P]] = [tx.inputs[P], tx.inputs[S]];
    [tx.outputs[S], tx.outputs[P]] = [tx.outputs[P], tx.outputs[S]];
    [sources[S], sources[P]] = [sources[P], sources[S]];
    expect(verify(tx, sources)).not.toBe(true);
  });

  it('a stolen key cannot claim a smaller loss: any other state commitment is refused', () => {
    const { tx, sources, t } = setup();
    const c = tx.outputs[t.layout.state].token!.nft!.commitment;
    c[5] = c[5] === 0 ? 1 : 0; // change the "spent" bytes
    expect(verify(tx, sources)).toMatch(new RegExp(`input index ${t.layout.state}`));
  });
});

describe('MockNetworkProvider chain: routed multi-pool trades, then a keyless withdraw', () => {
  it('buy (router split, 1 tx) -> buy more -> sell all -> withdraw, each built from the mock chain\'s UTXO set', async () => {
    const w = world();
    const p = w.provider;
    // Seed the mock chain: two pools, the wallet's state NFT, a deposit.
    const pools0 = [CAULDRON(8n * 10n ** 7n, 8n * 10n ** 10n), GUANACO(1, 3n * 10n ** 7n, 3n * 10n ** 10n)];
    const addrOf = (lock: Uint8Array) => (lockingBytecodeToCashAddress({ bytecode: lock, prefix: 'bchtest', tokenSupport: true }) as { address: string }).address;
    for (const pool of pools0) p.addUtxo(addrOf(poolLock(pool)), pool.utxo);
    await p.sendRawTransaction(w.genesisHex);
    p.addUtxo(w.c.fund.address, { txid: fakeTxid(), vout: 0, satoshis: 30_000_000n });

    const read = async () => {
      const pools: Pool[] = [];
      for (const tmpl of pools0) for (const u of await p.getUtxos(addrOf(poolLock(tmpl)))) pools.push({ ...tmpl, utxo: u });
      const coins = await p.getUtxos(w.c.fund.address);
      const st = (await p.getUtxos(w.c.state.tokenAddress)).find(u => u.token?.category === w.params.stateCategory)!;
      return { pools, coins, st };
    };
    const send = async (t: WalletTrade, v: Utxo, st: Utxo) => {
      const hex = t.tx.build();
      expect(scriptCheck(hex, sourcesOf(w, t, v, st))).toBe(true);
      return p.sendRawTransaction(hex);
    };
    const routeTrade = async (side: 'buy' | 'sell', size: bigint, coin: (c: Utxo[]) => Utxo) => {
      const { pools, coins, st } = await read();
      const r = bestRoute(pools, side, size, { legCost: 300n, minSplitGainBps: 5n })!;
      const v = coin(coins);
      const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: st, legs: r.legs.map(l => ({ pool: l.pool, amount: l.amount })), side, minOut: (r.out * 98n) / 100n - 2_000n });
      await send(t, v, st);
      return t;
    };

    const b1 = await routeTrade('buy', 4_500_000n, cs => cs.find(c => !c.token)!);
    expect(b1.legs.length).toBe(2); // split across both pools, in one tx
    const b2 = await routeTrade('buy', 2_000_000n, cs => cs.filter(c => !c.token).sort((a, b) => Number(b.satoshis - a.satoshis))[0]);
    const held = (await read()).coins.filter(c => c.token?.category === TOKEN);
    expect(held.length).toBe(2); // one token coin per trade, not per pool
    for (const c of held) await routeTrade('sell', c.token!.amount, cs => cs.find(x => x.txid === c.txid && x.vout === c.vout)!);
    const after = await read();
    expect(after.coins.every(c => !c.token)).toBe(true);
    expect(decodeState(after.st.token!.nft!.commitment).count).toBe(4n);
    // The pools moved and ended near where they started (round trip minus fees).
    const total = after.pools.reduce((s, x) => s + x.utxo.satoshis, 0n);
    expect(total > pools0.reduce((s, x) => s + x.utxo.satoshis, 0n)).toBe(true);
    void b2;

    // Keyless withdraw of everything, from the mock chain.
    const tb = buildWithdraw({ provider: p, params: w.params, contracts: w.c, utxos: after.coins });
    expect(scriptCheck(tb.build(), after.coins.map(u => ({ lockingBytecode: w.c.fundLockingBytecode, utxo: u })))).toBe(true);
    await p.sendRawTransaction(tb.build());
    expect(await p.getUtxos(w.c.fund.address)).toHaveLength(0);
    const userGot = (await p.getUtxos((encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: USER.pkh }) as { address: string }).address)).reduce((s, u) => s + u.satoshis, 0n);
    expect(userGot > 29_000_000n).toBe(true);
    void quotePool;
  });
});


describe('platform fee (Minty, 1%)', () => {
  const FEE_LOCK = hexToBin(`76a914${'99'.repeat(20)}88ac`);
  const fee = { lockingBytecode: FEE_LOCK, bps: 100n };
  const feeOut = (tx: ReturnType<typeof decode>) => tx.outputs.filter(o => binToHex(o.lockingBytecode) === binToHex(FEE_LOCK));

  it('buy: 1% of the BCH into the pools, one extra output, VM-valid, counted in the budget', () => {
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 5_000_000n };
    const legs = [{ pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }];
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n, platformFee: fee });
    expect(t.platformFee).toBe(10_000n);
    const tx = decode(t.tx.build());
    expect(feeOut(tx).map(o => o.valueSatoshis)).toEqual([10_000n]);
    expect(t.stateAfter.spent).toBe(1_000_000n + 10_000n + t.minerFee);
    expect(t.vaultSatsDelta).toBe(-(1_000_000n + 10_000n + t.minerFee));
  });

  it('sell: 1% of the proceeds, and the wallet gets the rest', () => {
    const w = world();
    const pool = CAULDRON(10n ** 9n, 10n ** 9n); // 1 sat per token: ~5M sats of proceeds
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 3_000n, token: { category: TOKEN, amount: 5_000_000n } };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: [{ pool, amount: 5_000_000n }], side: 'sell', minOut: 1n, platformFee: fee });
    expect(t.platformFee).toBe(t.sats / 100n);
    expect(t.platformFee > 40_000n).toBe(true);
    expect(t.vaultSatsDelta).toBe(t.sats - t.platformFee - t.minerFee);
  });

  it('with Guanaco pools in the same tx: the protocol-fee slots still line up (VM)', () => {
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 10_000_000n };
    const legs = [{ pool: GUANACO(2, 10n ** 9n, 10n ** 12n), amount: 1_500_000n }, { pool: GUANACO(1, 10n ** 9n, 10n ** 12n), amount: 1_000_000n }, { pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 1_000_000n }];
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs, side: 'buy', minOut: 1n, platformFee: fee }); // VM-checked inside
    const tx = decode(t.tx.build());
    expect(t.platformFee).toBe(35_000n);
    expect(tx.outputs.findIndex(o => binToHex(o.lockingBytecode) === binToHex(FEE_LOCK))).toBe(t.layout.change + 1);
  });

  it('waived when 1% would be below dust (no unspendable output)', () => {
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 1_000_000n };
    const t = buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: [{ pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 50_000n }], side: 'buy', minOut: 1n, platformFee: fee });
    expect(t.platformFee).toBe(0n);
    expect(feeOut(decode(t.tx.build()))).toHaveLength(0);
  });

  it('the fee counts toward the per-trade cap', () => {
    const w = world();
    const v: Utxo = { txid: fakeTxid(), vout: 0, satoshis: 10_000_000n };
    // 4,960,000 + 1% = 5,009,600 > 5,000,000 cap
    expect(() => buildTrade({ ...common(w), vaultUtxo: v, stateUtxo: w.state, legs: [{ pool: CAULDRON(10n ** 9n, 10n ** 12n), amount: 4_960_000n }], side: 'buy', minOut: 1n, platformFee: fee })).toThrow(/per-trade cap/);
  });
});
