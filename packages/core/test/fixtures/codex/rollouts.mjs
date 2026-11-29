import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Synthetic Codex rollouts, one per normalization the fold makes. Every id, path and word is
 * made up; the shapes are the ones measured on real rollouts (Codex 0.129 to 0.172). Each
 * builder returns rows; `rolloutText` and `writeCodexRoot` put them on disk.
 */

export const MAIN = '0a010000-0000-7000-8000-00000000a001';
export const SWITCH = '0a020000-0000-7000-8000-00000000a002';
export const PARENT = '0a030000-0000-7000-8000-00000000a003';
export const CHILD = '0a040000-0000-7000-8000-00000000a004';
export const USER_FORK = '0a050000-0000-7000-8000-00000000a005';
export const OVERSIZE = '0a060000-0000-7000-8000-00000000a006';
export const ANSWERS = '0a070000-0000-7000-8000-00000000a007';

export const OVERSIZED_UNITS = 300_000;

const T0 = Date.parse('2031-03-04T10:00:00.000Z');

/** Rows of one rollout, numbered as Codex numbers them, from `startSec` on. */
function rollout(startSec) {
  const rows = [];
  let sec = startSec;

  const push = (type, payload, step = 1) => {
    sec += step;
    rows.push({
      timestamp: new Date(T0 + sec * 1000).toISOString(),
      ordinal: rows.length,
      type,
      payload,
    });
  };

  return { rows, push, ms: () => T0 + sec * 1000, sec: () => sec };
}

function meta(id, extra = {}) {
  return {
    session_id: id,
    id,
    timestamp: new Date(T0).toISOString(),
    cwd: '/work/demo app',
    originator: 'codex-tui',
    cli_version: '0.172.0',
    source: 'cli',
    thread_source: 'user',
    model_provider: 'synthetic',
    base_instructions: { text: 'Synthetic instructions.' },
    ...extra,
  };
}

const said = (turnId) => ({ internal_chat_message_metadata_passthrough: { turn_id: turnId } });

function userMessage(turnId, text, id) {
  return {
    type: 'message',
    ...(id ? { id } : {}),
    role: 'user',
    content: [{ type: 'input_text', text }],
    ...said(turnId),
  };
}

function assistantMessage(turnId, id, phase, text) {
  return {
    type: 'message',
    id,
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    phase,
    ...said(turnId),
  };
}

function completed(turnId, item, at) {
  return { type: 'item_completed', turn_id: turnId, item, started_at_ms: at, completed_at_ms: at };
}

function commandExecution(id, script, extra = {}) {
  return {
    type: 'CommandExecution',
    id,
    process_id: '1000',
    command: ['/bin/zsh', '-lc', script],
    cwd: 'file:///work/demo%20app',
    parsed_cmd: [{ type: 'unknown', cmd: script }],
    source: 'unified_exec_startup',
    status: 'completed',
    aggregated_output: '',
    exit_code: 0,
    duration: { secs: 0, nanos: 2_000_000 },
    ...extra,
  };
}

function usageRecord(turnId, responseId, usage) {
  const full = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    ...usage,
  };

  // The thread totals are cumulative and never what a turn used: a big number catches a
  // fold that reads them.
  const inflated = { ...full, input_tokens: 9_000_000 };

  return {
    thread_id: 'ignored',
    turn_id: turnId,
    response_id: responseId,
    usage: full,
    turn_token_usage: inflated,
    thread_token_usage: inflated,
  };
}

function totals(input, output) {
  return {
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: input + output,
      },
    },
  };
}

function execOutput(header, body) {
  return `Chunk ID: c0ffee\nWall time: 0.1000 seconds\n${header}\nOriginal token count: 3\nOutput:\n${body}`;
}

/**
 * One 0.172 thread, both streams: injected user parts, a prompt on both streams, commentary
 * then a command (twice), a failing command, a FileChange, a title the agent set, an image,
 * usage reported twice for one response, and a final answer one stream names by another id.
 * A second turn is aborted with commentary only.
 */
export function mainThread() {
  const r = rollout(0);
  const turn = 'turn-a1';

  r.push('session_meta', meta(MAIN, { git: { branch: 'main' } }), 0);
  r.push('event_msg', { type: 'task_started', turn_id: turn, started_at: (T0 + 1000) / 1000 });
  r.push('response_item', { type: 'message', role: 'developer', content: [], ...said(turn) });
  r.push('response_item', userMessage(turn, '# AGENTS.md instructions for /work\n\nBe kind.'));
  r.push(
    'response_item',
    userMessage(turn, '<environment_context>\n  <cwd>/work</cwd>\n</environment_context>')
  );
  r.push('world_state', { full: true, state: {} });
  r.push('turn_context', { turn_id: turn, cwd: '/work/demo app', model: 'synthetic-model-1' });
  r.push('response_item', userMessage(turn, 'List the files and fix the readme', 'um-r1'));
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'UserMessage',
        id: 'um-1',
        content: [{ type: 'text', text: 'List the files and fix the readme' }],
      },
      r.ms()
    )
  );
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'AgentMessage',
        id: 'msg-c1',
        content: [{ type: 'Text', text: 'Listing the files first.' }],
        phase: 'commentary',
      },
      r.ms()
    )
  );
  r.push(
    'response_item',
    assistantMessage(turn, 'msg-c1', 'commentary', 'Listing the files first.')
  );
  r.push('response_item', {
    type: 'custom_tool_call',
    call_id: 'call-exec-1',
    name: 'exec',
    input: "text(await tools.exec_command({cmd:'ls -la'}))",
    ...said(turn),
  });
  r.push(
    'event_msg',
    completed(
      turn,
      commandExecution('exec-0001', 'ls -la', {
        aggregated_output: 'total 0\nREADME.md\n',
        duration: { secs: 1, nanos: 250_000_000 },
      }),
      r.ms()
    )
  );
  r.push(
    'token_usage_record',
    usageRecord(turn, 'resp-1', {
      input_tokens: 1000,
      cached_input_tokens: 400,
      output_tokens: 50,
      reasoning_output_tokens: 10,
    })
  );
  r.push('response_item', {
    type: 'custom_tool_call_output',
    call_id: 'call-exec-1',
    output: [{ type: 'input_text', text: 'Script completed' }],
    ...said(turn),
  });
  r.push('event_msg', { type: 'token_count', ...totals(123_456, 789) });
  r.push('response_item', assistantMessage(turn, 'msg-c2', 'commentary', 'Now the missing file.'));
  r.push(
    'event_msg',
    completed(
      turn,
      commandExecution('exec-0002', 'cat missing.txt', {
        status: 'failed',
        exit_code: 1,
        aggregated_output: 'cat: missing.txt: No such file or directory\n',
      }),
      r.ms()
    )
  );
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'FileChange',
        id: 'exec-0003',
        changes: {
          '/work/demo app/README.md': {
            type: 'update',
            unified_diff: '@@ -1 +1,2 @@\n-old line\n+new line\n+more\n',
            move_path: null,
          },
          '/work/demo app/NOTES.md': { type: 'add', content: 'one\ntwo' },
          '/work/demo app/old.txt': { type: 'delete', content: 'gone' },
          '/work/demo app/a.txt': {
            type: 'update',
            unified_diff: '@@ -1 +1 @@\n-a\n+b\n',
            move_path: '/work/demo app/b.txt',
          },
        },
        status: 'completed',
        stdout: 'Success.\n',
        stderr: '',
      },
      r.ms()
    )
  );
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'McpToolCall',
        id: 'exec-0004',
        server: 'codex_tui',
        tool: 'set_thread_title',
        arguments: { title: 'Fix the demo readme' },
        readOnlyHint: false,
        status: 'completed',
        result: { content: [], isError: false },
        duration: { secs: 0, nanos: 1_000_000 },
      },
      r.ms()
    )
  );
  r.push(
    'event_msg',
    completed(
      turn,
      { type: 'ImageView', id: 'exec-0005', path: 'file:///work/demo%20app/shot%231.png' },
      r.ms()
    )
  );
  r.push(
    'token_usage_record',
    usageRecord(turn, 'resp-1', {
      input_tokens: 1000,
      cached_input_tokens: 400,
      output_tokens: 50,
      reasoning_output_tokens: 10,
    })
  );
  r.push(
    'token_usage_record',
    usageRecord(turn, 'resp-2', {
      input_tokens: 2000,
      cached_input_tokens: 1500,
      output_tokens: 80,
    })
  );
  r.push(
    'response_item',
    assistantMessage(turn, 'msg_final_1', 'final_answer', 'Done: the readme is fixed.')
  );
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'AgentMessage',
        id: 'item_final_1',
        content: [{ type: 'Text', text: 'Done: the readme is fixed.' }],
        phase: 'final_answer',
      },
      r.ms()
    )
  );
  r.push('event_msg', {
    type: 'task_complete',
    turn_id: turn,
    completed_at: r.ms() / 1000,
    last_agent_message: 'Done: the readme is fixed.',
  });

  const second = 'turn-a2';

  r.push('event_msg', {
    type: 'task_started',
    turn_id: second,
    started_at: (r.ms() + 1000) / 1000,
  });
  r.push(
    'response_item',
    userMessage(second, '<turn_aborted>\nThe user interrupted the previous turn on purpose.')
  );
  r.push('response_item', userMessage(second, 'Now explain it', 'um-r2'));
  r.push('response_item', assistantMessage(second, 'msg-c3', 'commentary', 'Looking into it.'));
  r.push('event_msg', { type: 'turn_aborted', turn_id: second, reason: 'interrupted' });

  return r.rows;
}

/**
 * A thread begun on 0.170 (the model's stream only) and resumed on 0.172 (both). Commentary
 * followed by two commands belongs to neither. The second half has a call the client
 * settled before the model's output arrived, one after, and one only the client recorded.
 * Usage is first a running total, then per-response records.
 */
export function switchThread() {
  const r = rollout(100);
  const one = 'turn-b1';
  const two = 'turn-b2';
  const call = (callId, cmd) => ({
    type: 'function_call',
    name: 'exec_command',
    arguments: JSON.stringify({ cmd, workdir: '/work/legacy', yield_time_ms: 1000 }),
    call_id: callId,
    ...said(one),
  });

  r.push('session_meta', meta(SWITCH, { cli_version: '0.170.0', cwd: '/work/legacy' }), 0);
  r.push('event_msg', { type: 'task_started', turn_id: one });
  r.push('turn_context', { turn_id: one, cwd: '/work/legacy', model: 'synthetic-model-0' });
  r.push('response_item', userMessage(one, 'Run the checks'));
  r.push('response_item', assistantMessage(one, 'msg-b1', 'commentary', 'Running both checks.'));
  r.push('response_item', call('call-L1', 'npm test'));
  r.push('response_item', call('call-L2', 'npm run dev'));
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-L1',
    output: execOutput('Process exited with code 1', 'FAIL one test\n'),
    ...said(one),
  });
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-L2',
    output: execOutput('Process running with session ID 4242', 'listening\n'),
    ...said(one),
  });
  r.push('event_msg', { type: 'token_count', ...totals(100, 10) });
  r.push('event_msg', { type: 'token_count', ...totals(100, 10) });
  r.push('event_msg', { type: 'token_count', ...totals(300, 30) });
  r.push('response_item', assistantMessage(one, 'msg-b2', 'final_answer', 'One test fails.'));
  r.push('event_msg', { type: 'task_complete', turn_id: one });

  const resumed = (callId, cmd) => ({ ...call(callId, cmd), ...said(two) });

  r.push('event_msg', { type: 'task_started', turn_id: two });
  r.push('response_item', userMessage(two, 'Fix it'));
  r.push('response_item', resumed('call-B1', 'npm test -- --fix'));
  r.push(
    'event_msg',
    completed(
      two,
      commandExecution('call-B1', 'npm test -- --fix', {
        command: ['/bin/bash', '-lc', 'npm test -- --fix'],
        cwd: 'file:///work/legacy',
        aggregated_output: 'PASS\n',
      }),
      r.ms()
    )
  );
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-B1',
    output: execOutput('Process exited with code 7', 'stale\n'),
    ...said(two),
  });
  r.push('response_item', resumed('call-B2', 'git status'));
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-B2',
    output: execOutput('Process exited with code 0', 'clean\n'),
    ...said(two),
  });
  r.push(
    'event_msg',
    completed(
      two,
      commandExecution('call-B2', 'git status', {
        cwd: 'file:///work/legacy',
        aggregated_output: 'clean\n',
        stdout: 'clean\n',
        stderr: '',
      }),
      r.ms()
    )
  );
  r.push(
    'event_msg',
    completed(
      two,
      commandExecution('exec-B3', 'echo done', { aggregated_output: 'done\n' }),
      r.ms()
    )
  );
  r.push(
    'token_usage_record',
    usageRecord(two, 'resp-b1', { input_tokens: 400, cached_input_tokens: 100, output_tokens: 20 })
  );
  r.push('event_msg', { type: 'token_count', ...totals(700, 50) });
  r.push('event_msg', { type: 'task_complete', turn_id: two });

  return r.rows;
}

/** A thread that starts a subagent thread and hears it finish. */
export function parentThread() {
  const r = rollout(200);
  const turn = 'turn-p1';

  r.push('session_meta', meta(PARENT), 0);
  r.push('event_msg', { type: 'task_started', turn_id: turn });
  r.push('response_item', userMessage(turn, 'Split the work'));
  r.push('response_item', {
    type: 'function_call',
    name: 'spawn_agent',
    arguments: '{"task_name":"helper"}',
    call_id: 'call-spawn-1',
    ...said(turn),
  });
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'SubAgentActivity',
        id: 'call-spawn-1',
        kind: 'started',
        agent_thread_id: CHILD,
        agent_path: '/root/helper',
        model: null,
      },
      r.ms()
    )
  );
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-spawn-1',
    output: '{"task_name":"/root/helper"}',
    ...said(turn),
  });
  r.push('event_msg', completed(turn, commandExecution('exec-P1', 'echo parent'), r.ms()));
  r.push(
    'event_msg',
    completed(
      turn,
      {
        type: 'SubAgentActivity',
        id: 'call-wait-1',
        kind: 'completed',
        agent_thread_id: CHILD,
        agent_path: '/root/helper',
      },
      r.ms()
    )
  );
  r.push('event_msg', { type: 'task_complete', turn_id: turn });

  return r.rows;
}

/**
 * The subagent thread: its first line is its own, the second is the parent's copied head,
 * and everything before ordinal 6 is the parent's history, a command and usage included.
 */
export function childThread() {
  const r = rollout(210);
  const copied = 'turn-p1';
  const own = 'turn-c1';

  r.push(
    'session_meta',
    meta(CHILD, {
      session_id: PARENT,
      forked_from_id: PARENT,
      parent_thread_id: PARENT,
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: PARENT,
            depth: 1,
            agent_path: '/root/helper',
            agent_nickname: 'Ada',
          },
        },
      },
      thread_source: 'subagent',
      agent_nickname: 'Ada',
      agent_path: '/root/helper',
      subagent_history_start_ordinal: 6,
    }),
    0
  );
  r.push('session_meta', meta(PARENT), 0);
  r.push('event_msg', { type: 'task_started', turn_id: copied }, 0);
  r.push('response_item', userMessage(copied, 'Split the work'), 0);
  r.push(
    'response_item',
    {
      type: 'function_call',
      name: 'exec_command',
      arguments: '{"cmd":"rm -rf build"}',
      call_id: 'call-inherited-1',
      ...said(copied),
    },
    0
  );
  r.push(
    'token_usage_record',
    usageRecord(copied, 'resp-inherited', { input_tokens: 99_999, output_tokens: 9_999 }),
    0
  );
  r.push('event_msg', { type: 'task_started', turn_id: own });
  r.push('response_item', userMessage(own, 'Do the helper part'));
  r.push('event_msg', completed(own, commandExecution('exec-C1', 'echo child'), r.ms()));
  r.push('token_usage_record', usageRecord(own, 'resp-c1', { input_tokens: 10, output_tokens: 5 }));
  r.push('event_msg', { type: 'task_complete', turn_id: own });

  return r.rows;
}

/** A thread the user forked from the main one: no parent, a thread it was copied from. */
export function userForkThread() {
  const r = rollout(300);
  const turn = 'turn-f1';

  r.push('session_meta', meta(USER_FORK, { forked_from_id: MAIN }), 0);
  r.push('event_msg', { type: 'task_started', turn_id: turn });
  r.push('response_item', userMessage(turn, 'Try another approach'));
  r.push('event_msg', completed(turn, commandExecution('exec-F1', 'echo fork'), r.ms()));
  r.push('event_msg', { type: 'task_complete', turn_id: turn });

  return r.rows;
}

/**
 * Two commands whose output is over 256 KiB, one from the model's stream and one the
 * client's, and a third whose output the exec tool clipped.
 */
export function oversizeThread() {
  const r = rollout(400);
  const turn = 'turn-o1';

  r.push('session_meta', meta(OVERSIZE), 0);
  r.push('event_msg', { type: 'task_started', turn_id: turn });
  r.push('response_item', userMessage(turn, 'Print a lot'));
  r.push('response_item', {
    type: 'function_call',
    name: 'exec_command',
    arguments: '{"cmd":"yes | head"}',
    call_id: 'call-big-1',
    ...said(turn),
  });
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-big-1',
    output: execOutput('Process exited with code 0', 'y\n'.repeat(OVERSIZED_UNITS / 2)),
    ...said(turn),
  });
  r.push(
    'event_msg',
    completed(
      turn,
      commandExecution('exec-big-2', 'cat big.log', {
        aggregated_output: `"quoted"\t${'z'.repeat(OVERSIZED_UNITS)}`,
        exit_code: 3,
        status: 'failed',
      }),
      r.ms()
    )
  );
  r.push('response_item', {
    type: 'function_call',
    name: 'exec_command',
    arguments: '{"cmd":"cat long.txt","max_output_tokens":10}',
    call_id: 'call-clip-1',
    ...said(turn),
  });
  r.push('response_item', {
    type: 'function_call_output',
    call_id: 'call-clip-1',
    output: execOutput('Process exited with code 0', 'start\u2026120 tokens truncated\u2026end\n'),
    ...said(turn),
  });
  r.push('event_msg', { type: 'task_complete', turn_id: turn });

  return r.rows;
}

/** A trailing memory-citation block, as the model appends it and the client strips it. */
export const CITATION =
  '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[made up]\n' +
  '</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>';

function agentMessage(turnId, id, phase, text, at) {
  return completed(
    turnId,
    { type: 'AgentMessage', id, content: [{ type: 'Text', text }], phase },
    at
  );
}

/**
 * Messages the two streams name by different ids: the model says the same commentary twice
 * and the client records both copies after it, and the model's copy of the final answer
 * carries a citation block the client's does not. A second turn has the model's copy only.
 */
export function answerThread() {
  const r = rollout(500);
  const turn = 'turn-n1';
  const answer = 'The answer is 42.\n\n';

  r.push('session_meta', meta(ANSWERS), 0);
  r.push('event_msg', { type: 'task_started', turn_id: turn });
  r.push('response_item', userMessage(turn, 'What is the answer?'));
  r.push('response_item', assistantMessage(turn, 'msg_rep_1', 'commentary', 'Working on it.'));
  r.push('response_item', assistantMessage(turn, 'msg_rep_2', 'commentary', 'Working on it.'));
  r.push('event_msg', agentMessage(turn, 'item-1', 'commentary', 'Working on it.', r.ms()));
  r.push('event_msg', agentMessage(turn, 'item-2', 'commentary', 'Working on it.', r.ms()));
  r.push('event_msg', agentMessage(turn, 'item-3', 'final_answer', answer, r.ms()));
  r.push('response_item', assistantMessage(turn, 'msg_ans_1', 'final_answer', answer + CITATION));
  r.push('event_msg', { type: 'task_complete', turn_id: turn });

  const second = 'turn-n2';

  r.push('event_msg', { type: 'task_started', turn_id: second });
  r.push('response_item', userMessage(second, 'And again?'));
  r.push(
    'response_item',
    assistantMessage(second, 'msg_ans_2', 'final_answer', `Still 42.${CITATION}`)
  );
  r.push('event_msg', { type: 'task_complete', turn_id: second });

  return r.rows;
}

export const THREADS = {
  [MAIN]: mainThread,
  [SWITCH]: switchThread,
  [PARENT]: parentThread,
  [CHILD]: childThread,
  [USER_FORK]: userForkThread,
  [OVERSIZE]: oversizeThread,
};

export function rolloutText(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

/**
 * A Codex home: every thread under `sessions/2031/03/04/`, and a `session_index.jsonl` that
 * names one of them (twice: the last name wins). Returns each thread's rollout path.
 */
export function writeCodexRoot(root) {
  const day = join(root, 'sessions', '2031', '03', '04');
  const paths = {};

  mkdirSync(day, { recursive: true });

  Object.entries(THREADS).forEach(([id, build], at) => {
    const path = join(day, `rollout-2031-03-04T10-0${at}-00-${id}.jsonl`);

    writeFileSync(path, rolloutText(build()));
    paths[id] = path;
  });

  const index = [
    { id: SWITCH, thread_name: 'Checks thread', updated_at: '2031-03-04T10:00:00Z' },
    { id: SWITCH, thread_name: 'Legacy checks thread', updated_at: '2031-03-04T10:05:00Z' },
  ];

  writeFileSync(
    join(root, 'session_index.jsonl'),
    `${index.map((row) => JSON.stringify(row)).join('\n')}\n`
  );

  return paths;
}
