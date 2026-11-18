// Reproducible-build check: recompiles every contract in contracts/ with the
// pinned compiler (cashc, see package.json) and checks the result matches the
// committed artifact byte for byte (bytecode, ABI, compiler version and
// options, and the embedded source). Prints a fingerprint of each contract's
// bytecode so a reviewer can compare it with what is deployed.
//
//   npm run verify
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { compileFile, version } from 'cashc';

let failed = 0;
console.log(`cashc ${version}\n`);
for (const f of readdirSync('contracts').filter(x => x.endsWith('.cash')).sort()) {
  const name = f.replace(/\.cash$/, '');
  const committed = JSON.parse(readFileSync(`contracts/${name}.json`, 'utf-8'));
  const fresh = compileFile(new URL(`../contracts/${f}`, import.meta.url), committed.compiler?.options);
  const checks: Array<[string, unknown, unknown]> = [
    ['bytecode', fresh.bytecode, committed.bytecode],
    ['abi', JSON.stringify(fresh.abi), JSON.stringify(committed.abi)],
    ['compiler', JSON.stringify(fresh.compiler), JSON.stringify(committed.compiler)],
    ['source', fresh.source, committed.source],
    ['constructor inputs', JSON.stringify(fresh.constructorInputs), JSON.stringify(committed.constructorInputs)],
  ];
  const bad = checks.filter(([, a, b]) => a !== b).map(([k]) => k);
  const fp = createHash('sha256').update(fresh.bytecode).digest('hex');
  if (bad.length) failed++;
  console.log(`${bad.length ? 'FAIL' : 'OK  '} ${name.padEnd(16)} bytecode sha256 ${fp}${bad.length ? `  (differs: ${bad.join(', ')})` : ''}`);
}
if (failed) {
  console.error(`\n${failed} contract(s) do not match their committed artifact. Recompile with "npm run compile" (pinned cashc) and commit.`);
  process.exit(1);
}
console.log('\nAll artifacts match a fresh compile of the source.');
