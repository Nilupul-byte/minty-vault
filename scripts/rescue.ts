// Rescue: move everything in a Minty Smart Wallet to its owner's withdrawal
// address. Needs no key: withdraw() is open to anyone, and the covenant only
// lets the funds go to the address fixed in the wallet. Works even if Minty is
// offline or gone.
//
//   npm run rescue -- rescue.json                       # dry run: prints what it would do
//   npm run rescue -- rescue.json --broadcast           # actually sends
//   npm run rescue -- rescue.json --network chipnet
//   npm run rescue -- --find <your withdrawal address> --operator <Minty operator address> [--broadcast]
//       no file? rebuilds your wallets from the chain (each wallet's creation tx
//       carries an on-chain parameter backup)
//
// The file is the self-contained rescue file Minty sends (format
// "minty-rescue-1": params + redeem script; checked before anything is sent),
// or a bare wallet record ({"contract": "MintyVault v1.2", ...}).
import { readFileSync } from 'node:fs';
import { ElectrumNetworkProvider, type Contract, type Utxo } from 'cashscript';
import { buildWithdraw, walletContracts, paramsFromJson, type WalletParams } from '../src/wallet.js';
import { findWalletsOnChain, verifyRescueFile, RESCUE_FORMAT, type RescueFile } from '../src/rescue.js';
import { buildRefundOrder, findOpenOrders } from '../src/order.js';

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const file = argv.find((a, i) => !a.startsWith('--') && !['--network', '--electrum', '--find', '--operator'].includes(argv[i - 1]));
const broadcast = argv.includes('--broadcast');
const network = (arg('--network') ?? (arg('--find')?.startsWith('bchtest:') ? 'chipnet' : 'mainnet')) as 'mainnet' | 'chipnet';
const hostname = arg('--electrum');
const provider = new ElectrumNetworkProvider(network, hostname ? { hostname } : undefined);

type Wallet = { label: string; fund: Contract; build: (utxos: Utxo[]) => { build(): string }; orders: () => ReturnType<typeof findOpenOrders> };

function wallet(p: WalletParams, label: string): Wallet {
  const contracts = walletContracts(p, provider);
  return { label, fund: contracts.fund, build: utxos => buildWithdraw({ provider, params: p, contracts, utxos }), orders: () => findOpenOrders(provider, p, contracts) };
}

async function wallets(): Promise<Wallet[]> {
  const find = arg('--find');
  if (find) {
    const operator = arg('--operator');
    if (!operator) throw new Error('--find needs --operator <Minty operator address> (printed in your rescue file and by the signer)');
    const found = await findWalletsOnChain(provider, operator, find);
    console.log(`Found ${found.length} wallet(s) on-chain paying out to ${find}`);
    return found.map((p, i) => wallet(p, `on-chain #${i + 1}`));
  }
  if (!file) throw new Error('usage: npm run rescue -- <rescue.json> | --find <address> --operator <address>  [--network chipnet] [--broadcast]');
  const json = JSON.parse(readFileSync(file, 'utf-8'));
  if (json.format === RESCUE_FORMAT) {
    const check = verifyRescueFile(json as RescueFile, provider);
    if (!check.ok) throw new Error(`rescue file check failed: ${check.reason}. Not sending anything.`);
    console.log('Rescue file verified: parameters rebuild the embedded contract script.');
    return [wallet(paramsFromJson(json.params), json.wallet ?? 'wallet')];
  }
  return [wallet(paramsFromJson(json), 'wallet')];
}

for (const w of await wallets()) {
  console.log(`${w.label}: ${w.fund.address}`);
  // Open limit orders: refunded keylessly to your address (each opens refundDelay blocks after it was placed).
  for (const { order, utxo } of await w.orders()) {
    console.log(`  open ${order.side} order ${utxo.txid}:${utxo.vout}: ${utxo.satoshis} sats${utxo.token ? ` + ${utxo.token.amount} tokens` : ''}`);
    const hex = buildRefundOrder({ provider, order, orderUtxo: utxo }).build();
    if (!broadcast) { console.log('  [dry run] refund tx ready. Re-run with --broadcast to send.'); continue; }
    try { console.log(`  Refunded: ${await provider.sendRawTransaction(hex)}`); }
    catch (e) { console.log(`  Not yet: ${String(e).includes('BIP68') ? `the refund opens ${order.refundDelay} blocks after the order was placed` : String(e).slice(0, 120)}`); }
  }
  const utxos = await w.fund.getUtxos();
  if (utxos.length === 0) { console.log('  empty, nothing to do'); continue; }
  const total = utxos.reduce((t, u) => t + u.satoshis, 0n);
  const tokens = utxos.filter(u => u.token).map(u => `${u.token!.amount} of ${u.token!.category}${u.token!.nft ? ' (NFT)' : ''}`);
  console.log(`  ${utxos.length} coin(s), ${total} sats${tokens.length ? `, tokens: ${tokens.join(', ')}` : ''}`);
  for (let i = 0; i < utxos.length; i += 20) {
    const hex = w.build(utxos.slice(i, i + 20)).build();
    if (!broadcast) { console.log(`  [dry run] withdraw tx (${hex.length / 2} bytes) ready. Re-run with --broadcast to send.`); continue; }
    console.log(`  Sent: ${await provider.sendRawTransaction(hex)}`);
  }
}
process.exit(0);
