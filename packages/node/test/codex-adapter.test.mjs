import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkConservation } from '@nathanmauro/agentic-sdk-core';
import { codexFold, materializeCodexFold } from '@nathanmauro/agentic-sdk-core/fold';
import {
  CHILD,
  MAIN,
  OVERSIZE,
  OVERSIZED_UNITS,
  PARENT,
  SWITCH,
  ANSWERS,
  THREADS,
  answerThread,
  mainThread,
  oversizeThread,
  rolloutText,
  writeCodexRoot,
} from '../../core/test/fixtures/codex/rollouts.mjs';
import {
  CodexThreadAdapter,
  TailCursorCache,
  discoverRolloutFiles,
  foldBufferWithChunks,
  foldFileIncremental,
} from '../dist/index.js';

function codexRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-codex-'));
  const paths = writeCodexRoot(root);

  t.after(() => rmSync(root, { recursive: true, force: true }));

  return { root, paths };
}

/** Deterministic chunk schedules, 1-byte and prime sizes among them, that cut UTF-8 apart. */
const SCHEDULES = [
  [1],
  [2],
  [3],
  [5, 7, 11],
  [13, 2, 19, 1],
  [64],
  [127, 3, 53],
  [256, 1, 1, 256],
  [4093, 17],
  [65_536, 3],
];

test('Logos Property Test #1 on Codex rollouts: every chunking folds to the whole-file fold', () => {
  const threads = { ...THREADS, [ANSWERS]: answerThread };

  for (const [id, build] of Object.entries(threads)) {
    const bytes = Buffer.from(rolloutText(build()), 'utf8');
    const whole = materializeCodexFold(
      foldBufferWithChunks(bytes, codexFold, [bytes.length]).state
    );

    assert.equal(checkConservation(whole.diagnostics), true, id);

    for (const schedule of SCHEDULES) {
      const chunked = materializeCodexFold(foldBufferWithChunks(bytes, codexFold, schedule).state);

      assert.deepEqual(chunked, whole, `${id} under [${schedule.join(',')}]`);
    }
  }
});

test('a multibyte prompt survives every chunking', () => {
  const rows = mainThread();

  rows[7].payload.content[0].text = 'Fix café 😀 and 日本語';

  const bytes = Buffer.from(rolloutText(rows), 'utf8');
  const whole = materializeCodexFold(foldBufferWithChunks(bytes, codexFold, [bytes.length]).state);

  assert.equal(whole.turns[0].prompt.text, 'Fix café 😀 and 日本語');

  for (const schedule of SCHEDULES) {
    const chunked = materializeCodexFold(foldBufferWithChunks(bytes, codexFold, schedule).state);

    assert.deepEqual(chunked, whole, `[${schedule.join(',')}]`);
  }
});

test('a torn last line is pending, not malformed, and folds once it is whole', (t) => {
  const { paths } = codexRoot(t);
  const path = paths[MAIN];
  const extra = JSON.stringify({
    timestamp: '2031-03-04T11:00:00.000Z',
    ordinal: 999,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id: 'turn-a2',
      item: {
        type: 'CommandExecution',
        id: 'exec-late',
        command: ['/bin/zsh', '-lc', 'echo late'],
        cwd: 'file:///work',
        status: 'completed',
        aggregated_output: 'late\n',
        exit_code: 0,
        duration: { secs: 0, nanos: 0 },
      },
    },
  });

  appendFileSync(path, extra.slice(0, 40));

  const torn = foldFileIncremental(path, codexFold);

  assert.equal(torn.state.diag.pendingPartial, 1);
  assert.equal(torn.state.diag.malformed, 0);
  assert.equal(checkConservation(torn.state.diag), true);
  assert.equal(torn.state.items.has('exec-late'), false);

  appendFileSync(path, `${extra.slice(40)}\n`);

  const resumed = foldFileIncremental(path, codexFold, torn.cursor);
  const whole = foldFileIncremental(path, codexFold);

  assert.equal(resumed.refolded, false);
  assert.equal(resumed.state.items.get('exec-late').command, 'echo late');
  assert.deepEqual(materializeCodexFold(resumed.state), materializeCodexFold(whole.state));
});

test('sessions lists threads newest first, by their Codex names, without subagent threads', (t) => {
  const { root } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const rows = adapter.listSessions({ limit: 10 });
  const ids = rows.map((row) => row.nativeId);

  assert.equal(rows.length, 5);
  assert.equal(ids.includes(CHILD), false);
  assert.ok(rows.every((row) => row.harness === 'codex' && row.projectSlug === null));

  const byId = new Map(rows.map((row) => [row.nativeId, row]));

  assert.deepEqual(byId.get(SWITCH).title, { text: 'Legacy checks thread', source: 'ai' });
  assert.deepEqual(byId.get(MAIN).title, { text: 'Fix the demo readme', source: 'ai' });
  assert.equal(byId.get(MAIN).cwd, '/work/demo app');
  assert.equal(adapter.listSessions({ limit: 10, project: 'legacy' }).length, 1);
  assert.equal(adapter.listSessions({ limit: 2 }).length, 2);
});

test('a thread resolves by uri, id and unique prefix, never by a uri of another harness', (t) => {
  const { root, paths } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });

  assert.equal(adapter.resolveSessionId(`agent://codex/${MAIN}`), paths[MAIN]);
  assert.equal(adapter.resolveSessionId(MAIN), paths[MAIN]);
  assert.equal(adapter.resolveSessionId(OVERSIZE.slice(0, 4)), paths[OVERSIZE]);
  assert.equal(adapter.resolveSessionId('0a0'), null, 'a prefix of many names none');
  assert.equal(adapter.resolveSessionId(`agent://claude/${MAIN}`), null);
  assert.equal(adapter.resolveSessionId(`agent://codex/${MAIN}/sub/x`), null);
  assert.equal(adapter.resolveSessionId(`agent://codex/${MAIN.slice(0, 8)}`), null);
  assert.equal(adapter.resolveSessionId(paths[MAIN]), null, 'an id lookup takes no path');
  assert.equal(adapter.resolveSessionPath(paths[MAIN]), paths[MAIN]);
});

test('a path that is not a rollout is not this harness, and a symlink out of the root is refused', (t) => {
  const { root } = codexRoot(t);
  const outside = mkdtempSync(join(tmpdir(), 'agentic-codex-outside-'));

  t.after(() => rmSync(outside, { recursive: true, force: true }));

  const notRollout = join(outside, 'notes.jsonl');
  const escaped = '0a0a0a0a-0000-7000-8000-00000000e5c0';
  const target = join(outside, 'target.jsonl');

  writeFileSync(notRollout, '{"type":"user","uuid":"u1"}\n');
  writeFileSync(target, rolloutText(mainThread()).replaceAll(MAIN, escaped));
  symlinkSync(target, join(root, 'sessions', '2031', '03', '04', `rollout-x-${escaped}.jsonl`));

  const adapter = new CodexThreadAdapter({ roots: [root] });

  assert.equal(adapter.resolveSessionPath(notRollout), null);
  assert.ok(discoverRolloutFiles([root]).some((entry) => entry.threadId === escaped));
  assert.equal(adapter.resolveSessionId(escaped), null);
});

test('a loaded thread reads each command output from the line that recorded it', (t) => {
  const { root } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const loaded = adapter.loadSession(SWITCH);
  const read = (itemId, opts) =>
    adapter.readCommandOutput(loaded, { session: loaded.session.uri, itemId }, opts);

  // The exec tool's header is not output.
  assert.equal(read('call-L1').text, 'FAIL one test\n');

  // The client's record is read, not the model's stale one.
  assert.equal(read('call-B1').text, 'PASS\n');
  assert.equal(read('call-B2', { stream: 'stdout' }).text, 'clean\n');
  assert.equal(read('exec-B3', { stream: 'stdout' }).reason, 'stream_not_separated');
  assert.equal(read('nope').reason, 'command_not_found');
  assert.deepEqual(loaded.session.title, { text: 'Legacy checks thread', source: 'ai' });
});

test('an oversized output reads back whole, escapes and all', (t) => {
  const { root } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const loaded = adapter.loadSession(OVERSIZE);
  const ref = (itemId) => ({ session: loaded.session.uri, itemId });
  const legacy = adapter.readCommandOutput(loaded, ref('call-big-1'));
  const native = adapter.readCommandOutput(loaded, ref('exec-big-2'), { raw: true });
  const written = oversizeThread()[5].payload.item.aggregated_output;

  assert.equal(legacy.text.length, OVERSIZED_UNITS);
  assert.equal(native.text, written);
  assert.equal(
    loaded.commands.find((cmd) => cmd.ref.itemId === 'exec-big-2').output.mergedUnits,
    written.length
  );
});

test('a subagent thread names the item that started it, loaded alone or by its parent', (t) => {
  const { root } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const parentRef = {
    session: `agent://codex/${PARENT}`,
    turnId: 'turn-p1',
    itemId: 'call-spawn-1',
  };

  const alone = adapter.loadSession(CHILD);

  assert.deepEqual(alone.session.lineage, { kind: 'subagent', agentId: CHILD, parent: parentRef });

  const parent = adapter.loadSession(PARENT, { includeSubagents: true });

  assert.equal(parent.subagents.length, 1);
  assert.equal(parent.subagents[0].agentId, CHILD);
  assert.deepEqual(parent.subagents[0].session.lineage, alone.session.lineage);
  assert.deepEqual(
    parent.commands.map((cmd) => [cmd.ref.session, cmd.ref.itemId]),
    [
      [`agent://codex/${PARENT}`, 'exec-P1'],
      [`agent://codex/${CHILD}`, 'exec-C1'],
    ]
  );

  const childOut = adapter.readCommandOutput(parent, {
    session: `agent://codex/${CHILD}`,
    itemId: 'exec-C1',
  });

  assert.equal(childOut.ok, true);
});

test('a resident cursor cache gives the same load as a cold one', (t) => {
  const { root, paths } = codexRoot(t);
  const cached = new CodexThreadAdapter({ roots: [root], cursors: new TailCursorCache() });
  const cold = new CodexThreadAdapter({ roots: [root] });

  cached.loadSession(MAIN);
  appendFileSync(
    paths[MAIN],
    `${JSON.stringify({ timestamp: '2031-03-04T12:00:00Z', ordinal: 500, type: 'world_state', payload: {} })}\n`
  );

  const strip = ({ blobs: _blobs, ...rest }) => rest;

  assert.deepEqual(strip(cached.loadSession(MAIN)), strip(cold.loadSession(MAIN)));
});

test('doctor folds rollouts and holds the conservation equation', (t) => {
  const { root, paths } = codexRoot(t);
  const adapter = new CodexThreadAdapter({ roots: [root] });
  const report = adapter.doctor({ recent: 10 });

  assert.equal(report.filesScanned, Object.keys(THREADS).length);
  assert.equal(report.conservationFailures, 0);
  assert.equal(checkConservation(report.aggregate), true);
  assert.ok(report.files.every((file) => file.nativeId in THREADS));

  const one = adapter.doctor({ paths: [paths[MAIN]] });

  assert.equal(one.files[0].nativeId, MAIN);
  assert.equal(one.files[0].sizeBytes, readFileSync(paths[MAIN]).length);
});

test('discovery walks sessions/YYYY/MM/DD and no deeper', (t) => {
  const { root } = codexRoot(t);
  const deep = join(root, 'sessions', '2031', '03', '04', 'x', 'y');

  mkdirSync(deep, { recursive: true });
  writeFileSync(
    join(deep, `rollout-deep-0a0a0a0a-0000-7000-8000-0000000000dd.jsonl`),
    rolloutText(mainThread())
  );

  assert.equal(discoverRolloutFiles([root]).length, Object.keys(THREADS).length);
});
