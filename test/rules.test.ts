// Every contract rule, attacked one at a time.
//
// Each test builds an honest transaction (which must pass the VM) and an
// attack that breaks exactly one rule (which must fail, at the input whose
// contract owns the rule). Attacks are built and signed from scratch, the
// way a thief holding Minty's trading key would build them: a transaction
// edited after signing fails on its signature and proves nothing.
//
// `npm run mutate` checks this file does its job: it deletes each require()
// in turn and expects some test to fail.
import { describe, it, expect } from 'vitest';
import { MockNetworkProvider, SignatureTemplate, TransactionBuilder, type Unlocker, type Utxo } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, createVirtualMachineBch2026, decodeTransaction, encodeCashAddress, hash160, hexToBin, secp256k1 } from '@bitauth/libauth';
import { allowlistProof, allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { buildGenesis, encodeState, STATE_NFT_SATS, type BudgetState, type WalletBase } from '../src/wallet.js';
import { orderContract, orderFor, type Order } from '../src/order.js';
import { unchecked } from './unchecked.js';

const vm = createVirtualMachineBch2026();
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), THIEF = key(0x44), OP = key(0x55);
const p2pkh = (pkh: Uint8Array) => hexToBin(`76a914${binToHex(pkh)}88ac`);
const USER_LOCK = p2pkh(USER.pkh), THIEF_LOCK = p2pkh(THIEF.pkh);
const lockOf = (addr: string) => (cashAddressToLockingBytecode(addr) as { bytecode: Uint8Array }).bytecode;
const A = 'a1'.repeat(32), B = 'b2'.repeat(32), C = 'c3'.repeat(32);
const T0 = 1_800_000_000;
const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });

let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');
const coin = (sats: bigint, token?: Utxo['token']): Utxo => ({ txid: fakeTxid(), vout: 0, satoshis: sats, ...(token ? { token } : {}) });
const ft = (category: string, amount: bigint) => ({ category, amount });
const nft = (category: string, capability: 'none' | 'mutable' | 'minting', commitment = '', amount = 0n) => ({ category, amount, nft: { capability, commitment } });

const BASE: WalletBase = {
  withdrawLockingBytecode: USER_LOCK, tradingKey: MINTY.pub, allowlistRoot: allowlistRoot([A]), allowAnyToken: true,
  maxTradeLossSats: 1_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 5_000_000n, maxTradesPerWindow: 50n, windowSeconds: 86_400n,
};
function wallet(over: Partial<WalletBase> = {}) {
  const g = buildGenesis({
    provider, base: { ...BASE, ...over }, operatorUtxo: { txid: fakeTxid(), vout: 0, satoshis: 100_000n }, operatorSigner: OP.signer,
    operatorAddress: (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address,
  });
  return { p: g.params, c: g.contracts, fund: g.contracts.fundLockingBytecode, stateLock: lockOf(g.contracts.state.tokenAddress) };
}
type Wallet = ReturnType<typeof wallet>;
const W = wallet();

// ---- Building and judging transactions ----

type In = { u: Utxo; lock: Uint8Array; unlock: Unlocker; sequence?: number };
type Out = { to: Uint8Array; amount: bigint; token?: Utxo['token'] };
const thiefIn = (u: Utxo): In => ({ u, lock: THIEF_LOCK, unlock: THIEF.signer.unlockP2PKH() });

function tx(ins: In[], outs: Out[], locktime = 0): TransactionBuilder {
  const tb = new TransactionBuilder({ provider });
  for (const i of ins) tb.addInput({ ...i.u, lockingBytecode: binToHex(i.lock) }, i.unlock, i.sequence !== undefined ? { sequence: i.sequence } : undefined);
  for (const o of outs) tb.addOutput({ to: o.to, amount: o.amount, ...(o.token ? { token: o.token } : {}) });
  if (locktime) tb.setLocktime(locktime);
  return tb;
}

function verify(tb: TransactionBuilder): true | string {
  const t = decodeTransaction(hexToBin(unchecked(tb)));
  if (typeof t === 'string') throw new Error(t);
  const sourceOutputs = tb.inputs.map(u => ({
    lockingBytecode: hexToBin(u.lockingBytecode), valueSatoshis: u.satoshis,
    ...(u.token ? { token: { category: hexToBin(u.token.category), amount: u.token.amount, ...(u.token.nft ? { nft: { capability: u.token.nft.capability, commitment: hexToBin(u.token.nft.commitment) } } : {}) } } : {}),
  }));
  const r = vm.verify({ transaction: t, sourceOutputs });
  return r === true ? true : String(r);
}

/** The honest transaction passes; the attack fails, at the input that owns the rule. */
function refuses(honest: TransactionBuilder, attack: TransactionBuilder, input: number) {
  expect(verify(honest)).toBe(true);
  expect(verify(attack)).toMatch(new RegExp(`input index ${input}\\b`));
}

// ---- Trades (wallet coin at w, its state NFT at w + 1) ----

const START: BudgetState = { start: BigInt(T0), spent: 0n, count: 0n };
const stateCoin = (w: Wallet, s: BudgetState = START, commitment = encodeState(s)) =>
  coin(STATE_NFT_SATS, nft(w.p.stateCategory, 'mutable', commitment));

interface TradeSpec {
  w?: Wallet;
  /** Inputs (with their paired outputs) before the wallet coin: pools, or here the thief's coins. */
  pre?: Array<{ in: In; out: Out }>;
  coin: Utxo;
  /** The wallet coin's own unlocker (default: trade() with an empty proof). */
  unlock?: Unlocker;
  out0: Omit<Out, 'to'> & { to?: Uint8Array };
  change?: Out;
  tail?: Out[];
  prev?: BudgetState;
  stateIn?: Utxo;
  stateOut?: Partial<Out>;
  /** Override the new state commitment (default: the exact correct one). */
  commitment?: string;
  stateSequence?: number;
}

function trade(s: TradeSpec): TransactionBuilder {
  const w = s.w ?? W;
  const prev = s.prev ?? START;
  const out0: Out = { to: w.fund, ...s.out0 };
  const back = out0.amount + (s.change && binToHex(s.change.to) === binToHex(w.fund) && !s.change.token ? s.change.amount : 0n);
  const loss = s.coin.satoshis - back > 0n ? s.coin.satoshis - back : 0n;
  const commitment = s.commitment ?? encodeState({ start: prev.start, spent: prev.spent + loss, count: prev.count + 1n });
  const stIn = s.stateIn ?? stateCoin(w, prev);
  const pre = s.pre ?? [];
  return tx(
    [
      ...pre.map(p => p.in),
      { u: s.coin, lock: w.fund, unlock: s.unlock ?? w.c.fund.unlock.trade(new Uint8Array(), 0n) },
      { u: stIn, lock: w.stateLock, unlock: w.c.state.unlock.trade(MINTY.signer), sequence: s.stateSequence },
    ],
    [
      ...pre.map(p => p.out),
      out0,
      { to: w.stateLock, amount: stIn.satoshis, token: nft(w.p.stateCategory, 'mutable', commitment), ...s.stateOut },
      ...(s.change ? [s.change] : []),
      ...(s.tail ?? []),
    ],
    T0,
  );
}

// A stolen key's best move: send BCH out of the wallet, within the limits.
const bleed = (loss: bigint, extra: Partial<TradeSpec> = {}) => {
  const v = coin(2_000_000n);
  return trade({ coin: v, out0: { amount: v.satoshis - loss }, tail: [{ to: THIEF_LOCK, amount: loss - 3_000n }], ...extra });
};

// Buy `tokens` of `category` from the thief's "pool" for 400,000 sats.
function buy(o: { w?: Wallet; category?: string; out0Token?: Utxo['token']; poolToken?: Utxo['token']; unlock?: Unlocker } = {}) {
  const category = o.category ?? A;
  const pool = coin(10_000n, o.poolToken ?? ft(category, 5_000n));
  const poolLeft = pool.token!.nft ? { ...pool.token!, amount: pool.token!.amount - 1_000n } : ft(category, pool.token!.amount - 1_000n);
  const v = coin(2_000_000n);
  return trade({
    w: o.w, coin: v, unlock: o.unlock,
    pre: [{ in: thiefIn(pool), out: { to: THIEF_LOCK, amount: 400_000n, token: poolLeft } }],
    out0: { amount: 3_000n, token: o.out0Token ?? ft(category, 1_000n) },
    change: { to: (o.w ?? W).fund, amount: 1_597_000n - 3_000n },
  });
}

// Sell from a token coin to the thief's "pool" for 500,000 sats.
function sell(o: { w?: Wallet; coinToken?: Utxo['token']; out0Token?: Utxo['token'] | null; poolToken?: Utxo['token']; poolGets?: Utxo['token'] } = {}) {
  const v = coin(3_000n, o.coinToken ?? ft(A, 10_000n));
  const pool = coin(600_000n, o.poolToken);
  return trade({
    w: o.w, coin: v,
    pre: [{ in: thiefIn(pool), out: { to: THIEF_LOCK, amount: 100_000n, token: o.poolGets ?? ft(A, 10_000n - (o.out0Token?.amount ?? 0n)) } }],
    out0: { amount: 3_000n, ...(o.out0Token ? { token: o.out0Token } : {}) },
    change: { to: (o.w ?? W).fund, amount: 497_000n },
  });
}

describe('MintyVault.trade', () => {
  it('needs the wallet\'s own state NFT right after it (no unbudgeted trades)', () => {
    const v = coin(2_000_000n);
    const noState = tx(
      [{ u: v, lock: W.fund, unlock: W.c.fund.unlock.trade(new Uint8Array(), 0n) }, thiefIn(coin(10_000n))],
      [{ to: W.fund, amount: 1_600_000n }, { to: THIEF_LOCK, amount: 405_000n }],
      T0,
    );
    refuses(bleed(400_000n), noState, 0);
  });
  it('the trade output returns to the wallet', () => {
    refuses(bleed(400_000n), bleed(400_000n, { out0: { to: THIEF_LOCK, amount: 1_600_000n } }), 0);
  });
  it('one trade loses at most maxTradeLossSats', () => {
    refuses(bleed(1_000_000n), bleed(1_000_001n), 0);
  });
  it('buys only fungible tokens: no minting or mutable NFT', () => {
    refuses(buy(), buy({ poolToken: nft(A, 'minting', '', 5_000n), out0Token: nft(A, 'minting', '', 1_000n) }), 1);
  });
  it('buys only fungible tokens: no NFT with a commitment', () => {
    const pool = nft(A, 'minting', '', 5_000n);
    refuses(buy({ poolToken: pool }), buy({ poolToken: pool, out0Token: nft(A, 'none', 'ab', 1_000n) }), 1);
  });

  describe('allowlist wallets', () => {
    const WL = wallet({ allowAnyToken: false, allowlistRoot: allowlistRoot([A, B]) });
    const pr = allowlistProof([A, B], B);
    const buyWith = (category: string, proof: Uint8Array, leafIndex: bigint) => buy({ w: WL, category, unlock: WL.c.fund.unlock.trade(proof, leafIndex) });
    it('a listed token with its proof', () => {
      expect(pr.leafIndex).toBe(1n);
      expect(verify(buyWith(B, pr.proof, 1n))).toBe(true);
    });
    it('refuses a negative leaf index', () => {
      refuses(buyWith(B, pr.proof, 1n), buyWith(B, pr.proof, -1n), 1);
    });
    it('refuses a leaf index past the tree', () => {
      refuses(buyWith(B, pr.proof, 1n), buyWith(B, pr.proof, 33n), 1);
    });
    it('refuses a token that is not on the list', () => {
      refuses(buyWith(B, pr.proof, 1n), buyWith(C, pr.proof, 1n), 1);
    });
  });

  it('an NFT coin cannot trade: one with a commitment', () => {
    refuses(sell(), sell({ coinToken: nft(A, 'none', 'ab', 10_000n), poolGets: nft(A, 'none', 'ab', 10_000n) }), 1);
  });
  it('an NFT coin cannot trade: a mutable one with an empty commitment', () => {
    refuses(sell(), sell({ coinToken: nft(A, 'mutable', '', 10_000n), poolGets: nft(A, 'mutable', '', 10_000n) }), 1);
  });
  it('maxSellBps under 100% forbids selling the whole coin', () => {
    const HALF = wallet({ maxSellBps: 5_000n });
    refuses(sell({ w: HALF, out0Token: ft(A, 5_000n) }), sell({ w: HALF }), 1);
  });
  it('a token coin cannot switch tokens', () => {
    refuses(sell({ out0Token: ft(A, 2_000n) }), sell({ poolToken: ft(B, 2_000n), out0Token: ft(B, 2_000n), poolGets: ft(A, 10_000n) }), 1);
  });
  it('the token coin stays plain fungible (no NFT attached)', () => {
    const mint = nft(A, 'minting', '');
    refuses(
      sell({ poolToken: mint, out0Token: ft(A, 2_000n), poolGets: nft(A, 'minting', '', 8_000n) }),
      sell({ poolToken: mint, out0Token: nft(A, 'none', 'ab', 2_000n), poolGets: nft(A, 'minting', '', 8_000n) }),
      1,
    );
  });
  it('sells at most maxSellBps of the coin\'s tokens', () => {
    const HALF = wallet({ maxSellBps: 5_000n });
    refuses(sell({ w: HALF, out0Token: ft(A, 5_000n) }), sell({ w: HALF, out0Token: ft(A, 4_000n) }), 1);
  });
});

describe('MintyVaultState.trade', () => {
  it('the previous input must be this wallet\'s coin', () => {
    const fake = tx(
      [thiefIn(coin(100_000n)), { u: stateCoin(W), lock: W.stateLock, unlock: W.c.state.unlock.trade(MINTY.signer) }],
      [{ to: W.fund, amount: 99_000n }, { to: W.stateLock, amount: STATE_NFT_SATS, token: nft(W.p.stateCategory, 'mutable', encodeState({ ...START, spent: 1_000n, count: 1n })) }],
      T0,
    );
    refuses(bleed(400_000n), fake, 1);
  });
  it('the wallet coin must return to the wallet (not leave by another function)', () => {
    const v = coin(100_000n);
    const viaWithdraw = trade({ coin: v, unlock: W.c.fund.unlock.withdraw(), out0: { to: USER_LOCK, amount: 99_000n } });
    refuses(bleed(400_000n), viaWithdraw, 1);
  });
  it('the state NFT stays at the state contract', () => {
    refuses(bleed(400_000n), bleed(400_000n, { stateOut: { to: THIEF_LOCK } }), 1);
  });
  it('the state NFT keeps its mutable capability', () => {
    const frozen = { ...nft(W.p.stateCategory, 'none', encodeState({ ...START, spent: 400_000n, count: 1n })) };
    refuses(bleed(400_000n), bleed(400_000n, { stateOut: { token: frozen } }), 1);
  });
  it('the state NFT keeps its value', () => {
    refuses(bleed(400_000n), bleed(400_000n, { stateOut: { amount: STATE_NFT_SATS - 100n } }), 1);
  });
  it('refuses a malformed state commitment', () => {
    const long = stateCoin(W, START, encodeState(START) + '00');
    refuses(bleed(400_000n), bleed(400_000n, { stateIn: long }), 1);
  });
  it('the locktime is enforced (final sequence switches it off)', () => {
    refuses(bleed(400_000n), bleed(400_000n, { stateSequence: 0xffffffff }), 1);
  });
  it('the window budget', () => {
    const prev = { ...START, spent: 4_600_000n };
    refuses(bleed(400_000n, { prev }), bleed(400_001n, { prev }), 1);
  });
  it('the window trade count', () => {
    refuses(bleed(400_000n, { prev: { ...START, count: 49n } }), bleed(400_000n, { prev: { ...START, count: 50n } }), 1);
  });
  it('the new commitment records the trade exactly', () => {
    refuses(bleed(400_000n), bleed(400_000n, { commitment: encodeState({ ...START, count: 1n }) }), 1);
  });
});

describe('MintyVault.merge', () => {
  const m = (u: Utxo, lock = W.fund): In => lock === W.fund ? { u, lock, unlock: W.c.fund.unlock.merge(MINTY.signer) } : thiefIn(u);
  const a = coin(50_000n), b = coin(60_000n);
  const honest = () => tx([m(a), m(b)], [{ to: W.fund, amount: 109_000n }]);
  it('exactly two coins (a third would be burned as fee)', () => {
    refuses(honest(), tx([m(a), m(b), m(coin(70_000n))], [{ to: W.fund, amount: 109_000n }]), 0);
  });
  it('exactly one output', () => {
    refuses(honest(), tx([m(a), m(b)], [{ to: W.fund, amount: 108_000n }, { to: THIEF_LOCK, amount: 1_000n }]), 0);
  });
  it('the first coin is this wallet\'s', () => {
    refuses(honest(), tx([m(a, THIEF_LOCK), m(b)], [{ to: W.fund, amount: 109_000n }]), 1);
  });
  it('the second coin is this wallet\'s', () => {
    refuses(honest(), tx([m(a), m(b, THIEF_LOCK)], [{ to: W.fund, amount: 109_000n }]), 0);
  });
  it('only BCH-only coins (first)', () => {
    const t = coin(3_000n, ft(A, 4_000n));
    refuses(honest(), tx([m(t), m(b)], [{ to: W.fund, amount: 62_000n }]), 0);
  });
  it('only BCH-only coins (second)', () => {
    const t = coin(3_000n, ft(A, 4_000n));
    refuses(honest(), tx([m(b), m(t)], [{ to: W.fund, amount: 62_000n }]), 0);
  });
  it('the merged coin stays in the wallet', () => {
    refuses(honest(), tx([m(a), m(b)], [{ to: THIEF_LOCK, amount: 109_000n }]), 0);
  });
  it('the merged coin is BCH-only (no token minted into it)', () => {
    refuses(honest(), tx([m(a), m(b)], [{ to: W.fund, amount: 109_000n, token: ft(a.txid, 1_000n) }]), 0);
  });
});

describe('MintyVault.withdrawSome', () => {
  const ws = (u: Utxo): In => ({ u, lock: W.fund, unlock: W.c.fund.unlock.withdrawSome(MINTY.signer) });
  const tc = () => coin(3_000n, ft(A, 10_000n));
  const honest = () => { const t = tc(); return tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n, token: ft(A, 2_500n) }, { to: W.fund, amount: 1_500n, token: ft(A, 7_500n) }]); };
  const withThief = (t: Utxo, outs: Out[]) => tx([ws(t), thiefIn(coin(10_000n))], outs);
  it('no NFT with a commitment', () => {
    const t = coin(3_000n, nft(A, 'none', 'ab', 10_000n));
    refuses(honest(), tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n, token: nft(A, 'none', 'ab', 2_500n) }, { to: W.fund, amount: 1_500n, token: ft(A, 7_500n) }]), 0);
  });
  it('no minting or mutable NFT', () => {
    const t = coin(3_000n, nft(A, 'minting', ''));
    refuses(honest(), tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n, token: nft(A, 'minting', '') }, { to: W.fund, amount: 1_500n, token: nft(A, 'minting', '') }]), 0);
  });
  it('the withdrawal goes to the user', () => {
    const t = tc();
    refuses(honest(), tx([ws(t)], [{ to: THIEF_LOCK, amount: 1_000n, token: ft(A, 2_500n) }, { to: W.fund, amount: 1_500n, token: ft(A, 7_500n) }]), 0);
  });
  it('the rest goes back into the wallet', () => {
    const t = tc();
    refuses(honest(), tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n, token: ft(A, 2_500n) }, { to: THIEF_LOCK, amount: 1_500n, token: ft(A, 7_500n) }]), 0);
  });
  it('the withdrawal keeps the token category', () => {
    const t = tc();
    refuses(honest(), tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n }, { to: W.fund, amount: 1_500n, token: ft(A, 10_000n) }]), 0);
  });
  it('the rest keeps the token category', () => {
    const t = tc();
    refuses(honest(), tx([ws(t)], [{ to: USER_LOCK, amount: 1_000n, token: ft(A, 10_000n) }, { to: W.fund, amount: 1_500n }]), 0);
  });
  it('token amounts add up exactly', () => {
    const t = tc();
    refuses(honest(), withThief(t, [{ to: USER_LOCK, amount: 1_000n, token: ft(A, 2_500n) }, { to: W.fund, amount: 1_500n, token: ft(A, 7_000n) }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 500n) }]), 0);
  });
  it('the fee is capped', () => {
    const v = coin(100_000n);
    const ok = tx([ws(v)], [{ to: USER_LOCK, amount: 30_000n }, { to: W.fund, amount: 70_000n - BASE.maxWithdrawFee }]);
    const burn = tx([ws(v)], [{ to: USER_LOCK, amount: 30_000n }, { to: W.fund, amount: 70_000n - BASE.maxWithdrawFee - 1n }]);
    refuses(ok, burn, 0);
  });
});

describe('MintyVault.withdraw (keyless)', () => {
  const wd = (u: Utxo): In => ({ u, lock: W.fund, unlock: W.c.fund.unlock.withdraw() });
  const tc = () => coin(10_000n, ft(A, 4_000n));
  const honest = () => tx([wd(tc())], [{ to: USER_LOCK, amount: 9_000n, token: ft(A, 4_000n) }]);
  it('the fee is capped', () => {
    const v = coin(100_000n);
    refuses(
      tx([wd(v)], [{ to: USER_LOCK, amount: 100_000n - BASE.maxWithdrawFee }]),
      tx([wd(v)], [{ to: USER_LOCK, amount: 100_000n - BASE.maxWithdrawFee - 1n }]),
      0,
    );
  });
  it('the tokens go with the withdrawal (not to whoever builds it)', () => {
    refuses(honest(), tx([wd(tc()), thiefIn(coin(10_000n))], [{ to: USER_LOCK, amount: 9_000n }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 4_000n) }]), 0);
  });
  it('every token goes with the withdrawal', () => {
    refuses(honest(), tx([wd(tc()), thiefIn(coin(10_000n))], [{ to: USER_LOCK, amount: 9_000n, token: ft(A, 3_000n) }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 1_000n) }]), 0);
  });
  it('an NFT keeps its commitment', () => {
    const t = coin(10_000n, nft(A, 'mutable', 'ab', 4_000n));
    refuses(honest(), tx([wd(t)], [{ to: USER_LOCK, amount: 9_000n, token: nft(A, 'mutable', 'cd', 4_000n) }]), 0);
  });
  it('the same token, not a swap for junk of the same amount', () => {
    refuses(honest(), tx([wd(tc()), thiefIn(coin(10_000n, ft(B, 4_000n)))], [{ to: USER_LOCK, amount: 9_000n, token: ft(B, 4_000n) }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 4_000n) }]), 0);
  });
});

// ---- Orders ----

const order = (side: 'buy' | 'sell', minOut: bigint): Order => orderFor(W.p, W.c, { side, category: A, minOut });
const oIn = (o: Order, u: Utxo, how: 'fill' | 'cancel' | 'refund'): In => {
  const oc = orderContract(o, provider);
  const unlock = how === 'fill' ? oc.unlock.fill() : how === 'cancel' ? oc.unlock.cancel(MINTY.signer) : oc.unlock.refund();
  return { u, lock: lockOf(oc.tokenAddress), unlock, ...(how === 'refund' ? { sequence: Number(o.refundDelay) } : {}) };
};

describe('MintyOrder.fill', () => {
  const BUY = order('buy', 1_000n), SELL = order('sell', 50_000n);
  // Buy: the thief takes the order's BCH and pays the wallet 1,000 tokens.
  const fillBuy = (o: { orderToken?: Utxo['token']; poolToken?: Utxo['token']; pay?: Out; thiefGets?: Utxo['token'] } = {}) => {
    const u = coin(100_000n, o.orderToken);
    const pool = coin(1_000n, o.poolToken ?? ft(A, 5_000n));
    return tx([oIn(BUY, u, 'fill'), thiefIn(pool)], [
      o.pay ?? { to: W.fund, amount: 3_000n, token: ft(A, 1_000n) },
      { to: THIEF_LOCK, amount: 96_000n, token: o.thiefGets ?? ft(A, 4_000n) },
    ]);
  };
  // Sell: the thief takes the order's tokens and pays the wallet 50,000 sats.
  const fillSell = (o: { orderToken?: Utxo['token']; poolToken?: Utxo['token']; pay?: Out; thiefGets?: Utxo['token'] } = {}) => {
    const u = coin(2_000n, o.orderToken ?? ft(A, 4_000n));
    return tx([oIn(SELL, u, 'fill'), thiefIn(coin(100_000n, o.poolToken))], [
      o.pay ?? { to: W.fund, amount: 50_000n },
      { to: THIEF_LOCK, amount: 50_000n, token: o.thiefGets ?? u.token },
    ]);
  };
  it('the payment carries no NFT', () => {
    const mint = nft(A, 'minting', '', 5_000n);
    refuses(
      fillBuy({ poolToken: mint, thiefGets: nft(A, 'minting', '', 4_000n) }),
      fillBuy({ poolToken: mint, thiefGets: nft(A, 'minting', '', 4_000n), pay: { to: W.fund, amount: 3_000n, token: nft(A, 'none', 'ab', 1_000n) } }),
      0,
    );
  });
  it('a buy order coin holds only BCH (stray tokens there are not up for grabs)', () => {
    refuses(fillBuy(), tx([oIn(BUY, coin(100_000n, ft(B, 500n)), 'fill'), thiefIn(coin(1_000n, ft(A, 5_000n)))], [
      { to: W.fund, amount: 3_000n, token: ft(A, 1_000n) },
      { to: THIEF_LOCK, amount: 96_000n, token: ft(A, 4_000n) },
      { to: THIEF_LOCK, amount: 1_000n, token: ft(B, 500n) },
    ]), 0);
  });
  it('a buy fill gives the token coin its BCH', () => {
    refuses(fillBuy(), fillBuy({ pay: { to: W.fund, amount: 2_999n, token: ft(A, 1_000n) } }), 0);
  });
  it('a sell order coin holds the ordered token', () => {
    refuses(fillSell(), fillSell({ orderToken: ft(B, 4_000n) }), 0);
  });
  it('a sell fill pays BCH only (no token, not even an empty NFT)', () => {
    const empty = nft(B, 'none', '');
    refuses(fillSell({ poolToken: empty, thiefGets: ft(A, 4_000n) }), tx([oIn(SELL, coin(2_000n, ft(A, 4_000n)), 'fill'), thiefIn(coin(100_000n, empty))], [
      { to: W.fund, amount: 50_000n, token: empty },
      { to: THIEF_LOCK, amount: 50_000n, token: ft(A, 4_000n) },
    ]), 0);
  });
});

describe('MintyOrder.cancel and refund', () => {
  const SELL = order('sell', 50_000n);
  for (const how of ['cancel', 'refund'] as const) {
    const home = how === 'cancel' ? W.fund : USER_LOCK;
    const fee = SELL.maxFee;
    const honest = (token: Utxo['token'] = ft(A, 4_000n)) => { const u = coin(10_000n, token); return tx([oIn(SELL, u, how)], [{ to: home, amount: 10_000n - fee, token }]); };
    const attack = (token: Utxo['token'], outs: (u: Utxo) => Out[]) => { const u = coin(10_000n, token); return tx([oIn(SELL, u, how), thiefIn(coin(10_000n))], outs(u)); };
    it(`${how}: the coin goes ${how === 'cancel' ? 'back to the wallet' : 'to the owner'}`, () => {
      const u = coin(10_000n, ft(A, 4_000n));
      refuses(honest(), tx([oIn(SELL, u, how)], [{ to: THIEF_LOCK, amount: 9_500n, token: ft(A, 4_000n) }]), 0);
    });
    it(`${how}: the tokens go with it`, () => {
      refuses(honest(), attack(ft(A, 4_000n), () => [{ to: home, amount: 9_500n }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 4_000n) }]), 0);
    });
    it(`${how}: the same token, not a swap for junk of the same amount`, () => {
      const u = coin(10_000n, ft(A, 4_000n));
      refuses(honest(), tx([oIn(SELL, u, how), thiefIn(coin(10_000n, ft(B, 4_000n)))], [{ to: home, amount: 9_500n, token: ft(B, 4_000n) }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 4_000n) }]), 0);
    });
    it(`${how}: every token goes with it`, () => {
      refuses(honest(), attack(ft(A, 4_000n), () => [{ to: home, amount: 9_500n, token: ft(A, 3_000n) }, { to: THIEF_LOCK, amount: 9_000n, token: ft(A, 1_000n) }]), 0);
    });
    it(`${how}: an NFT keeps its commitment`, () => {
      refuses(honest(nft(A, 'mutable', 'ab', 4_000n)), attack(nft(A, 'mutable', 'ab', 4_000n), () => [{ to: home, amount: 9_500n, token: nft(A, 'mutable', 'cd', 4_000n) }]), 0);
    });
    it(`${how}: the fee is capped`, () => {
      const u = coin(10_000n, ft(A, 4_000n));
      refuses(honest(), tx([oIn(SELL, u, how)], [{ to: home, amount: 10_000n - fee - 1n, token: ft(A, 4_000n) }]), 0);
    });
  }
});
