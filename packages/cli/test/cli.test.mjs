import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertDocument } from '../../core/test/helpers/contract.mjs';
import { runCli } from '../dist/cli.js';
import { createFixtureRoot } from './helpers/fixture-root.mjs';

function invoke(args, root) {
  let stdout = '';
  let stderr = '';
  let copied = null;
  const code = runCli(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    clipboard: (t) => {
      copied = t;

      return { ok: true };
    },
    roots: [root],
  });

  return { code, stdout, stderr, copied };
}

test('ae CLI end-to-end: sessions, commands, copy-cmd, copy-out, explain, doctor', () => {
  const { root, sid } = createFixtureRoot();

  try {
    // 1. sessions --json
    const sRes = invoke(['sessions', '--limit', '5', '--json'], root);

    assert.equal(sRes.code, 0, sRes.stderr);
    const sJson = assertDocument('sessions', sRes.stdout);

    assert.equal(sJson.sessions.length, 1);
    assert.equal(sJson.sessions[0].title.text, 'CLI Test Session');

    // 2. commands --json, --failed, --subagents
    const cRes = invoke(['commands', sid, '--json'], root);

    assert.equal(cRes.code, 0, cRes.stderr);
    const cJson = assertDocument('commands', cRes.stdout);

    assert.equal(cJson.commands.length, 2);
    assert.equal(cJson.commands[0].index, 1);
    assert.equal(cJson.commands[0].command.effectiveCwd, '/tmp/work');
    assert.equal(cJson.commands[0].command.label, 'ls -la');

    // The index is a command's place on its branch, so a filter does not renumber it.
    const failRes = invoke(['commands', sid, '--failed', '--json'], root);
    const failed = assertDocument('commands', failRes.stdout).commands;

    assert.equal(failed.length, 1);
    assert.equal(failed[0].index, 2);

    const subRes = invoke(['commands', sid, '--subagents', '--json'], root);

    assert.equal(assertDocument('commands', subRes.stdout).commands.length, 3);

    // 3. copy-cmd copies RAW command (never stripped label!)
    const copyCmd = invoke(['copy-cmd', sid, '1', '--stdout'], root);

    assert.equal(copyCmd.code, 0);
    assert.equal(copyCmd.stdout.trim(), 'cd /tmp/work && ls -la');

    // 4. copy-out resolves full spillover and strips ESC[201~ by default, preserves with --raw
    const copyOut = invoke(['copy-out', sid, '1', '--stdout'], root);

    assert.equal(copyOut.code, 0);
    assert.equal(copyOut.stdout.includes('\x1b'), false);
    assert.ok(copyOut.stdout.includes('FULL_SPILL_LINE_1'));
    assert.ok(copyOut.stdout.includes('FULL_SPILL_LINE_2'));

    const copyOutRaw = invoke(['copy-out', sid, '1', '--raw', '--stdout'], root);

    assert.equal(copyOutRaw.code, 0);
    assert.equal(copyOutRaw.stdout.includes('\x1b[201~'), true);

    // 5. explain --json
    const expRes = invoke(['explain', sid, '1', '--json'], root);

    assert.equal(expRes.code, 0);
    const expJson = assertDocument('explain', expRes.stdout);

    assert.equal(expJson.command.whatItIs.source, 'agent_claim');
    assert.equal(expJson.command.effectiveCwd, '/tmp/work');
    assert.ok(expJson.actions.some((a) => a.id === 'copyCommand'));

    // 6. doctor --json
    const docRes = invoke(['doctor', '--recent', '10', '--json'], root);

    assert.equal(docRes.code, 0);
    const docJson = assertDocument('doctor', docRes.stdout);

    assert.equal(docJson.conservationOk, true);
    assert.equal(docJson.conservationFailures, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ae runs when started through a symlink, as an installed bin is', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-bin-'));
  const bin = join(dir, 'node_modules', '.bin');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(bin, { recursive: true });
  symlinkSync(cli, join(bin, 'ae'));

  const run = spawnSync(process.execPath, [join(bin, 'ae'), 'schema', '--revision'], {
    encoding: 'utf8',
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1\n');
});
