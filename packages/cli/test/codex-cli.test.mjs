import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertDocument } from '../../core/test/helpers/contract.mjs';
import {
  CHILD,
  MAIN,
  OVERSIZE,
  OVERSIZED_UNITS,
  PARENT,
  SWITCH,
  USER_FORK,
  writeCodexRoot,
} from '../../core/test/fixtures/codex/rollouts.mjs';
import { runCli, serve } from '../dist/cli.js';
import { createFixtureRoot } from './helpers/fixture-root.mjs';
import { inProcess } from './helpers/serve-client.mjs';

/**
 * `ae` and `ae serve` on Codex threads: the same verbs, the same documents, the same wire,
 * and a root that holds both harnesses listed as one.
 */

function codexRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-cli-codex-'));
  const paths = writeCodexRoot(root);

  t.after(() => rmSync(root, { recursive: true, force: true }));

  return { root, paths };
}

/** A Claude root with a Codex home written into it: `projects/` and `sessions/` side by side. */
function mixedRoot(t) {
  const claude = createFixtureRoot();
  const paths = writeCodexRoot(claude.root);

  t.after(() => rmSync(claude.root, { recursive: true, force: true }));

  return { ...claude, paths };
}

function invoke(args, root) {
  let stdout = '';
  let stderr = '';
  let copied = null;

  const code = runCli(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    clipboard: (text) => {
      copied = text;

      return { ok: true };
    },
    roots: [root],
  });

  return { code, stdout, stderr, copied };
}

function json(verb, args, root) {
  const res = invoke([...args, '--json'], root);

  assert.equal(res.code, 0, res.stderr);

  return assertDocument(verb, res.stdout);
}

test('ae sessions --harness codex lists threads by their names, as the contract says', (t) => {
  const { root } = codexRoot(t);
  const doc = json('sessions', ['sessions', '--harness', 'codex', '--limit', '10'], root);
  const ids = doc.sessions.map((row) => row.nativeId);

  assert.equal(ids.includes(CHILD), false, 'a subagent thread is listed through its parent');
  assert.deepEqual([...ids].sort(), [MAIN, OVERSIZE, PARENT, SWITCH, USER_FORK].sort());
  assert.ok(doc.sessions.every((row) => row.uri === `agent://codex/${row.nativeId}`));

  const text = invoke(['sessions', '--harness', 'codex'], root);

  assert.match(text.stdout, /codex +Legacy checks thread \(\/work\/legacy\)/);
  assert.equal(invoke(['sessions', '--harness', 'gemini'], root).code, 2);
});

test('a root with both harnesses lists them as one, newest first, and --harness picks one', (t) => {
  const { root } = mixedRoot(t);
  const all = json('sessions', ['sessions', '--limit', '20'], root).sessions;
  const times = all.map((row) => row.lastActivityAtMs);

  assert.deepEqual(new Set(all.map((row) => row.harness)), new Set(['claude', 'codex']));
  assert.deepEqual(
    times,
    [...times].sort((a, b) => b - a)
  );
  assert.equal(json('sessions', ['sessions', '--limit', '2'], root).sessions.length, 2);

  const claude = json('sessions', ['sessions', '--harness', 'claude'], root).sessions;

  assert.deepEqual(
    claude.map((row) => row.harness),
    ['claude']
  );
});

test('ae commands names a thread by id, prefix, uri or path, and prints the contract', (t) => {
  const { root, paths } = codexRoot(t);
  const byId = json('commands', ['commands', MAIN], root);

  assert.equal(byId.session.harness, 'codex');
  assert.equal(byId.session.nativeId, MAIN);
  assert.deepEqual(
    byId.commands.map((row) => [row.index, row.command.command, row.command.exitCode]),
    [
      [1, 'ls -la', 0],
      [2, 'cat missing.txt', 1],
    ]
  );
  assert.equal(byId.commands[0].command.cwd, '/work/demo app');
  assert.equal(byId.commands[0].command.whatItIs.source, 'commentary');
  assert.equal(byId.commands[0].command.whatItIs.text, 'Listing the files first.');

  for (const selector of [MAIN.slice(0, 4), `agent://codex/${MAIN}`, paths[MAIN]]) {
    assert.deepEqual(json('commands', ['commands', selector], root), byId, selector);
  }

  const failed = json('commands', ['commands', MAIN, '--failed'], root).commands;

  assert.deepEqual(
    failed.map((row) => row.index),
    [2]
  );
});

test('copy-cmd copies the script, and copy-out the output without the exec header', (t) => {
  const { root } = codexRoot(t);
  const cmd = invoke(['copy-cmd', MAIN, '1', '--stdout'], root);

  assert.equal(cmd.code, 0, cmd.stderr);
  assert.equal(cmd.stdout, 'ls -la\n');

  const legacy = invoke(['copy-out', SWITCH, '1', '--stdout'], root);

  assert.equal(legacy.code, 0, legacy.stderr);
  assert.equal(legacy.stdout, 'FAIL one test\n');

  const clip = invoke(['copy-out', SWITCH, 'call-B1'], root);

  assert.equal(clip.code, 0, clip.stderr);
  assert.equal(clip.copied, 'PASS\n');

  const big = invoke(['copy-out', OVERSIZE, '1', '--stdout'], root);

  assert.equal(big.code, 0, big.stderr);
  assert.equal(big.stdout.length, OVERSIZED_UNITS);

  const clipped = invoke(['copy-out', OVERSIZE, 'call-clip-1', '--stdout'], root);

  assert.equal(clipped.code, 0, clipped.stderr);
  assert.match(clipped.stderr, /partial/);
});

test('explain and doctor work on Codex threads, and a fork goes out as a promised lineage', (t) => {
  const { root } = mixedRoot(t);
  const explained = json('explain', ['explain', MAIN, '2'], root);

  assert.equal(explained.command.stateLabel, 'failed');
  assert.equal(explained.command.exitCode, 1);
  assert.ok(explained.actions.some((action) => action.id === 'copyOutput'));

  const doctor = json('doctor', ['doctor', '--recent', '20'], root);

  assert.equal(doctor.conservationOk, true);
  assert.equal(doctor.filesScanned, 6, 'one Claude transcript and five Codex threads');

  // A fork's lineage is experimental in revision 1, so the wire carries `root` for it.
  const fork = json('commands', ['commands', USER_FORK], root);

  assert.deepEqual(fork.session.lineage, { kind: 'root' });

  const child = json('commands', ['commands', CHILD], root);

  assert.deepEqual(child.session.lineage, {
    kind: 'subagent',
    agentId: CHILD,
    parent: { session: `agent://codex/${PARENT}`, turnId: 'turn-p1', itemId: 'call-spawn-1' },
  });

  const withSubagents = json('commands', ['commands', PARENT, '--subagents'], root);

  assert.deepEqual(
    withSubagents.commands.map((row) => [row.command.sessionUri, row.index]),
    [
      [`agent://codex/${PARENT}`, 1],
      [`agent://codex/${CHILD}`, 1],
    ]
  );
});

test('ae serve reads Codex threads with the methods and shapes it already has', async (t) => {
  const { root, sid } = mixedRoot(t);
  const client = inProcess(serve, { roots: [root] });
  const uri = `agent://codex/${SWITCH}`;

  const listed = await client.call('sessions', { limit: 20 });

  assert.ok(listed.sessions.some((row) => row.uri === uri));
  assert.ok(listed.sessions.some((row) => row.nativeId === sid));

  // A request may keep one harness; one the server does not read lists none, and a name no
  // harness has is not a request.
  const codexOnly = await client.call('sessions', { limit: 20, harness: 'codex' });
  const claudeOnly = await client.call('sessions', { limit: 20, harness: 'claude' });
  const unread = await client.call('sessions', { harness: 'antigravity' });
  const unknown = await client.send('sessions', { harness: 'gemini' });

  assert.ok(codexOnly.sessions.length > 0);
  assert.ok(codexOnly.sessions.every((row) => row.harness === 'codex'));
  assert.deepEqual(
    claudeOnly.sessions.map((row) => row.nativeId),
    [sid]
  );
  assert.deepEqual(unread.sessions, []);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'bad_params');

  const commands = await client.call('commands', { session: uri });

  assert.equal(commands.session.uri, uri);
  assert.equal(commands.commands.length, 5);

  const output = await client.call('output', { session: uri, command: '1' });

  assert.equal(output.text, 'FAIL one test\n');

  const explained = await client.call('explain', {
    session: SWITCH.slice(0, 4),
    command: '=call-B1',
  });

  assert.equal(explained.command.exitCode, 0);

  const doctor = await client.call('doctor', { recent: 20 });

  assert.equal(doctor.conservationOk, true);

  // A prefix both harnesses could match names neither; an unknown id names nothing.
  const missing = await client.send('commands', { session: 'ffff0000' });

  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'not_found');

  client.input.end();
  await client.server.done;
});
