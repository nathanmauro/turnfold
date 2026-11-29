#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunScratch } from './run-scratch.mjs';

/**
 * Mutation checks: breaks each fix on purpose and checks that its test fails.
 *
 *   node scripts/mutants.mjs                 every mutant
 *   node scripts/mutants.mjs grease serve    only mutants whose name has one of the words
 *
 * It edits the checkout in place, so it refuses a dirty tree, and it puts every file back,
 * on Ctrl-C too. Each build and test runs in its own process group under a hard deadline:
 * a mutant can make a test wait for ever, and the test's own children (a held plan, a fake
 * apply) would outlive a kill of the test runner alone. One such run hung for 6h48m.
 * Exits 1 when a mutant survives.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const BUILD_DEADLINE_MS = 5 * 60_000;
const TEST_DEADLINE_MS = 5 * 60_000;
const TEST_TIMEOUT_MS = 120_000;

const COMPAT = 'packages/core/test/contract-compat.test.mjs';
const SERVE = 'packages/cli/test/serve-contract.test.mjs';
const SELECT = 'packages/cli/test/selectors.test.mjs';
const KIT = 'packages/cli/test/contract-kit.test.mjs';
const FOLD = 'packages/core/test/claude-fold.test.mjs';
const CODEX_FOLD = 'packages/core/test/codex-fold.test.mjs';
const AUTHORITY = 'packages/node/test/infra-authority.test.mjs';
const TERRAFORM = 'packages/node/test/infra-terraform.test.mjs';
const LISTING = 'packages/node/test/listing.test.mjs';
const SHELL = 'packages/core/test/security-and-shell.test.mjs';
const CLI = 'packages/cli/test/cli.test.mjs';

/** name, file, text, its replacement, the test file that must fail. */
const MUTANTS = [
  [
    'compat: canonical form on a plain object',
    'packages/core/src/contract/compat.ts',
    'const sorted = Object.create(null) as Record<string, unknown>;',
    'const sorted: Record<string, unknown> = {};',
    COMPAT,
  ],
  [
    'compat: root keys not compared',
    'packages/core/src/contract/compat.ts',
    "  comparison.rest(frozen, current, ROOT_RULED_KEYS, '');\n",
    '',
    COMPAT,
  ],
  [
    'compat: x-agentic keys not compared',
    'packages/core/src/contract/compat.ts',
    "  comparison.rest(was, now, X_AGENTIC_RULED_KEYS, '/x-agentic');\n",
    '',
    COMPAT,
  ],
  [
    'compat: a moved rule passes',
    'packages/core/src/contract/compat.ts',
    'if (kept[index] === line) {',
    'if (kept.includes(line)) {',
    COMPAT,
  ],
  [
    'serve: an unshown plan keeps its token',
    'packages/cli/src/serve.ts',
    'const slim: Record<string, unknown> = { ...unasked, ...told, dataOmitted: true };',
    'const slim: Record<string, unknown> = { ...withoutData, dataOmitted: true };',
    SERVE,
  ],
  [
    'serve: status does not shed',
    'packages/cli/src/serve.ts',
    '        slim: slimStatusResult,\n',
    '',
    SERVE,
  ],
  [
    'serve: a ref that lost its seal is taken under grease',
    'packages/cli/src/serve.ts',
    "if (isPlainObject(ref) && !Object.hasOwn(ref, 'seal') && issued.has(saysOf(ref))) {",
    "if (isPlainObject(ref) && !Object.hasOwn(ref, 'seal') && issued.has('never')) {",
    SERVE,
  ],
  [
    'serve: a byte order mark is swallowed',
    'packages/cli/src/serve.ts',
    "new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })",
    "new TextDecoder('utf-8', { fatal: true })",
    SERVE,
  ],
  [
    'serve: the response limit counts the line feed',
    'packages/cli/src/serve.ts',
    'Buffer.byteLength(line) - 1 <= limits.maxResponseBytes',
    'Buffer.byteLength(line) <= limits.maxResponseBytes',
    SERVE,
  ],
  [
    'serve: a method that is not a string is reported as undefined',
    'packages/cli/src/serve.ts',
    ": 'method must be a string';",
    ": 'unknown method: undefined';",
    SERVE,
  ],
  [
    'queries: an id two subagents share picks the first',
    'packages/cli/src/queries.ts',
    'return found.length === 1 ? found[0] : null;',
    'return found[0];',
    SELECT,
  ],
  [
    'queries: actions are about the root session',
    'packages/cli/src/queries.ts',
    'resolveCommandActions(sessionThatRan(loaded, fact), view, output, { surface })',
    'resolveCommandActions(loaded.session, view, output, { surface })',
    SELECT,
  ],
  [
    'claude: output is looked up by id alone',
    'packages/node/src/claude.ts',
    '(c) => c.ref.itemId === ref.itemId && c.ref.session === ref.session',
    '(c) => c.ref.itemId === ref.itemId',
    SELECT,
  ],
  [
    'claude: a subagent that cannot be named is served as its parent',
    'packages/node/src/claude.ts',
    'if (subMat.session.uri === mat.session.uri) {',
    'if (subMat.session.uri === undefined) {',
    SELECT,
  ],
  [
    'claude: subagents in directory order',
    'packages/node/src/claude.ts',
    '    subagents.sort(byStart);\n',
    '',
    SELECT,
  ],
  [
    'view: background hides a failure',
    'packages/core/src/view.ts',
    "return phase.background && phase.outcome === 'ok' ? 'background' : phase.outcome;",
    "return phase.background ? 'background' : phase.outcome;",
    FOLD,
  ],
  [
    'actions: a copy of the command claims a raw form',
    'packages/core/src/actions.ts',
    '        inline: sanitizeDisplayText(cmdView.command),\n' +
      '        complete: true,\n' +
      '        rawAvailable: false,',
    '        inline: sanitizeDisplayText(cmdView.command),\n' +
      '        complete: true,\n' +
      '        rawAvailable: true,',
    KIT,
  ],
  [
    'grease: the added action can be taken',
    'packages/core/src/contract/grease.ts',
    "availability: { ok: false, reason: 'unsupported' },",
    'availability: { ok: true },',
    KIT,
  ],
  [
    'grease: no action is added',
    'packages/core/src/contract/grease.ts',
    "const extra = defName(items['$ref']) === ACTION_DEF ? this.action(items, value) : null;",
    'const extra = null;',
    KIT,
  ],
  [
    'grease: an added action is not recognised',
    'packages/core/src/contract/grease.ts',
    "  if (!isObject(value) || !isGreaseName(value['id'])) {\n    return false;\n  }",
    "  if (!isObject(value) || !isGreaseName(value['id']) || value !== null) {\n" +
      '    return false;\n' +
      '  }',
    KIT,
  ],
  [
    'grease: stripGrease keeps added actions',
    'packages/core/src/contract/grease.ts',
    'return value.filter((entry) => !isGreaseAction(entry)).map(stripGrease);',
    'return value.map(stripGrease);',
    KIT,
  ],
  [
    'python kit: added actions are not dropped',
    'contract/kit/replay.py',
    '        return [drop_grease_actions(entry) for entry in value if not is_grease_action(entry)]',
    '        return [drop_grease_actions(entry) for entry in value]',
    KIT,
  ],
  [
    'authority: an earlier revision is planned as the working spec',
    'packages/node/src/authority/execute.ts',
    '        ? await provider.plan(record.specRoot, cancel, earlier)',
    '        ? await provider.plan(record.specRoot, cancel)',
    AUTHORITY,
  ],
  [
    'authority: no spec_dirty check just before the claim',
    'packages/node/src/authority/execute.ts',
    'const overwritten = earlier === undefined ? null : await workingSpecHeld(ctx);',
    'const overwritten = earlier === undefined ? null : [...(await provider.specFiles(record.specRoot))];',
    AUTHORITY,
  ],
  [
    'terraform: a plan of the scratch copy is not refused',
    'packages/node/src/infra/terraform.ts',
    '        if (leaked) {',
    '        if (leaked && false) {',
    TERRAFORM,
  ],
  [
    'authority: our pid is taken for this process whatever its start time',
    'packages/node/src/authority/execute.ts',
    '    if (isThisProcess(pid, recordedStart)) {',
    '    if (pid === process.pid) {',
    AUTHORITY,
  ],
  [
    'confirm: a presented token is not spent',
    'packages/node/src/infra/confirm.ts',
    '  try {\n    unlinkSync(path);\n  } catch {\n    // Another caller presented it first.',
    '  try {\n    void path;\n  } catch {\n    // Another caller presented it first.',
    AUTHORITY,
  ],
  [
    'compat: what sits beside the name of a union member is not compared',
    'packages/core/src/contract/compat.ts',
    '      this.node(was[index] as SchemaNode, counterpart, `${path}/oneOf/${index}`);\n',
    '',
    COMPAT,
  ],
  [
    'compat: a new property in a ref shape passes unreviewed',
    'packages/core/src/contract/compat.ts',
    'if (!reviewed.has(at)) {',
    'if (reviewed.has(at)) {',
    COMPAT,
  ],
  [
    'serve: a member name twice is a request',
    'packages/cli/src/serve.ts',
    'if (repeated !== undefined) {',
    'if (repeated === "never") {',
    SERVE,
  ],
  [
    'serve: a name with an escape is compared as written',
    'packages/cli/src/serve.ts',
    'const name = escaped\n',
    'const name = false\n',
    SERVE,
  ],
  [
    'serve: an id with a lone surrogate is a request',
    'packages/cli/src/serve.ts',
    "if (typeof id === 'string' && LONE_SURROGATE.test(id)) {",
    "if (typeof id === 'string' && LONE_SURROGATE.test('')) {",
    SERVE,
  ],
  [
    'authority: a plan shows the address as the provider gave it',
    'packages/node/src/authority/execute.ts',
    'const address = sanitizeDisplayLine(change.address);',
    'const address = change.address;',
    SERVE,
  ],
  [
    'authority: a plan shows the summary as the provider gave it',
    'packages/node/src/authority/execute.ts',
    'summary: sanitizeDisplayLine(change.summary) };',
    'summary: change.summary };',
    SERVE,
  ],
  [
    'authority: a delete is named as the provider gave it',
    'packages/node/src/authority/execute.ts',
    '.map((change) => sanitizeDisplayLine(change.address));',
    '.map((change) => change.address);',
    SERVE,
  ],
  [
    'authority: a refusal quotes a provider as it was',
    'packages/node/src/authority/execute.ts',
    '{ detail: sanitizeDisplayText(detail) }',
    '{ detail }',
    SERVE,
  ],
  [
    'authority: a failed apply quotes its log as it was',
    'packages/node/src/authority/execute.ts',
    'detail: sanitizeDisplayText(applied.log.slice(-4000)),',
    'detail: applied.log.slice(-4000),',
    SERVE,
  ],
  [
    'authority: a revision shows its log as it was',
    'packages/node/src/authority/execute.ts',
    '{ detail: sanitizeDisplayText(outcome.detail) }',
    '{ detail: outcome.detail }',
    SERVE,
  ],
  [
    'codex: the model output of a call overrides the client record of it',
    'packages/core/src/fold/codex.ts',
    '  if (state.nativeSettled.has(id)) {\n    return;\n  }\n',
    '',
    CODEX_FOLD,
  ],
  [
    'codex: identity from any session_meta, not only ordinal 0',
    'packages/core/src/fold/codex.ts',
    '  if (ordinal !== 0) {',
    '  if (ordinal === undefined) {',
    CODEX_FOLD,
  ],
  [
    'codex: any phased message is the last answer, commentary too',
    'packages/core/src/fold/codex.ts',
    "  if (phase === 'final_answer') {",
    "  if (phase !== 'unknown') {",
    CODEX_FOLD,
  ],
  [
    'codex: injected user parts are a prompt',
    'packages/core/src/fold/codex.ts',
    'const written = contentParts(content).filter((part) => !isInjectedPart(part));',
    'const written = contentParts(content);',
    CODEX_FOLD,
  ],
  [
    'listing: the first files by mtime are the most recently active',
    'packages/node/src/listing.ts',
    'insertRanked(kept, { row, at: row.lastActivityAtMs ?? candidate.mtimeMs }, limit);',
    'insertRanked(kept, { row, at: candidate.mtimeMs }, limit);',
    LISTING,
  ],
  [
    'listing: no slack between a file mtime and its activity',
    'packages/node/src/listing.ts',
    'const MTIME_SLACK_MS = 5 * 60_000;',
    'const MTIME_SLACK_MS = 0;',
    LISTING,
  ],
  [
    'codex: a status the fold does not know settles as ok',
    'packages/core/src/fold/codex.ts',
    "if (status !== undefined && status !== 'completed' && !failed) {",
    'if (false) {',
    CODEX_FOLD,
  ],
  [
    'view: output is complete only as long as its cleaned preview',
    'packages/core/src/view.ts',
    'givenUnitsOf(text, hasSplit) >= factUnits',
    'preview.length >= factUnits',
    SHELL,
  ],
  [
    'terraform: an output is counted in the plan summary',
    'packages/node/src/authority/execute.ts',
    'if (entry.output) {',
    'if (false) {',
    TERRAFORM,
  ],
  [
    'cli: an installed bin, a symlink, is not the entry point',
    'packages/cli/src/cli.ts',
    'return realpathSync(argvPath) === realpathSync(fileURLToPath(import.meta.url));',
    'return argvPath === fileURLToPath(import.meta.url);',
    CLI,
  ],
];

/**
 * Runs `argv` in its own process group. Past `deadlineMs` the whole group is killed, so a
 * hung test cannot leave its children running. Resolves the exit code, or null on a kill.
 * `env` is added to this process's environment.
 */
function runGroup(argv, deadlineMs, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...env },
    });

    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      killGroup(child.pid);
    }, deadlineMs);

    child.on('exit', (code) => {
      clearTimeout(timer);

      // Whatever the test started and left behind goes with it.
      killGroup(child.pid);
      resolve(killed ? null : code);
    });
  });
}

function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

function isTreeClean() {
  const status = spawnSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf8' });

  return status.status === 0 && status.stdout.trim() === '';
}

async function main() {
  if (!isTreeClean()) {
    console.error('mutants: the checkout has uncommitted changes; commit or stash them first');
    process.exit(2);
  }

  const only = process.argv.slice(2);
  const chosen = MUTANTS.filter(
    ([name]) => only.length === 0 || only.some((w) => name.includes(w))
  );
  const survived = [];

  let restore = null;

  const onSignal = (signal) => {
    restore?.();
    console.error(`mutants: stopped by ${signal}; files restored`);
    process.exit(130);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  for (const [name, path, text, replacement, testFile] of chosen) {
    const file = join(ROOT, path);
    const original = readFileSync(file, 'utf8');
    const found = original.split(text).length - 1;

    if (found !== 1) {
      console.log(`SKIP      ${name}: the text is there ${found} times`);
      survived.push(name);

      continue;
    }

    restore = () => writeFileSync(file, original);

    try {
      writeFileSync(file, original.replace(text, replacement));

      const built = await runGroup(['pnpm', 'build'], BUILD_DEADLINE_MS);

      if (built !== 0) {
        console.log(`killed    ${name} (by the build)`);

        continue;
      }

      // The group is dead when runGroup resolves, so nothing still writes in the scratch.
      const scratch = createRunScratch();
      let tested;

      try {
        tested = await runGroup(
          [process.execPath, '--test', `--test-timeout=${TEST_TIMEOUT_MS}`, testFile],
          TEST_DEADLINE_MS,
          scratch.env
        );
      } finally {
        scratch.remove();
      }

      if (tested === 0) {
        console.log(`SURVIVED  ${name}`);
        survived.push(name);
      } else {
        console.log(`killed    ${name}${tested === null ? ' (by the deadline)' : ''}`);
      }
    } finally {
      restore();
      restore = null;
    }
  }

  await runGroup(['pnpm', 'build'], BUILD_DEADLINE_MS);

  console.log(`${chosen.length} mutants, ${survived.length} survived`);

  for (const name of survived) {
    console.log(`  ${name}`);
  }

  process.exit(survived.length === 0 ? 0 : 1);
}

await main();
