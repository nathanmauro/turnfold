import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createAuthority } from '../../node/dist/index.js';
import {
  fakeProvider,
  readEvents,
  readLive,
  writeSpec,
} from '../../node/test/helpers/fake-provider.mjs';
import { runCli, serve } from '../dist/cli.js';
import { createFixtureRoot } from './helpers/fixture-root.mjs';
import { inProcess, makeRef, wireClient } from './helpers/serve-client.mjs';

/**
 * The stdio wire, in process: what a request may say, what a response always is, and what
 * the server does when it has to stop. The same server as a real child process, with real
 * pipes and signals, is in `serve-process.test.mjs`.
 */

function fixture(t) {
  const { root, sid } = createFixtureRoot();

  t.after(() => rmSync(root, { recursive: true, force: true }));

  return { root, sid };
}

/** A registered stack over the fake provider. `wrap` lets a test get inside the provider. */
async function makeWorld(t, providerOpts = {}, wrap = (provider) => provider) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-serve-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = {
    stateDir: join(root, 'state'),
    specRoot: join(root, 'spec'),
    liveDir: join(root, 'live'),
    metaDir: join(root, 'meta'),
  };

  writeSpec(world.specRoot, { 'a.txt': '1' });

  const provider = fakeProvider({
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    ...providerOpts,
  });

  world.authority = createAuthority({
    stateDir: world.stateDir,
    surface: 'serve-stdio',
    providers: { fake: wrap(provider) },
  });

  await world.authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.specRoot });

  world.ledgerFiles = () => {
    const dir = join(world.stateDir, 'infra', 'demo', 'ledger');

    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };

  world.readLedger = (name) =>
    JSON.parse(readFileSync(join(world.stateDir, 'infra', 'demo', 'ledger', name), 'utf8'));

  return world;
}

async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    if (check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.fail(`timed out waiting for ${what}`);
}

/** Plans, asks, and returns the ref that will apply once it is sent. */
async function confirmedApply(client) {
  const plan = (await client.execute(makeRef({ op: 'infra_plan' }))).data;
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await client.execute(makeRef(op, plan.stateVersion));

  assert.equal(asked.reason, 'needs_confirmation');

  return makeRef(op, plan.stateVersion, asked.confirmToken);
}

function invokeCli(args, root) {
  let stdout = '';
  const io = { stdout: (text) => (stdout += text), stderr: () => undefined, roots: [root] };

  assert.equal(runCli(args, io), 0);

  return stdout;
}

test('the server is silent until asked, and answers each request exactly once', async (t) => {
  const { root } = fixture(t);
  const client = inProcess(serve, { roots: [root] });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(client.lines.length, 0);

  const hello = await client.call('hello', { schema: 'agentic/1' });

  assert.equal(hello.server, 'ae');
  assert.equal(hello.pid, process.pid);
  assert.deepEqual(hello.allow, []);
  assert.ok(hello.methods.includes('execute'));
  assert.equal(hello.limits.maxLineBytes, 1024 * 1024);

  const wrongSchema = await client.send('hello', { schema: 'agentic/2' });

  assert.equal(wrongSchema.ok, false);
  assert.equal(wrongSchema.error.code, 'unsupported_schema');

  client.end();

  assert.deepEqual(await client.server.done, { reason: 'eof', exitCode: 0, answered: 2 });
  assert.equal(client.lines.length, 2);
});

test('the read verbs return exactly what ae --json prints', async (t) => {
  const { root, sid } = fixture(t);
  const client = inProcess(serve, { roots: [root] });

  const same = async (method, params, argv) => {
    const result = await client.call(method, params);
    const printed = JSON.parse(invokeCli([...argv, '--json'], root));

    assert.deepEqual({ schema: 'agentic/1', ...result }, printed, method);

    return result;
  };

  const sessions = await same('sessions', { limit: 5 }, ['sessions', '--limit', '5']);

  assert.equal(sessions.sessions[0].title.text, 'CLI Test Session');

  const commands = await same('commands', { session: sid }, ['commands', sid]);

  assert.equal(commands.commands.length, 2);

  await same('commands', { session: sid, failed: true }, ['commands', sid, '--failed']);
  await same('commands', { session: sid, subagents: true }, ['commands', sid, '--subagents']);
  await same('commands', { session: sid, limit: 1 }, ['commands', sid, '--limit', '1']);
  await same('explain', { session: sid, command: '1' }, ['explain', sid, '1']);
  await same('doctor', { recent: 10 }, ['doctor', '--recent', '10']);

  // A unique prefix of the session id resolves, as it does on the command line.
  const byPrefix = await client.call('commands', { session: sid.slice(0, 8) });

  assert.equal(byPrefix.session.uri, commands.session.uri);

  // Output is sanitized by default and verbatim only when asked.
  const out = await client.call('output', { session: sid, command: '1' });
  const raw = await client.call('output', { session: sid, command: 'toolu_cmd1', raw: true });

  assert.equal(out.text, invokeCli(['copy-out', sid, '1', '--stdout'], root));
  assert.equal(out.text.includes('\x1b'), false);
  assert.equal(raw.text.includes('\x1b[201~'), true);
  assert.equal(raw.itemId, 'toolu_cmd1');

  const noStderr = await client.send('output', { session: sid, command: '2', stream: 'stderr' });

  assert.equal(noStderr.error.code, 'unavailable');
});

test('the wire names sessions by id, never by path', async (t) => {
  const { root, sid } = fixture(t);
  const client = inProcess(serve, { roots: [root] });
  const transcript = join(root, 'projects', '-Users-dev-app', `${sid}.jsonl`);

  // A transcript that is a symlink out of the root is not one of this server's sessions.
  const outside = mkdtempSync(join(tmpdir(), 'agentic-outside-'));

  t.after(() => rmSync(outside, { recursive: true, force: true }));

  writeFileSync(join(outside, 'secret.jsonl'), readFileSync(transcript));
  symlinkSync(
    join(outside, 'secret.jsonl'),
    join(root, 'projects', '-Users-dev-app', 'evil.jsonl')
  );

  const code = async (method, params) => (await client.send(method, params)).error?.code;

  assert.equal(await code('commands', { session: transcript }), 'bad_params');
  assert.equal(await code('commands', { session: '../x' }), 'bad_params');
  assert.equal(await code('explain', { session: `./${sid}`, command: '1' }), 'bad_params');

  // The CLI would open a file of this name in the working directory. The wire will not.
  assert.equal(await code('commands', { session: 'package.json' }), 'not_found');
  assert.equal(await code('commands', { session: 'evil' }), 'not_found');
  assert.equal(await code('doctor', { paths: [transcript] }), 'bad_params');

  assert.equal(await code('commands', {}), 'bad_params');
  assert.equal(await code('commands', { session: sid, limit: 0 }), 'bad_params');
  assert.equal(await code('commands', { session: sid, allbranches: true }), 'bad_params');
  assert.equal(await code('output', { session: sid, command: '1', stream: 'both' }), 'bad_params');
  assert.equal(await code('explain', { session: sid, command: '99' }), 'not_found');
  assert.equal(await code('sessions', []), 'bad_params');

  // None of that ended the connection: errors that carry an id are ordinary answers.
  assert.equal(await code('nope'), 'unknown_method');
  assert.equal((await client.call('commands', { session: sid })).commands.length, 2);
});

test('a server spawned without --allow reads, plans and reports drift, and cannot apply', async (t) => {
  const world = await makeWorld(t);
  const client = inProcess(serve, { authority: world.authority });

  const plan = await client.execute(makeRef({ op: 'infra_plan' }));

  assert.equal(plan.outcome, 'done');
  assert.equal(plan.data.kind, 'infra_plan');
  assert.deepEqual(plan.data.summary, { add: 1, change: 0, destroy: 0 });

  const drift = await client.execute(makeRef({ op: 'infra_drift' }));

  assert.equal(drift.data.status, 'pending');

  const apply = await client.send('execute', {
    ref: makeRef({ op: 'infra_apply', planHash: plan.data.planHash }),
  });

  assert.equal(apply.ok, false);
  assert.equal(apply.error.code, 'not_permitted');
  assert.match(apply.error.message, /--allow infra_apply/);

  const revert = await client.send('execute', {
    ref: makeRef({ op: 'infra_revert', targetRevision: 1 }),
  });

  assert.equal(revert.error.code, 'not_permitted');

  // An op this build does not know never reaches the authority.
  for (const ref of [{}, { op: 'infra_apply' }, { op: { op: 'infra_destroy' } }, { op: {} }]) {
    assert.equal((await client.send('execute', { ref })).error.code, 'bad_params');
  }

  assert.deepEqual(readLive(world.liveDir), {});
  assert.deepEqual(world.ledgerFiles(), []);

  const status = await client.call('infra.status', { stack: 'demo' });

  assert.equal(status.status.stateVersion, 0);
  assert.equal(status.status.head, 'none');
  assert.equal((await client.send('infra.status', { stack: 'nope' })).error.code, 'not_found');

  // A stack name is a name: anything that could be read as a path never reaches the registry.
  assert.equal((await client.send('infra.status', { stack: '../etc' })).error.code, 'bad_params');
});

test('with --allow, plan -> confirm -> apply runs over the wire and refusals are results', async (t) => {
  const world = await makeWorld(t);
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  assert.deepEqual((await client.call('hello')).allow, ['infra_apply']);

  const plan = (await client.execute(makeRef({ op: 'infra_plan' }))).data;
  const op = { op: 'infra_apply', planHash: plan.planHash };

  // A refusal from the authority is a successful response whose result says no.
  const asked = await client.send('execute', { ref: makeRef(op, plan.stateVersion) });

  assert.equal(asked.ok, true);
  assert.equal(asked.result.outcome, 'refused');
  assert.equal(asked.result.reason, 'needs_confirmation');
  assert.deepEqual(readLive(world.liveDir), {});

  const token = asked.result.confirmToken;
  const applied = await client.execute(makeRef(op, plan.stateVersion, token));

  assert.equal(applied.outcome, 'done');
  assert.deepEqual(applied.receipt, {
    kind: 'infra',
    stack: 'demo',
    seq: 1,
    op: 'infra_apply',
    planHash: plan.planHash,
    status: 'applied',
  });
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // A read sent after the apply's response sees its outcome.
  const status = (await client.call('infra.status', { stack: 'demo' })).status;

  assert.equal(status.head, 'applied');
  assert.equal(status.stateVersion, 1);

  // The intent says which surface asked and how long the confirmation took.
  const intent = world.readLedger('000001.intent.json');

  assert.equal(intent.origin.surface, 'serve-stdio');
  assert.equal(intent.origin.ppid, process.ppid);
  assert.ok(intent.confirm.consumedAtMs >= intent.confirm.mintedAtMs);

  const replay = await client.execute(makeRef(op, plan.stateVersion, token));

  assert.equal(replay.reason, 'stale_state');

  // The allow list is per op: this server applies but was never given revert.
  const revert = await client.send('execute', {
    ref: makeRef({ op: 'infra_revert', targetRevision: 1 }, 1),
  });

  assert.equal(revert.error.code, 'not_permitted');
});

test('pipelined requests on one stack never run the provider twice at once', async (t) => {
  const world = await makeWorld(t, { planDelayMs: 20 });
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  // Reads queue behind each other: all three answer, one provider run at a time.
  const reads = await Promise.all([
    client.execute(makeRef({ op: 'infra_plan' })),
    client.execute(makeRef({ op: 'infra_drift' })),
    client.execute(makeRef({ op: 'infra_plan' })),
  ]);

  assert.deepEqual(
    reads.map((result) => result.outcome),
    ['done', 'done', 'done']
  );

  // Two applies with the same confirmed ref: the second does not queue, it is refused.
  const ref = await confirmedApply(client);
  const [first, second] = await Promise.all([client.execute(ref), client.execute(ref)]);

  assert.equal(first.receipt?.status, 'applied');
  assert.equal(second.reason, 'owned_elsewhere');
  assert.deepEqual(world.ledgerFiles(), ['000001.intent.json', '000001.outcome.json']);

  const starts = readEvents(world.metaDir).filter((entry) => entry.event.endsWith('-start'));

  assert.ok(starts.length >= 6);
  assert.deepEqual([...new Set(starts.map((entry) => entry.active))], [1]);
});

test('a line the server cannot attribute to a request ends the connection', async (t) => {
  const { root } = fixture(t);

  const cases = [
    ['parse_error', 'not json\n'],
    ['parse_error', Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a])],
    ['invalid_request', '[1,2]\n'],
    ['invalid_request', '"hello"\n'],
    ['invalid_request', '{"jsonrpc":"2.0","id":7,"method":"hello"}\n'],
    ['invalid_request', '{"method":"hello"}\n'],
    ['invalid_request', '{"id":1.5,"method":"hello"}\n'],
    ['invalid_request', '{"id":"","method":"hello"}\n'],
    ['invalid_request', '{"id":null,"method":"hello"}\n'],
    ['line_too_long', `{"id":2,"method":"hello","params":{"schema":"${'x'.repeat(600)}"}}\n`],
  ];

  for (const [code, bad] of cases) {
    const client = inProcess(serve, { roots: [root], limits: { maxLineBytes: 512 } });

    // One good request before the fault, one after, all in a single write.
    client.input.write(
      Buffer.concat([
        Buffer.from('{"id":"before","method":"hello"}\n'),
        Buffer.from(bad),
        Buffer.from('{"id":"after","method":"hello"}\n'),
      ])
    );

    const summary = await client.server.done;

    assert.deepEqual(summary, { reason: 'fault', exitCode: 65, answered: 1 }, code);

    // What arrived whole before the fault ran. The fault is reported once with no id.
    // Nothing after it was started.
    assert.deepEqual(
      client.lines.map((line) => [line.id, line.ok, line.error?.code]),
      [
        ['before', true, undefined],
        [null, false, code],
      ],
      code
    );
  }
});

test('input that ends mid-line is a fault; input that ends cleanly drains and exits 0', async (t) => {
  const { root } = fixture(t);
  const cut = inProcess(serve, { roots: [root] });

  cut.raw('{"id":1,"method":"hello"}\n{"id":2,"method":"hel');
  cut.end();

  assert.deepEqual(await cut.server.done, { reason: 'fault', exitCode: 65, answered: 1 });
  assert.equal(cut.lines[1].error.code, 'truncated_line');

  // The batch form: everything received before the end of input runs.
  const batch = inProcess(serve, { roots: [root] });

  batch.raw(
    '{"id":1,"method":"hello"}\n{"id":2,"method":"sessions"}\n{"id":3,"method":"doctor"}\n'
  );
  batch.end();

  assert.deepEqual(await batch.server.done, { reason: 'eof', exitCode: 0, answered: 3 });
  assert.deepEqual(
    batch.lines.map((line) => line.id),
    [1, 2, 3]
  );
});

test('two requests in flight under one id end the connection; the first is still answered', async (t) => {
  const world = await makeWorld(t, { planDelayMs: 40 });
  const client = inProcess(serve, { authority: world.authority });
  const request = `${JSON.stringify({ id: 'p', method: 'execute', params: { ref: makeRef({ op: 'infra_plan' }) } })}\n`;

  client.raw(request + request);

  assert.deepEqual(await client.server.done, { reason: 'fault', exitCode: 65, answered: 1 });

  const fault = client.lines.find((line) => line.id === null);
  const answer = client.lines.find((line) => line.id === 'p');

  assert.equal(fault.error.code, 'duplicate_id');

  // The fault line waits for the request it interrupted: it is the last thing written.
  assert.equal(client.lines.at(-1), fault);

  // The fault cancelled the plan before it claimed anything, and said so under its id.
  assert.equal(answer.ok, true);
  assert.equal(answer.result.reason, 'cancelled');
});

test('chunk edges, CRLF and blank lines do not change what a request means', async (t) => {
  const { root } = fixture(t);
  const client = inProcess(serve, { roots: [root] });

  const text =
    '\n  \r\n' +
    '{"id":"é漢字🙂","method":"sessions","params":{"project":"é漢字🙂"}}\r\n' +
    '\n' +
    '{"id":2,"method":"hello"}\n';

  // One byte at a time splits every multibyte character across writes.
  for (const byte of Buffer.from(text)) {
    client.input.write(Buffer.from([byte]));
  }

  client.end();

  assert.deepEqual(await client.server.done, { reason: 'eof', exitCode: 0, answered: 2 });
  assert.equal(client.lines[0].id, 'é漢字🙂');
  assert.deepEqual(client.lines[0].result, { sessions: [] });
  assert.equal(client.lines[1].id, 2);
});

test('a result over the response limit is an error that names the way out', async (t) => {
  const { root, sid } = fixture(t);
  const client = inProcess(serve, { roots: [root], limits: { maxResponseBytes: 700 } });

  const big = await client.send('commands', { session: sid });

  assert.equal(big.ok, false);
  assert.equal(big.error.code, 'result_too_large');
  assert.match(big.error.message, /limit/);
  assert.equal((await client.call('hello')).server, 'ae');
});

test('a reader that stops reading slows the server down; nothing is dropped', async (t) => {
  const { root } = fixture(t);
  const sink = new PassThrough();
  const held = [];
  let open = false;

  // A pipe whose far end is not being read: writes are accepted and never complete.
  const output = new Writable({
    highWaterMark: 64,
    write(chunk, _encoding, callback) {
      held.push([chunk, callback]);
      flush();
    },
  });

  const flush = () => {
    while (open && held.length > 0) {
      const [chunk, callback] = held.shift();

      sink.write(chunk);
      callback();
    }
  };

  const input = new PassThrough();

  const server = serve({
    input,
    output,
    roots: [root],
    limits: { maxInFlight: 4 },
    outputHighWaterBytes: 2048,
  });

  const client = wireClient(input, sink);
  const total = 400;

  for (let id = 1; id <= total; id++) {
    input.write(`${JSON.stringify({ id, method: 'hello' })}\n`);
  }

  await new Promise((resolve) => setTimeout(resolve, 100));

  // The server answered a few, then stopped taking requests instead of buffering answers.
  assert.equal(input.isPaused(), true);
  assert.equal(client.lines.length, 0);

  open = true;
  flush();
  input.end();

  assert.deepEqual(await server.done, { reason: 'eof', exitCode: 0, answered: total });
  await until(() => client.lines.length === total, 'every response');
  assert.deepEqual(
    client.lines.map((line) => line.id),
    Array.from({ length: total }, (_, index) => index + 1)
  );
});

test('a stop signal cancels what has not claimed anything and answers what never started', async (t) => {
  let drainNow = () => undefined;

  // Stops the server from inside the first plan, while two more requests sit in its queue.
  const world = await makeWorld(t, { planDelayMs: 10_000 }, (provider) => ({
    ...provider,
    plan: (specRoot, cancel) => {
      drainNow();

      return provider.plan(specRoot, cancel);
    },
  }));

  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  drainNow = () => client.server.drain('signal', 143);

  const apply = makeRef({ op: 'infra_apply', planHash: 'hmac-sha256:never' });

  client.raw(
    [
      { id: 1, method: 'execute', params: { ref: makeRef({ op: 'infra_plan' }) } },
      { id: 2, method: 'execute', params: { ref: apply } },
      { id: 3, method: 'hello' },
    ]
      .map((request) => `${JSON.stringify(request)}\n`)
      .join('')
  );

  assert.deepEqual(await client.server.done, { reason: 'signal', exitCode: 143, answered: 3 });

  const byId = new Map(client.lines.map((line) => [line.id, line]));

  // The plan in flight was cancelled by the authority: a result, with nothing claimed.
  assert.equal(byId.get(1).result.reason, 'cancelled');

  // The requests behind it never started, and are told so.
  assert.equal(byId.get(2).error.code, 'shutting_down');
  assert.equal(byId.get(3).error.code, 'shutting_down');

  assert.deepEqual(
    readEvents(world.metaDir).map((entry) => entry.event),
    ['plan-start', 'plan-cancelled']
  );
  assert.deepEqual(world.ledgerFiles(), []);
});

test('a claimed apply runs to its outcome through a stop signal', async (t) => {
  const world = await makeWorld(t, { applyDelayMs: 150 });
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });
  const ref = await confirmedApply(client);
  const applying = client.execute(ref);

  await until(
    () => readEvents(world.metaDir).some((entry) => entry.event === 'apply-start'),
    'the apply to start'
  );

  client.server.drain('signal', 143);

  // Requests sent after the signal are not read.
  client.raw('{"id":"late","method":"hello"}\n');

  const applied = await applying;

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.receipt.status, 'applied');
  assert.deepEqual(await client.server.done, { reason: 'signal', exitCode: 143, answered: 3 });
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  assert.equal(world.readLedger('000001.outcome.json').status, 'applied');
  assert.equal(
    client.lines.some((line) => line.id === 'late'),
    false
  );
});

test('a second stop signal asks the provider to stop; the ledger records an interrupted failure', async (t) => {
  const world = await makeWorld(t, { applyDelayMs: 10_000 });
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });
  const ref = await confirmedApply(client);
  const applying = client.execute(ref);

  await until(
    () => readEvents(world.metaDir).some((entry) => entry.event === 'apply-start'),
    'the apply to start'
  );

  // The first signal alone does not touch a claimed apply.
  client.server.drain('signal', 130);

  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(world.ledgerFiles(), ['000001.intent.json']);

  client.server.interrupt();

  const result = await applying;

  // Not a refusal: a sequence was claimed, so the result carries a receipt.
  assert.equal(result.outcome, 'failed');
  assert.equal(result.reason, 'apply_failed');
  assert.equal(result.receipt.status, 'failed');
  assert.equal(result.receipt.seq, 1);

  const outcome = world.readLedger('000001.outcome.json');

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.interrupted, true);
  assert.deepEqual(await client.server.done, { reason: 'signal', exitCode: 130, answered: 3 });
});

test('a closed output stream cancels unclaimed work and still finishes a claimed apply', async (t) => {
  const planning = await makeWorld(t, { planDelayMs: 10_000 });
  const reader = inProcess(serve, { authority: planning.authority });

  reader.raw(
    `${JSON.stringify({ id: 1, method: 'execute', params: { ref: makeRef({ op: 'infra_plan' }) } })}\n`
  );

  await until(() => readEvents(planning.metaDir).length > 0, 'the plan to start');

  reader.output.destroy();

  assert.deepEqual(await reader.server.done, {
    reason: 'output_closed',
    exitCode: 74,
    answered: 1,
  });
  assert.equal(readEvents(planning.metaDir).at(-1).event, 'plan-cancelled');

  const applying = await makeWorld(t, { applyDelayMs: 150 });
  const writer = inProcess(serve, { authority: applying.authority, allow: ['infra_apply'] });
  const ref = await confirmedApply(writer);

  writer.raw(`${JSON.stringify({ id: 'a', method: 'execute', params: { ref } })}\n`);

  await until(
    () => readEvents(applying.metaDir).some((entry) => entry.event === 'apply-start'),
    'the apply to start'
  );

  writer.output.destroy();

  // Nobody is left to read the response. The ledger gets the outcome all the same.
  assert.equal((await writer.server.done).exitCode, 74);
  assert.equal(applying.readLedger('000001.outcome.json').status, 'applied');
  assert.deepEqual(readLive(applying.liveDir), { 'a.txt': '1' });
});
