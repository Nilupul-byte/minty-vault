// Read-only: find every Cauldron + Guanaco pool for a token on MAINNET, read
// the pool coins from Electrum, and print the router's best route for a few
// order sizes. Sends nothing (the wallet contract itself is chipnet-only).
//
//   npx tsx scripts/route.ts <token category> [buy sizes in BCH, comma-separated]
import { ElectrumNetworkProvider } from 'cashscript';
import { lockingBytecodeToCashAddress } from '@bitauth/libauth';
import { discoverPoolScripts } from '../src/discovery.js';
import { poolLabel, spotPrice, type Pool } from '../src/pools.js';
import { bestRoute } from '../src/router.js';

const category = process.argv[2];
if (!/^[0-9a-f]{64}$/.test(category ?? '')) { console.error('usage: npx tsx scripts/route.ts <category> [sizes]'); process.exit(1); }
const sizes = (process.argv[3] ?? '0.01,0.1,1,5').split(',').map(Number);
const provider = new ElectrumNetworkProvider('mainnet', { hostname: 'electrum.imaginary.cash' });

const t0 = Date.now();
const scripts = await discoverPoolScripts('mainnet', category);
const pools: Pool[] = [];
const t1 = Date.now();
console.log(`discovered ${scripts.length} pool script(s) in ${((t1 - t0) / 1000).toFixed(1)}s, reading coins from Electrum...`);
for (let i = 0; i < scripts.length; i += 8) {
  await Promise.all(scripts.slice(i, i + 8).map(async s => {
    const addr = lockingBytecodeToCashAddress({ bytecode: s.lockingBytecode, prefix: 'bitcoincash', tokenSupport: true });
    if (typeof addr === 'string') return;
    for (const u of await provider.getUtxos(addr.address)) {
      if (u.token?.category !== category || u.token.nft) continue;
      pools.push({ ownerPkh: s.ownerPkh, redeemScript: s.redeemScript, utxo: u });
    }
  }));
}
console.log(`${pools.length} pool coin(s) from ${scripts.length} script(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
const byVenue = new Map<string, { n: number; sats: bigint }>();
for (const p of pools) { const v = byVenue.get(poolLabel(p)) ?? { n: 0, sats: 0n }; byVenue.set(poolLabel(p), { n: v.n + 1, sats: v.sats + p.utxo.satoshis }); }
for (const [k, v] of byVenue) console.log(`  ${k.padEnd(16)} ${String(v.n).padStart(3)} pool(s)  ${(Number(v.sats) / 1e8).toFixed(4)} BCH`);
const deepest = [...pools].sort((a, b) => Number(b.utxo.satoshis - a.utxo.satoshis))[0];
if (!deepest) process.exit(0);
console.log(`deepest pool: ${poolLabel(deepest)} ${(Number(deepest.utxo.satoshis) / 1e8).toFixed(3)} BCH, spot ${spotPrice(deepest.utxo.satoshis, deepest.utxo.token!.amount).toFixed(6)} sats/unit\n`);

// What the bot does today: the single deepest Cauldron pool.
const cauldronOnly = pools.filter(p => poolLabel(p) === 'Cauldron').sort((a, b) => Number(b.utxo.satoshis - a.utxo.satoshis)).slice(0, 1);
for (const bch of sizes) {
  const size = BigInt(Math.round(bch * 1e8));
  const r = bestRoute(pools, 'buy', size);
  const old = bestRoute(cauldronOnly, 'buy', size);
  if (!r) { console.log(`buy ${bch} BCH: no route`); continue; }
  const gain = old ? ((Number(r.out) / Number(old.out) - 1) * 100).toFixed(2) + '%' : 'n/a';
  console.log(`buy ${bch} BCH -> ${r.out} units  (deepest Cauldron alone: ${old?.out ?? 'none'}, +${gain})`);
  for (const l of r.legs) console.log(`    ${poolLabel(l.pool).padEnd(16)} ${(Number(l.cost) / 1e8).toFixed(5)} BCH -> ${l.out}${l.protocolFee ? ` (protocol fee ${l.protocolFee} sats)` : ''}`);
}
process.exit(0);
