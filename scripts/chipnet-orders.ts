// Chipnet end-to-end test of on-chain limit orders (MintyOrder), with test coins:
//   1. a fresh test wallet (genesis by the "user" key, trading key = "trading")
//   2. fund it, place a limit BUY priced just above market (fillable now), fill it
//      through our Cauldron TEST pool: the wallet must receive >= minOut tokens
//   3. place a TAKE-PROFIT far above market: a fill must be refused (price not
//      reached); cancel it with the trading key: the tokens return to the wallet
//   4. place another buy order and REFUND it with no key: BCH to the owner's address
//   5. keyless withdraw of everything back to the user key
// Every tx is VM-checked by the builders before it is sent.
//
//   npx tsx scripts/chipnet-orders.ts
import { existsSync, readFileSync } from 'node:fs';
import { ElectrumNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, hash160, hexToBin, sha256 } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { buildGenesis, buildWithdraw, encodeState, INITIAL_STATE, p2pkhLock, spendable, type WalletBase } from '../src/wallet.js';
import { buildCancelOrder, buildFillOrder, buildPlaceOrder, buildRefundOrder, orderContract, type Order } from '../src/order.js';
import { poolLockingBytecode, quotePool, spotPrice, type Pool } from '../src/pools.js';

const keys = JSON.parse(readFileSync('.chipnet/keys.json', 'utf-8'));
const state = existsSync('.chipnet/state.json') ? JSON.parse(readFileSync('.chipnet/state.json', 'utf-8')) : {};
const TEST: string = state.category;
if (!TEST) throw new Error('no test token in .chipnet/state.json');
const provider = new ElectrumNetworkProvider('chipnet');
const rpc = provider as unknown as { performRequest(m: string, ...a: unknown[]): Promise<unknown> };
const user = new SignatureTemplate(keys.user.wif);
const trading = new SignatureTemplate(keys.trading.wif);
const EXPLORER = 'https://chipnet.chaingraph.cash/tx/';
const lockOf = (a: string) => (cashAddressToLockingBytecode(a) as { bytecode: Uint8Array }).bytecode;
const sh = (lock: Uint8Array) => binToHex(sha256.hash(lock).reverse());
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function coinsAt(lock: Uint8Array): Promise<Utxo[]> {
  const list = await rpc.performRequest('blockchain.scripthash.listunspent', sh(lock), 'include_tokens') as Array<{ tx_hash: string; tx_pos: number; value: number; token_data?: { category: string; amount: string; nft?: { capability: 'none' | 'mutable' | 'minting'; commitment: string } } }>;
  return list.map(u => ({ txid: u.tx_hash, vout: u.tx_pos, satoshis: BigInt(u.value), ...(u.token_data ? { token: { category: u.token_data.category, amount: BigInt(u.token_data.amount), ...(u.token_data.nft ? { nft: u.token_data.nft } : {}) } } : {}) }));
}
async function waitFor<T>(what: string, f: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 30; i++) { const x = await f(); if (x) return x; await sleep(2_000); }
  throw new Error(`timed out waiting for ${what}`);
}
async function waitForLong<T>(what: string, f: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 120; i++) { const x = await f(); if (x) return x; await sleep(5_000); }
  throw new Error(`timed out waiting for ${what}`);
}
async function mtp(): Promise<number> {
  const tip = await provider.getBlockHeight();
  const hs = await Promise.all(Array.from({ length: 11 }, (_, i) => rpc.performRequest('blockchain.block.header', tip - 10 + i) as Promise<string>));
  return hs.map(h => Buffer.from(h.slice(136, 144), 'hex').readUInt32LE(0)).sort((a, b) => a - b)[5];
}
async function send(label: string, tb: TransactionBuilder): Promise<string> {
  const txid = await provider.sendRawTransaction(tb.build());
  console.log(`  ${label}: ${EXPLORER}${txid}`);
  return txid;
}
const ok = (cond: boolean, msg: string) => { if (!cond) throw new Error(`CHECK FAILED: ${msg}`); console.log(`  PASS ${msg}`); };

const ownerPkh = hash160(hexToBin(keys.pool.pubkey));
async function pool(): Promise<Pool> {
  const u = (await coinsAt(poolLockingBytecode(ownerPkh))).find(c => c.token?.category === TEST && !c.token.nft);
  if (!u) throw new Error('our Cauldron TEST pool is missing');
  return { ownerPkh, utxo: u };
}

console.log('== 1. fresh test wallet');
const userLock = lockOf(keys.user.address);
const userCash = (await coinsAt(userLock)).filter(c => !c.token).sort((a, b) => Number(b.satoshis - a.satoshis));
if (!userCash[0] || userCash[0].satoshis < 100_000n) throw new Error('user key needs tBCH');
// Genesis needs an operator coin at vout 0: self-send first.
const prepTxid = await send('seed coin', new TransactionBuilder({ provider }).addInput(spendable(userCash[0], p2pkhLock(user)), user.unlockP2PKH()).addOutput({ to: keys.user.address, amount: userCash[0].satoshis - 500n }));
const seed: Utxo = { txid: prepTxid, vout: 0, satoshis: userCash[0].satoshis - 500n };
const base: WalletBase = {
  withdrawLockingBytecode: userLock, tradingKey: hexToBin(keys.trading.pubkey), allowlistRoot: allowlistRoot([TEST]), allowAnyToken: true,
  maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 20_000_000n, maxTradesPerWindow: 50n, windowSeconds: 86_400n,
};
const g = buildGenesis({ provider, base, operatorUtxo: seed, operatorSigner: user, operatorAddress: keys.user.address });
const gTxid = await send('genesis', g.tx);
const W = { provider, params: g.params, contracts: g.contracts };
const fundLock = g.contracts.fundLockingBytecode;
const stateLock = lockOf(g.contracts.state.tokenAddress);
let userCoin: Utxo = { txid: gTxid, vout: 0, satoshis: seed.satoshis - 2_000n };
// Fund the wallet with 0.02 tBCH.
const fundTxid = await send('deposit 0.02', new TransactionBuilder({ provider }).addInput(spendable(userCoin, p2pkhLock(user)), user.unlockP2PKH())
  .addOutput({ to: g.contracts.fund.address, amount: 2_000_000n }).addOutput({ to: keys.user.address, amount: userCoin.satoshis - 2_000_000n - 600n }));
userCoin = { txid: fundTxid, vout: 1, satoshis: userCoin.satoshis - 2_000_000n - 600n };
let walletCash: Utxo = { txid: fundTxid, vout: 0, satoshis: 2_000_000n };
let stateCoin: Utxo = { txid: gTxid, vout: 1, satoshis: 1_000n, token: { category: g.params.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment: INITIAL_STATE } } };
void encodeState;

console.log('== 2. limit buy priced just above market, filled through the pool');
let pl = await pool();
const BUY = 600_000n;
const routable = BUY - 6_000n /* 1% fee */ - 3_000n - 2_000n;
const atMarket = quotePool(pl, 'buy', routable).out;
const minOut = (atMarket * 98n) / 100n; // asks 2% fewer tokens than market: fillable now
console.log(`  pool price ${spotPrice(pl.utxo.satoshis, pl.utxo.token!.amount).toFixed(4)} sats/token, market gives ${atMarket}, order asks >= ${minOut}`);
const fee = { lockingBytecode: lockOf(keys.trading.address), bps: 100n };
const place1 = buildPlaceOrder({ ...W, vaultUtxo: walletCash, stateUtxo: stateCoin, terms: { side: 'buy', category: TEST, minOut }, amount: BUY, tradingSigner: trading, locktime: (await mtp()) - 1, platformFee: fee });
const p1 = await send('place buy order', place1.tx);
walletCash = { txid: p1, ...place1.nextVaultOutput };
stateCoin = { txid: p1, vout: place1.nextStateOutput.vout, satoshis: place1.nextStateOutput.satoshis, token: place1.nextStateOutput.token };
const order1: Order = place1.order;
const o1: Utxo = { txid: p1, vout: place1.orderOutput.vout, satoshis: place1.orderOutput.satoshis };
ok((await waitFor('order coin', async () => (await coinsAt(lockOf(orderContract(order1, provider).address))).find(c => c.txid === p1))) !== undefined, 'buy order coin is on-chain at the order address');
pl = await pool();
const fill1 = buildFillOrder({ provider, order: order1, orderUtxo: o1, legs: [{ pool: pl, amount: o1.satoshis - order1.minCoinSats - 2_000n }] });
const f1 = await send('fill buy order', fill1.tx);
const got = await waitFor('filled tokens', async () => (await coinsAt(fundLock)).find(c => c.txid === f1 && c.token?.category === TEST));
ok(got.token!.amount >= minOut, `wallet received ${got.token!.amount} tokens >= minOut ${minOut}`);
let walletTok: Utxo = got;

console.log('== 3. take-profit far above market: not fillable; cancel returns the tokens');
const sponsor1 = userCoin;
pl = await pool();
const tpTokens = walletTok.token!.amount / 2n;
const tpMin = quotePool(pl, 'sell', tpTokens).out * 10n; // 10x market: out of reach
const place2 = buildPlaceOrder({ ...W, vaultUtxo: walletTok, stateUtxo: stateCoin, terms: { side: 'sell', category: TEST, minOut: tpMin }, amount: tpTokens, tradingSigner: trading, locktime: (await mtp()) - 1, sponsor: { utxo: sponsor1, signer: user, address: keys.user.address } });
const p2 = await send('place take-profit', place2.tx);
userCoin = { txid: p2, vout: place2.sponsorChange!.vout, satoshis: place2.sponsorChange!.satoshis };
walletTok = { txid: p2, ...place2.nextVaultOutput } as Utxo;
stateCoin = { txid: p2, vout: place2.nextStateOutput.vout, satoshis: place2.nextStateOutput.satoshis, token: place2.nextStateOutput.token };
const o2: Utxo = { txid: p2, vout: place2.orderOutput.vout, satoshis: place2.orderOutput.satoshis, token: place2.orderOutput.token };
let refused = false;
try { buildFillOrder({ provider, order: place2.order, orderUtxo: o2, legs: [{ pool: pl, amount: tpTokens }] }); } catch (e) { refused = /price not reached/.test(String(e)); }
ok(refused, 'a fill below the take-profit price is refused');
const c2 = await send('cancel take-profit', buildCancelOrder({ provider, order: place2.order, orderUtxo: o2, tradingSigner: trading }));
const back = await waitFor('cancelled tokens', async () => (await coinsAt(fundLock)).find(c => c.txid === c2));
ok(back.token?.amount === tpTokens, `cancel returned ${back.token?.amount} tokens to the wallet`);

console.log('== 4. buy order refunded with NO key');
const place3 = buildPlaceOrder({ ...W, vaultUtxo: walletCash, stateUtxo: stateCoin, terms: { side: 'buy', category: TEST, minOut: atMarket * 100n, refundDelay: 1n }, amount: 300_000n, tradingSigner: trading, locktime: (await mtp()) - 1 });
const p3 = await send('place buy order', place3.tx);
walletCash = { txid: p3, ...place3.nextVaultOutput };
const o3: Utxo = { txid: p3, vout: place3.orderOutput.vout, satoshis: place3.orderOutput.satoshis };
// The refund opens refundDelay (here 1) blocks after the order: first try too early (the node must refuse), then after a block.
let early = 'accepted';
try { await provider.sendRawTransaction(buildRefundOrder({ provider, order: place3.order, orderUtxo: o3 }).build()); } catch (e) { early = String(e).slice(0, 80); }
ok(early !== 'accepted', `refund before the delay is refused by the node (${early.replace(/\s+/g, ' ')})`);
console.log('  waiting for one block (~1 min on chipnet)…');
await waitForLong('a confirmation', async () => {
  const list = await rpc.performRequest('blockchain.scripthash.listunspent', sh(lockOf(orderContract(place3.order, provider).address)), 'include_tokens') as Array<{ tx_hash: string; height: number }>;
  return list.find(x => x.tx_hash === p3 && x.height > 0);
});
let r3 = '';
for (let i = 0; i < 20 && !r3; i++) {
  const tip = await provider.getBlockHeight();
  const list = await rpc.performRequest('blockchain.scripthash.listunspent', sh(lockOf(orderContract(place3.order, provider).address)), 'include_tokens') as Array<{ tx_hash: string; height: number }>;
  const h = list.find(x => x.tx_hash === p3)?.height ?? 0;
  try { r3 = await send(`keyless refund (coin height ${h}, tip ${tip}, age ${h > 0 ? tip - h + 1 : 0})`, buildRefundOrder({ provider, order: place3.order, orderUtxo: o3 })); }
  catch (e) { console.log(`  not yet at tip ${tip} (coin height ${h}): ${String(e).replace(/\s+/g, ' ').slice(0, 160)}`); await sleep(30_000); }
}
if (!r3) throw new Error('refund never accepted');
const refunded = await waitFor('refund', async () => (await coinsAt(userLock)).find(c => c.txid === r3));
ok(refunded.satoshis >= o3.satoshis - 2_000n, `refund paid ${refunded.satoshis} sats to the owner's own address`);

console.log('== 5. keyless withdraw of the whole wallet');
await sleep(3_000);
const all = (await coinsAt(fundLock));
const wd = await send('withdraw all', buildWithdraw({ ...W, utxos: all }));
ok(wd.length === 64, `withdrew ${all.length} coin(s) to the owner`);
console.log('\nAll chipnet order checks passed.');
process.exit(0);
