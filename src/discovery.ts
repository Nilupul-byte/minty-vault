// Pool discovery: which pool scripts exist for a token, on Cauldron and on
// Guanaco. Discovery only ever POINTS at scripts: callers read the pool coins
// themselves (Electrum) and every trade is VM-checked, so a lying indexer can
// hide a pool but can't make the wallet trade against a fake one.
//
//   Cauldron: Riften Labs' indexer lists active pools by owner (V2 template).
//   Chain:    the indexer misses pools (on mainnet it skipped the biggest
//             Cauldron pools of a top token, thousands of BCH), and Guanaco has
//             no public indexer. So on mainnet every unspent P2SH32 coin of
//             the token is read from Chaingraph and its script recovered from
//             the tx that created it (chainPoolScripts). Guanaco has no
//             chipnet deployment; chipnet uses the indexer + configured pools.
import { binToHex, decodeAuthenticationInstructions, hexToBin, sha256 } from '@bitauth/libauth';
import { GUANACO_FEE_LEVELS, GUANACO_PROTOCOL_PKH, GUANACO_TAG_PREFIX, parsePoolScript, poolRedeemScript } from './pools.js';

export type Network = 'mainnet' | 'chipnet';
export const CAULDRON_INDEXER: Record<Network, string> = {
  mainnet: 'https://indexer.cauldron.quest/cauldron',
  chipnet: 'https://indexer-chipnet.riften.net/cauldron',
};
export const CHAINGRAPH_MAINNET = 'https://gql.chaingraph.pat.mn/v1/graphql';

export interface PoolScriptRef {
  ownerPkh: Uint8Array;
  redeemScript: Uint8Array;
  lockingBytecode: Uint8Array;
}

const p2sh32 = (r: Uint8Array) => new Uint8Array([0xaa, 0x20, ...sha256.hash(sha256.hash(r)), 0x87]);
const ref = (ownerPkh: Uint8Array, redeemScript: Uint8Array): PoolScriptRef => ({ ownerPkh, redeemScript, lockingBytecode: p2sh32(redeemScript) });

type Fetch = typeof fetch;

/** Cauldron V2 pool scripts for a token, from the indexer. Empty if it's down. */
export async function cauldronPoolScripts(network: Network, category: string, f: Fetch = fetch): Promise<PoolScriptRef[]> {
  try {
    const r = await f(`${CAULDRON_INDEXER[network]}/pool/active?token=${category}`, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) return [];
    const j = await r.json() as { active?: Array<{ owner_pkh: string }> };
    const owners = [...new Set((j.active ?? []).map(p => p.owner_pkh.toLowerCase()).filter(h => /^[0-9a-f]{40}$/.test(h)))];
    return owners.map(o => ref(hexToBin(o), poolRedeemScript(hexToBin(o))));
  } catch {
    return [];
  }
}

// ---- Every Guanaco script version (read off mainnet pools, see test/fixtures) ----

function push(n: bigint): string {
  if (n >= 1n && n <= 16n) return (0x50 + Number(n)).toString(16);
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const le = hex.match(/../g)!.reverse().join('');
  const b = (parseInt(le.slice(-2), 16) & 0x80) ? le + '00' : le;
  return (b.length / 2).toString(16).padStart(2, '0') + b;
}
function feeFragments(): string[] {
  const out = new Set<string>();
  for (const [num, den] of GUANACO_FEE_LEVELS) {
    for (const k of [1n, 10n, 100n]) {
      const a = num * k, b = den * k;
      if (b > 0x7fffn) continue;
      if (a === 1n) out.add(push(b) + '96');
      out.add(push(a) + '95' + push(b) + '96');
    }
  }
  return [...out];
}
const FEES = feeFragments();
const COMMON = '88ac67c0d1c0ce88c25288c0cdc0c788';
const PROTOCOL_PKHS = [GUANACO_PROTOCOL_PKH, '20df24347faca1aca4ef9566336ff68024bcc8db'];
// (fee -> protocol checks -> k check) shapes seen on mainnet.
const B_SHAPES: Array<(pkh: string) => string> = [
  pkh => `765a96c48cc09476cc5279a269cd1976a914${pkh}88ac8894c0c6c0d095c0cc527994c0d395a17768`,
  pkh => `765a96c45194c09476cc527988cd1976a914${pkh}88ac8894c0c6c0d095c0cc527994c0d3957b757ca268`,
  pkh => `765a96c4519476cc527988cd1976a914${pkh}88ac8894c0c6c0d095c0cc527994c0d3957b757ca268`,
  pkh => `765a96760222029f63022202677668c45194c09476cc527988cd1976a914${pkh}88ac887594c0c6c0d095c0cc527994c0d3957b757ca268`,
];

/** Every Guanaco pool script an owner could have (all versions x fee tiers), plus Cauldron V2. */
export function guanacoCandidates(ownerPkh: Uint8Array): PoolScriptRef[] {
  const head = '746376a914' + binToHex(ownerPkh);
  const out: PoolScriptRef[] = [ref(ownerPkh, poolRedeemScript(ownerPkh))];
  for (const fee of FEES) {
    out.push(ref(ownerPkh, hexToBin(head + COMMON + 'c0c6c0d095c0c6c0cc9490' + fee + 'c0cc7c94c0d3957ca268')));
    for (const shape of B_SHAPES) for (const pkh of PROTOCOL_PKHS) out.push(ref(ownerPkh, hexToBin(head + COMMON + 'c0c6c0cc9490' + fee + shape(pkh))));
  }
  return out;
}

async function gql<T>(f: Fetch, query: string, variables: Record<string, unknown>): Promise<T> {
  const r = await f(CHAINGRAPH_MAINNET, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`chaingraph ${r.status}`);
  const j = await r.json() as { data?: T; errors?: unknown };
  if (!j.data) throw new Error('chaingraph error');
  return j.data;
}

// Unspent coins of the token big enough to be a pool, with the tx that made each.
const Q_POOL_COINS = `query($c:bytea!,$limit:Int!,$offset:Int!){ output(where:{token_category:{_eq:$c}, _not:{spent_by:{}}, value_satoshis:{_gte:"5000"}},
  limit:$limit,offset:$offset){ locking_bytecode transaction{ hash inputs{ unlocking_bytecode } outputs{ locking_bytecode } } } }`;

/** The last push of an unlocking script (= the redeem script for a P2SH spend). */
function lastPush(unlocking: Uint8Array): Uint8Array | null {
  const ins = decodeAuthenticationInstructions(unlocking);
  const last = ins[ins.length - 1] as { data?: Uint8Array } | undefined;
  return last?.data ?? null;
}

const SUMMON_PREFIX = '6a0653554d4d4f4e';
const strip = (h: string) => h.replace(/^\\x/, '');

/**
 * Every pool coin of a token on mainnet, Cauldron or Guanaco, straight from
 * the chain (Chaingraph), whether or not an indexer lists it. For each unspent
 * P2SH32 coin of the token, the pool script comes from the tx that created
 * the coin: a pool trade spends the previous pool coin, revealing the script.
 * A never-traded pool is matched through its creation tag (OP_RETURN
 * "SUMMON"/"GUANAC" <owner>) against every known script for that owner.
 * Only scripts that parse as a known pool shape are returned. Empty on error.
 */
export async function chainPoolScripts(network: Network, category: string, f: Fetch = fetch): Promise<PoolScriptRef[]> {
  if (network !== 'mainnet' || !/^[0-9a-f]{64}$/.test(category)) return [];
  const found = new Map<string, PoolScriptRef>();
  try {
    for (let offset = 0; offset < 20_000; offset += 1_000) {
      const d = await gql<{ output: Array<{ locking_bytecode: string; transaction: { inputs: Array<{ unlocking_bytecode: string }>; outputs: Array<{ locking_bytecode: string }> } }> }>(
        f, Q_POOL_COINS, { c: `\\x${category}`, limit: 1_000, offset });
      for (const o of d.output) {
        const lock = strip(o.locking_bytecode);
        if (!/^aa20[0-9a-f]{64}87$/.test(lock) || found.has(lock)) continue;
        let hit: PoolScriptRef | undefined;
        for (const i of o.transaction.inputs) {
          const r = lastPush(hexToBin(strip(i.unlocking_bytecode)));
          if (r && binToHex(p2sh32(r)) === lock) { hit = { ...ref(r.slice(5, 25), r) }; break; }
        }
        if (!hit) {
          for (const out of o.transaction.outputs) {
            const h = strip(out.locking_bytecode);
            if (!((h.startsWith(SUMMON_PREFIX) || h.startsWith(GUANACO_TAG_PREFIX)) && h.length === SUMMON_PREFIX.length + 42)) continue;
            hit = guanacoCandidates(hexToBin(h.slice(-40))).find(c => binToHex(c.lockingBytecode) === lock);
            if (hit) break;
          }
        }
        if (hit && parsePoolScript(hit.redeemScript)) found.set(lock, hit);
      }
      if (d.output.length < 1_000) break;
    }
  } catch {
    // Chaingraph down: whatever was found so far, plus the indexer (discoverPoolScripts).
  }
  return [...found.values()];
}

/** All pool scripts for a token across both DEXes, de-duplicated by address. */
export async function discoverPoolScripts(network: Network, category: string, f: Fetch = fetch): Promise<PoolScriptRef[]> {
  const [c, g] = await Promise.all([cauldronPoolScripts(network, category, f), chainPoolScripts(network, category, f)]);
  const m = new Map<string, PoolScriptRef>();
  for (const r of [...c, ...g]) m.set(binToHex(r.lockingBytecode), r);
  return [...m.values()];
}
