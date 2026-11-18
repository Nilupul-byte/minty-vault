// Token allowlist for Smart Wallets: a depth-5 Merkle tree over
// sha256(category) leaves (categories in transaction byte order), plus small
// shared constants.
import { hexToBin, sha256 } from '@bitauth/libauth';

export const ALLOWLIST_DEPTH = 5;
export const ALLOWLIST_MAX = 2 ** ALLOWLIST_DEPTH; // 32 tokens

/** Default cap on the fee one coin can pay in a keyless withdrawal (or merge). */
// Per-coin cap on what a withdrawal or merge may burn as network fee. The
// wallet script is ~920 bytes and travels with every coin it spends, so a
// 2-coin merge alone is ~2,050 bytes: 4,000 sats leaves room at 1-2 sat/byte.
export const DEFAULT_MAX_WITHDRAW_FEE = 4_000n;

/**
 * Category as it appears inside a transaction (what tx.outputs[i].tokenCategory
 * returns): the display hex (explorers, cashscript Utxo.token.category) reversed.
 */
export function categoryInternalBytes(displayHex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(displayHex)) throw new Error(`bad category: ${displayHex}`);
  return hexToBin(displayHex).reverse();
}

const EMPTY_LEAF = new Uint8Array(32); // padding leaf: sha256 preimage nobody can match

function leafHash(displayHex: string): Uint8Array {
  return sha256.hash(categoryInternalBytes(displayHex));
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function levels(categories: string[]): Uint8Array[][] {
  if (categories.length === 0) throw new Error('allowlist is empty');
  if (categories.length > ALLOWLIST_MAX) throw new Error(`allowlist holds at most ${ALLOWLIST_MAX} tokens`);
  const unique = new Set(categories.map(c => c.toLowerCase()));
  if (unique.size !== categories.length) throw new Error('allowlist has duplicates');

  let level = Array.from({ length: ALLOWLIST_MAX }, (_, i) => (i < categories.length ? leafHash(categories[i]) : EMPTY_LEAF));
  const all = [level];
  for (let d = 0; d < ALLOWLIST_DEPTH; d++) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256.hash(concat(level[i], level[i + 1])));
    level = next;
    all.push(level);
  }
  return all;
}

export function allowlistRoot(categories: string[]): Uint8Array {
  return levels(categories)[ALLOWLIST_DEPTH][0];
}

/** Proof that categories[index] is on the list: 5 sibling hashes, leaf level first. */
export function allowlistProof(categories: string[], displayHex: string): { proof: Uint8Array; leafIndex: bigint } {
  const index = categories.findIndex(c => c.toLowerCase() === displayHex.toLowerCase());
  if (index < 0) throw new Error(`${displayHex} is not on the allowlist`);
  const lv = levels(categories);
  const proof = new Uint8Array(32 * ALLOWLIST_DEPTH);
  let idx = index;
  for (let d = 0; d < ALLOWLIST_DEPTH; d++) {
    proof.set(lv[d][idx ^ 1], 32 * d);
    idx >>= 1;
  }
  return { proof, leafIndex: BigInt(index) };
}
