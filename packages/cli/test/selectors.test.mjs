import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { serve } from '../dist/cli.js';
import { createFixtureRoot } from './helpers/fixture-root.mjs';
import { inProcess } from './helpers/serve-client.mjs';

/**
 * What a selector names when more than one session is in play. The contract says an id is
 * unique within one session and no further, so every lookup here crosses a subagent that
 * reused an id.
 */

const ROOT_URI = 'agent://claude/sess-cli-test-001';
const SUB1_URI = `${ROOT_URI}/sub/sub1`;
const SUB2_URI = `${ROOT_URI}/sub/sub2`;

/** One subagent transcript: a prompt, then a command per entry, each with its output. */
function subagentLines(sid, agentId, startedAt, commands) {
  const base = { isSidechain: true, agentId, sessionId: sid };
  const at = (seconds) => new Date(Date.parse(startedAt) + seconds * 1000).toISOString();

  const lines = [
    {
      ...base,
      type: 'user',
      uuid: `${agentId}-u`,
      parentUuid: null,
      cwd: '/Users/dev/app',
      timestamp: at(0),
      message: { role: 'user', content: 'Subagent task' },
    },
  ];

  for (const [index, command] of commands.entries()) {
    const asked = `${agentId}-a${index}`;

    lines.push({
      ...base,
      type: 'assistant',
      uuid: asked,
      parentUuid: lines.at(-1).uuid,
      timestamp: at(index * 2 + 1),
      message: {
        id: `${agentId}-m${index}`,
        role: 'assistant',
        content: [
          { type: 'tool_use', id: command.id, name: 'Bash', input: { command: command.run } },
        ],
      },
    });

    lines.push({
      ...base,
      type: 'user',
      uuid: `${agentId}-r${index}`,
      parentUuid: asked,
      timestamp: at(index * 2 + 2),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: command.id, content: command.wrote, is_error: false },
        ],
      },
      toolUseResult: { stdout: command.wrote, stderr: '', interrupted: false },
    });
  }

  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

/**
 * The shared fixture, plus a second subagent that started before the first and reused its
 * command id, and a third whose agent id cannot be part of a uri.
 */
function crowdedRoot(t) {
  const { root, sid } = createFixtureRoot();
  const subDir = join(root, 'projects', '-Users-dev-app', sid, 'subagents');

  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    join(subDir, 'agent-sub2.jsonl'),
    subagentLines(sid, 'sub2', '2026-11-25T11:59:00.000Z', [
      { id: 'toolu_sub', run: 'echo from sub2', wrote: 'from sub2' },
      { id: 'toolu_two', run: 'echo two', wrote: 'two' },
    ])
  );

  writeFileSync(
    join(subDir, 'agent-not a uri part.jsonl'),
    subagentLines(sid, 'not a uri part', '2026-11-25T11:58:00.000Z', [
      { id: 'toolu_stray', run: 'echo stray', wrote: 'stray' },
    ])
  );

  return inProcess(serve, { roots: [root] });
}

test('subagents are listed in the order they started, and one that cannot be named is left out', async (t) => {
  const client = crowdedRoot(t);
  const alone = await client.send('commands', { session: ROOT_URI });
  const all = await client.send('commands', { session: ROOT_URI, subagents: true });
  const own = alone.result.commands.map((row) => row.command.id);
  const listed = all.result.commands.map((row) => [row.command.sessionUri, row.command.id]);

  // The session's own commands come first and keep their indices whoever else is listed.
  assert.deepEqual(
    listed.slice(0, own.length).map(([, id]) => id),
    own
  );

  assert.deepEqual(
    all.result.commands.slice(0, own.length).map((row) => row.index),
    alone.result.commands.map((row) => row.index)
  );

  // sub2 started first, so it is listed first, whatever order the directory gave.
  assert.deepEqual(listed.slice(own.length), [
    [SUB2_URI, 'toolu_sub'],
    [SUB2_URI, 'toolu_two'],
    [SUB1_URI, 'toolu_sub'],
  ]);

  // The third subagent's id cannot be part of a uri. It is not served under the name of the
  // session that started it, where its command would have counted as that session's.
  assert.equal(
    listed.some(([, id]) => id === 'toolu_stray'),
    false
  );

  const stray = await client.send('explain', { session: ROOT_URI, command: '=toolu_stray' });

  assert.equal(stray.error.code, 'not_found');
});

test('an id two subagents share names neither from outside, and each from inside', async (t) => {
  const client = crowdedRoot(t);
  const shared = await client.send('explain', { session: ROOT_URI, command: '=toolu_sub' });

  assert.equal(shared.error.code, 'not_found');

  const bare = await client.send('explain', { session: ROOT_URI, command: 'toolu_sub' });

  assert.equal(bare.error.code, 'not_found');

  for (const [uri, run] of [
    [SUB1_URI, 'pwd'],
    [SUB2_URI, 'echo from sub2'],
  ]) {
    const explained = await client.send('explain', { session: uri, command: '=toolu_sub' });
    const { command, actions } = explained.result;

    assert.equal(command.command, run);
    assert.equal(command.sessionUri, uri);

    // What can be done about a command is about that command: the session that ran it.
    for (const action of actions) {
      assert.equal(action.subject.ref.session, uri, action.id);
    }
  }

  // The output read is the output of the command named, not of the first with that id.
  const wrote = await client.send('output', { session: SUB2_URI, command: '=toolu_sub' });

  assert.equal(wrote.result.text, 'from sub2');

  const first = await client.send('explain', { session: SUB2_URI, command: '1' });

  assert.equal(first.result.output.preview, 'from sub2');

  const quiet = await client.send('explain', { session: SUB1_URI, command: '1' });

  assert.equal(quiet.result.output.preview, '');
});

test('a selector is read one way: digits are an index, an id comes before a prefix', async (t) => {
  const client = crowdedRoot(t);
  const explain = (command, session = ROOT_URI) => client.send('explain', { session, command });
  const first = await explain('1');

  // Leading zeros do not make an index something else, and there is no command 0.
  assert.deepEqual((await explain('001')).result.command, first.result.command);
  assert.equal((await explain('0')).error.code, 'not_found');
  assert.equal((await explain('999')).error.code, 'not_found');

  // Only the ASCII digits are digits. Anything else is an id, and no command has this one.
  assert.equal((await explain('１')).error.code, 'not_found');

  // An id only a subagent has is found from the session that started it, whole or by prefix.
  assert.equal((await explain('toolu_two')).result.command.sessionUri, SUB2_URI);
  assert.equal((await explain('toolu_tw')).result.command.sessionUri, SUB2_URI);

  // A prefix several of the session's own commands share is decided there: not_found, even
  // though exactly one subagent command would have matched a longer one.
  assert.equal((await explain('toolu_')).error.code, 'not_found');

  // An index counts in the session named and nowhere else.
  assert.equal((await explain('2', SUB2_URI)).result.command.id, 'toolu_two');
  assert.equal((await explain('3', SUB2_URI)).error.code, 'not_found');
});
