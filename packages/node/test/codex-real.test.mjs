import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { checkConservation } from '@turnfold/core';
import { codexFold, materializeCodexFold } from '@turnfold/core/fold';
import {
  CodexThreadAdapter,
  discoverRolloutFiles,
  foldBufferWithChunks,
  foldFileIncremental,
} from '../dist/index.js';

/**
 * The Codex fold against this machine's real rollouts, read where Codex keeps them and
 * nowhere else. Skipped when there are none. Rollouts carry account and user ids, so a
 * failure names a file by its place in the list, never by its name or its content.
 */

const SESSIONS = join(process.env['CODEX_HOME'] || join(homedir(), '.codex'), 'sessions');
const HAS_REAL = existsSync(SESSIONS);
const ROLLOUT_RE = /^rollout-.*\.jsonl(\.zst)?$/;

/** Compressed rollouts folded per run: enough to cover pre-0.171 threads, bounded in time. */
const COMPRESSED_SAMPLE = 60;

function rolloutFiles(compressed) {
  const out = [];

  const walk = (dir, depth) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);

      if (ROLLOUT_RE.test(name)) {
        if (name.endsWith('.zst') === compressed) {
          out.push(path);
        }
      } else if (depth < 4 && statSync(path).isDirectory()) {
        walk(path, depth + 1);
      }
    }
  };

  walk(SESSIONS, 0);

  return out.sort();
}

/** The ordinal a fork's own rows start at: those before it are the history it copied. */
function copiedHistoryEnd(lines) {
  let first;

  try {
    first = JSON.parse(lines[0]);
  } catch {
    return 0;
  }

  if (first?.type !== 'session_meta' || first.ordinal !== 0) {
    return 0;
  }

  return first.payload?.subagent_history_start_ordinal ?? 0;
}

/**
 * The command calls a file holds, counted the naive way: every id either stream gives a
 * command, outside the history a fork copied. The fold must account for each exactly once.
 */
function naiveCommandIds(text) {
  const lines = text.split('\n').filter((line) => line.length > 0);
  const ids = new Set();
  const copiedBefore = copiedHistoryEnd(lines);

  for (const line of lines) {
    if (!line.includes('CommandExecution') && !line.includes('exec_command')) {
      continue;
    }

    let row;

    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }

    if (row.ordinal < copiedBefore) {
      continue;
    }

    const payload = row.payload ?? {};

    if (payload.type === 'item_completed' && payload.item?.type === 'CommandExecution') {
      ids.add(payload.item.id);
    } else if (
      row.type === 'response_item' &&
      payload.type === 'function_call' &&
      payload.name === 'exec_command'
    ) {
      ids.add(payload.call_id);
    }
  }

  return ids;
}

/** Each command id once in the fold, in exactly one turn, and the naive count matched. */
function assertAccounted(state, text, label) {
  const mat = materializeCodexFold(state);
  const ids = mat.commands.map((cmd) => cmd.ref.itemId);
  const owners = new Map();

  assert.equal(checkConservation(mat.diagnostics), true, `${label}: conservation`);
  assert.equal(new Set(ids).size, ids.length, `${label}: a command id folded twice`);

  for (const turn of mat.turns) {
    for (const itemId of turn.itemIds) {
      owners.set(itemId, (owners.get(itemId) ?? 0) + 1);
    }
  }

  for (const id of ids) {
    assert.equal(owners.get(id), 1, `${label}: a command in ${owners.get(id) ?? 0} turns`);
  }

  const naive = naiveCommandIds(text);

  assert.equal(ids.length, naive.size, `${label}: commands folded vs calls in the file`);

  for (const id of ids) {
    assert.ok(naive.has(id), `${label}: a folded command no call in the file names`);
  }

  return mat;
}

/** Loads threads newest first until one ran a command. */
function firstWithCommand(adapter) {
  for (const entry of discoverRolloutFiles()) {
    const loaded = adapter.loadSession(entry.path);

    if (loaded.commands.length > 0) {
      return loaded;
    }
  }

  return null;
}

/**
 * The client's `AgentMessage` ids per turn, outside a fork's copied history. Each is one
 * assistant message in the fold, whatever id or extra markup the model's copy carries.
 */
function clientMessageIds(text) {
  const lines = text.split('\n').filter((line) => line.length > 0);
  const byTurn = new Map();
  const copiedBefore = copiedHistoryEnd(lines);

  for (const line of lines) {
    if (!line.includes('AgentMessage')) {
      continue;
    }

    let row;

    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }

    const payload = row.payload ?? {};

    if (row.ordinal < copiedBefore || payload.type !== 'item_completed') {
      continue;
    }

    if (payload.item?.type === 'AgentMessage') {
      const ids = byTurn.get(payload.turn_id) ?? new Set();

      ids.add(payload.item.id);
      byTurn.set(payload.turn_id, ids);
    }
  }

  return byTurn;
}

const CITATION = '<oai-mem-citation>';

/** The client's own copies of messages that hold the citation tag, because they talk about it. */
function clientCitationTexts(text) {
  const texts = new Set();

  for (const line of text.split('\n')) {
    if (!line.includes('AgentMessage') || !line.includes(CITATION)) {
      continue;
    }

    const item = JSON.parse(line).payload?.item;

    if (item?.type === 'AgentMessage') {
      texts.add(item.content.map((part) => part.text ?? '').join(''));
    }
  }

  return texts;
}

/** Each client message once, and no message showing citation markup the client's copy lacks. */
function assertMessagesOnce(mat, text, label) {
  const messages = mat.items.filter((item) => item.kind === 'assistant_message');
  const folded = new Map();

  const shown = clientCitationTexts(text);

  assert.ok(
    messages.every((m) => !m.text.includes(CITATION) || shown.has(m.text)),
    `${label}: a message shows citation markup the client's copy lacks`
  );

  for (const message of messages) {
    folded.set(message.ref.turnId, (folded.get(message.ref.turnId) ?? 0) + 1);
  }

  let count = 0;

  for (const [turnId, ids] of clientMessageIds(text)) {
    assert.equal(folded.get(turnId) ?? 0, ids.size, `${label}: messages in a turn vs the client's`);
    count += ids.size;
  }

  return count;
}

/** A seeded generator, so a failing chunking can be run again from its seed. */
function chunkSchedule(seed) {
  let x = seed >>> 0 || 1;
  const sizes = [];

  for (let i = 0; i < 16; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    sizes.push(1 + ((x >>> 0) % 9973));
  }

  return sizes;
}

test(
  'every real rollout folds, conserves its lines and accounts for each command and message once',
  {
    skip: HAS_REAL ? false : 'no ~/.codex/sessions on this machine',
  },
  () => {
    const files = rolloutFiles(false);
    let commands = 0;
    let messages = 0;

    assert.ok(files.length > 0);

    files.forEach((path, at) => {
      const label = `rollout ${at + 1} of ${files.length}`;
      const { state } = foldFileIncremental(path, codexFold);

      // The checks below read a file as one string, and Node caps how long that can be.
      if (statSync(path).size > constants.MAX_STRING_LENGTH) {
        return;
      }

      const text = readFileSync(path, 'utf8');
      const mat = assertAccounted(state, text, label);

      commands += mat.commands.length;
      messages += assertMessagesOnce(mat, text, label);
    });

    assert.ok(commands > 0, 'some real rollout ran a command');
    assert.ok(messages > 0, 'some real rollout has a client message');
  }
);

test(
  'compressed (pre-0.171) rollouts fold the model-only stream the same way',
  {
    skip: HAS_REAL ? false : 'no ~/.codex/sessions on this machine',
  },
  (t) => {
    const files = rolloutFiles(true);

    if (files.length === 0) {
      t.skip('no compressed rollouts on this machine');

      return;
    }

    const every = Math.max(1, Math.floor(files.length / COMPRESSED_SAMPLE));
    const sample = files.filter((_, at) => at % every === 0).slice(0, COMPRESSED_SAMPLE);
    let commands = 0;

    assert.ok(sample.length > 0, 'the sample holds a compressed rollout');

    sample.forEach((path, at) => {
      const bytes = zstdDecompressSync(readFileSync(path));
      const { state } = foldBufferWithChunks(bytes, codexFold, [bytes.length]);
      const text = bytes.toString('utf8');

      commands += assertAccounted(state, text, `compressed rollout ${at + 1}`).commands.length;
    });

    assert.ok(commands > 0, 'some compressed rollout ran a command');
  }
);

test(
  'a sample of real rollouts folds the same under random chunkings',
  {
    skip: HAS_REAL ? false : 'no ~/.codex/sessions on this machine',
  },
  (t) => {
    const sizes = rolloutFiles(false).map((path) => ({ path, size: statSync(path).size }));
    const sample = sizes.filter((file) => file.size > 50_000 && file.size < 4_000_000).slice(0, 4);
    const seed = Date.now() % 1_000_000;

    if (sample.length === 0) {
      t.skip('no rollout between 50 KB and 4 MB on this machine');

      return;
    }

    sample.forEach(({ path }, at) => {
      const bytes = readFileSync(path);
      const whole = materializeCodexFold(
        foldBufferWithChunks(bytes, codexFold, [bytes.length]).state
      );

      for (let round = 0; round < 3; round++) {
        const schedule = chunkSchedule(seed + at * 31 + round);
        const chunked = materializeCodexFold(
          foldBufferWithChunks(bytes, codexFold, schedule).state
        );

        assert.deepEqual(chunked, whole, `sample ${at + 1}, seed ${seed + at * 31 + round}`);
      }
    });
  }
);

test(
  'the adapter lists, loads and reads output from real threads',
  {
    skip: HAS_REAL ? false : 'no ~/.codex/sessions on this machine',
  },
  () => {
    const adapter = new CodexThreadAdapter();
    const rows = adapter.listSessions({ limit: 5 });

    assert.ok(rows.length > 0);
    assert.ok(rows.every((row) => row.harness === 'codex' && row.sourcePath !== null));

    const withCommand = firstWithCommand(adapter);

    // The first test asserts some real rollout ran a command, so one is always found here.
    assert.ok(withCommand, 'a real thread with a command');

    const [first] = withCommand.commands;
    const out = adapter.readCommandOutput(withCommand, first.ref);

    assert.equal(out.ok, true, out.reason);
    assert.equal(adapter.resolveSessionId(withCommand.session.nativeId), withCommand.sourcePath);
  }
);
