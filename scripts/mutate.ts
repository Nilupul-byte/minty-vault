// Mutation test for the contracts: proves the test suite guards every rule.
//
// For each `require(...)` in contracts/*.cash, build a copy of the contract
// with that one check removed, recompile it, and run the whole test suite
// against it. A test must fail ("killed"). If every test still passes
// ("SURVIVED"), no test notices that the rule is gone: either add a test, or,
// when the check is truly redundant, list it in scripts/mutate-allow.json with
// the reason.
//
// Runs in temporary copies of the repo; the real contracts are never touched.
//   npm run mutate                      all contracts
//   npm run mutate -- MintyOrder        one contract
//   npm run mutate -- --jobs 2          fewer parallel workers (default 4)

import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'node_modules', '.bin');
const REQUIRE = /^(\s*)require\((.*)\);\s*(\/\/.*)?$/;

interface Mutant { contract: string; line: number; source: string; text: string; how: 'removed' | 'always true' }
interface Allowed { contract: string; check: string; why: string }

const args = process.argv.slice(2);
const jobsAt = args.indexOf('--jobs');
const jobs = jobsAt >= 0 ? Math.max(1, Number(args[jobsAt + 1]) || 1) : 4;
const only = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--jobs');

const allowPath = join(ROOT, 'scripts', 'mutate-allow.json');
const allowed: Allowed[] = existsSync(allowPath) ? JSON.parse(readFileSync(allowPath, 'utf8')) : [];
const allowReason = (m: Mutant) => allowed.find((a) => a.contract === m.contract && m.text.trim() === a.check.trim())?.why;

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'minty-mutate-'));
  for (const p of ['contracts', 'src', 'test', 'package.json', 'tsconfig.json', 'vitest.config.ts']) cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

async function compile(dir: string, contract: string): Promise<boolean> {
  try {
    await run(join(BIN, 'cashc'), [join(dir, 'contracts', `${contract}.cash`), '--output', join(dir, 'contracts', `${contract}.json`)]);
    return true;
  } catch { return false; }
}

async function testsPass(dir: string): Promise<boolean> {
  try {
    await run(join(BIN, 'vitest'), ['run', '--bail', '1', '--reporter', 'dot'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    return true;
  } catch { return false; }
}

/** Every single-line require, with the check removed (or, if that leaves an unused variable, made always true). */
function mutants(contract: string): Mutant[] {
  const source = readFileSync(join(ROOT, 'contracts', `${contract}.cash`), 'utf8');
  const lines = source.split('\n');
  const out: Mutant[] = [];
  lines.forEach((text, i) => {
    if (!REQUIRE.test(text)) return;
    out.push({ contract, line: i + 1, text, how: 'removed', source: lines.map((l, j) => (j === i ? '' : l)).join('\n') });
  });
  return out;
}

function alwaysTrue(m: Mutant): Mutant {
  const lines = readFileSync(join(ROOT, 'contracts', `${m.contract}.cash`), 'utf8').split('\n');
  lines[m.line - 1] = lines[m.line - 1].replace('require(', 'require(true || ');
  return { ...m, how: 'always true', source: lines.join('\n') };
}

type Result = { m: Mutant; outcome: 'killed' | 'survived' | 'no compile' };

async function evaluate(dir: string, m: Mutant): Promise<Result> {
  const cashPath = join(dir, 'contracts', `${m.contract}.cash`);
  const jsonPath = join(dir, 'contracts', `${m.contract}.json`);
  const origCash = readFileSync(cashPath, 'utf8');
  const origJson = readFileSync(jsonPath, 'utf8');
  try {
    let mutant = m;
    writeFileSync(cashPath, mutant.source);
    if (!(await compile(dir, m.contract))) {
      mutant = alwaysTrue(m);
      writeFileSync(cashPath, mutant.source);
      if (!(await compile(dir, m.contract))) return { m, outcome: 'no compile' };
    }
    return { m: mutant, outcome: (await testsPass(dir)) ? 'survived' : 'killed' };
  } finally {
    writeFileSync(cashPath, origCash);
    writeFileSync(jsonPath, origJson);
  }
}

async function main() {
  const contracts = readdirSync(join(ROOT, 'contracts'))
    .filter((f) => f.endsWith('.cash')).map((f) => f.slice(0, -5))
    .filter((c) => only.length === 0 || only.includes(c));
  const queue = contracts.flatMap(mutants);
  const dirs = Array.from({ length: Math.min(jobs, queue.length) }, workspace);
  try {
    if (!(await testsPass(dirs[0]))) throw new Error('the test suite fails on the unmodified contracts: fix that first');
    console.log(`${queue.length} mutants (${contracts.join(', ')}), ${dirs.length} workers`);
    const results: Result[] = [];
    let next = 0;
    await Promise.all(dirs.map(async (dir) => {
      while (next < queue.length) {
        const r = await evaluate(dir, queue[next++]);
        results.push(r);
        process.stdout.write(r.outcome === 'killed' ? '.' : r.outcome === 'survived' ? 'S' : 'C');
      }
    }));
    console.log('\n');
    results.sort((a, b) => a.m.contract.localeCompare(b.m.contract) || a.m.line - b.m.line);
    let failed = 0;
    for (const r of results) {
      if (r.outcome === 'killed') continue;
      const why = r.outcome === 'survived' ? allowReason(r.m) : undefined;
      if (!why) failed++;
      const tag = r.outcome === 'no compile' ? 'NO COMPILE' : why ? 'allowed' : 'SURVIVED';
      console.log(`${tag.padEnd(10)} ${r.m.contract}.cash:${r.m.line} (${r.m.how})  ${r.m.text.trim()}${why ? `\n           why: ${why}` : ''}`);
    }
    const killed = results.filter((r) => r.outcome === 'killed').length;
    console.log(`\n${killed}/${results.length} killed, ${failed} unexplained`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
}

await main();
