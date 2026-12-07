// Minty Smart Wallet (MintyVault): 0-conf trading with an on-chain budget.
// Two contracts per wallet (contracts/MintyVault.cash, MintyVaultState.cash):
//   fund  = holds the user's coins; trade() needs this wallet's state NFT at input 2
//   state = holds the unique state NFT; enforces Minty's signature + the budget
// Trade layout (v1.2): pools 0..k-1 (Cauldron or Guanaco, each paired by
// index), then the wallet coin at k, the state NFT at k+1, an optional
// BCH-only change coin at k+2 (= tx.inputs.length), then Guanaco protocol-fee
// outputs. One trade can fill across up to MAX_POOLS pools atomically.
import {
  Contract, SignatureTemplate, TransactionBuilder, type Artifact, type NetworkProvider, type SpendableUtxo, type Utxo,
} from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, createVirtualMachineBch2026, decodeTransaction, hexToBin, publicKeyToP2pkhLockingBytecode } from '@bitauth/libauth';
import fundArtifact from '../contracts/MintyVault.json' with { type: 'json' };
import stateArtifact from '../contracts/MintyVaultState.json' with { type: 'json' };
import { allowlistProof, categoryInternalBytes } from './allowlist.js';
import { MAX_POOLS_PER_TRADE, poolLabel, poolLock, poolModel, poolTradeUnlocker, quotePool, spotPrice, type Pool, type TradeSide } from './pools.js';

export const DUST_BCH = 546n;
/** A token output needs a little more than plain BCH dust. */
export const DUST_TOKEN = 800n;
export function minOutputSats(u: Utxo): bigint {
  return u.token ? DUST_TOKEN : DUST_BCH;
}

/**
 * An input for TransactionBuilder: cashscript 0.14 needs every input's locking
 * bytecode. Coins read from a network provider already carry it; coins we hold
 * in memory (the 0-conf overlay, tests) get it from the script the builder is
 * about to spend. A coin that carries one keeps it, so the SDK still refuses a
 * coin of the wrong contract.
 */
export function spendable(u: Utxo, lock: Uint8Array | string): SpendableUtxo {
  return { ...u, lockingBytecode: u.lockingBytecode ?? (typeof lock === 'string' ? lock : binToHex(lock)) };
}
/** P2PKH locking bytecode of a signer's key (operator, sponsor coins). */
export function p2pkhLock(s: SignatureTemplate): Uint8Array {
  return publicKeyToP2pkhLockingBytecode({ publicKey: s.publicKey });
}

/**
 * Miner fee for a transaction whose layout depends on the fee: a trade's BCH
 * change output exists only when the change is big enough, so a draft sized
 * with a guessed fee can be smaller than the final tx (then it would pay under
 * 1 sat/byte and nodes refuse it). Rebuild until the fee covers the tx it is in.
 */
export function settleFee(sizeAt: (fee: bigint) => bigint, rate: bigint, guess: bigint): bigint {
  let fee = sizeAt(guess) * rate + 2n;
  for (let i = 0; i < 4; i++) {
    const need = sizeAt(fee) * rate + 2n;
    if (need <= fee) return fee;
    fee = need;
  }
  return fee;
}

export const STATE_NFT_SATS = 1_000n;
/**
 * BCH kept on a token coin; the rest of the wallet's BCH lives in BCH-only
 * coins. 3,000 sats so a wallet holding only token coins can still
 * pay its own (keyless) withdrawal fee and keep each token output above dust.
 */
export const TOKEN_COIN_SATS = 3_000n;
export const STATE_COMMITMENT_BYTES = 15;

export interface WalletParams {
  withdrawLockingBytecode: Uint8Array;
  /** The vault's state NFT category, display hex (= txid of the genesis outpoint). */
  stateCategory: string;
  tradingKey: Uint8Array;
  allowlistRoot: Uint8Array;
  allowAnyToken: boolean;
  maxTradeLossSats: bigint;
  maxSellBps: bigint;
  maxWithdrawFee: bigint;
  maxLossPerWindowSats: bigint;
  maxTradesPerWindow: bigint;
  windowSeconds: bigint;
}

export function fundArgs(p: WalletParams) {
  if (p.allowlistRoot.length !== 32) throw new Error('allowlistRoot must be 32 bytes');
  if (p.maxSellBps < 0n || p.maxSellBps > 10000n) throw new Error('maxSellBps must be 0..10000');
  return [
    p.withdrawLockingBytecode,
    categoryInternalBytes(p.stateCategory),
    p.tradingKey, // gates merge()
    p.allowlistRoot,
    p.allowAnyToken ? 1n : 0n,
    p.maxTradeLossSats,
    p.maxSellBps,
    p.maxWithdrawFee,
  ];
}

export function stateArgs(p: WalletParams, fundLockingBytecode: Uint8Array) {
  if (p.tradingKey.length !== 33) throw new Error('tradingKey must be a 33-byte compressed pubkey');
  return [fundLockingBytecode, p.tradingKey, p.maxLossPerWindowSats, p.maxTradesPerWindow, p.windowSeconds] as const;
}

export interface WalletContracts {
  fund: Contract;
  state: Contract;
  fundLockingBytecode: Uint8Array;
}

export function walletContracts(p: WalletParams, provider: NetworkProvider): WalletContracts {
  const fund = new Contract(fundArtifact as unknown as Artifact, [...fundArgs(p)], { provider });
  const lb = cashAddressToLockingBytecode(fund.address);
  if (typeof lb === 'string') throw new Error(lb);
  const state = new Contract(stateArtifact as unknown as Artifact, [...stateArgs(p, lb.bytecode)], { provider });
  return { fund, state, fundLockingBytecode: lb.bytecode };
}

// ---- State commitment ----

export interface BudgetState { start: bigint; spent: bigint; count: bigint }

function le(n: bigint, bytes: number): string {
  let hex = '';
  let x = n;
  for (let i = 0; i < bytes; i++) { hex += (x & 0xffn).toString(16).padStart(2, '0'); x >>= 8n; }
  if (x !== 0n || n < 0n) throw new Error(`value ${n} does not fit in ${bytes} bytes`);
  return hex;
}
function fromLe(hex: string): bigint {
  let n = 0n;
  for (let i = hex.length - 2; i >= 0; i -= 2) n = (n << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  return n;
}

/** Commitment: windowStart (5 bytes LE) | spent (8) | count (2). 5 bytes: no 2038 overflow. */
export function encodeState(s: BudgetState): string {
  return le(s.start, 5) + le(s.spent, 8) + le(s.count, 2);
}
export function decodeState(hex: string): BudgetState {
  if (hex.length !== STATE_COMMITMENT_BYTES * 2) throw new Error('bad state commitment');
  return { start: fromLe(hex.slice(0, 10)), spent: fromLe(hex.slice(10, 26)), count: fromLe(hex.slice(26)) };
}
export const INITIAL_STATE = encodeState({ start: 0n, spent: 0n, count: 0n });

/** Guards every builder: a fee-math bug fails before broadcast instead of burning funds. */
export const MAX_FEE_SATS_PER_BYTE = 5;

// ---- On-chain parameter backup ----
// The genesis tx carries OP_RETURN "MNTY" <params>, so a wallet can be found
// and rebuilt from the chain alone (operator address + the user's withdrawal
// address), even if both Minty and the user's rescue file are gone. The state
// category is the genesis tx's first input txid, so it isn't stored.

const BACKUP_TAG = '4d4e5459'; // "MNTY"
const BACKUP_VERSION = 0x13;

export function encodeParamsBackup(p: WalletBase): Uint8Array {
  const w = p.withdrawLockingBytecode;
  if (w.length > 75) throw new Error('withdraw script too long for the backup');
  const payload =
    BACKUP_VERSION.toString(16).padStart(2, '0') +
    w.length.toString(16).padStart(2, '0') + binToHex(w) +
    binToHex(p.tradingKey) + binToHex(p.allowlistRoot) +
    (p.allowAnyToken ? '01' : '00') +
    le(p.maxTradeLossSats, 8) + le(p.maxSellBps, 2) + le(p.maxWithdrawFee, 4) +
    le(p.maxLossPerWindowSats, 8) + le(p.maxTradesPerWindow, 2) + le(p.windowSeconds, 4);
  const len = payload.length / 2;
  if (len > 215) throw new Error('backup too large for OP_RETURN');
  return hexToBin('6a04' + BACKUP_TAG + (len < 76 ? '' : '4c') + len.toString(16).padStart(2, '0') + payload);
}

/** Parses a genesis OP_RETURN backup; null if it isn't one. */
export function decodeParamsBackup(lockingBytecode: Uint8Array): WalletBase | null {
  const h = binToHex(lockingBytecode);
  if (!h.startsWith('6a04' + BACKUP_TAG)) return null;
  let i = 12;
  let len = parseInt(h.slice(i, i + 2), 16); i += 2;
  if (len === 0x4c) { len = parseInt(h.slice(i, i + 2), 16); i += 2; }
  const d = h.slice(i, i + len * 2);
  if (d.length !== len * 2 || parseInt(d.slice(0, 2), 16) !== BACKUP_VERSION) return null;
  let j = 2;
  const take = (n: number) => { const x = d.slice(j, j + n * 2); j += n * 2; return x; };
  const wl = parseInt(take(1), 16);
  const base: WalletBase = {
    withdrawLockingBytecode: hexToBin(take(wl)),
    tradingKey: hexToBin(take(33)),
    allowlistRoot: hexToBin(take(32)),
    allowAnyToken: take(1) === '01',
    maxTradeLossSats: fromLe(take(8)),
    maxSellBps: fromLe(take(2)),
    maxWithdrawFee: fromLe(take(4)),
    maxLossPerWindowSats: fromLe(take(8)),
    maxTradesPerWindow: fromLe(take(2)),
    windowSeconds: fromLe(take(4)),
  };
  return j === d.length ? base : null;
}

/** Mirrors the state contract. Throws with the contract's reason if the trade would be refused. */
export function nextState(prev: BudgetState, now: bigint, loss: bigint, p: WalletParams): BudgetState {
  let { start, spent, count } = prev;
  if (now >= start + p.windowSeconds) { start = now; spent = 0n; count = 0n; }
  spent += loss > 0n ? loss : 0n;
  count += 1n;
  if (spent > p.maxLossPerWindowSats) throw new Error(`trading budget for this window is used up (${spent} > ${p.maxLossPerWindowSats} sats)`);
  if (count > p.maxTradesPerWindow) throw new Error('trade count for this window is used up');
  return { start, spent, count };
}

/** Budget left in the current window as of `now`. */
export function budgetLeft(s: BudgetState, now: bigint, p: WalletParams) {
  const fresh = now >= s.start + p.windowSeconds;
  return {
    sats: p.maxLossPerWindowSats - (fresh ? 0n : s.spent),
    trades: p.maxTradesPerWindow - (fresh ? 0n : s.count),
    resetsAt: fresh ? null : s.start + p.windowSeconds,
  };
}

// ---- Genesis ----

export type WalletBase = Omit<WalletParams, 'stateCategory'>;

/**
 * Creates a vault: mints its single mutable state NFT (no minting capability,
 * so no second one can ever exist) straight into the state contract.
 * `operatorUtxo` must be at vout 0 (CashTokens genesis rule); the category is
 * its txid. Output 0 is the operator's change, so it can seed the next genesis.
 */
export function buildGenesis(args: {
  provider: NetworkProvider;
  base: WalletBase;
  operatorUtxo: Utxo;
  operatorSigner: SignatureTemplate;
  operatorAddress: string;
  fee?: bigint;
}): { tx: TransactionBuilder; params: WalletParams; contracts: WalletContracts } {
  const { operatorUtxo: u } = args;
  if (u.vout !== 0) throw new Error('genesis needs an operator coin at output index 0');
  if (u.token) throw new Error('genesis coin must be plain BCH');
  const params: WalletParams = { ...args.base, stateCategory: u.txid };
  const contracts = walletContracts(params, args.provider);
  const fee = args.fee ?? 1_000n;
  const change = u.satoshis - STATE_NFT_SATS - fee;
  if (change < 546n) throw new Error('operator coin too small for a vault genesis');
  const tx = new TransactionBuilder({ provider: args.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE })
    .addInput(spendable(u, p2pkhLock(args.operatorSigner)), args.operatorSigner.unlockP2PKH())
    .addOutput({ to: args.operatorAddress, amount: change })
    .addOutput({
      to: contracts.state.tokenAddress,
      amount: STATE_NFT_SATS,
      token: { category: u.txid, amount: 0n, nft: { capability: 'mutable', commitment: INITIAL_STATE } },
    })
    // On-chain parameter backup (see encodeParamsBackup).
    .addOutput({ to: encodeParamsBackup(args.base), amount: 0n });
  return { tx, params, contracts };
}

// ---- Trade ----

export interface TradeLegIn {
  pool: Pool;
  /** buy: sats into this pool. sell: tokens into this pool. */
  amount: bigint;
}

/** Most pools one trade fills across (see MAX_POOLS_PER_TRADE in pools.ts). */
export const MAX_POOLS = MAX_POOLS_PER_TRADE;

export interface TradeArgs {
  provider: NetworkProvider;
  params: WalletParams;
  contracts: WalletContracts;
  vaultUtxo: Utxo;
  stateUtxo: Utxo;
  /** One pool (with `amount`), or `legs` for a multi-pool trade. */
  pool?: Pool;
  amount?: bigint;
  legs?: TradeLegIn[];
  side: TradeSide;
  /** buy: min tokens. sell: min sats into the vault after the miner fee. */
  minOut: bigint;
  tradingSigner: SignatureTemplate;
  allowlist: string[];
  /** Unix time for the tx locktime. The node only accepts it once it is strictly below the chain's median time past (use MTP - 1). */
  locktime: number;
  satsPerByte?: bigint;
  /** Tests only: hand out a tx even if the VM rejects it. */
  skipScriptCheck?: boolean;
  /**
   * Platform (Minty) fee: `bps` of the BCH side of the trade (buys: BCH into
   * the pools; sells: BCH the pools pay out), paid to `lockingBytecode` as one
   * more output of the same atomic tx. Waived when it would be below dust.
   */
  platformFee?: { lockingBytecode: Uint8Array; bps: bigint };
}

export interface TradeLegOut {
  pool: Pool;
  venue: string;
  /** buy: sats in, tokens out. sell: tokens in, sats out (before protocol fee). */
  amount: bigint;
  out: bigint;
  protocolFee: bigint;
  /** The pool's new coin, for chaining. */
  next: { vout: number; satoshis: bigint; token: NonNullable<Utxo['token']> };
}

export interface WalletTrade {
  tx: TransactionBuilder;
  side: TradeSide;
  category: string;
  /** Which pools the trade went through, e.g. "Cauldron" or "Cauldron + Guanaco 0.05%". */
  venue: string;
  legs: TradeLegOut[];
  tokens: bigint;
  /** buy: sats into the pools. sell: sats the pools paid out. */
  sats: bigint;
  /** Guanaco protocol fee outputs (0 for Cauldron). Already inside vaultSatsDelta. */
  protocolFee: bigint;
  /** Minty's platform fee output (0 if none or waived). Already inside vaultSatsDelta. */
  platformFee: bigint;
  minerFee: bigint;
  /** Net BCH change of the wallet (all wallet outputs minus the wallet input; negative for a buy). */
  vaultSatsDelta: bigint;
  priceBefore: number;
  priceAfter: number;
  stateAfter: BudgetState;
  /** Where things sit in this tx. */
  layout: { wallet: number; state: number; change: number };
  /** The new wallet coin / state coin, for chaining the next trade at 0-conf. */
  nextVaultOutput: { vout: number; satoshis: bigint; token?: Utxo['token'] };
  nextStateOutput: { vout: number; satoshis: bigint; token: Utxo['token'] };
  /** The BCH-only change coin, if the trade made one. */
  changeOutput?: { vout: number; satoshis: bigint };
}

// ---- Script check before broadcast ----

let vmInstance: ReturnType<typeof createVirtualMachineBch2026> | undefined;
type Source = { lockingBytecode: Uint8Array; utxo: Utxo };

/** Runs every input script of `hex` in the BCH 2026 VM. true, or the VM's error. */
export function scriptCheck(hex: string, sources: Source[]): true | string {
  const tx = decodeTransaction(hexToBin(hex));
  if (typeof tx === 'string') return tx;
  vmInstance ??= createVirtualMachineBch2026();
  const r = vmInstance.verify({
    transaction: tx,
    sourceOutputs: sources.map(({ lockingBytecode, utxo: u }) => ({
      lockingBytecode, valueSatoshis: u.satoshis,
      ...(u.token ? { token: {
        category: hexToBin(u.token.category), amount: u.token.amount,
        ...(u.token.nft ? { nft: { capability: u.token.nft.capability, commitment: hexToBin(u.token.nft.commitment) } } : {}),
      } } : {}),
    })),
  });
  return r === true ? true : String(r);
}

/**
 * Pool order for a trade: Guanaco's fee output for the pool at input i must be
 * output N-1-i (or N-1 for the oldest scripts, which therefore go first and
 * only one per trade), so fee-taking pools go first and their fee outputs fill
 * the tail exactly; pools without a fee go after them.
 */
export function orderLegs(legs: TradeLegIn[]): TradeLegIn[] {
  const rank = (l: TradeLegIn) => { const p = poolModel(l.pool).protocol; return !p ? 2 : p.index === 'last' ? 0 : 1; };
  const sorted = [...legs].sort((a, b) => rank(a) - rank(b));
  if (sorted.filter(l => rank(l) === 0).length > 1) throw new Error('at most one pool of the oldest Guanaco version per trade');
  return sorted;
}

export function buildTrade(a: TradeArgs): WalletTrade {
  const { vaultUtxo: v, stateUtxo: st, params } = a;
  const legsIn = orderLegs(a.legs ?? (a.pool && a.amount !== undefined ? [{ pool: a.pool, amount: a.amount }] : []));
  if (legsIn.length === 0 || legsIn.length > MAX_POOLS) throw new Error(`a trade goes through 1 to ${MAX_POOLS} pools`);
  const category = legsIn[0].pool.utxo.token?.category;
  for (const l of legsIn) {
    const t = l.pool.utxo.token;
    if (!t || t.nft || t.category !== category) throw new Error('every pool must hold the same fungible token');
    if (l.amount <= 0n) throw new Error('each pool leg needs a positive amount');
  }
  if (new Set(legsIn.map(l => `${l.pool.utxo.txid}:${l.pool.utxo.vout}`)).size !== legsIn.length) throw new Error('the same pool coin twice');
  if (!category) throw new Error('pool UTXO holds no fungible token');
  if (st.token?.category !== params.stateCategory || st.token.nft?.capability !== 'mutable') throw new Error('not this vault\'s state NFT');
  if (v.token && v.token.category !== category) throw new Error('this vault coin holds a different token');
  if (v.token?.nft) throw new Error('NFT coins can only be withdrawn');
  const rate = a.satsPerByte ?? 1n;
  const k = legsIn.length;
  const W = k, S = k + 1, C = k + 2; // wallet, state, change indices

  const quotes = legsIn.map(l => ({ ...l, q: quotePool(l.pool, a.side, l.amount), model: poolModel(l.pool), lock: poolLock(l.pool) }));
  const sumQ = (f: (x: typeof quotes[number]) => bigint) => quotes.reduce((t, x) => t + f(x), 0n);
  const totalIn = sumQ(x => x.amount);
  const totalOut = sumQ(x => x.q.out);
  const pf = sumQ(x => x.q.protocolFee);

  if (a.side === 'sell') {
    if (!v.token) throw new Error('this vault coin holds no tokens to sell');
    if (totalIn > v.token.amount) throw new Error('selling more tokens than the coin holds');
    const maxSell = (v.token.amount * params.maxSellBps) / 10000n;
    if (totalIn > maxSell && params.maxSellBps < 10000n) {
      throw new Error(`can sell at most ${maxSell} of ${v.token.amount} tokens in one trade (vault cap ${params.maxSellBps / 100n}%)`);
    }
  }
  const tokens = a.side === 'buy' ? totalOut : totalIn;
  const sats = a.side === 'buy' ? totalIn : totalOut;
  const fee = a.platformFee ? (sats * a.platformFee.bps) / 10_000n : 0n;
  const platformFee = fee >= DUST_BCH ? fee : 0n; // waived below dust (an output can't carry less)

  const vaultTokensAfter = a.side === 'buy' ? (v.token?.amount ?? 0n) + tokens : v.token!.amount - tokens;
  const proof = a.side === 'buy' && !v.token && !params.allowAnyToken ? allowlistProof(a.allowlist, category) : { proof: new Uint8Array(), leafIndex: 0n };
  const prevState = decodeState(st.token!.nft!.commitment);
  const now = BigInt(a.locktime);

  // How the wallet's BCH comes back: a token coin keeps TOKEN_COIN_SATS and the
  // rest returns as a BCH-only change coin, so the wallet always has BCH free
  // for any token.
  const split = (minerFee: bigint): { out0: bigint; change: bigint } => {
    const total = a.side === 'buy' ? v.satoshis - sats - pf - platformFee - minerFee : v.satoshis + sats - pf - platformFee - minerFee;
    if (vaultTokensAfter === 0n) return { out0: total, change: 0n };
    const asChange = (out0: bigint) => (total - out0 >= TOKEN_COIN_SATS ? { out0, change: total - out0 } : { out0: total, change: 0n });
    if (a.side === 'buy') return v.token ? { out0: total, change: 0n } : asChange(TOKEN_COIN_SATS);
    return asChange(v.satoshis);
  };

  const build = (minerFee: bigint) => {
    const { out0, change } = split(minerFee);
    const loss = v.satoshis - out0 - change;
    const stateAfter = nextState(prevState, now, loss, params);
    const vaultToken = vaultTokensAfter > 0n ? { category, amount: vaultTokensAfter } : undefined;
    const stateToken = { category: params.stateCategory, amount: 0n, nft: { capability: 'mutable' as const, commitment: encodeState(stateAfter) } };
    const tb = new TransactionBuilder({ provider: a.provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE });
    for (const x of quotes) tb.addInput(spendable(x.pool.utxo, poolLock(x.pool)), poolTradeUnlocker(x.pool));
    tb.addInput(spendable(v, a.contracts.fund.lockingBytecode), a.contracts.fund.unlock.trade(proof.proof, proof.leafIndex))
      .addInput(spendable(st, a.contracts.state.lockingBytecode), a.contracts.state.unlock.trade(a.tradingSigner));
    for (const x of quotes) tb.addOutput({ to: x.lock, amount: x.q.poolOutSats, token: { category, amount: x.q.poolOutTokens } });
    tb.addOutput({ to: a.contracts.fund.tokenAddress, amount: out0, ...(vaultToken ? { token: vaultToken } : {}) })
      .addOutput({ to: a.contracts.state.tokenAddress, amount: st.satoshis, token: stateToken });
    if (change > 0n) tb.addOutput({ to: a.contracts.fund.address, amount: change });
    // Platform fee: after the change slot (never counted as returned value),
    // before the Guanaco fee outputs (they count from the end, so they still line up).
    if (platformFee > 0n) tb.addOutput({ to: a.platformFee!.lockingBytecode, amount: platformFee });
    // Fee outputs: the pool at input i wants its fee at N-1-i, so they go in
    // reverse pool order (fee-taking pools are the first g inputs).
    const feePools = quotes.map((x, i) => ({ x, i })).filter(({ x }) => x.model.protocol);
    for (const { x } of [...feePools].reverse()) tb.addOutput({ to: x.model.protocol!.lockingBytecode, amount: x.q.protocolFee });
    tb.setLocktime(a.locktime);
    return { tb, out0, change, loss, stateAfter, vaultToken, stateToken };
  };

  const minerFee = settleFee(f => build(f).tb.getTransactionSize(), rate, 5_000n);
  const { tb, out0, change, loss, stateAfter, vaultToken, stateToken } = build(minerFee);

  if (loss > params.maxTradeLossSats) throw new Error(`trade would move ${loss} sats out of the vault, over the per-trade cap of ${params.maxTradeLossSats}`);
  if (out0 < (vaultTokensAfter > 0n ? DUST_TOKEN : 546n)) throw new Error('vault coin would be left below dust');
  const out = a.side === 'buy' ? tokens : sats - pf - platformFee - minerFee;
  if (out < a.minOut) throw new Error(`price moved: would get ${out} ${a.side === 'buy' ? 'tokens' : 'sats'}, minimum was ${a.minOut}`);

  if (!a.skipScriptCheck) {
    const stateLock = cashAddressToLockingBytecode(a.contracts.state.tokenAddress) as { bytecode: Uint8Array };
    const r = scriptCheck(tb.build(), [
      ...quotes.map(x => ({ lockingBytecode: x.lock, utxo: x.pool.utxo })),
      { lockingBytecode: a.contracts.fundLockingBytecode, utxo: v },
      { lockingBytecode: stateLock.bytecode, utxo: st },
    ]);
    if (r !== true) throw new Error(`trade failed the script check, not sent: ${r.slice(0, 160)}`);
  }

  const before = quotes.map(x => spotPrice(x.pool.utxo.satoshis, x.pool.utxo.token!.amount));
  const after = quotes.map(x => spotPrice(x.q.poolOutSats, x.q.poolOutTokens));
  const legs: TradeLegOut[] = quotes.map((x, i) => ({
    pool: x.pool, venue: poolLabel(x.pool), amount: x.amount, out: x.q.out, protocolFee: x.q.protocolFee,
    next: { vout: i, satoshis: x.q.poolOutSats, token: { category, amount: x.q.poolOutTokens } },
  }));
  return {
    tx: tb, side: a.side, category, venue: [...new Set(legs.map(l => l.venue))].join(' + '), legs,
    tokens, sats, protocolFee: pf, platformFee, minerFee,
    vaultSatsDelta: out0 + change - v.satoshis,
    priceBefore: a.side === 'buy' ? Math.min(...before) : Math.max(...before),
    priceAfter: a.side === 'buy' ? Math.max(...after) : Math.min(...after),
    stateAfter,
    layout: { wallet: W, state: S, change: C },
    nextVaultOutput: { vout: W, satoshis: out0, ...(vaultToken ? { token: vaultToken } : {}) },
    nextStateOutput: { vout: S, satoshis: st.satoshis, token: stateToken },
    ...(change > 0n ? { changeOutput: { vout: C, satoshis: change } } : {}),
  };
}

/** Merge (trading key): two BCH-only coins of this wallet into one, back into the wallet. */
export function buildMerge(args: { provider: NetworkProvider; params: WalletParams; contracts: WalletContracts; a: Utxo; b: Utxo; tradingSigner: SignatureTemplate; satsPerByte?: bigint }): TransactionBuilder {
  const { provider, params, contracts, a, b } = args;
  if (a.token || b.token) throw new Error('only BCH-only coins merge');
  const mk = (fee: bigint) => new TransactionBuilder({ provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE })
    .addInput(spendable(a, contracts.fund.lockingBytecode), contracts.fund.unlock.merge(args.tradingSigner))
    .addInput(spendable(b, contracts.fund.lockingBytecode), contracts.fund.unlock.merge(args.tradingSigner))
    .addOutput({ to: contracts.fund.address, amount: a.satoshis + b.satoshis - fee });
  const fee = mk(2_000n).getTransactionSize() * (args.satsPerByte ?? 1n) + 2n;
  if (fee > params.maxWithdrawFee) throw new Error('merge fee over the cap');
  return mk(fee);
}

// ---- Withdraw (keyless) ----

export function buildWithdraw(args: { provider: NetworkProvider; params: WalletParams; contracts: WalletContracts; utxos: Utxo[]; satsPerByte?: bigint }): TransactionBuilder {
  const { provider, params, contracts, utxos } = args;
  if (utxos.length === 0) throw new Error('nothing to withdraw');
  const rate = args.satsPerByte ?? 1n;
  const mk = (fees: bigint[]) => {
    const tb = new TransactionBuilder({ provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE });
    for (const u of utxos) tb.addInput(spendable(u, contracts.fund.lockingBytecode), contracts.fund.unlock.withdraw());
    utxos.forEach((u, i) => tb.addOutput({ to: params.withdrawLockingBytecode, amount: u.satoshis - fees[i], ...(u.token ? { token: u.token } : {}) }));
    return tb;
  };
  // The covenant only bounds each coin's fee (<= maxWithdrawFee), not how the
  // total is split. So charge the fee to the coins that can afford it (BCH-only
  // coins first) and leave small token coins whole, above dust.
  const size = mk(utxos.map(() => 0n)).getTransactionSize();
  let left = size * rate + 2n;
  const cap = utxos.map(u => { const room = u.satoshis - minOutputSats(u); const c = room < params.maxWithdrawFee ? room : params.maxWithdrawFee; return c > 0n ? c : 0n; });
  const fees = utxos.map(() => 0n);
  for (const i of utxos.map((_, i) => i).sort((a, b) => Number(cap[b] - cap[a]))) {
    if (left <= 0n) break;
    const take = cap[i] < left ? cap[i] : left;
    fees[i] = take;
    left -= take;
  }
  if (left > 0n) throw new Error(`these coins can't cover the ${size * rate} sat withdrawal fee within the per-coin cap; withdraw fewer coins at once or deposit a little BCH`);
  return mk(fees);
}

// ---- Withdraw an amount (trading key) ----

export type WithdrawWhat = { sats: bigint } | { category: string; tokens: bigint };

export interface WithdrawPlan {
  tx: TransactionBuilder;
  /** What reaches the user's address (BCH, and tokens if a token withdrawal). */
  sentSats: bigint;
  sentTokens: bigint;
  fee: bigint;
  /** The coin left in the wallet by the partial coin (output index), if any. */
  rest?: { vout: number; satoshis: bigint; token?: Utxo['token'] };
}

/**
 * Withdraws an exact amount: whole coins first (keyless withdraw(), each to
 * the user with no fee taken), then at most one coin split with
 * withdrawSome() (part to the user, rest back to the wallet; that coin pays
 * the network fee). BCH withdrawals use BCH-only coins; token withdrawals use
 * coins of that token and send their BCH along (a token output needs some).
 */
export function buildWithdrawAmount(args: {
  provider: NetworkProvider; params: WalletParams; contracts: WalletContracts; utxos: Utxo[];
  what: WithdrawWhat; tradingSigner: SignatureTemplate; satsPerByte?: bigint;
}): WithdrawPlan {
  const { provider, params, contracts, what } = args;
  const rate = args.satsPerByte ?? 1n;
  const isTok = 'category' in what;
  const want = isTok ? what.tokens : what.sats;
  if (want <= 0n) throw new Error('withdraw amount must be positive');
  const coins = args.utxos
    .filter(u => (isTok ? u.token?.category === what.category && !u.token.nft : !u.token))
    .sort((a, b) => Number((isTok ? b.token!.amount - a.token!.amount : b.satoshis - a.satoshis)));
  const have = coins.reduce((t, u) => t + (isTok ? u.token!.amount : u.satoshis), 0n);
  if (want > have) throw new Error(`the wallet holds only ${have} ${isTok ? 'of this token' : 'sats of free BCH'}`);
  const valueOf = (u: Utxo) => (isTok ? u.token!.amount : u.satoshis);

  // Whole coins while they fit entirely, smallest-first among the rest is not needed: largest first keeps the tx small.
  const whole: Utxo[] = [];
  let got = 0n;
  let partial: Utxo | undefined;
  for (const u of coins) {
    if (got === want) break;
    if (got + valueOf(u) <= want) { whole.push(u); got += valueOf(u); continue; }
    partial = u; break;
  }
  if (whole.length + (partial ? 1 : 0) > 20) throw new Error('too many coins for one withdrawal; withdraw a smaller amount first');
  const need = want - got; // taken from the partial coin

  const cap = params.maxWithdrawFee;
  if (partial) {
    // Room this coin has after the split (checked again with the real fee below).
    const room = isTok ? partial.satoshis - DUST_TOKEN - DUST_TOKEN : partial.satoshis - need - DUST_BCH;
    if (!isTok && need < DUST_BCH) throw new Error(`the smallest withdrawal is ${DUST_BCH} sats`);
    if (room < 600n) {
      throw new Error(isTok
        ? 'that coin has too little BCH to split; withdraw all of this token instead'
        : 'that would leave less than dust behind; withdraw a bit less, or everything');
    }
  }

  // Each coin may pay at most `cap` of the fee (the covenant's per-coin rule).
  // The split coin pays first (the user then gets exactly the amount); whole
  // coins cover any rest.
  const split = (fee: bigint) => {
    let left = fee;
    let fromPartial = 0n;
    if (partial) {
      const room = (isTok ? partial.satoshis - DUST_TOKEN - DUST_TOKEN : partial.satoshis - need - DUST_BCH);
      fromPartial = [left, cap, room].reduce((m, x) => (x < m ? x : m));
      left -= fromPartial;
    }
    const fromWhole = whole.map(u => {
      const room = u.satoshis - minOutputSats(u);
      const take = [left, cap, room > 0n ? room : 0n].reduce((m, x) => (x < m ? x : m));
      left -= take;
      return take;
    });
    if (left > 0n) throw new Error('these coins cannot cover the network fee within the per-coin cap; withdraw everything instead');
    return { fromPartial, fromWhole };
  };

  const mk = (fee: bigint) => {
    const { fromPartial, fromWhole } = split(fee);
    const tb = new TransactionBuilder({ provider, maximumFeeSatsPerByte: MAX_FEE_SATS_PER_BYTE });
    for (const u of whole) tb.addInput(spendable(u, contracts.fund.lockingBytecode), contracts.fund.unlock.withdraw());
    if (partial) tb.addInput(spendable(partial, contracts.fund.lockingBytecode), contracts.fund.unlock.withdrawSome(args.tradingSigner));
    let sentSats = 0n;
    whole.forEach((u, i) => {
      tb.addOutput({ to: params.withdrawLockingBytecode, amount: u.satoshis - fromWhole[i], ...(u.token ? { token: u.token } : {}) });
      sentSats += u.satoshis - fromWhole[i];
    });
    let rest: WithdrawPlan['rest'];
    if (partial) {
      const vout = whole.length;
      if (isTok) {
        const keep = partial.satoshis - DUST_TOKEN - fromPartial;
        rest = { vout: vout + 1, satoshis: keep, token: { category: what.category, amount: partial.token!.amount - need } };
        tb.addOutput({ to: params.withdrawLockingBytecode, amount: DUST_TOKEN, token: { category: what.category, amount: need } });
        tb.addOutput({ to: contracts.fund.tokenAddress, amount: keep, token: rest.token });
        sentSats += DUST_TOKEN;
      } else {
        const keep = partial.satoshis - need - fromPartial;
        rest = { vout: vout + 1, satoshis: keep };
        tb.addOutput({ to: params.withdrawLockingBytecode, amount: need });
        tb.addOutput({ to: contracts.fund.address, amount: keep });
        sentSats += need;
      }
    }
    return { tb, rest, sentSats };
  };
  const size = mk(0n).tb.getTransactionSize() + 4n; // signatures vary by a byte or two
  const fee = size * rate + 2n;
  const { tb, rest, sentSats } = mk(fee);
  return { tx: tb, sentSats, sentTokens: isTok ? want : 0n, fee, ...(rest ? { rest } : {}) };
}

// ---- JSON (vault.json / DB) ----

export function paramsToJson(p: WalletParams) {
  return {
    contract: 'MintyVault v1.4' as const,
    withdrawLockingBytecode: binToHex(p.withdrawLockingBytecode),
    stateCategory: p.stateCategory,
    tradingKey: binToHex(p.tradingKey),
    allowlistRoot: binToHex(p.allowlistRoot),
    allowAnyToken: p.allowAnyToken,
    maxTradeLossSats: p.maxTradeLossSats.toString(),
    maxSellBps: p.maxSellBps.toString(),
    maxWithdrawFee: p.maxWithdrawFee.toString(),
    maxLossPerWindowSats: p.maxLossPerWindowSats.toString(),
    maxTradesPerWindow: p.maxTradesPerWindow.toString(),
    windowSeconds: p.windowSeconds.toString(),
  };
}
export type WalletJson = ReturnType<typeof paramsToJson>;

export function paramsFromJson(j: WalletJson): WalletParams {
  if (j.contract !== 'MintyVault v1.4') throw new Error('not a Minty Smart Wallet record (MintyVault v1.4)');
  return {
    withdrawLockingBytecode: hexToBin(j.withdrawLockingBytecode),
    stateCategory: j.stateCategory,
    tradingKey: hexToBin(j.tradingKey),
    allowlistRoot: hexToBin(j.allowlistRoot),
    allowAnyToken: j.allowAnyToken,
    maxTradeLossSats: BigInt(j.maxTradeLossSats),
    maxSellBps: BigInt(j.maxSellBps),
    maxWithdrawFee: BigInt(j.maxWithdrawFee),
    maxLossPerWindowSats: BigInt(j.maxLossPerWindowSats),
    maxTradesPerWindow: BigInt(j.maxTradesPerWindow),
    windowSeconds: BigInt(j.windowSeconds),
  };
}
