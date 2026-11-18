// Generate throwaway chipnet keys for the MintyVault chipnet test.
// Writes .chipnet/keys.json (gitignored). Never reuse these keys on mainnet.
//
//   npx tsx scripts/chipnet-keys.ts
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import {
  encodeCashAddress, encodePrivateKeyWif, generatePrivateKey, hash160, secp256k1, binToHex,
} from '@bitauth/libauth';

const FILE = '.chipnet/keys.json';

function makeKey(label: string) {
  const priv = generatePrivateKey();
  const pub = secp256k1.derivePublicKeyCompressed(priv);
  if (typeof pub === 'string') throw new Error(pub);
  const pkh = hash160(pub);
  return {
    label,
    wif: encodePrivateKeyWif(priv, 'testnet'),
    pubkey: binToHex(pub),
    address: encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: pkh }).address,
    tokenAddress: encodeCashAddress({ prefix: 'bchtest', type: 'p2pkhWithTokens', payload: pkh }).address,
  };
}

if (existsSync(FILE)) {
  const k = JSON.parse(readFileSync(FILE, 'utf-8'));
  console.log(`${FILE} already exists, not overwriting.`);
  console.log(`Fund this address: ${k.user.address}`);
  process.exit(0);
}

const keys = {
  network: 'chipnet',
  note: 'Throwaway chipnet keys. Never use on mainnet.',
  user: makeKey('user (funder + withdraw address)'),
  trading: makeKey('Minty trading key'),
  pool: makeKey('stand-in pool'),
};
mkdirSync('.chipnet', { recursive: true });
writeFileSync(FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
console.log(`Wrote ${FILE}`);
console.log(`Fund this address: ${keys.user.address}`);
