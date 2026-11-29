#!/usr/bin/env node
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The coverage gate: every definition in the published schema is one that real code has
 * been seen to produce, or says that nothing produces it yet.
 *
 *   node scripts/contract-coverage.mjs --reset   forget what earlier runs saw
 *   node scripts/contract-coverage.mjs           exit 1 when a definition is unaccounted for
 *
 * Each test process leaves the names it validated real output against in
 * `AGENTIC_CONTRACT_COVERAGE` (`packages/core/test/helpers/contract.mjs`). A definition
 * nothing visited is a shape the schema promises and no test has seen the code keep. It may
 * stay only if the schema marks it `x-agentic-stability: experimental`, which also keeps it
 * out of the freeze; then a golden vector must show what it looks like.
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));

export const COVERAGE_DIR = join(HERE, '../node_modules/.cache/agentic-contract-coverage');

const SCHEMA_FILE = join(HERE, '../contract/agentic-1.schema.json');
const VECTOR_FILE = join(HERE, '../contract/vectors/validate.json');

function visitedNames() {
  const names = new Set();

  for (const file of readdirSync(COVERAGE_DIR)) {
    for (const name of JSON.parse(readFileSync(join(COVERAGE_DIR, file), 'utf8'))) {
      names.add(name);
    }
  }

  return names;
}

/** Definitions a golden vector shows a conforming value of, by the validator that ships. */
async function shownByVectors() {
  const { checkContract } = await import('../packages/core/dist/contract/index.js');
  const { cases } = JSON.parse(readFileSync(VECTOR_FILE, 'utf8'));
  const shown = new Set();

  for (const item of cases.filter((entry) => entry.strict)) {
    const seen = new Set([item.def]);
    const issues = checkContract(item.def, item.value, {
      strict: true,
      onVisit: (name) => seen.add(name),
    });

    if (issues.length === 0) {
      seen.forEach((name) => shown.add(name));
    }
  }

  return shown;
}

/**
 * What is unaccounted for. `unproduced`: stable definitions no test saw real code produce.
 * `unshown`: experimental definitions no golden vector shows a conforming value of.
 */
export function coverageGaps(schema, visited, shown) {
  const names = Object.keys(schema.$defs);
  const isExperimental = (name) => schema.$defs[name]['x-agentic-stability'] === 'experimental';

  return {
    total: names.length,
    experimental: names.filter(isExperimental).length,
    unproduced: names.filter((name) => !isExperimental(name) && !visited.has(name)),
    unshown: names.filter((name) => isExperimental(name) && !shown.has(name)),
  };
}

async function check() {
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'));

  let visited;

  try {
    visited = visitedNames();
  } catch {
    console.error('contract coverage: no test run has recorded anything; run pnpm test');

    return 1;
  }

  const gaps = coverageGaps(schema, visited, await shownByVectors());

  for (const name of gaps.unproduced) {
    console.error(
      `contract coverage: no test saw the code produce ${name}. Record a transcript that ` +
        'does, or mark it x-agentic-stability: experimental.'
    );
  }

  for (const name of gaps.unshown) {
    console.error(
      `contract coverage: ${name} is experimental and contract/vectors/validate.json has no ` +
        'conforming value of it.'
    );
  }

  const failed = gaps.unproduced.length + gaps.unshown.length > 0;

  console.error(
    `contract coverage: ${gaps.total} definitions, ${gaps.total - gaps.experimental} stable ` +
      `and ${failed ? 'not all' : 'all'} produced by real code, ${gaps.experimental} ` +
      `experimental and ${failed ? 'not all' : 'all'} shown by a vector`
  );

  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--reset')) {
    rmSync(COVERAGE_DIR, { recursive: true, force: true });
  } else {
    process.exitCode = await check();
  }
}
