import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkConservation, describeCommand, makeSessionUri } from '@nathanmauro/agentic-sdk-core';
import { claudeFold, materializeClaudeFold } from '@nathanmauro/agentic-sdk-core/fold';
import {
  BlobStore,
  ClaudeTranscriptAdapter,
  discoverSessionFiles,
  foldBufferWithChunks,
  foldFileIncremental,
} from '../dist/index.js';

function makeSyntheticTranscriptLines() {
  return [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      sessionId: 'prop-sess-1',
      cwd: '/tmp/work',
      gitBranch: 'main',
      timestamp: '2026-11-25T12:00:00.000Z',
      message: { role: 'user', content: 'Test emoji 😀🚀 and multibyte café 日本語' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      sessionId: 'prop-sess-1',
      timestamp: '2026-11-25T12:00:01.000Z',
      apiBlockIndex: 0,
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_emoji',
            name: 'Bash',
            input: { command: 'echo "café 😀"', description: 'Print greeting with emoji' },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 25, cache_read_input_tokens: 100 },
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'tr1',
      parentUuid: 'a1',
      isSidechain: false,
      sessionId: 'prop-sess-1',
      timestamp: '2026-11-25T12:00:02.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_emoji',
            content: 'café 😀\n',
            is_error: false,
          },
        ],
      },
      toolUseResult: { stdout: 'café 😀\n', stderr: '', interrupted: false },
    }),
    JSON.stringify({ type: 'api-request', payload: { bloat: true } }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Property Test Session 🎯' }),
  ];
}

test('Logos Property Test #1 (Chunk-Split Invariance): 12+ random/tiny chunk splits match whole-file fold', () => {
  const fullBuf = Buffer.from(`${makeSyntheticTranscriptLines().join('\n')}\n`, 'utf8');
  const whole = materializeClaudeFold(
    foldBufferWithChunks(fullBuf, claudeFold, [fullBuf.length]).state
  );

  assert.equal(checkConservation(whole.diagnostics), true);

  // Deterministic pseudo-random chunk schedules including 1-byte and prime sizes that split UTF-8!
  const schedules = [
    [1],
    [2],
    [3],
    [5, 7, 11],
    [13, 2, 19, 1],
    [31, 17, 4, 29],
    [64],
    [127, 3, 53],
    [256, 1, 1, 256],
    [17, 18, 19, 20, 21],
    [97, 13, 5, 2, 83],
    [400, 7, 3],
  ];

  for (const schedule of schedules) {
    const chunked = materializeClaudeFold(
      foldBufferWithChunks(fullBuf, claudeFold, schedule).state
    );

    assert.deepEqual(chunked, whole, `Chunk schedule [${schedule.join(',')}] diverged!`);
  }

  // Also run chunk-split invariance on a real Claude transcript if present on this machine!
  const realRoot = join(homedir(), '.claude', 'projects');

  if (existsSync(realRoot)) {
    const files = discoverSessionFiles().filter(
      (f) => f.sizeBytes > 1000 && f.sizeBytes < 2_000_000
    );

    if (files.length > 0) {
      const sampleFile = files[0].path;
      const wholeReal = materializeClaudeFold(foldFileIncremental(sampleFile, claudeFold).state);
      const rawBuf = readFileSync(sampleFile);

      for (const schedule of [
        [13, 7, 29, 3],
        [511, 19, 1023],
        [4093, 17],
      ]) {
        const chunkedReal = materializeClaudeFold(
          foldBufferWithChunks(rawBuf, claudeFold, schedule).state
        );

        assert.deepEqual(
          chunkedReal,
          wholeReal,
          `Real transcript ${sampleFile} diverged under schedule [${schedule.join(',')}]`
        );
      }
    }
  }
});

test('Logos Property Test #2 (Cursor-Resume Equivalence) + mid-line partial + shrink refold', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-prop2-'));

  try {
    const filePath = join(dir, 'prop-sess-1.jsonl');
    const fullText = `${makeSyntheticTranscriptLines().join('\n')}\n`;
    const fullBytes = Buffer.from(fullText, 'utf8');

    // Cold baseline
    writeFileSync(filePath, fullBytes);
    const cold = materializeClaudeFold(foldFileIncremental(filePath, claudeFold).state);

    // Split right through the middle of a UTF-8 line!
    const splitPoints = [10, 85, Math.floor(fullBytes.length / 2), fullBytes.length - 12];

    for (const cut of splitPoints) {
      writeFileSync(filePath, fullBytes.subarray(0, cut));
      const first = foldFileIncremental(filePath, claudeFold);

      assert.equal(checkConservation(first.state.diag), true);
      assert.equal(first.pendingPartialBytes > 0, true);
      assert.equal(first.state.diag.pendingPartial, 1);

      appendFileSync(filePath, fullBytes.subarray(cut));
      const resumed = foldFileIncremental(filePath, claudeFold, first.cursor);

      assert.equal(resumed.refolded, false);
      assert.equal(resumed.pendingPartialBytes, 0);
      assert.deepEqual(materializeClaudeFold(resumed.state), cold);
    }

    // File shrink triggers clean refold
    const shorter = Buffer.from(
      `${makeSyntheticTranscriptLines().slice(0, 1).join('\n')}\n`,
      'utf8'
    );
    const prev = foldFileIncremental(filePath, claudeFold).cursor;

    writeFileSync(filePath, shorter);
    const afterShrink = foldFileIncremental(filePath, claudeFold, prev);

    assert.equal(afterShrink.refolded, true);
    assert.equal(afterShrink.refoldReason, 'file_shrank');
    assert.equal(afterShrink.state.diag.lines, 1);

    // In-place rewrite of prefix at larger size triggers head_hash_changed refold
    const baseCursor = foldFileIncremental(filePath, claudeFold).cursor;
    const rewritten = Buffer.from(
      `${JSON.stringify({ type: 'agent-name', agentName: 'Rewritten Head' })}\n${fullText}`,
      'utf8'
    );

    writeFileSync(filePath, rewritten);
    const afterRewrite = foldFileIncremental(filePath, claudeFold, baseCursor);

    assert.equal(afterRewrite.refolded, true);
    assert.equal(afterRewrite.refoldReason, 'head_hash_changed');
    assert.equal(afterRewrite.state.agentName, 'Rewritten Head');
    assert.equal(afterRewrite.state.diag.lines, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BlobStore confines paths via realpath, blocks symlink/traversal escapes, and handles rowUuid rescan', () => {
  const base = mkdtempSync(join(tmpdir(), 'agentic-blob-'));
  const rootDir = join(base, 'registered');
  const outsideDir = join(base, 'outside');

  mkdirSync(rootDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  try {
    const secretFile = join(outsideDir, 'secret.txt');
    const goodFile = join(rootDir, 'spill.txt');
    const escapeLink = join(rootDir, 'escape-link.txt');
    const jsonlFile = join(rootDir, 'sess.jsonl');

    writeFileSync(secretFile, 'TOP_SECRET', 'utf8');
    writeFileSync(goodFile, 'FULL_SPILLOVER_OUTPUT', 'utf8');
    symlinkSync(secretFile, escapeLink);

    const sessionUri = makeSessionUri('claude', 'sess-blob');
    const store = new BlobStore([rootDir]);

    // Traversal outside root -> rejected
    const travHandle = { sessionUri, itemId: 'i1', part: 'merged' };

    store.register(travHandle, {
      kind: 'file',
      path: join(rootDir, '..', 'outside', 'secret.txt'),
    });
    assert.deepEqual(store.resolve(travHandle), { ok: false, reason: 'outside_root' });

    // Symlink inside root pointing outside root -> rejected
    const symHandle = { sessionUri, itemId: 'i2', part: 'merged' };

    store.register(symHandle, { kind: 'file', path: escapeLink });
    assert.deepEqual(store.resolve(symHandle), { ok: false, reason: 'outside_root' });

    // Valid confined spillover file -> allowed
    const okHandle = { sessionUri, itemId: 'i3', part: 'merged' };

    store.register(okHandle, { kind: 'file', path: goodFile });
    assert.deepEqual(store.resolve(okHandle), { ok: true, text: 'FULL_SPILLOVER_OUTPUT' });

    // jsonl_slice with multibyte UTF-8 offset + rowUuid drift rescan + gone
    const line1 = JSON.stringify({ type: 'user', uuid: 'u_pre', message: { content: 'café 😀' } });
    const line2 = JSON.stringify({
      type: 'user',
      uuid: 'u_target',
      toolUseResult: { stdout: 'hello from slice\n', stderr: 'warn\n' },
    });
    const offset2 = Buffer.byteLength(line1, 'utf8') + 1;
    const len2 = Buffer.byteLength(line2, 'utf8');

    writeFileSync(jsonlFile, `${line1}\n${line2}\n`, 'utf8');

    const sliceHandle = { sessionUri, itemId: 'i4', part: 'stdout' };

    store.register(sliceHandle, {
      kind: 'jsonl_slice',
      path: jsonlFile,
      lineOffset: offset2,
      lineLength: len2,
      rowUuid: 'u_target',
      jsonPointer: '/toolUseResult/stdout',
    });

    assert.deepEqual(store.resolve(sliceHandle), { ok: true, text: 'hello from slice\n' });

    // Shift file offsets by prepending another line -> rowUuid mismatch triggers rescan!
    writeFileSync(
      jsonlFile,
      `{"type":"ai-title","aiTitle":"shifted"}\n${line1}\n${line2}\n`,
      'utf8'
    );
    assert.deepEqual(store.resolve(sliceHandle), { ok: true, text: 'hello from slice\n' });

    // Remove target row completely -> returns gone
    writeFileSync(jsonlFile, `${line1}\n`, 'utf8');
    assert.deepEqual(store.resolve(sliceHandle), { ok: false, reason: 'gone' });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Real-transcript integration & conservation invariant on ~/.claude/projects', (t) => {
  const realRoot = join(homedir(), '.claude', 'projects');

  if (!existsSync(realRoot)) {
    t.skip('~/.claude/projects not present on this machine');

    return;
  }

  const adapter = new ClaudeTranscriptAdapter();
  const report = adapter.doctor({ recent: 25 });

  assert.ok(report.filesScanned > 0, 'Expected at least one Claude transcript');
  assert.equal(
    report.conservationFailures,
    0,
    'Conservation equation must hold on every real file'
  );
  assert.equal(checkConservation(report.aggregate), true);

  // Verify real features across recent sessions (Bash.description, is_error, spillover, subagents)
  let foundExplicitDesc = false;
  let foundFailedCmd = false;
  let foundSpillover = false;
  let foundSubagent = false;

  for (const file of report.files) {
    const loaded = adapter.loadSession(file.path, { includeSubagents: true });

    if (loaded.subagents.length > 0) {
      foundSubagent = true;
      assert.ok(
        loaded.subagents[0].session.uri.includes('/sub/'),
        `Expected subagent URI, got ${loaded.subagents[0].session.uri}`
      );
    }

    for (const cmd of loaded.commands) {
      const view = describeCommand(cmd);

      if (view.whatItIs.source === 'agent_claim') {
        foundExplicitDesc = true;
      }

      if (cmd.state.phase === 'settled' && cmd.state.outcome === 'failed') {
        foundFailedCmd = true;
      }

      if (cmd.output.hasSpillover && cmd.output.sourceComplete) {
        const out = adapter.readCommandOutput(loaded, cmd.ref, { stream: 'merged' });

        if (out.ok && out.units > 0) {
          foundSpillover = true;
        }
      }
    }
  }

  assert.equal(foundExplicitDesc, true, 'Expected real Bash.description -> agent_claim');
  assert.equal(foundFailedCmd, true, 'Expected real failed command in recent 25 transcripts');
  assert.equal(foundSpillover, true, 'Expected real tool-results spillover resolved via BlobStore');
  assert.equal(foundSubagent, true, 'Expected real subagent JSONL loaded');
});

test('a subagent session has its own id, and names the item that started it once that is known', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-subagent-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sid = 'sess-parent-1';
  const row = (fields) => JSON.stringify({ sessionId: sid, cwd: '/tmp/work', ...fields });

  const main = [
    row({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      timestamp: '2026-11-25T12:00:00.000Z',
      message: { role: 'user', content: 'Look into it' },
    }),
    row({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      timestamp: '2026-11-25T12:00:01.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_task', name: 'Agent', input: { description: 'Dig' } },
        ],
      },
    }),
    row({
      type: 'user',
      uuid: 'tr1',
      parentUuid: 'a1',
      isSidechain: false,
      timestamp: '2026-11-25T12:00:09.000Z',
      toolUseResult: { agentId: 'ag1' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'done' }],
      },
    }),
  ];

  const subagent = (agentId) =>
    row({
      type: 'user',
      uuid: `${agentId}-u1`,
      parentUuid: null,
      isSidechain: true,
      agentId,
      timestamp: '2026-11-25T12:00:02.000Z',
      message: { role: 'user', content: 'Dig' },
    });

  const mainPath = join(dir, `${sid}.jsonl`);

  writeFileSync(mainPath, `${main.join('\n')}\n`);
  mkdirSync(join(dir, sid, 'subagents'), { recursive: true });
  writeFileSync(join(dir, sid, 'subagents', 'agent-ag1.jsonl'), `${subagent('ag1')}\n`);
  // Still running: no call in the session's transcript has come back naming it.
  writeFileSync(join(dir, sid, 'subagents', 'agent-ag2.jsonl'), `${subagent('ag2')}\n`);

  const loaded = new ClaudeTranscriptAdapter().loadSession(mainPath, { includeSubagents: true });
  const byAgent = new Map(loaded.subagents.map((sub) => [sub.agentId, sub.session]));
  const rootUri = makeSessionUri('claude', sid);

  assert.equal(loaded.session.nativeId, sid);
  assert.deepEqual(loaded.session.lineage, { kind: 'root' });

  // Not the session it runs in: two sessions of one harness never share a nativeId.
  assert.equal(byAgent.get('ag1').nativeId, 'ag1');
  assert.equal(byAgent.get('ag1').uri, makeSessionUri('claude', sid, 'ag1'));

  assert.deepEqual(byAgent.get('ag1').lineage, {
    kind: 'subagent',
    agentId: 'ag1',
    parent: { session: rootUri, turnId: 'u1', itemId: 'toolu_task' },
  });

  // Not known is left out. It is never a made-up item.
  assert.deepEqual(byAgent.get('ag2').lineage, { kind: 'subagent', agentId: 'ag2' });

  // No message said what it used, so the row does not say "zero".
  assert.equal(Object.hasOwn(byAgent.get('ag1'), 'usage'), false);
});
