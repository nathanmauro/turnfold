#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COVERAGE_DIR } from './contract-coverage.mjs';
import { createRunScratch } from './run-scratch.mjs';

/**
 * `pnpm test`: the whole suite, then the contract coverage gate over what the suite saw.
 *
 *   pnpm test                      everything, and the gate
 *   pnpm test <file-or-glob>...    only those files; no gate, since a part proves no whole
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUITE = ['core', 'node', 'cli'].map((name) => `packages/${name}/test/*.test.mjs`);

const chosen = process.argv.slice(2);
const whole = chosen.length === 0;

rmSync(COVERAGE_DIR, { recursive: true, force: true });

const run = (args, env = process.env) =>
  spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env }).status ?? 1;

const scratch = createRunScratch();

let tests;

try {
  tests = run(['--test', '--test-timeout=120000', ...(whole ? SUITE : chosen)], {
    ...process.env,
    ...scratch.env,
    AGENTIC_CONTRACT_COVERAGE: COVERAGE_DIR,
  });
} finally {
  scratch.remove();
}

if (tests !== 0 || !whole) {
  process.exit(tests);
}

process.exit(run(['scripts/contract-coverage.mjs']));
