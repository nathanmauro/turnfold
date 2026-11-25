import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../dist/cli.js';

function createFixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'agentic-cli-'));
  const projDir = join(root, 'projects', '-Users-dev-app');
  const sid = 'sess-cli-test-001';
  const sessDir = join(projDir, sid);
  const spillDir = join(sessDir, 'tool-results');
  const subDir = join(sessDir, 'subagents');

  mkdirSync(spillDir, { recursive: true });
  mkdirSync(subDir, { recursive: true });

  const spillPath = join(spillDir, 'spill1.txt');

  writeFileSync(
    spillPath,
    'FULL_SPILL_LINE_1\n\x1b[201~INJECTED_SAFE\nFULL_SPILL_LINE_2\n',
    'utf8'
  );

  const mainLines = [
    { type: 'custom-title', customTitle: 'CLI Test Session' },
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      sessionId: sid,
      cwd: '/Users/dev/app',
      gitBranch: 'main',
      timestamp: '2026-11-25T12:00:00.000Z',
      message: { role: 'user', content: 'Run check' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      isSidechain: false,
      sessionId: sid,
      timestamp: '2026-11-25T12:00:01.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_cmd1',
            name: 'Bash',
            input: {
              command: 'cd /tmp/work && ls -la',
              description: 'List temp work directory',
            },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'tr1',
      parentUuid: 'a1',
      isSidechain: false,
      sessionId: sid,
      timestamp: '2026-11-25T12:00:02.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_cmd1',
            content: '<persisted-output>clipped</persisted-output>',
            is_error: false,
          },
        ],
      },
      toolUseResult: {
        stdout: 'clipped',
        stderr: '',
        interrupted: false,
        persistedOutputPath: spillPath,
        persistedOutputSize: 55,
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'tr1',
      isSidechain: false,
      sessionId: sid,
      timestamp: '2026-11-25T12:00:03.000Z',
      message: {
        id: 'm2',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_fail',
            name: 'Bash',
            input: { command: 'false' },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'tr2',
      parentUuid: 'a2',
      isSidechain: false,
      sessionId: sid,
      timestamp: '2026-11-25T12:00:04.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_fail',
            content: 'Exit code 1\nboom',
            is_error: true,
          },
        ],
      },
    },
  ];

  writeFileSync(
    join(projDir, `${sid}.jsonl`),
    `${mainLines.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8'
  );

  const subLines = [
    {
      type: 'user',
      uuid: 'su1',
      parentUuid: null,
      isSidechain: true,
      agentId: 'sub1',
      sessionId: sid,
      cwd: '/Users/dev/app',
      timestamp: '2026-11-25T12:00:05.000Z',
      message: { role: 'user', content: 'Subagent task' },
    },
    {
      type: 'assistant',
      uuid: 'sa1',
      parentUuid: 'su1',
      isSidechain: true,
      agentId: 'sub1',
      sessionId: sid,
      timestamp: '2026-11-25T12:00:06.000Z',
      message: {
        id: 'sm1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_sub', name: 'Bash', input: { command: 'pwd' } }],
      },
    },
  ];

  writeFileSync(
    join(subDir, 'agent-sub1.jsonl'),
    `${subLines.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8'
  );

  return { root, sid };
}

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
    const sJson = JSON.parse(sRes.stdout);

    assert.equal(sJson.schema, 'agentic/1');
    assert.equal(sJson.sessions.length, 1);
    assert.equal(sJson.sessions[0].title.text, 'CLI Test Session');

    // 2. commands --json, --failed, --subagents
    const cRes = invoke(['commands', sid, '--json'], root);

    assert.equal(cRes.code, 0, cRes.stderr);
    const cJson = JSON.parse(cRes.stdout);

    assert.equal(cJson.schema, 'agentic/1');
    assert.equal(cJson.commands.length, 2);
    assert.equal(cJson.commands[0].effectiveCwd, '/tmp/work');
    assert.equal(cJson.commands[0].label, 'ls -la');

    const failRes = invoke(['commands', sid, '--failed', '--json'], root);

    assert.equal(JSON.parse(failRes.stdout).commands.length, 1);

    const subRes = invoke(['commands', sid, '--subagents', '--json'], root);

    assert.equal(JSON.parse(subRes.stdout).commands.length, 3);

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
    const expJson = JSON.parse(expRes.stdout);

    assert.equal(expJson.schema, 'agentic/1');
    assert.equal(expJson.command.whatItIs.source, 'agent_claim');
    assert.equal(expJson.command.effectiveCwd, '/tmp/work');
    assert.ok(expJson.actions.some((a) => a.id === 'copyCommand'));

    // 6. doctor --json
    const docRes = invoke(['doctor', '--recent', '10', '--json'], root);

    assert.equal(docRes.code, 0);
    const docJson = JSON.parse(docRes.stdout);

    assert.equal(docJson.schema, 'agentic/1');
    assert.equal(docJson.conservationOk, true);
    assert.equal(docJson.conservationFailures, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
