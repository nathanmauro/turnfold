import assert from 'node:assert/strict';
import test from 'node:test';
import { checkConservation } from '../dist/index.js';
import {
  codexFold,
  commandOfArgv,
  fileUriToPath,
  lastCodexAnswer,
  materializeCodexFold,
  promptTextOf,
} from '../dist/fold/index.js';
import {
  CHILD,
  CITATION,
  MAIN,
  OVERSIZED_UNITS,
  PARENT,
  SWITCH,
  USER_FORK,
  answerThread,
  childThread,
  mainThread,
  oversizeThread,
  parentThread,
  switchThread,
  userForkThread,
} from './fixtures/codex/rollouts.mjs';

/** Folds rows as a file would give them, with byte offsets that move like a file's. */
function fold(rows) {
  const state = codexFold.init();
  let offset = 0;

  for (const row of rows) {
    const line = typeof row === 'string' ? row : JSON.stringify(row);

    codexFold.push(state, line, { offset, length: line.length });
    offset += line.length + 1;
  }

  return { state, mat: materializeCodexFold(state) };
}

function command(mat, id) {
  const found = mat.commands.find((cmd) => cmd.ref.itemId === id);

  assert.ok(found, `command ${id} was folded`);

  return found;
}

test('identity comes from the ordinal-0 session_meta, and every line is accounted for', () => {
  const { mat } = fold(mainThread());

  assert.equal(mat.session.harness, 'codex');
  assert.equal(mat.session.nativeId, MAIN);
  assert.equal(mat.session.uri, `agent://codex/${MAIN}`);
  assert.equal(mat.session.version, '0.172.0');
  assert.equal(mat.session.gitBranch, 'main');
  assert.equal(mat.session.cwd, '/work/demo app');
  assert.deepEqual(mat.session.lineage, { kind: 'root' });
  assert.equal(checkConservation(mat.diagnostics), true);
  assert.equal(mat.diagnostics.unknown, 0);
  assert.equal(mat.diagnostics.malformed, 0);
});

test('a [shell, -lc, script] argv is the script, and the argv is kept raw', () => {
  const { mat } = fold(mainThread());
  const ls = command(mat, 'exec-0001');

  assert.equal(ls.command, 'ls -la');
  assert.deepEqual(ls.raw.argv, ['/bin/zsh', '-lc', 'ls -la']);
  assert.equal(ls.raw.shell, '/bin/zsh');
  assert.equal(
    commandOfArgv(['/usr/bin/env', 'echo', "it's here"]),
    "/usr/bin/env echo 'it'\\''s here'"
  );
  assert.equal(commandOfArgv(['/bin/zsh', '-x', 'ls']), '/bin/zsh -x ls');
});

test('file:// cwd and paths are percent-decoded, and durations are milliseconds', () => {
  const { mat, state } = fold(mainThread());
  const ls = command(mat, 'exec-0001');

  assert.equal(ls.cwd, '/work/demo app');
  assert.equal(ls.durationMs, 1250);
  assert.equal(command(mat, 'exec-0002').durationMs, 2);

  const image = state.items.get('exec-0005');

  assert.equal(image.kind, 'tool_call');
  assert.deepEqual(image.locations, [{ path: '/work/demo app/shot#1.png' }]);
  assert.equal(fileUriToPath('file://localhost/a%2Fb'), '/a/b');
  assert.equal(fileUriToPath('file://other-host/x'), 'file://other-host/x');
  assert.equal(fileUriToPath('/already/a/path'), '/already/a/path');
});

test('an exit code the client recorded is native, and a failure says so', () => {
  const { mat } = fold(mainThread());
  const failed = command(mat, 'exec-0002');

  assert.equal(failed.state.phase, 'settled');
  assert.equal(failed.state.outcome, 'failed');
  assert.equal(failed.state.exitCode, 1);
  assert.equal(failed.state.exitEvidence, 'native');
  assert.equal(failed.output.mergedUnits, 'cat: missing.txt: No such file or directory\n'.length);
  assert.equal(command(mat, 'exec-0001').state.outcome, 'ok');
});

test('injected user parts are never a prompt; the first real one is, once', () => {
  const { mat } = fold(mainThread());
  const [first, second] = mat.turns;

  assert.equal(first.prompt.text, 'List the files and fix the readme');
  assert.equal(second.prompt.text, 'Now explain it');
  assert.equal(promptTextOf([{ type: 'input_text', text: '\n<in-app-browser-context x>' }]), null);
  assert.equal(
    promptTextOf([
      { type: 'input_text', text: '<image>' },
      { type: 'input_text', text: 'What is this?' },
      { type: 'input_text', text: '</image>' },
    ]),
    'What is this?'
  );
});

test('the last answer is a final answer, never commentary, and a twin is folded once', () => {
  const { mat, state } = fold(mainThread());
  const [first, second] = mat.turns;
  const messages = mat.items.filter((item) => item.kind === 'assistant_message');

  assert.equal(first.finalAnswerItemId, 'msg_final_1');
  assert.equal(second.finalAnswerItemId, undefined, 'a turn of commentary has no answer');
  assert.equal(lastCodexAnswer(state), 'Done: the readme is fixed.');

  // The two streams named the final answer by two ids; it is still one message.
  assert.equal(messages.filter((m) => m.text === 'Done: the readme is fixed.').length, 1);
  assert.equal(messages.filter((m) => m.ref.itemId === 'msg-c1').length, 1);
});

test('an answer is one message when only the model copy has a citation block', () => {
  const { mat, state } = fold(answerThread());
  const [first, second] = mat.turns;
  const messages = mat.items.filter((item) => item.kind === 'assistant_message');
  const finals = messages.filter((m) => m.phase === 'final_answer');

  assert.equal(first.finalAnswerItemId, 'item-3', 'the first copy of the answer is the answer');
  assert.equal(finals.filter((m) => m.ref.turnId === first.id).length, 1);
  assert.equal(second.finalAnswerItemId, 'msg_ans_2');
  assert.equal(lastCodexAnswer(state), 'Still 42.');
  assert.ok(
    messages.every((m) => !m.text.includes(CITATION)),
    'no message shows the citation'
  );
});

test('n copies of a message from one stream pair with n copies from the other', () => {
  const { mat } = fold(answerThread());
  const said = mat.items.filter(
    (item) => item.kind === 'assistant_message' && item.text === 'Working on it.'
  );

  assert.deepEqual(
    said.map((m) => m.ref.itemId),
    ['msg_rep_1', 'msg_rep_2']
  );
});

test('commentary goes to the one command that follows it, and to none of two', () => {
  const main = fold(mainThread()).mat;

  assert.equal(command(main, 'exec-0001').commentaryItemId, 'msg-c1');
  assert.equal(command(main, 'exec-0002').commentaryItemId, 'msg-c2');

  const switched = fold(switchThread()).mat;

  assert.equal(command(switched, 'call-L1').commentaryItemId, undefined);
  assert.equal(command(switched, 'call-L2').commentaryItemId, undefined);
});

test('a FileChange is an exact artifact per path and an edit tool call', () => {
  const { mat, state } = fold(mainThread());
  const byPath = new Map(mat.artifacts.map((artifact) => [artifact.path, artifact]));

  assert.equal(mat.artifacts.length, 4);
  assert.equal(byPath.get('/work/demo app/README.md').changeKind, 'modify');
  assert.equal(byPath.get('/work/demo app/README.md').additions, 2);
  assert.equal(byPath.get('/work/demo app/README.md').deletions, 1);
  assert.equal(byPath.get('/work/demo app/NOTES.md').changeKind, 'create');
  assert.equal(byPath.get('/work/demo app/old.txt').changeKind, 'delete');
  assert.equal(byPath.get('/work/demo app/b.txt').changeKind, 'rename');
  assert.equal(byPath.get('/work/demo app/b.txt').oldPath, '/work/demo app/a.txt');
  assert.ok(mat.artifacts.every((artifact) => artifact.fidelity === 'exact'));

  const edit = state.items.get('exec-0003');

  assert.equal(edit.toolKind, 'edit');
  assert.equal(edit.locations.length, 4);
});

test('the title is the one the agent set; usage is per response, counted once', () => {
  const { mat } = fold(mainThread());

  assert.deepEqual(mat.session.title, { text: 'Fix the demo readme', source: 'ai' });

  // resp-1 is reported twice and counted once; cached input is apart from input; the
  // cumulative token_count and thread totals are never read.
  assert.deepEqual(mat.session.usage, {
    inputTokens: 1100,
    outputTokens: 130,
    cacheReadTokens: 1900,
    cacheWriteTokens: 0,
    reasoningTokens: 10,
    model: 'synthetic-model-1',
  });
  assert.equal(mat.turns[0].usage.inputTokens, 1100);
  assert.equal(mat.turns[1].usage, undefined);
});

test('a thread that switches streams mid-file folds each call once, the client winning', () => {
  const { mat } = fold(switchThread());
  const ids = mat.commands.map((cmd) => cmd.ref.itemId);

  assert.deepEqual(ids, ['call-L1', 'call-L2', 'call-B1', 'call-B2', 'exec-B3']);
  assert.equal(new Set(ids).size, ids.length);

  const legacyFailed = command(mat, 'call-L1');

  assert.equal(legacyFailed.state.exitCode, 1);
  assert.equal(legacyFailed.state.exitEvidence, 'parsed');
  assert.equal(legacyFailed.cwd, '/work/legacy');
  assert.equal(legacyFailed.output.mergedUnits, 'FAIL one test\n'.length);

  const background = command(mat, 'call-L2');

  assert.equal(background.state.background, true);
  assert.equal(background.state.backgroundTaskId, '4242');

  // The client settled B1 before the model's output said "exit 7": the client's 0 stands.
  const settledFirst = command(mat, 'call-B1');

  assert.equal(settledFirst.state.exitCode, 0);
  assert.equal(settledFirst.state.exitEvidence, 'native');
  assert.equal(settledFirst.command, 'npm test -- --fix');
  assert.deepEqual(settledFirst.raw.argv, ['/bin/bash', '-lc', 'npm test -- --fix']);

  // B2's output came first; the client's record then replaces what was read from text.
  const settledAfter = command(mat, 'call-B2');

  assert.equal(settledAfter.state.exitEvidence, 'native');
  assert.equal(settledAfter.output.streams, 'split');
  assert.equal(settledAfter.output.stdoutUnits, 'clean\n'.length);

  assert.equal(mat.session.title.source, 'first_prompt');
  assert.equal(checkConservation(mat.diagnostics), true);
});

test('usage is a running total until per-response records begin, then only those', () => {
  const { mat } = fold(switchThread());

  // token_count totals 100, 100 (no change), 300; then one record of 400 with 100 cached.
  assert.equal(mat.turns[0].usage.inputTokens, 300);
  assert.equal(mat.turns[0].usage.outputTokens, 30);
  assert.equal(mat.turns[1].usage.inputTokens, 300);
  assert.equal(mat.turns[1].usage.cacheReadTokens, 100);
  assert.equal(mat.session.usage.inputTokens, 600);
  assert.equal(mat.session.usage.outputTokens, 50);
});

test('a fork keeps its own identity and skips the history it copied', () => {
  const { mat, state } = fold(childThread());

  assert.equal(mat.session.nativeId, CHILD);
  assert.equal(mat.session.uri, `agent://codex/${CHILD}`);
  assert.deepEqual(mat.session.lineage, { kind: 'subagent', agentId: CHILD });
  assert.deepEqual(mat.session.title, { text: 'Ada (/root/helper)', source: 'agent_name' });

  // The copied command and usage are the parent's, folded there.
  assert.deepEqual(
    mat.commands.map((cmd) => cmd.ref.itemId),
    ['exec-C1']
  );
  assert.deepEqual(mat.session.usage, {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  assert.equal(mat.turns.length, 1);
  assert.equal(mat.turns[0].prompt.text, 'Do the helper part');
  assert.equal(mat.diagnostics.ignoredByType.inherited, 4);
  assert.deepEqual(state.copiedMetaIds, [PARENT]);
  assert.equal(state.inheritedThroughItemId, 'call-inherited-1');
  assert.equal(checkConservation(mat.diagnostics), true);
});

test('a fork the user made is a fork of the thread it copied', () => {
  const { mat } = fold(userForkThread());

  assert.equal(mat.session.nativeId, USER_FORK);
  assert.deepEqual(mat.session.lineage, { kind: 'fork', of: `agent://codex/${MAIN}` });
});

test('a parent records the subagent thread it started, and when it finished', () => {
  const { mat } = fold(parentThread());
  const started = mat.items.filter((item) => item.kind === 'subagent');

  assert.equal(started.length, 1);
  assert.equal(started[0].agentId, CHILD);
  assert.equal(started[0].childSessionUri, `agent://codex/${CHILD}`);
  assert.equal(started[0].ref.itemId, 'call-spawn-1');
  assert.equal(started[0].status, 'settled');
  assert.deepEqual(
    mat.commands.map((cmd) => cmd.ref.itemId),
    ['exec-P1']
  );
});

test('an oversized line is read in outline: its call settles and its size is kept', () => {
  const { mat } = fold(oversizeThread());

  assert.equal(mat.diagnostics.oversizedEnvelopeOnly, 2);
  assert.equal(checkConservation(mat.diagnostics), true);

  const legacy = command(mat, 'call-big-1');

  assert.equal(legacy.state.exitCode, 0);
  assert.equal(legacy.state.exitEvidence, 'parsed');
  assert.equal(legacy.output.mergedUnits, OVERSIZED_UNITS);

  assert.equal(legacy.output.sourceComplete, true);

  const native = command(mat, 'exec-big-2');

  assert.equal(native.state.exitCode, 3);
  assert.ok(native.output.mergedUnits >= OVERSIZED_UNITS);
  assert.equal(native.output.sourceComplete, true);

  // The exec tool cut the middle out of this one: what the rollout holds is not all of it.
  assert.equal(command(mat, 'call-clip-1').output.sourceComplete, false);
});

test('a malformed line, a line with no type and an unknown row are counted, not fatal', () => {
  const rows = mainThread();
  const { mat } = fold([
    ...rows,
    '{"timestamp":"2031-03-04T11:00:00Z","ordinal":99,',
    '{"ordinal":100}',
    { timestamp: '2031-03-04T11:00:01Z', ordinal: 101, type: 'future_row', payload: {} },
    {
      timestamp: '2031-03-04T11:00:02Z',
      ordinal: 102,
      type: 'event_msg',
      payload: { type: 'item_completed', turn_id: 'turn-a2', item: { type: 'Hologram', id: 'h1' } },
    },
  ]);

  assert.equal(mat.diagnostics.malformed, 2);
  assert.equal(mat.diagnostics.unknownByType.future_row, 1);
  assert.equal(mat.diagnostics.unknownByType['event_msg:item_completed:Hologram'], 1);
  assert.equal(checkConservation(mat.diagnostics), true);
});

test('snapshot and restore mid-thread fold to what an uninterrupted fold does', () => {
  for (const build of [mainThread, switchThread, childThread, oversizeThread]) {
    const rows = build();
    const whole = fold(rows).mat;

    for (const cut of [1, 2, Math.floor(rows.length / 2), rows.length - 1]) {
      const head = fold(rows.slice(0, cut));
      const resumed = codexFold.restore(codexFold.snapshot(head.state));
      let offset = rows.slice(0, cut).reduce((sum, row) => sum + JSON.stringify(row).length + 1, 0);

      for (const row of rows.slice(cut)) {
        const line = JSON.stringify(row);

        codexFold.push(resumed, line, { offset, length: line.length });
        offset += line.length + 1;
      }

      assert.deepEqual(materializeCodexFold(resumed), whole, `${build.name} cut at ${cut}`);
    }
  }
});

test('a fork whose own head is lost never takes the copied head as its identity', () => {
  const [, ...rest] = childThread();
  const { mat } = fold(['{"timestamp":"2031-03-04T10:03:30Z","ordinal":0,"type":"sessi', ...rest]);

  assert.notEqual(mat.session.nativeId, PARENT);
  assert.equal(mat.session.nativeId, 'unknown');
  assert.equal(mat.session.uri, 'agent://codex/unknown');
  assert.equal(mat.diagnostics.malformed, 1);
});

test('a command with a status the fold does not know is unresolved, not ok', () => {
  const completed = (id, status, exitCode) => ({
    timestamp: '2031-03-04T11:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id: 'turn-a2',
      item: {
        type: 'CommandExecution',
        id,
        command: ['/bin/zsh', '-lc', `echo ${id}`],
        cwd: 'file:///work',
        status,
        aggregated_output: '',
        exit_code: exitCode,
        duration: { secs: 0, nanos: 0 },
      },
    },
  });
  const { mat } = fold([
    ...mainThread(),
    completed('exec-new-status', 'cancelled', null),
    completed('exec-new-status-ok', 'cancelled', 0),
    completed('exec-new-status-exit', 'cancelled', 3),
    completed('exec-done', 'completed', 0),
    completed('exec-running', 'in_progress', null),
  ]);

  // Codex never says whether a command was sent to the background, which is not "no".
  assert.deepEqual(command(mat, 'exec-running').state, { phase: 'running', background: null });

  assert.deepEqual(command(mat, 'exec-new-status').state, { phase: 'unresolved' });
  assert.deepEqual(command(mat, 'exec-new-status-ok').state, { phase: 'unresolved' });
  assert.equal(command(mat, 'exec-new-status-exit').state.outcome, 'failed');
  assert.equal(command(mat, 'exec-done').state.outcome, 'ok');
});
