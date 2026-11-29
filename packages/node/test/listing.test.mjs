import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeCodexRoot } from '../../core/test/fixtures/codex/rollouts.mjs';
import { ClaudeTranscriptAdapter, CodexThreadAdapter, mostRecentlyActive } from '../dist/index.js';

const HOUR_MS = 60 * 60_000;
const BASE_MS = Date.parse('2026-11-20T12:00:00.000Z');

function tempRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  return root;
}

function setMtime(path, ms) {
  utimesSync(path, new Date(ms), new Date(ms));
}

/** One Claude session whose only activity is a prompt at `atMs`, its file stamped then too. */
function writeClaudeSession(root, sid, atMs) {
  const dir = join(root, 'projects', '-Users-dev-app');
  const path = join(dir, `${sid}.jsonl`);
  const prompt = {
    type: 'user',
    uuid: `${sid}-u1`,
    parentUuid: null,
    isSidechain: false,
    sessionId: sid,
    cwd: '/Users/dev/app',
    timestamp: new Date(atMs).toISOString(),
    message: { role: 'user', content: `Prompt for ${sid}` },
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `${JSON.stringify(prompt)}\n`);
  setMtime(path, atMs);

  return path;
}

function candidate(id, mtimeMs, activityMs) {
  return { id, mtimeMs, activityMs };
}

function summarizeAll(c) {
  return { id: c.id, lastActivityAtMs: c.activityMs };
}

test('the most recently active rows come back newest first, not the newest files', () => {
  const candidates = [
    candidate('touched', BASE_MS + 3 * HOUR_MS, BASE_MS),
    candidate('active', BASE_MS + 2 * HOUR_MS, BASE_MS + 2 * HOUR_MS),
    candidate('middle', BASE_MS + HOUR_MS, BASE_MS + HOUR_MS),
  ];
  const ids = (limit) => mostRecentlyActive(candidates, limit, summarizeAll).map((row) => row.id);

  assert.deepEqual(ids(1), ['active']);
  assert.deepEqual(ids(2), ['active', 'middle']);
  assert.deepEqual(ids(5), ['active', 'middle', 'touched']);
  assert.deepEqual(ids(0), []);
});

test('the scan stops at the first file older than the cut, and skips rows not listed', () => {
  const read = [];
  const candidates = [
    candidate('hidden', BASE_MS + 4 * HOUR_MS, BASE_MS + 4 * HOUR_MS),
    candidate('first', BASE_MS + 3 * HOUR_MS, BASE_MS + 3 * HOUR_MS),
    candidate('within-slack', BASE_MS + 3 * HOUR_MS - 60_000, BASE_MS + 3 * HOUR_MS + 60_000),
    candidate('past-cut', BASE_MS, BASE_MS),
  ];
  const rows = mostRecentlyActive(candidates, 1, (c) => {
    read.push(c.id);

    return c.id === 'hidden' ? null : summarizeAll(c);
  });

  assert.deepEqual(
    rows.map((row) => row.id),
    ['within-slack']
  );
  assert.deepEqual(read, ['hidden', 'first', 'within-slack']);
});

test('a row with no stamped activity ranks by its file mtime', () => {
  const candidates = [
    candidate('unstamped', BASE_MS + 2 * HOUR_MS, null),
    candidate('stamped', BASE_MS + HOUR_MS, BASE_MS + HOUR_MS),
  ];
  const rows = mostRecentlyActive(candidates, 2, summarizeAll);

  assert.deepEqual(
    rows.map((row) => row.id),
    ['unstamped', 'stamped']
  );
});

test('a Claude session renamed later does not push out one more recently active', (t) => {
  const root = tempRoot(t, 'agentic-listing-claude-');
  const older = writeClaudeSession(root, 'sess-older', BASE_MS);

  writeClaudeSession(root, 'sess-active', BASE_MS + HOUR_MS);

  // A rename appends a title line: the file is written, but nothing in the session happened.
  appendFileSync(older, `${JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' })}\n`);
  setMtime(older, BASE_MS + 2 * HOUR_MS);

  const adapter = new ClaudeTranscriptAdapter({ roots: [root] });
  const ids = (opts) => adapter.listSessions(opts).map((row) => row.nativeId);

  assert.deepEqual(ids({ limit: 1 }), ['sess-active']);
  assert.deepEqual(ids({ limit: 5 }), ['sess-active', 'sess-older']);
  assert.deepEqual(ids({ limit: 1, project: 'renamed' }), ['sess-older']);
});

test('a Codex thread touched later does not push out one more recently active', (t) => {
  const root = tempRoot(t, 'agentic-listing-codex-');
  const paths = writeCodexRoot(root);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const all = adapter.listSessions({ limit: 50 });
  const stamped = all.filter((row) => row.lastActivityAtMs !== null);

  assert.ok(stamped.length >= 2, 'the fixture has two threads with stamped activity');

  // Every file stamped at its own last activity, as a writer leaves it.
  for (const row of all) {
    setMtime(row.sourcePath, row.lastActivityAtMs ?? BASE_MS);
  }

  const byActivity = [...stamped].sort((a, b) => b.lastActivityAtMs - a.lastActivityAtMs);
  const active = byActivity[0];
  const touched = byActivity[byActivity.length - 1];

  assert.ok(Object.values(paths).includes(touched.sourcePath));
  setMtime(touched.sourcePath, active.lastActivityAtMs + 2 * HOUR_MS);

  const rows = adapter.listSessions({ limit: 1 });

  assert.deepEqual(
    rows.map((row) => row.nativeId),
    [active.nativeId]
  );

  const everything = adapter.listSessions({ limit: 50 });
  const activities = everything.map((row) => row.lastActivityAtMs ?? BASE_MS);

  assert.deepEqual(
    activities,
    [...activities].sort((a, b) => b - a)
  );
});
