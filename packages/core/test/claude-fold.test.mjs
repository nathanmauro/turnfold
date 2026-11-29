import assert from 'node:assert/strict';
import test from 'node:test';
import { checkConservation } from '../dist/index.js';
import { claudeFold, materializeClaudeFold, scanTopLevelType } from '../dist/fold/index.js';

function pushLines(lines) {
  const state = claudeFold.init();
  const events = [];
  let offset = 0;

  for (const row of lines) {
    const line = typeof row === 'string' ? row : JSON.stringify(row);
    const evs = claudeFold.push(state, line, { offset, length: line.length });

    events.push(...evs);
    offset += line.length + 1;
  }

  return { state, events, mat: materializeClaudeFold(state) };
}

test('Esc-Esc rewind flips abandoned turns/items bidirectionally without deleting items', () => {
  const rows = [
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      sessionId: 'sess-rewind',
      cwd: '/proj',
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { role: 'user', content: 'First prompt' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      sessionId: 'sess-rewind',
      timestamp: '2026-11-25T10:00:01.000Z',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'a1',
      isSidechain: false,
      sessionId: 'sess-rewind',
      timestamp: '2026-11-25T10:00:02.000Z',
      message: { role: 'user', content: 'Bad branch prompt' },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u2',
      isSidechain: false,
      sessionId: 'sess-rewind',
      timestamp: '2026-11-25T10:00:03.000Z',
      message: {
        id: 'm2',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_abandoned',
            name: 'Bash',
            input: { command: 'echo dead' },
          },
        ],
      },
    },
    // Esc-Esc rewind back to a1!
    {
      type: 'user',
      uuid: 'u3',
      parentUuid: 'a1',
      isSidechain: false,
      sessionId: 'sess-rewind',
      timestamp: '2026-11-25T10:00:04.000Z',
      message: { role: 'user', content: 'Good branch prompt' },
    },
    {
      type: 'assistant',
      uuid: 'a3',
      parentUuid: 'u3',
      isSidechain: false,
      sessionId: 'sess-rewind',
      timestamp: '2026-11-25T10:00:05.000Z',
      message: {
        id: 'm3',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_live', name: 'Bash', input: { command: 'echo live' } },
        ],
      },
    },
  ];

  const { state, mat } = pushLines(rows);

  assert.equal(checkConservation(mat.diagnostics), true);
  assert.equal(mat.diagnostics.rewinds, 1);
  assert.equal(mat.turns.length, 3);
  assert.equal(mat.turns.find((t) => t.id === 'u1').liveness, 'active');
  assert.equal(mat.turns.find((t) => t.id === 'u2').liveness, 'abandoned');
  assert.equal(mat.turns.find((t) => t.id === 'u3').liveness, 'active');

  // Abandoned item stays addressable (never 404s) with liveness === 'abandoned'.
  const abandonedCmd = mat.commands.find((c) => c.ref.itemId === 'toolu_abandoned');
  const liveCmd = mat.commands.find((c) => c.ref.itemId === 'toolu_live');

  assert.equal(abandonedCmd.liveness, 'abandoned');
  assert.equal(liveCmd.liveness, 'active');

  // Bidirectional revival: appending an opener extending a2 revives u2 and abandons u3!
  const revive = JSON.stringify({
    type: 'user',
    uuid: 'u4',
    parentUuid: 'a2',
    isSidechain: false,
    sessionId: 'sess-rewind',
    timestamp: '2026-11-25T10:00:06.000Z',
    message: { role: 'user', content: 'Revive old branch' },
  });
  const revEvents = claudeFold.push(state, revive, { offset: 9999, length: revive.length });
  const afterRevive = materializeClaudeFold(state);

  assert.equal(afterRevive.turns.find((t) => t.id === 'u2').liveness, 'active');
  assert.equal(afterRevive.turns.find((t) => t.id === 'u3').liveness, 'abandoned');
  assert.equal(
    afterRevive.commands.find((c) => c.ref.itemId === 'toolu_abandoned').liveness,
    'active'
  );
  assert.ok(
    revEvents.some((e) => e.t === 'turn' && e.turn.id === 'u2' && e.turn.liveness === 'active')
  );
});

test('compact_boundary preserves pre-compaction turns via logicalParentUuid', () => {
  const rows = [
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      sessionId: 'sess-compact',
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { role: 'user', content: 'Pre-compact prompt' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      sessionId: 'sess-compact',
      timestamp: '2026-11-25T10:00:01.000Z',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Pre reply' }] },
    },
    {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb1',
      parentUuid: null,
      logicalParentUuid: 'a1',
      isSidechain: false,
      sessionId: 'sess-compact',
      timestamp: '2026-11-25T10:00:02.000Z',
      compactMetadata: { trigger: 'auto', preTokens: 150000 },
    },
    {
      type: 'user',
      uuid: 'cs1',
      parentUuid: 'cb1',
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      isSidechain: false,
      sessionId: 'sess-compact',
      timestamp: '2026-11-25T10:00:03.000Z',
      message: { role: 'user', content: 'Summary of prior work' },
    },
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'cs1',
      isSidechain: false,
      sessionId: 'sess-compact',
      timestamp: '2026-11-25T10:00:04.000Z',
      message: { role: 'user', content: 'Post-compact prompt' },
    },
  ];

  const { mat } = pushLines(rows);

  assert.equal(checkConservation(mat.diagnostics), true);
  assert.equal(mat.diagnostics.rewinds, 0);
  assert.equal(mat.turns.length, 3);
  assert.equal(mat.turns[0].liveness, 'active');
  assert.equal(mat.turns[1].edge, 'logical');
  assert.equal(mat.turns[1].parentTurnId, 'u1');
  assert.equal(mat.turns[2].parentTurnId, 'cb1');
  assert.equal(mat.turns[2].liveness, 'active');

  const comp = mat.items.find((i) => i.kind === 'compaction');

  assert.equal(comp.trigger, 'auto');
  assert.equal(comp.preTokens, 150000);
  assert.equal(comp.summaryPreview, 'Summary of prior work');
});

test('interleaved tool_result between apiBlockIndex chunks and max per-field message.id usage dedupe', () => {
  const rows = [
    {
      type: 'user',
      uuid: 'u0',
      parentUuid: null,
      isSidechain: false,
      sessionId: 'sess-interleave',
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { role: 'user', content: 'Run tests' },
    },
    {
      type: 'assistant',
      uuid: 'a0',
      parentUuid: 'u0',
      isSidechain: false,
      sessionId: 'sess-interleave',
      timestamp: '2026-11-25T10:00:01.000Z',
      apiBlockIndex: 0,
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'I will run pytest now.' }],
        usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 5000 },
      },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'a0',
      isSidechain: false,
      sessionId: 'sess-interleave',
      timestamp: '2026-11-25T10:00:02.000Z',
      apiBlockIndex: 1,
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_pytest',
            name: 'Bash',
            input: { command: 'pytest -q', description: 'Run unit tests' },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 120, cache_read_input_tokens: 5000 },
      },
    },
    // Interleaved tool_result BEFORE apiBlockIndex=2 of same msg_1!
    {
      type: 'user',
      uuid: 'tr1',
      parentUuid: 'a1',
      isSidechain: false,
      sessionId: 'sess-interleave',
      timestamp: '2026-11-25T10:00:03.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_pytest',
            content: '2 passed',
            is_error: false,
          },
        ],
      },
      toolUseResult: { stdout: '2 passed\n', stderr: '', interrupted: false },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'tr1',
      isSidechain: false,
      sessionId: 'sess-interleave',
      timestamp: '2026-11-25T10:00:04.000Z',
      apiBlockIndex: 2,
      message: {
        id: 'msg_1',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'All tests passed.' }],
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 5000 },
      },
    },
  ];

  const { mat } = pushLines(rows);

  assert.equal(checkConservation(mat.diagnostics), true);
  assert.equal(mat.diagnostics.rewinds, 0);
  assert.equal(mat.turns.length, 1);

  // Max per-field usage dedupe (NOT summed 300 / 360 / 15000!)
  assert.equal(mat.session.usage.inputTokens, 100);
  assert.equal(mat.session.usage.outputTokens, 200);
  assert.equal(mat.session.usage.cacheReadTokens, 5000);

  const cmd = mat.commands[0];

  assert.equal(cmd.state.phase, 'settled');
  assert.equal(cmd.state.outcome, 'ok');
  assert.equal(cmd.output.streams, 'split');
  assert.equal(cmd.commentaryItemId, 'msg_1#0');
});

test('oversized >256 KiB line preserves DAG uuid/parentUuid and depth-0 prefilter never drops quoted bloat', () => {
  const hugeBlob = 'A'.repeat(280_000);
  const rows = [
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      sessionId: 'sess-big',
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { role: 'user', content: 'Look at this screenshot' },
    },
    // Real top-level bloat row -> fast-skipped as ignoredKnown
    { type: 'api-request', payload: { x: 1 } },
    // Oversized >256 KiB assistant row -> envelope parsed, DAG preserved!
    {
      type: 'assistant',
      uuid: 'a_big',
      parentUuid: 'u1',
      isSidechain: false,
      sessionId: 'sess-big',
      timestamp: '2026-11-25T10:00:01.000Z',
      message: {
        id: 'msg_big',
        role: 'assistant',
        content: [
          { type: 'image', source: { type: 'base64', data: hugeBlob } },
          { type: 'tool_use', id: 'toolu_big', name: 'Bash', input: { command: 'rg api-request' } },
        ],
      },
    },
    // User tool_result quoting `"type":"api-request"` inside content MUST NOT be skipped by prefilter!
    {
      type: 'user',
      uuid: 'tr_big',
      parentUuid: 'a_big',
      isSidechain: false,
      sessionId: 'sess-big',
      timestamp: '2026-11-25T10:00:02.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_big',
            content: 'matched line: {"type":"api-request","foo":"bar"}',
            is_error: false,
          },
        ],
      },
    },
    // Child turn attached to tr_big proves oversized row kept DAG intact!
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'tr_big',
      isSidechain: false,
      sessionId: 'sess-big',
      timestamp: '2026-11-25T10:00:03.000Z',
      message: { role: 'user', content: 'Next turn' },
    },
    // Malformed JSON and unknown future row type for conservation check
    '{not valid json',
    { type: 'future-experimental-row', uuid: 'fx1', parentUuid: 'u2' },
  ];

  // Verify depth-0 prefilter directly on the quoted tool_result row
  assert.equal(scanTopLevelType(JSON.stringify(rows[3])), 'user');
  assert.equal(scanTopLevelType(JSON.stringify(rows[1])), 'api-request');

  const { mat } = pushLines(rows);

  assert.equal(checkConservation(mat.diagnostics), true);
  assert.equal(mat.diagnostics.lines, 7);
  assert.equal(mat.diagnostics.ignoredKnown, 1);
  assert.equal(mat.diagnostics.oversizedEnvelopeOnly, 1);
  assert.equal(mat.diagnostics.malformed, 1);
  assert.equal(mat.diagnostics.unknown, 1);
  assert.equal(mat.diagnostics.unknownByType['future-experimental-row'], 1);
  assert.equal(mat.diagnostics.adoptedParents, 0);
  assert.equal(mat.turns.length, 2);
  assert.equal(mat.turns[1].parentTurnId, 'u1');
  assert.equal(mat.commands[0].state.phase, 'settled');
});

test('title precedence respects custom-title > agent-name > ai-title > first_prompt > last-prompt', () => {
  const { mat } = pushLines([
    { type: 'last-prompt', lastPrompt: 'Last prompt title' },
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sess-title',
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { role: 'user', content: 'First prompt title' },
    },
    { type: 'ai-title', aiTitle: 'AI generated title' },
    { type: 'agent-name', agentName: 'Agent Name Title' },
    { type: 'custom-title', customTitle: 'Custom User Title' },
    // Lower-priority row later MUST NOT override custom-title!
    { type: 'ai-title', aiTitle: 'Later AI Title' },
  ]);

  assert.equal(mat.session.title.source, 'custom');
  assert.equal(mat.session.title.text, 'Custom User Title');
});

test('a badge never hides a failure: background is said only of an outcome that is not one', async () => {
  const { stateLabelOf } = await import('../dist/index.js');
  const settled = { phase: 'settled', exitCode: null, exitEvidence: 'none' };

  assert.equal(stateLabelOf({ ...settled, outcome: 'ok', background: true }), 'background');
  assert.equal(stateLabelOf({ ...settled, outcome: 'ok', background: false }), 'ok');

  for (const outcome of ['failed', 'denied', 'interrupted']) {
    assert.equal(stateLabelOf({ ...settled, outcome, background: true }), outcome);
  }

  assert.equal(stateLabelOf({ phase: 'running' }), 'running');
});
