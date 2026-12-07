// On-chain limit orders for MintyVault wallets (contracts/MintyOrder.cash).
//
// An order is one coin at a MintyOrder address whose parameters bind it to one
// wallet: fills pay that wallet at least the order's price, cancels go back to
// it, and the keyless refund goes to the owner's own address.
//
//   place   a normal budgeted wallet trade (MintyVault.trade + state NFT) whose
//           value goes to the order coin instead of a pool. Buy orders take BCH
//           from a BCH coin; take-profits take tokens from a token coin, and an
//           operator coin pays the miner fee + the order coin's BCH (a token coin
//           holds only TOKEN_COIN_SATS). The tx carries OP_RETURN "MNTO" <params>.
//   fill    anyone: pools 0..k-1, the order coin at k, output k pays the wallet.
//   cancel  trading key: the coin back into the wallet.
//   refund  anyone, no key: the coin to the owner's own address.
//
// Every builder runs the full transaction through the BCH 2026 VM before
// returning it.
import { Contract, SignatureTemplate, TransactionBuilder, type Artifact, type NetworkProvider, type Utxo } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, decodeTransaction, hexToBin, sha256 } from '@bitauth/libauth';
import orderArtifact from '../contracts/MintyOrder.json' with { type: 'json' };
import { categoryInternalBytes } from './allowlist.js';
import { poolLock, poolModel, poolTradeUnlocker, quotePool, type Pool } from './pools.js';
import {
  DUST_BCH, DUST_TOKEN, MAX_FEE_SATS_PER_BYTE, MAX_POOLS, TOKEN_COIN_SATS, decodeState, encodeState, nextState, orderLegs, p2pkhLock, scriptCheck, spendable,
  type BudgetState, type TradeLegIn, type WalletContracts, type WalletParams,
} from './wallet.js';

/** BCH on a take-profit order coin (it holds tokens). */
export const ORDER_TOKEN_COIN_SATS = 2_000n;
// (2,000 so a cancel or refund of a take-profit still leaves a token coin above dust after its fee.)
/** Most a cancel / refund may burn as fee (a one-in one-out spend of a ~300-byte script). */
export const ORDER_MAX_FEE = 1_000n;
/** Blocks before the keyless refund opens (mainnet ~1 day, chipnet ~2.4 h). Minty's cancel needs no wait. */
export const ORDER_REFUND_DELAY = 144n;

export interface OrderTerms {
  side: 'buy' | 'sell';
  /** Token, display hex. */
  category: string;
  /** Least the wallet must receive: tokens (buy) or sats (sell). */
  minOut: bigint;
  /** Least BCH on the token coin a buy fill pays (default TOKEN_COIN_SATS). */
  minCoinSats?: bigint;
  maxFee?: bigint;
  refundDelay?: bigint;
}

export interface Order extends Required<OrderTerms> {
  walletLockingBytecode: Uint8Array;
  ownerLockingBytecode: Uint8Array;
  tradingKey: Uint8Array;
}

export function orderFor(wallet: WalletParams, contracts: WalletContracts, t: OrderTerms): Order {
  if (!/^[0-9a-f]{64}$/.test(t.category)) throw new Error('bad category');
  if (t.minOut <= 0n) throw new Error('minOut must be positive');
  if (t.refundDelay !== undefined && (t.refundDelay < 1n || t.refundDelay > 65_535n)) throw new Error('refundDelay must be 1..65535 blocks');
  return {
    side: t.side, category: t.category, minOut: t.minOut,
    minCoinSats: t.minCoinSats ?? TOKEN_COIN_SATS, maxFee: t.maxFee ?? ORDER_MAX_FEE, refundDelay: t.refundDelay ?? ORDER_REFUND_DELAY,
    walletLockingBytecode: contracts.fundLockingBytecode,
    ownerLockingBytecode: wallet.withdrawLockingBytecode,
    tradingKey: wallet.tradingKey,
  };
}

export function orderArgs(o: Order) {
  return [
    o.walletLockingBytecode, o.ownerLockingBytecode, o.tradingKey, categoryInternalBytes(o.category),
    o.side === 'buy' ? 1n : 0n, o.minOut, o.minCoinSats, o.maxFee, o.refundDelay,
  ];
}

export function orderContract(o: Order, provider: NetworkProvider): Contract {
  return new Contract(orderArtifact as unknown as Artifact, orderArgs(o), { provider });
}

function lockOf(addr: string): Uint8Array {
  const r = cashAddressToLockingBytecode(addr);
  if (typeof r === 'string') throw new Error(r);
  return r.bytecode;
}

// ---- On-chain backup: OP_RETURN "MNTO" <version> <side> <category> <minOut> <minCoinSats> <maxFee> ----
// The wallet, owner and key are the wallet's own (known from its rescue file
// or MNTY backup), so the order can be rebuilt from the funding tx alone.

const ORDER_TAG = '4d4e544f'; // "MNTO"
const ORDER_VERSION = 0x01;

function le(n: bigint, bytes: number): string {
  let hex = ''; let x = n;
  for (let i = 0; i < bytes; i++) { hex += (x & 0xffn).toString(16).padStart(2, '0'); x >>= 8n; }
  if (x !== 0n || n < 0n) throw new Error(`value ${n} does not fit in ${bytes} bytes`);
  return hex;
}
function fromLe(hex: string): bigint {
  let n = 0n;
  for (let i = hex.length - 2; i >= 0; i -= 2) n = (n << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  return n;
}

export function encodeOrderBackup(o: OrderTerms & { minCoinSats: bigint; maxFee: bigint; refundDelay: bigint }): Uint8Array {
  const payload = ORDER_VERSION.toString(16).padStart(2, '0') + (o.side === 'buy' ? '01' : '00') + o.category + le(o.minOut, 8) + le(o.minCoinSats, 4) + le(o.maxFee, 4) + le(o.refundDelay, 2);
  return hexToBin('6a04' + ORDER_TAG + (payload.length / 2).toString(16).padStart(2, '0') + payload);
}

export function decodeOrderBackup(lockingBytecode: Uint8Array): Required<OrderTerms> | null {
  const h = binToHex(lockingBytecode);
  if (!h.startsWith('6a04' + ORDER_TAG)) return null;
  const len = parseInt(h.slice(12, 14), 16);
  const d = h.slice(14);
  if (d.length !== len * 2 || len !== 1 + 1 + 32 + 8 + 4 + 4 + 2 || parseInt(d.slice(0, 2), 16) !== ORDER_VERSION) return null;
  return {
    side: d.slice(2, 4) === '01' ? 'buy' : 'sell',
    category: d.slice(4, 68),
    minOut: fromLe(d.slice(68, 84)),
    minCoinSats: fromLe(d.slice(84, 92)),
    maxFee: fromLe(d.slice(92, 100)),
    refundDelay: fromLe(d.slice(100, 104)),
  };
}

// ---- Place ----

export interface PlaceOrderArgs {
  provider: NetworkProvider;
  params: WalletParams;
  contracts: WalletContracts;
  vaultUtxo: Utxo;
  stateUtxo: Utxo;
  terms: OrderTerms;
  /** buy: BCH the user commits (fee comes out of it). sell: tokens moved into the order. */
  amount: bigint;
  tradingSigner: SignatureTemplate;
  locktime: number;
  /** Optional platform fee at placement: bps of the amount, taken out of it. Minty charges at fill instead (FillArgs.platformFee), so a cancelled order costs nothing. */
  platformFee?: { lockingBytecode: Uint8Array; bps: bigint };
  /** Pays the miner fee and the order coin's BCH for a take-profit (required for sells). */
  sponsor?: { utxo: Utxo; signer: SignatureTemplate; address: string };
  satsPerByte?: bigint;
  skipScriptCheck?: boolean;
}

export interface PlacedOrder {
  tx: TransactionBuilder;
  order: Order;
  orderAddress: string;
  /** The order coin (vout in this tx). */
  orderOutput: { vout: number; satoshis: bigint; token?: Utxo['token'] };
  nextVaultOutput: { vout: number; satoshis: bigint; token?: Utxo['token'] };
  nextStateOutput: { vout: number; satoshis: bigint; token: Utxo['token'] };
  sponsorChange?: { vout: number; satoshis: bigint };
  platformFee: bigint;
  minerFee: bigint;
  stateAfter: BudgetState;
  loss: bigint;
}

export function buildPlaceOrder(a: PlaceOrderArgs): PlacedOrder {
  const { vaultUtxo: v, stateUtxo: st, params } = a;
  if (st.token?.category !== params.stateCategory || st.token.nft?.capability !== 'mutable') throw new Error("not this wallet's state NFT");
  if (v.token?.nft) throw new Error('NFT coins can only be withdrawn');
  const tmpl = orderFor(params, a.contracts, a.terms);
  const order = { ...tmpl };
  const oc = orderContract(order, a.provider);
  const rate = a.satsPerByte ?? 1n;
  const backup = encodeOrderBackup(order);
  const prev = decodeState(st.token!.nft!.commitment);
  const now = BigInt(a.locktime);
  const stateTokenFor = (s: BudgetState) => ({ category: params.stateCategory, amount: 0n, nft: { capability: 'mutable' as const, commitment: encodeState(s) } });

  if (a.terms.side === 'buy') {
    if (v.token) throw new Error('a buy order is funded from a BCH-only wallet coin');
    const fee = a.platformFee ? (a.amount * a.platformFee.bps) / (10_000n + a.platformFee.bps) : 0n;
    const platformFee = fee >= DUST_BCH ? fee : 0n;
    const orderSats = a.amount - platformFee;
    if (orderSats < order.minCoinSats + DUST_BCH) throw new Error('order too small');
    const build = (minerFee: bigint) => {
      const out0 = v.satoshis - a.amount - minerFee;
      const loss = v.satoshis - out0;
      const stateAfter = nextState(prev, now, loss, params);
      const tb = new TransactionBuilder({ provider: a.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE })
        .addInput(spendable(v, a.contracts.fund.lockingBytecode), a.contracts.fund.unlock.trade(new Uint8Array(), 0n))
        .addInput(spendable(st, a.contracts.state.lockingBytecode), a.contracts.state.unlock.trade(a.tradingSigner))
        .addOutput({ to: a.contracts.fund.address, amount: out0 })
        .addOutput({ to: a.contracts.state.tokenAddress, amount: st.satoshis, token: stateTokenFor(stateAfter) })
        // Output 2 = tx.inputs.length: the order (not the wallet), so it is never counted as returned change.
        .addOutput({ to: oc.address, amount: orderSats });
      if (platformFee > 0n) tb.addOutput({ to: a.platformFee!.lockingBytecode, amount: platformFee });
      tb.addOutput({ to: backup, amount: 0n }).setLocktime(a.locktime);
      return { tb, out0, loss, stateAfter };
    };
    const minerFee = build(5_000n).tb.getTransactionSize() * rate + 2n;
    const { tb, out0, loss, stateAfter } = build(minerFee);
    if (out0 < DUST_BCH) throw new Error('not enough BCH in this wallet coin for the order and its fee');
    if (loss > params.maxTradeLossSats) throw new Error(`order would move ${loss} sats out, over the per-trade cap of ${params.maxTradeLossSats}`);
    check(a, tb, [{ lockingBytecode: a.contracts.fundLockingBytecode, utxo: v }, { lockingBytecode: lockOf(a.contracts.state.tokenAddress), utxo: st }]);
    return {
      tx: tb, order, orderAddress: oc.address, orderOutput: { vout: 2, satoshis: orderSats },
      nextVaultOutput: { vout: 0, satoshis: out0 }, nextStateOutput: { vout: 1, satoshis: st.satoshis, token: stateTokenFor(stateAfter) },
      platformFee, minerFee, stateAfter, loss,
    };
  }

  // Take-profit: tokens from a token coin; the operator coin pays the miner fee and the order coin's BCH.
  if (!v.token || v.token.category !== a.terms.category) throw new Error('a take-profit is funded from a coin holding that token');
  if (!a.sponsor || a.sponsor.utxo.token) throw new Error('a take-profit needs an operator BCH coin to pay its fees');
  const t = a.amount;
  if (t <= 0n || t > v.token.amount) throw new Error('order amount must be within the coin');
  if (params.maxSellBps < 10_000n && t * 10_000n > v.token.amount * params.maxSellBps) throw new Error(`a take-profit can move at most ${params.maxSellBps / 100n}% of the coin`);
  const left = v.token.amount - t;
  if (left === 0n && params.maxSellBps < 10_000n) throw new Error('cannot move the whole coin with this wallet\'s sell cap');
  const sp = a.sponsor;
  const orderToken = { category: a.terms.category, amount: t };
  const build = (minerFee: bigint) => {
    const stateAfter = nextState(prev, now, 0n, params);
    const tb = new TransactionBuilder({ provider: a.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE })
      .addInput(spendable(v, a.contracts.fund.lockingBytecode), a.contracts.fund.unlock.trade(new Uint8Array(), 0n))
      .addInput(spendable(st, a.contracts.state.lockingBytecode), a.contracts.state.unlock.trade(a.tradingSigner))
      .addInput(spendable(sp.utxo, p2pkhLock(sp.signer)), sp.signer.unlockP2PKH())
      // The wallet coin keeps all its BCH: nothing is lost (loss 0, one trade counted).
      .addOutput({ to: a.contracts.fund.tokenAddress, amount: v.satoshis, ...(left > 0n ? { token: { category: a.terms.category, amount: left } } : {}) })
      .addOutput({ to: a.contracts.state.tokenAddress, amount: st.satoshis, token: stateTokenFor(stateAfter) })
      .addOutput({ to: oc.tokenAddress, amount: ORDER_TOKEN_COIN_SATS, token: orderToken })
      // Output 3 = tx.inputs.length: the operator's change, never the wallet's.
      .addOutput({ to: sp.address, amount: sp.utxo.satoshis - ORDER_TOKEN_COIN_SATS - minerFee })
      .addOutput({ to: backup, amount: 0n })
      .setLocktime(a.locktime);
    return { tb, stateAfter };
  };
  const minerFee = build(5_000n).tb.getTransactionSize() * rate + 2n;
  const { tb, stateAfter } = build(minerFee);
  const spChange = sp.utxo.satoshis - ORDER_TOKEN_COIN_SATS - minerFee;
  if (spChange < DUST_BCH) throw new Error('operator coin too small to sponsor the order');
  if (left === 0n && v.satoshis < DUST_BCH) throw new Error('wallet coin would be left below dust');
  check(a, tb, [
    { lockingBytecode: a.contracts.fundLockingBytecode, utxo: v },
    { lockingBytecode: lockOf(a.contracts.state.tokenAddress), utxo: st },
    { lockingBytecode: lockOf(sp.address), utxo: sp.utxo },
  ]);
  return {
    tx: tb, order, orderAddress: oc.address, orderOutput: { vout: 2, satoshis: ORDER_TOKEN_COIN_SATS, token: orderToken },
    nextVaultOutput: { vout: 0, satoshis: v.satoshis, ...(left > 0n ? { token: { category: a.terms.category, amount: left } } : {}) },
    nextStateOutput: { vout: 1, satoshis: st.satoshis, token: stateTokenFor(stateAfter) },
    sponsorChange: { vout: 3, satoshis: spChange }, platformFee: 0n, minerFee, stateAfter, loss: 0n,
  };
}

function check(a: { skipScriptCheck?: boolean }, tb: TransactionBuilder, sources: Array<{ lockingBytecode: Uint8Array; utxo: Utxo }>) {
  if (a.skipScriptCheck) return;
  const r = scriptCheck(tb.build(), sources);
  if (r !== true) throw new Error(`order tx failed the script check, not sent: ${r.slice(0, 160)}`);
}

// ---- Fill (keyless) ----

export interface FillArgs {
  provider: NetworkProvider;
  order: Order;
  orderUtxo: Utxo;
  /** Pools and amounts: buy = sats into each pool, sell = tokens into each pool (must add up to the coin's tokens). */
  legs: TradeLegIn[];
  /**
   * Platform fee, charged when the order fills (so a cancelled order costs
   * nothing): buy = bps of the BCH routed into the pools (as a spot buy),
   * sell = bps of the BCH proceeds. To this script.
   */
  platformFee?: { lockingBytecode: Uint8Array; bps: bigint };
  satsPerByte?: bigint;
  skipScriptCheck?: boolean;
}

export interface FilledOrder {
  tx: TransactionBuilder;
  /** buy: tokens paid to the wallet. sell: sats paid to the wallet. */
  out: bigint;
  sats: bigint;
  tokens: bigint;
  minerFee: bigint;
  protocolFee: bigint;
  platformFee: bigint;
  /** The wallet's new coin (output k). */
  walletOutput: { vout: number; satoshis: bigint; token?: Utxo['token'] };
}

/**
 * Fills an order through DEX pools in one transaction. Everything the pools
 * return goes to the wallet (price improvement included); only network fees,
 * Guanaco protocol fees and Minty's fee (when given) are taken out.
 */
export function buildFillOrder(a: FillArgs): FilledOrder {
  const o = a.order, u = a.orderUtxo;
  const legsIn = orderLegs(a.legs);
  if (legsIn.length === 0 || legsIn.length > MAX_POOLS) throw new Error(`a fill goes through 1 to ${MAX_POOLS} pools`);
  for (const l of legsIn) {
    const t = l.pool.utxo.token;
    if (!t || t.nft || t.category !== o.category) throw new Error('every pool must hold the ordered token');
    if (l.amount <= 0n) throw new Error('each pool leg needs a positive amount');
  }
  const side = o.side;
  if (side === 'buy' && u.token) throw new Error('a buy order coin holds only BCH');
  if (side === 'sell' && (u.token?.category !== o.category || u.token.nft)) throw new Error('a sell order coin holds the ordered token');
  const quotes = legsIn.map(l => ({ ...l, q: quotePool(l.pool, side, l.amount), model: poolModel(l.pool), lock: poolLock(l.pool) }));
  const sum = (f: (x: typeof quotes[number]) => bigint) => quotes.reduce((t, x) => t + f(x), 0n);
  const totalIn = sum(x => x.amount), totalOut = sum(x => x.q.out), pf = sum(x => x.q.protocolFee);
  if (side === 'sell' && totalIn !== u.token!.amount) throw new Error('a fill sells exactly the order coin\'s tokens');
  const oc = orderContract(o, a.provider);
  const k = quotes.length;
  const rate = a.satsPerByte ?? 1n;
  const platformFee = !a.platformFee ? 0n : side === 'sell' ? ((totalOut - pf) * a.platformFee.bps) / 10_000n : (totalIn * a.platformFee.bps) / 10_000n;
  const fee = platformFee >= DUST_BCH ? platformFee : 0n;

  const build = (minerFee: bigint) => {
    const walletSats = side === 'buy' ? u.satoshis - totalIn - pf - fee - minerFee : u.satoshis + totalOut - pf - fee - minerFee;
    const tb = new TransactionBuilder({ provider: a.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE });
    for (const x of quotes) tb.addInput(spendable(x.pool.utxo, poolLock(x.pool)), poolTradeUnlocker(x.pool));
    tb.addInput(spendable(u, oc.lockingBytecode), oc.unlock.fill());
    for (const x of quotes) tb.addOutput({ to: x.lock, amount: x.q.poolOutSats, token: { category: o.category, amount: x.q.poolOutTokens } });
    if (side === 'buy') tb.addOutput({ to: o.walletLockingBytecode, amount: walletSats, token: { category: o.category, amount: totalOut } });
    else tb.addOutput({ to: o.walletLockingBytecode, amount: walletSats });
    if (fee > 0n) tb.addOutput({ to: a.platformFee!.lockingBytecode, amount: fee });
    const feePools = quotes.filter(x => x.model.protocol);
    for (const x of [...feePools].reverse()) tb.addOutput({ to: x.model.protocol!.lockingBytecode, amount: x.q.protocolFee });
    return { tb, walletSats };
  };
  const minerFee = build(1_000n).tb.getTransactionSize() * rate + 2n;
  const { tb, walletSats } = build(minerFee);
  if (side === 'buy') {
    if (totalOut < o.minOut) throw new Error(`price not reached: ${totalOut} tokens < ${o.minOut}`);
    if (walletSats < o.minCoinSats) throw new Error('order coin too small for this route and its fees');
  } else {
    if (walletSats < o.minOut) throw new Error(`price not reached: ${walletSats} sats < ${o.minOut}`);
  }
  check(a, tb, [...quotes.map(x => ({ lockingBytecode: x.lock, utxo: x.pool.utxo })), { lockingBytecode: lockOf(oc.tokenAddress), utxo: u }]);
  return {
    tx: tb, out: side === 'buy' ? totalOut : walletSats, sats: side === 'buy' ? totalIn : totalOut, tokens: side === 'buy' ? totalOut : totalIn,
    minerFee, protocolFee: pf, platformFee: fee,
    walletOutput: { vout: k, satoshis: walletSats, ...(side === 'buy' ? { token: { category: o.category, amount: totalOut } } : {}) },
  };
}

// ---- Cancel (trading key) / refund (keyless) ----

export function buildCancelOrder(a: { provider: NetworkProvider; order: Order; orderUtxo: Utxo; tradingSigner: SignatureTemplate; satsPerByte?: bigint; skipScriptCheck?: boolean }): TransactionBuilder {
  return closeOrder(a, 'cancel');
}

export function buildRefundOrder(a: { provider: NetworkProvider; order: Order; orderUtxo: Utxo; satsPerByte?: bigint; skipScriptCheck?: boolean }): TransactionBuilder {
  return closeOrder(a, 'refund');
}

function closeOrder(a: { provider: NetworkProvider; order: Order; orderUtxo: Utxo; tradingSigner?: SignatureTemplate; satsPerByte?: bigint; skipScriptCheck?: boolean }, how: 'cancel' | 'refund'): TransactionBuilder {
  const o = a.order, u = a.orderUtxo;
  const oc = orderContract(o, a.provider);
  const to = how === 'cancel' ? o.walletLockingBytecode : o.ownerLockingBytecode;
  const unlock = how === 'cancel' ? oc.unlock.cancel(a.tradingSigner!) : oc.unlock.refund();
  // refund: BIP68 relative lock in blocks = the input's sequence (type flag clear, disable flag clear).
  const mk = (fee: bigint) => new TransactionBuilder({ provider: a.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE })
    .addInput(spendable(u, oc.lockingBytecode), unlock, how === 'refund' ? { sequence: Number(o.refundDelay) } : undefined)
    .addOutput({ to, amount: u.satoshis - fee, ...(u.token ? { token: u.token } : {}) });
  const fee = mk(500n).getTransactionSize() * (a.satsPerByte ?? 1n) + 2n;
  if (fee > o.maxFee) throw new Error('fee over the order\'s cap');
  if (u.satoshis - fee < (u.token ? DUST_TOKEN : DUST_BCH)) throw new Error('order coin too small to move');
  const tb = mk(fee);
  check(a, tb, [{ lockingBytecode: lockOf(oc.tokenAddress), utxo: u }]);
  return tb;
}

// ---- Recovery: open orders of a wallet, from the chain alone ----

type Rpc = { performRequest(m: string, ...a: unknown[]): Promise<unknown> };
const scripthash = (lock: Uint8Array) => binToHex(sha256.hash(lock).reverse());

/**
 * Every still-open order of a wallet: scans the wallet's history for funding
 * txs carrying OP_RETURN "MNTO", rebuilds each order from the wallet's own
 * parameters + that backup, and keeps those whose order coin is unspent.
 * With the wallet's rescue file (or `--find`), this needs nothing from Minty.
 */
export async function findOpenOrders(provider: NetworkProvider, params: WalletParams, contracts: WalletContracts): Promise<Array<{ order: Order; utxo: Utxo }>> {
  const rpc = provider as unknown as Rpc;
  const hist = await rpc.performRequest('blockchain.scripthash.get_history', scripthash(contracts.fundLockingBytecode)) as Array<{ tx_hash: string }>;
  const out: Array<{ order: Order; utxo: Utxo }> = [];
  for (const { tx_hash } of hist) {
    const hex = await rpc.performRequest('blockchain.transaction.get', tx_hash) as string;
    const tx = decodeTransaction(hexToBin(hex));
    if (typeof tx === 'string') continue;
    const backup = tx.outputs.map(o => decodeOrderBackup(o.lockingBytecode)).find(Boolean);
    if (!backup) continue;
    const order = orderFor(params, contracts, backup);
    const lock = lockOf(orderContract(order, provider).tokenAddress);
    const vout = tx.outputs.findIndex(o => binToHex(o.lockingBytecode) === binToHex(lock));
    if (vout < 0) continue;
    const coins = await rpc.performRequest('blockchain.scripthash.listunspent', scripthash(lock), 'include_tokens') as Array<{ tx_hash: string; tx_pos: number; value: number; token_data?: { category: string; amount: string } }>;
    const c = coins.find(x => x.tx_hash === tx_hash && x.tx_pos === vout);
    if (!c) continue; // filled, cancelled or refunded
    out.push({ order, utxo: { txid: c.tx_hash, vout: c.tx_pos, satoshis: BigInt(c.value), ...(c.token_data ? { token: { category: c.token_data.category, amount: BigInt(c.token_data.amount) } } : {}) } });
  }
  return out;
}
