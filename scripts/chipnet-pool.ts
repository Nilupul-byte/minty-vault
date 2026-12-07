// Our own Cauldron V2 pool for the chipnet test token, owned by the throwaway
// "pool" key in .chipnet/keys.json. Lets the vault trade a token on its
// allowlist, and lets us move the price on purpose to test limit orders.
//
//   npx tsx scripts/chipnet-pool.ts create <sats>       # seed the pool: <sats> BCH + all pool-key tokens
//   npx tsx scripts/chipnet-pool.ts status
//   npx tsx scripts/chipnet-pool.ts dump <tokens>       # trader sells tokens into the pool (price drops)
//   npx tsx scripts/chipnet-pool.ts pump <sats>         # trader buys tokens (price rises)
//   npx tsx scripts/chipnet-pool.ts guanaco <sats> <level>   # a second pool on the current Guanaco
//                                                       # script (fee level 0..6): <sats> + all trader tokens
//
// The "trader" is the plain P2PKH user key (not the vault): it's an outside
// market participant moving the price.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ElectrumNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import { binToHex, hash160, hexToBin, sha256 } from '@bitauth/libauth';
import {
  GUANACO_TAG_PREFIX, guanacoRedeemScript, poolLock as lockOfPool, poolLockingBytecode, poolTradeUnlocker, quoteBuy, quoteSell, spotPrice, summonOpReturn,
} from '../src/pools.js';
import { spendable } from '../src/wallet.js';

const keys = JSON.parse(readFileSync('.chipnet/keys.json', 'utf-8'));
const STATE = '.chipnet/state.json';
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf-8')) : {};
const category: string = state.category;
if (!category) throw new Error('run chipnet-e2e.ts setup first (creates the test token)');

const provider = new ElectrumNetworkProvider('chipnet');
const ownerPkh = hash160(hexToBin(keys.pool.pubkey));
const poolLock = poolLockingBytecode(ownerPkh);
const user = new SignatureTemplate(keys.user.wif);
const poolKey = new SignatureTemplate(keys.pool.wif);
const EXPLORER = 'https://chipnet.chaingraph.cash/tx/';

async function poolUtxo(): Promise<Utxo | undefined> {
  const res = await (provider as unknown as { performRequest(m: string, ...a: unknown[]): Promise<unknown> })
    .performRequest('blockchain.scripthash.listunspent', scripthash(poolLock), 'include_tokens');
  const list = res as Array<{ tx_hash: string; tx_pos: number; value: number; token_data?: { category: string; amount: string } }>;
  const u = list.find(x => x.token_data?.category === category);
  return u && { txid: u.tx_hash, vout: u.tx_pos, satoshis: BigInt(u.value), token: { category, amount: BigInt(u.token_data!.amount) } };
}

function scripthash(lock: Uint8Array): string {
  return binToHex(sha256.hash(lock).reverse());
}

async function create(sats: bigint) {
  if (await poolUtxo()) return console.log('pool already exists, see status');
  const tokenCoin = (await provider.getUtxos(keys.pool.address)).find(u => u.token?.category === category && !u.token.nft);
  if (!tokenCoin) throw new Error('pool key holds no test tokens');
  const bch = (await provider.getUtxos(keys.user.address)).filter(u => !u.token).sort((a, b) => Number(b.satoshis - a.satoshis))[0];
  if (!bch || bch.satoshis < sats + 2_000n) throw new Error('user key has no BCH coin big enough');
  const poolSats = sats + tokenCoin.satoshis - 1_000n; // pool key's BCH goes into the pool too
  const tb = new TransactionBuilder({ provider })
    .addInput(tokenCoin, poolKey.unlockP2PKH())
    .addInput(bch, user.unlockP2PKH())
    .addOutput({ to: poolLock, amount: poolSats, token: { category, amount: tokenCoin.token!.amount } })
    .addOutput({ to: summonOpReturn(ownerPkh), amount: 0n })
    .addOutput({ to: keys.user.address, amount: bch.satoshis - sats - 1_000n });
  const sent = await tb.send();
  console.log(`Pool created: ${poolSats} sats + ${tokenCoin.token!.amount} tokens, price ${spotPrice(poolSats, tokenCoin.token!.amount).toFixed(6)} sats/token`);
  console.log(`${EXPLORER}${sent.txid}`);
}

async function status() {
  const p = await poolUtxo();
  if (!p) return console.log('no pool yet');
  console.log(`Pool ${p.txid}:${p.vout}  ${p.satoshis} sats + ${p.token!.amount} tokens  price ${spotPrice(p.satoshis, p.token!.amount).toFixed(6)} sats/token`);
  try {
    const r = await fetch(`https://indexer-chipnet.riften.net/cauldron/pool/active?token=${category}`).then(x => x.json()) as { active: unknown[] };
    console.log(`Cauldron indexer lists ${r.active.length} active pool(s) for this token`);
  } catch { console.log('indexer unreachable'); }
}

// Outside trader swap: pool at index 0, trader coins after it, trader gets output 1.
async function swap(side: 'pump' | 'dump', amount: bigint) {
  const p = await poolUtxo();
  if (!p) throw new Error('no pool');
  let fee = 1_500n;
  const tb = new TransactionBuilder({ provider }).addInput(spendable(p, poolLockingBytecode(ownerPkh)), poolTradeUnlocker(ownerPkh));
  const coins = await provider.getUtxos(keys.user.address);
  if (side === 'pump') {
    const q = quoteBuy(p.satoshis, p.token!.amount, amount);
    const bch = coins.filter(u => !u.token).sort((a, b) => Number(b.satoshis - a.satoshis))[0];
    if (!bch || bch.satoshis < amount + fee + 1_000n) throw new Error('trader has too little BCH');
    tb.addInput(bch, user.unlockP2PKH())
      .addOutput({ to: poolLock, amount: q.poolOutSats, token: { category, amount: q.poolOutTokens } })
      .addOutput({ to: keys.user.tokenAddress, amount: 1_000n, token: { category, amount: q.tokens } })
      .addOutput({ to: keys.user.address, amount: bch.satoshis - amount - fee - 1_000n });
    // Raw broadcast: send() hides the node's error for custom (pool) unlockers.
    const sent = { txid: await provider.sendRawTransaction(tb.build()) };
    console.log(`pump: paid ${amount} sats for ${q.tokens} tokens. price ${spotPrice(p.satoshis, p.token!.amount).toFixed(6)} -> ${spotPrice(q.poolOutSats, q.poolOutTokens).toFixed(6)}  ${EXPLORER}${sent.txid}`);
  } else {
    const tok = coins.filter(u => u.token?.category === category && !u.token.nft);
    const have = tok.reduce((t, u) => t + u.token!.amount, 0n);
    if (have < amount) throw new Error(`trader holds only ${have} tokens`);
    const bch = coins.filter(u => !u.token).sort((a, b) => Number(b.satoshis - a.satoshis))[0];
    const q = quoteSell(p.satoshis, p.token!.amount, amount);
    fee = 1_500n + 200n * BigInt(tok.length + 1); // each P2PKH input ~150 bytes at 1 sat/byte
    for (const u of tok) tb.addInput(u, user.unlockP2PKH());
    tb.addInput(bch, user.unlockP2PKH());
    const inSats = tok.reduce((t, u) => t + u.satoshis, 0n) + bch.satoshis;
    tb.addOutput({ to: poolLock, amount: q.poolOutSats, token: { category, amount: q.poolOutTokens } });
    if (have > amount) tb.addOutput({ to: keys.user.tokenAddress, amount: 1_000n, token: { category, amount: have - amount } });
    tb.addOutput({ to: keys.user.address, amount: inSats + q.sats - fee - (have > amount ? 1_000n : 0n) });
    const sent = { txid: await provider.sendRawTransaction(tb.build()) };
    console.log(`dump: sold ${amount} tokens for ${q.sats} sats. price ${spotPrice(p.satoshis, p.token!.amount).toFixed(6)} -> ${spotPrice(q.poolOutSats, q.poolOutTokens).toFixed(6)}  ${EXPLORER}${sent.txid}`);
  }
}

// A pool on Guanaco's current script, owned by the pool key, seeded by the trader.
async function createGuanaco(sats: bigint, level: number) {
  const redeemScript = guanacoRedeemScript(ownerPkh, level);
  const lock = lockOfPool({ ownerPkh, redeemScript, utxo: undefined as never });
  const coins = await provider.getUtxos(keys.user.address);
  const tok = coins.filter(u => u.token?.category === category && !u.token.nft);
  const tokens = tok.reduce((t, u) => t + u.token!.amount, 0n);
  if (tokens === 0n) throw new Error('trader holds no tokens (pump first)');
  const bch = coins.filter(u => !u.token).sort((a, b) => Number(b.satoshis - a.satoshis))[0];
  const inSats = tok.reduce((t, u) => t + u.satoshis, 0n) + (bch?.satoshis ?? 0n);
  if (!bch || inSats < sats + 3_000n) throw new Error('trader has too little BCH');
  const tb = new TransactionBuilder({ provider });
  for (const u of tok) tb.addInput(u, user.unlockP2PKH());
  tb.addInput(bch, user.unlockP2PKH())
    .addOutput({ to: lock, amount: sats, token: { category, amount: tokens } })
    .addOutput({ to: hexToBin(GUANACO_TAG_PREFIX + '14' + binToHex(ownerPkh)), amount: 0n })
    .addOutput({ to: keys.user.address, amount: inSats - sats - 2_000n });
  const sent = await tb.send();
  console.log(`Guanaco level-${level} pool: ${sats} sats + ${tokens} tokens, price ${spotPrice(sats, tokens).toFixed(6)} sats/token`);
  console.log(`VAULT_EXTRA_POOLS entry: ${category}:${binToHex(ownerPkh)}:g${level}`);
  console.log(`${EXPLORER}${sent.txid}`);
}

const [cmd, arg, arg2] = process.argv.slice(2);
try {
  if (cmd === 'create') await create(BigInt(arg ?? '5000000'));
  else if (cmd === 'status') await status();
  else if (cmd === 'pump' || cmd === 'dump') await swap(cmd, BigInt(arg));
  else if (cmd === 'guanaco') await createGuanaco(BigInt(arg), Number(arg2 ?? '1'));
  else console.error('usage: chipnet-pool.ts create <sats> | status | pump <sats> | dump <tokens>');
} catch (e) {
  console.error(`Error: ${(e as Error).message}`);
  process.exitCode = 1;
}
writeFileSync(STATE, JSON.stringify(state, null, 2));
process.exit();
