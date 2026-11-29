import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A Claude config root with one session: two commands (one with spilled output that carries
 * a terminal escape, one that failed) and a subagent with a third. The caller removes it.
 */
export function createFixtureRoot() {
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
