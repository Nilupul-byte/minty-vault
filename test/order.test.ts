// On-chain limit orders (contracts/MintyOrder.cash): place, fill, cancel,
// refund. Every transaction runs in the BCH 2026 VM against the real compiled
// contracts; each attack is a hand-edited transaction that must fail on the
// specific rule (checked by its error message).
import { describe, it, expect } from 'vitest';
import { MockNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, createVirtualMachineBch2026, decodeTransaction, encodeCashAddress, hash160, hexToBin, secp256k1, type Transaction } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { buildGenesis, decodeState, spendable, encodeState, STATE_NFT_SATS, TOKEN_COIN_SATS, type WalletBase } from '../src/wallet.js';
import { buildCancelOrder, buildFillOrder, buildPlaceOrder, buildRefundOrder, decodeOrderBackup, encodeOrderBackup, orderContract, orderFor, ORDER_TOKEN_COIN_SATS, type Order } from '../src/order.js';
import { poolLock, quotePool, type Pool } from '../src/pools.js';
import { unchecked } from './unchecked.js';

const vm = createVirtualMachineBch2026();
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), THIEF = key(0x44), OP = key(0x55);
const TOKEN = 'a1'.repeat(32), FAKE = 'b2'.repeat(32);
const p2pkh = (pkh: Uint8Array) => hexToBin(`76a914${binToHex(pkh)}88ac`);
const USER_LOCK = p2pkh(USER.pkh), THIEF_LOCK = p2pkh(THIEF.pkh);
const OP_ADDR = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address;
let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');
const BASE: WalletBase = {
  withdrawLockingBytecode: USER_LOCK, tradingKey: MINTY.pub, allowlistRoot: allowlistRoot([TOKEN]), allowAnyToken: true,
  maxTradeLossSats: 1_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 5_000_000n, maxTradesPerWindow: 50n, windowSeconds: 86_400n,
};
const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
const g = buildGenesis({ provider, base: BASE, operatorUtxo: { txid: fakeTxid(), vout: 0, satoshis: 100_000n }, operatorSigner: OP.signer, operatorAddress: OP_ADDR });
const W = { provider, params: g.params, contracts: g.contracts };
const LOCKTIME = 1_800_000_000;
const coin = (sats: bigint, token?: Utxo['token']): Utxo => ({ txid: fakeTxid(), vout: 0, satoshis: sats, ...(token ? { token } : {}) });
const stateCoin = (spent = 0n): Utxo => coin(STATE_NFT_SATS, { category: g.params.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment: encodeState({ start: BigInt(LOCKTIME), spent, count: 0n }) } });
// A Cauldron pool: 10 BCH : 1,000,000 tokens (spot 1,000 sats / token).
const pool = (sats = 1_000_000_000n, tokens = 1_000_000n): Pool => ({ ownerPkh: new Uint8Array(20).fill(7), utxo: coin(sats, { category: TOKEN, amount: tokens }) });
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;
const stateLock = lockOf(g.contracts.state.tokenAddress);

type Src = { lockingBytecode: Uint8Array; utxo: Utxo };
const srcOut = (s: Src) => ({
  lockingBytecode: s.lockingBytecode, valueSatoshis: s.utxo.satoshis,
  ...(s.utxo.token ? { token: { category: hexToBin(s.utxo.token.category), amount: s.utxo.token.amount, ...(s.utxo.token.nft ? { nft: { capability: s.utxo.token.nft.capability, commitment: hexToBin(s.utxo.token.nft.commitment) } } : {}) } } : {}),
});
const decode = (hex: string) => { const t = decodeTransaction(hexToBin(hex)); if (typeof t === 'string') throw new Error(t); return t; };
const run = (tx: Transaction, srcs: Src[]) => { const r = vm.verify({ transaction: tx, sourceOutputs: srcs.map(srcOut) }); return r === true ? true : String(r); };

// An order of this wallet, and a coin at its address.
const buyOrder = (minOut: bigint): Order => orderFor(g.params, g.contracts, { side: 'buy', category: TOKEN, minOut });
const sellOrder = (minOut: bigint): Order => orderFor(g.params, g.contracts, { side: 'sell', category: TOKEN, minOut });
const orderSrc = (o: Order, u: Utxo): Src => ({ lockingBytecode: lockOf(orderContract(o, provider).tokenAddress), utxo: u });

describe('place an order (a budgeted wallet trade)', () => {
  it('buy: BCH leaves the wallet into the order coin, counted against the budget, params backed up on-chain', () => {
    const v = coin(1_000_000n), st = stateCoin(100n);
    const p = buildPlaceOrder({ ...W, vaultUtxo: v, stateUtxo: st, terms: { side: 'buy', category: TOKEN, minOut: 90n }, amount: 101_000n, tradingSigner: MINTY.signer, locktime: LOCKTIME, platformFee: { lockingBytecode: p2pkh(OP.pkh), bps: 100n } });
    const tx = decode(p.tx.build());
    expect(run(tx, [{ lockingBytecode: W.contracts.fundLockingBytecode, utxo: v }, { lockingBytecode: stateLock, utxo: st }])).toBe(true);
    expect(binToHex(tx.outputs[2].lockingBytecode)).toBe(binToHex(lockOf(p.orderAddress)));
    expect(p.platformFee).toBe(1_000n); // 1% taken out of the amount, like a spot buy
    expect(tx.outputs[2].valueSatoshis).toBe(100_000n);
    expect(p.loss).toBe(101_000n + p.minerFee);
    expect(p.stateAfter.spent).toBe(100n + p.loss);
    const backup = decodeOrderBackup(tx.outputs.at(-1)!.lockingBytecode);
    expect(backup).toEqual({ side: 'buy', category: TOKEN, minOut: 90n, minCoinSats: TOKEN_COIN_SATS, maxFee: 1_000n, refundDelay: 144n });
  });

  it('sell (take-profit): tokens move into the order, the operator pays its fees, the wallet loses no BCH', () => {
    const v = coin(TOKEN_COIN_SATS, { category: TOKEN, amount: 10_000n }), st = stateCoin(), sp = coin(50_000n);
    const p = buildPlaceOrder({ ...W, vaultUtxo: v, stateUtxo: st, terms: { side: 'sell', category: TOKEN, minOut: 5_000_000n }, amount: 4_000n, tradingSigner: MINTY.signer, locktime: LOCKTIME, sponsor: { utxo: sp, signer: OP.signer, address: OP_ADDR } });
    const tx = decode(p.tx.build());
    expect(run(tx, [{ lockingBytecode: W.contracts.fundLockingBytecode, utxo: v }, { lockingBytecode: stateLock, utxo: st }, { lockingBytecode: lockOf(OP_ADDR), utxo: sp }])).toBe(true);
    expect(tx.outputs[0].token!.amount).toBe(6_000n);
    expect(tx.outputs[0].valueSatoshis).toBe(TOKEN_COIN_SATS);
    expect(tx.outputs[2].token!.amount).toBe(4_000n);
    expect(tx.outputs[2].valueSatoshis).toBe(ORDER_TOKEN_COIN_SATS);
    expect(p.loss).toBe(0n);
    expect(decodeState(binToHex(tx.outputs[1].token!.nft!.commitment)).count).toBe(1n);
  });

  it('refuses an order over the per-trade cap (the wallet contract would too)', () => {
    expect(() => buildPlaceOrder({ ...W, vaultUtxo: coin(5_000_000n), stateUtxo: stateCoin(), terms: { side: 'buy', category: TOKEN, minOut: 1n }, amount: 2_000_000n, tradingSigner: MINTY.signer, locktime: LOCKTIME })).toThrow(/per-trade cap/);
  });
});

describe('fill (anyone, at the order price or better)', () => {
  it('buy: once the market reaches the price, the pools pay the wallet at least minOut tokens', () => {
    const o = buyOrder(90n); // 100,000 sats for >= 90 tokens: ~1,100 sats/token, market is 1,000
    const u = coin(100_000n), pl = pool();
    const f = buildFillOrder({ provider, order: o, orderUtxo: u, legs: [{ pool: pl, amount: 100_000n - TOKEN_COIN_SATS - 1_000n }] });
    const tx = decode(f.tx.build());
    expect(run(tx, [{ lockingBytecode: poolLock(pl), utxo: pl.utxo }, orderSrc(o, u)])).toBe(true);
    expect(binToHex(tx.outputs[1].lockingBytecode)).toBe(binToHex(W.contracts.fundLockingBytecode));
    expect(f.out).toBeGreaterThanOrEqual(90n);
    expect(tx.outputs[1].token!.amount).toBe(f.out); // every token bought goes to the wallet
  });

  it('buy: Minty\'s fee is charged at fill (1% of what goes into the pools), and the contract still accepts it', () => {
    const o = buyOrder(90n);
    const u = coin(100_000n), pl = pool();
    const into = 95_000n;
    const f = buildFillOrder({ provider, order: o, orderUtxo: u, legs: [{ pool: pl, amount: into }], platformFee: { lockingBytecode: p2pkh(OP.pkh), bps: 100n } });
    const tx = decode(f.tx.build());
    expect(run(tx, [{ lockingBytecode: poolLock(pl), utxo: pl.utxo }, orderSrc(o, u)])).toBe(true);
    expect(f.platformFee).toBe(950n);
    expect(binToHex(tx.outputs[2].lockingBytecode)).toBe(binToHex(p2pkh(OP.pkh)));
    expect(tx.outputs[2].valueSatoshis).toBe(950n);
    expect(tx.outputs[1].valueSatoshis).toBe(100_000n - into - 950n - f.minerFee); // the rest of the BCH goes back to the wallet
  });

  it('buy: the builder refuses while the price is not reached', () => {
    const o = buyOrder(200n); // asks 200 tokens for 0.001 BCH: 500 sats/token, market 1,000
    expect(() => buildFillOrder({ provider, order: o, orderUtxo: coin(100_000n), legs: [{ pool: pool(), amount: 95_000n }] })).toThrow(/price not reached/);
  });

  // Hand-edited fills: start from a valid one, change one thing.
  const validBuyFill = () => {
    const o = buyOrder(90n), u = coin(100_000n), pl = pool();
    const f = buildFillOrder({ provider, order: o, orderUtxo: u, legs: [{ pool: pl, amount: 95_000n }] });
    return { o, u, pl, tx: decode(f.tx.build()), srcs: [{ lockingBytecode: poolLock(pl), utxo: pl.utxo }, orderSrc(o, u)] };
  };

  it('attack: fill pays the tokens to someone else', () => {
    const { tx, srcs } = validBuyFill();
    tx.outputs[1].lockingBytecode = THIEF_LOCK;
    expect(run(tx, srcs)).toMatch(/input index 1/); // the order coin (the pool input is untouched)
  });

  it('attack: fill pays fewer tokens than the order asks', () => {
    const { tx, srcs, pl } = validBuyFill();
    const q = quotePool(pl, 'buy', 95_000n);
    tx.outputs[1].token!.amount = 89n;
    tx.outputs[0].token!.amount = q.poolOutTokens + q.out - 89n; // pool keeps the rest, so only the order's rule can fail
    expect(run(tx, srcs)).toMatch(/input index 1/);
  });

  it('attack: fill pays a different (worthless) token', () => {
    const { tx, srcs } = validBuyFill();
    const fakePool = { ...srcs[0], utxo: { ...srcs[0].utxo, token: { category: FAKE, amount: 1_000_000n } } };
    tx.outputs[0].token!.category = hexToBin(FAKE).reverse();
    tx.outputs[1].token!.category = hexToBin(FAKE).reverse();
    expect(run(tx, [fakePool, srcs[1]])).toMatch(/input index 1/);
  });

  it('attack: two order coins in one tx cannot share one payment (strict index pairing)', () => {
    const o = sellOrder(1_000n), oc = orderContract(o, provider);
    const a = coin(ORDER_TOKEN_COIN_SATS, { category: TOKEN, amount: 4_000n }), b = coin(ORDER_TOKEN_COIN_SATS, { category: TOKEN, amount: 4_000n });
    // Output 0 pays the wallet for coin a (valid). Coin b's output 1 takes all tokens to the thief.
    const build = (out1: Uint8Array) => decode(unchecked(new TransactionBuilder({ provider })
      .addInput(spendable(a, oc.lockingBytecode), oc.unlock.fill()).addInput(spendable(b, oc.lockingBytecode), oc.unlock.fill())
      .addOutput({ to: W.contracts.fundLockingBytecode, amount: 1_000n })
      .addOutput({ to: out1, amount: 2_500n, token: { category: TOKEN, amount: 8_000n } })));
    // Input 0 is satisfied by output 0; input 1 must be satisfied by ITS output (1), which pays the thief.
    expect(run(build(THIEF_LOCK), [orderSrc(o, a), orderSrc(o, b)])).toMatch(/input index 1/);
  });

  it('sell: the pools pay the wallet at least minOut sats, Minty fee taken from the proceeds', () => {
    const o = sellOrder(3_500_000n); // 4,000 tokens for >= 0.035 BCH: 875 sats/token, market 1,000
    const u = coin(ORDER_TOKEN_COIN_SATS, { category: TOKEN, amount: 4_000n }), pl = pool();
    const f = buildFillOrder({ provider, order: o, orderUtxo: u, legs: [{ pool: pl, amount: 4_000n }], platformFee: { lockingBytecode: p2pkh(OP.pkh), bps: 100n } });
    const tx = decode(f.tx.build());
    expect(run(tx, [{ lockingBytecode: poolLock(pl), utxo: pl.utxo }, orderSrc(o, u)])).toBe(true);
    expect(tx.outputs[1].valueSatoshis).toBe(f.out);
    expect(f.out).toBeGreaterThanOrEqual(3_500_000n);
    expect(tx.outputs[1].token).toBeUndefined();
    expect(f.platformFee).toBeGreaterThan(0n);
  });

  it('attack: sell fill pays the wallet less BCH than asked', () => {
    const o = sellOrder(3_500_000n);
    const u = coin(ORDER_TOKEN_COIN_SATS, { category: TOKEN, amount: 4_000n }), pl = pool();
    const tx = decode(buildFillOrder({ provider, order: o, orderUtxo: u, legs: [{ pool: pl, amount: 4_000n }] }).tx.build());
    const extra = tx.outputs[1].valueSatoshis - 3_499_999n;
    tx.outputs[1].valueSatoshis = 3_499_999n;
    tx.outputs.push({ lockingBytecode: THIEF_LOCK, valueSatoshis: extra });
    expect(run(tx, [{ lockingBytecode: poolLock(pl), utxo: pl.utxo }, orderSrc(o, u)])).toMatch(/input index 1/);
  });
});

describe('cancel (trading key) and refund (keyless)', () => {
  it('cancel returns the coin, tokens included, to the wallet', () => {
    const o = sellOrder(1n), u = coin(ORDER_TOKEN_COIN_SATS, { category: TOKEN, amount: 4_000n });
    const tx = decode(buildCancelOrder({ provider, order: o, orderUtxo: u, tradingSigner: MINTY.signer }).build());
    expect(run(tx, [orderSrc(o, u)])).toBe(true);
    expect(binToHex(tx.outputs[0].lockingBytecode)).toBe(binToHex(W.contracts.fundLockingBytecode));
    expect(tx.outputs[0].token!.amount).toBe(4_000n);
  });

  it('attack: cancel signed by another key, or sent elsewhere', () => {
    const o = buyOrder(1n), u = coin(100_000n);
    expect(() => buildCancelOrder({ provider, order: o, orderUtxo: u, tradingSigner: THIEF.signer })).toThrow(/failed the script check/);
    const tx = decode(buildCancelOrder({ provider, order: o, orderUtxo: u, tradingSigner: MINTY.signer }).build());
    tx.outputs[0].lockingBytecode = THIEF_LOCK;
    expect(run(tx, [orderSrc(o, u)])).toMatch(/input index 0/);
  });

  it('refund needs no key and pays the owner\'s own address', () => {
    const o = buyOrder(1n), u = coin(100_000n);
    const tx = decode(buildRefundOrder({ provider, order: o, orderUtxo: u }).build());
    expect(run(tx, [orderSrc(o, u)])).toBe(true);
    expect(binToHex(tx.outputs[0].lockingBytecode)).toBe(binToHex(USER_LOCK));
  });

  it('attack: refund to someone else, or burning more than the fee cap', () => {
    const o = buyOrder(1n), u = coin(100_000n);
    const tx = decode(buildRefundOrder({ provider, order: o, orderUtxo: u }).build());
    const t1 = structuredClone(tx); t1.outputs[0].lockingBytecode = THIEF_LOCK;
    expect(run(t1, [orderSrc(o, u)])).toMatch(/input index 0/);
    const t2 = structuredClone(tx); t2.outputs[0].valueSatoshis = 100_000n - 1_001n;
    expect(run(t2, [orderSrc(o, u)])).toMatch(/input index 0/);
  });
});

describe('refund delay (CSV)', () => {
  it('the refund carries the relative lock; an earlier one fails, and Minty\'s cancel needs no wait', () => {
    const o = buyOrder(1n), u = coin(100_000n);
    const tx = decode(buildRefundOrder({ provider, order: o, orderUtxo: u }).build());
    expect(tx.version).toBe(2);
    expect(tx.inputs[0].sequenceNumber).toBe(144);
    expect(run(tx, [orderSrc(o, u)])).toBe(true);
    const early = structuredClone(tx); early.inputs[0].sequenceNumber = 143;
    expect(run(early, [orderSrc(o, u)])).toMatch(/input index 0/);
    const off = structuredClone(tx); off.inputs[0].sequenceNumber = 0xfffffffe; // relative locks disabled
    expect(run(off, [orderSrc(o, u)])).toMatch(/input index 0/);
    const cancel = decode(buildCancelOrder({ provider, order: o, orderUtxo: u, tradingSigner: MINTY.signer }).build());
    expect(cancel.inputs[0].sequenceNumber).not.toBe(144);
    expect(run(cancel, [orderSrc(o, u)])).toBe(true);
  });
});

describe('on-chain backup', () => {
  it('round-trips, and rejects other OP_RETURNs', () => {
    const b = encodeOrderBackup({ side: 'sell', category: TOKEN, minOut: 123_456_789n, minCoinSats: 3_000n, maxFee: 1_000n, refundDelay: 144n });
    expect(decodeOrderBackup(b)).toEqual({ side: 'sell', category: TOKEN, minOut: 123_456_789n, minCoinSats: 3_000n, maxFee: 1_000n, refundDelay: 144n });
    expect(decodeOrderBackup(hexToBin('6a044d4e5459' + '00'))).toBeNull();
  });
});

