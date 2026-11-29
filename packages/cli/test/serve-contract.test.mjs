import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkContract, readContract, stripGrease } from '../../core/dist/contract/index.js';
import { resolveInfraActions } from '../../core/dist/index.js';
import { InfraProviderError, createAuthority, sealActions } from '../../node/dist/index.js';
import { fakeProvider, readLive, writeSpec } from '../../node/test/helpers/fake-provider.mjs';
import { runCli, serve } from '../dist/cli.js';
import { repeatedMemberName } from '../dist/serve.js';
import { createFixtureRoot } from './helpers/fixture-root.mjs';
import { AE_BIN, inProcess, makeRef } from './helpers/serve-client.mjs';

/**
 * What the published contract promises about the wire, asked of a running server. Every
 * line these clients read is also held to the schema, strictly, by `wireClient` itself.
 */

const SCHEMA_FILE = fileURLToPath(
  new URL('../../../contract/agentic-1.schema.json', import.meta.url)
);

/** A registered stack over the fake provider, with as large a spec as a test wants. */
async function makeWorld(t, files = { 'a.txt': '1' }, providerOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-contract-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = {
    stateDir: join(root, 'state'),
    specRoot: join(root, 'spec'),
    liveDir: join(root, 'live'),
    metaDir: join(root, 'meta'),
    executed: 0,
  };

  writeSpec(world.specRoot, files);

  world.provider = fakeProvider({
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    ...providerOpts,
  });

  world.authority = createAuthority({
    stateDir: world.stateDir,
    surface: 'serve-stdio',
    providers: { fake: world.provider },
  });

  await world.authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.specRoot });

  // Counts what gets as far as the authority.
  const execute = world.authority.execute;

  world.authority.execute = (ref, opts) => {
    world.executed += 1;

    return execute(ref, opts);
  };

  world.ledgerFiles = () => {
    try {
      return readdirSync(join(world.stateDir, 'infra', 'demo', 'ledger')).sort();
    } catch {
      return [];
    }
  };

  return world;
}

test('ae schema prints the schema file byte for byte, however slowly it is read', async () => {
  const file = readFileSync(SCHEMA_FILE);
  const digest = `sha256:${createHash('sha256').update(file).digest('hex')}`;

  // Larger than a pipe buffer, so a process that exits before its output drains cuts it off.
  assert.ok(file.length > 64 * 1024);

  // A real pipe whose reader is late, as in `ae schema | jq`: the writer has to wait for it.
  const piped = spawnSync(
    '/bin/sh',
    ['-c', '"$0" "$1" schema | { sleep 0.3; cat; }', process.execPath, AE_BIN],
    { maxBuffer: 8 * 1024 * 1024 }
  );

  assert.equal(piped.status, 0);
  assert.equal(piped.stdout.equals(file), true);

  const ae = (...args) => spawnSync(process.execPath, [AE_BIN, ...args], { encoding: 'utf8' });

  assert.equal(ae('schema', '--digest').stdout, `${digest}\n`);
  assert.equal(ae('schema', '--revision').stdout, `${JSON.parse(file)['x-agentic'].revision}\n`);
  assert.equal(ae('schema', '--nope').status, 2);
  assert.equal(ae('schema', '--digest', 'extra').status, 2);

  // The server names the same bytes, so a client can pin what it was written against.
  const client = inProcess(serve, { roots: [] });
  const hello = await client.call('hello');

  assert.deepEqual(hello.contract, {
    id: JSON.parse(file).$id,
    revision: JSON.parse(file)['x-agentic'].revision,
    digest,
  });
});

test('every error says whether the request started', async (t) => {
  const { root, sid } = createFixtureRoot();

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = await makeWorld(t);
  const client = inProcess(serve, { roots: [root], authority: world.authority });
  const apply = makeRef({ op: 'infra_apply', planHash: `hmac-sha256:${'0'.repeat(64)}` });

  const answer = async (method, params) => {
    const { error } = await client.send(method, params);

    return [error.code, error.phase];
  };

  // Turned away before anything was read or run. Sending it again as it is cannot help.
  assert.deepEqual(await answer('nope'), ['unknown_method', 'rejected']);
  assert.deepEqual(await answer('commands', {}), ['bad_params', 'rejected']);
  assert.deepEqual(await answer('hello', { schema: 'agentic/2' }), [
    'unsupported_schema',
    'rejected',
  ]);
  assert.deepEqual(await answer('execute', { ref: apply }), ['not_permitted', 'rejected']);

  client.raw('{"id":"extra","method":"hello","trace":"abc"}\n');

  const extra = (await client.responseFor('extra')).error;

  assert.deepEqual([extra.code, extra.phase], ['invalid_request', 'rejected']);
  assert.equal(world.executed, 0);

  // Started, and could not answer.
  assert.deepEqual(await answer('commands', { session: 'nosuch' }), ['not_found', 'failed']);
  assert.deepEqual(await answer('infra.status', { stack: 'nope' }), ['not_found', 'failed']);
  assert.deepEqual(await answer('output', { session: sid, command: '2', stream: 'stderr' }), [
    'unavailable',
    'failed',
  ]);

  const small = inProcess(serve, { roots: [root], limits: { maxResponseBytes: 700 } });
  const tooLarge = (await small.send('commands', { session: sid })).error;

  assert.deepEqual([tooLarge.code, tooLarge.phase], ['result_too_large', 'failed']);

  // An authority that throws is the case `failed` exists for: something may have happened.
  const thrower = await makeWorld(t);

  thrower.authority.execute = () => Promise.reject(new Error('the disk is on fire'));

  const broken = inProcess(serve, { authority: thrower.authority });
  const internal = (await broken.send('execute', { ref: makeRef({ op: 'infra_plan' }) })).error;

  assert.deepEqual([internal.code, internal.phase], ['internal_error', 'failed']);
  assert.match(internal.message, /the disk is on fire/);

  // A request the server never started because it was stopping.
  let stop = () => undefined;

  const slow = await makeWorld(t, { 'a.txt': '1' }, { planDelayMs: 10_000 });
  const plan = slow.provider.plan;

  slow.provider.plan = (specRoot, cancel) => {
    stop();

    return plan(specRoot, cancel);
  };

  const stopping = inProcess(serve, { authority: slow.authority });

  stop = () => stopping.server.drain('signal', 143);

  stopping.raw(
    [
      { id: 1, method: 'execute', params: { ref: makeRef({ op: 'infra_plan' }) } },
      { id: 2, method: 'hello' },
    ]
      .map((request) => `${JSON.stringify(request)}\n`)
      .join('')
  );

  await stopping.server.done;

  const never = stopping.lines.find((line) => line.id === 2).error;

  assert.deepEqual([never.code, never.phase], ['shutting_down', 'rejected']);

  // A line the server cannot pin on a request was never a request that started.
  for (const bad of ['not json\n', '[1]\n', '{"id":null,"method":"hello"}\n']) {
    const faulted = inProcess(serve, { roots: [root] });

    faulted.raw(bad);
    await faulted.server.done;

    assert.equal(faulted.lines.length, 1);
    assert.equal(faulted.lines[0].id, null);
    assert.equal(faulted.lines[0].error.phase, 'rejected');
  }
});

test('a line is framed one way: what is skipped, what is a request, what ends the connection', async (t) => {
  const { root } = createFixtureRoot();

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hello = (id, more = '') => `{"id":${id},"method":"hello"${more}}`;
  const client = inProcess(serve, { roots: [root] });

  // Blank lines are skipped, a carriage return before the line feed is white space, and a
  // line with a usable id is a request whatever else is wrong with it: the connection goes on.
  client.raw(
    [
      '',
      ' \t\r',
      `${hello(1)}\r`,
      '{"id":2,"method":42}',
      '{"id":3}',
      hello(4, ',"params":{"schema":"agentic/1"}'),
      hello(5, ',"params":{"schema":"agentic/2"}'),
      '{"id":6,"method":"nope","params":{"session":7}}',
      hello(7),
      '',
    ].join('\n')
  );

  const last = await client.send('hello', undefined, 99);
  const answers = client.lines.map((line) => [line.id, line.ok ? 'ok' : line.error.code]);

  assert.deepEqual(answers, [
    [1, 'ok'],
    [2, 'unknown_method'],
    [3, 'unknown_method'],
    [4, 'ok'],
    [5, 'unsupported_schema'],
    [6, 'unknown_method'],
    [7, 'ok'],
    [last.id, 'ok'],
  ]);

  assert.match(client.lines[1].error.message, /method must be a string/);

  // A hello after the first changes nothing and is answered as the first was.
  assert.deepEqual(client.lines[3].result, client.lines[0].result);
  assert.deepEqual(last.result, client.lines[0].result);

  // What is not a request ends the connection, with one id null line and nothing after it.
  // Input ends after each, so a server that took the line as a request stops as well, and
  // the difference is an assertion that fails, not a wait that never ends.
  const ends = [
    ['a byte order mark', `﻿${hello(1)}\n`, 'parse_error'],
    ['a form feed is not white space', '\f\n', 'parse_error'],
    ['a member named jsonrpc', '{"jsonrpc":"2.0","id":1,"method":"hello"}\n', 'invalid_request'],
    ['a string', '"hello"\n', 'invalid_request'],
  ];

  for (const [what, bytes, code] of ends) {
    const faulted = inProcess(serve, { roots: [root] });

    faulted.raw(bytes);
    faulted.input.end();
    await faulted.server.done;

    assert.equal(faulted.lines.length, 1, what);
    assert.deepEqual([faulted.lines[0].id, faulted.lines[0].error.code], [null, code], what);
  }

  // A limit counts the line without its line feed, and a line of exactly the limit is in.
  const exact = hello(1);
  const fits = inProcess(serve, { roots: [root], limits: { maxLineBytes: exact.length } });

  fits.raw(`${exact}\n`);
  assert.equal((await fits.send('hello', undefined, 2)).ok, true);
  assert.equal(fits.lines[0].ok, true);

  const over = inProcess(serve, { roots: [root], limits: { maxLineBytes: exact.length - 1 } });

  over.raw(`${exact}\n`);
  over.input.end();
  await over.server.done;
  assert.equal(over.lines[0].id, null);

  // The same on the way out: a response of exactly the limit is written, one byte less is not.
  // (A hello would not do here: it reports the limit, so its length moves with it.)
  const listed = await client.send('sessions', {}, 100);

  assert.equal(listed.result.sessions.length, 1);

  const room = Buffer.byteLength(JSON.stringify(listed));

  for (const [maxResponseBytes, code] of [
    [room, undefined],
    [room - 1, 'result_too_large'],
  ]) {
    const sized = inProcess(serve, { roots: [root], limits: { maxResponseBytes } });
    const answer = await sized.send('sessions', {}, 100);

    assert.equal(answer.error?.code, code);
  }
});

/** Writes `text` to a fresh server, ends its input, and gives back every byte it wrote. */
async function rawExchange(text, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];

  output.on('data', (chunk) => chunks.push(chunk));

  const server = serve({ input, output, roots: [], ...options });

  input.end(text);
  await server.done;

  return Buffer.concat(chunks).toString('utf8');
}

test('a line means the same to every parser, or it is not a request', async () => {
  // JSON.parse keeps the last of two members with one name; another parser keeps the first
  // or refuses the line. Either way the line is not a request, at any depth and however the
  // name is spelled.
  const ends = [
    ['an id twice', '{"id":1,"method":"hello","id":2}'],
    ['a name twice deep in the params', '{"id":1,"method":"hello","params":{"x":[{"a":1,"a":2}]}}'],
    ['one name spelled two ways', '{"id":1,"method":"hello","params":{"a":1,"\\u0061":2}}'],
    // Echoed, the id would come back as U+FFFD: another id.
    ['an id that is a surrogate standing alone', '{"id":"\\ud800","method":"hello"}'],
    ['an id that ends in half a pair', '{"id":"a\\udc00","method":"hello"}'],
  ];

  for (const [what, line] of ends) {
    const lines = (await rawExchange(`${line}\n`))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

    assert.equal(lines.length, 1, what);
    assert.deepEqual([lines[0].id, lines[0].error.code], [null, 'invalid_request'], what);
  }

  // One name in two objects is two members, a name inside a string is text, and a pair of
  // surrogates is one character: each line below is a request.
  const requests = [
    '{"id":1,"method":"nope","params":{"a":{"x":1},"b":{"x":1},"c":[{"x":1},{"x":2}]}}',
    '{"id":2,"method":"nope","params":{"s":"\\"s\\":1,\\"s\\":2","t":"{\\"id\\":0}"}}',
    '{"id":"\\ud83d\\ude00","method":"hello"}',
  ];

  const answered = (await rawExchange(`${requests.join('\n')}\n`)).trim().split('\n');

  assert.deepEqual(
    answered.map((line) => JSON.parse(line).id),
    [1, 2, '\u{1f600}']
  );

  // An integer id goes back as a minus sign and digits, never a fraction or an exponent.
  const spelled = [
    ['-0', '0'],
    ['-5', '-5'],
    ['7.0', '7'],
    ['1e1', '10'],
    ['-9007199254740991', '-9007199254740991'],
  ];

  for (const [sent, written] of spelled) {
    const text = await rawExchange(`{"id":${sent},"method":"hello"}\n`);

    assert.match(text, new RegExp(`^\\{"schema":"agentic/1","id":${written},"ok":true,`), sent);
  }
});

test('the scan for a repeated name takes a deep line, a wide one and escaped quotes', () => {
  const deep = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
  const wide = `{${Array.from({ length: 50_000 }, (_, index) => `"k${index}":${index}`).join(',')}}`;

  assert.equal(repeatedMemberName(deep), undefined);
  assert.equal(repeatedMemberName(wide), undefined);
  assert.equal(repeatedMemberName(`${wide.slice(0, -1)},"k49999":0}`), 'k49999');
  assert.equal(repeatedMemberName('{"a":"\\\\","a":1}'), 'a');
  assert.equal(repeatedMemberName('[{"a":1},{"a":1}]'), undefined);
});

// Room for what a stack offers next, sealed refs and all, and for nothing as long as a plan.
const NARROW_BYTES = 4096;

test('a result too large to send loses its data, and the token of a question it could not show', async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 300 }, (_, index) => [`file-${String(index).padStart(3, '0')}.txt`, 'x'])
  );

  const world = await makeWorld(t, files);
  const wide = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });
  const narrow = inProcess(serve, {
    authority: world.authority,
    allow: ['infra_apply'],
    limits: { maxResponseBytes: NARROW_BYTES },
  });

  const planned = await wide.send('execute', { ref: makeRef({ op: 'infra_plan' }) });
  const plan = planned.result.data;

  assert.equal(plan.changes.length, 300);
  assert.ok(Buffer.byteLength(JSON.stringify(planned)) > NARROW_BYTES);

  // A read that does not fit says so. There is nothing else in it to lose.
  const slimPlan = await narrow.execute(makeRef({ op: 'infra_plan' }));

  assert.equal(slimPlan.dataOmitted, true);
  assert.equal('data' in slimPlan, false);

  // What it offers next is small and stays: the apply still names the plan that was left out.
  const offered = slimPlan.actions.find((action) => action.id === 'infraApply').effect.ref;

  assert.deepEqual(Object.keys(slimPlan).sort(), ['actions', 'dataOmitted', 'outcome']);
  assert.deepEqual(offered.op, { op: 'infra_apply', planHash: plan.planHash });

  // A refusal that asks for confirmation and cannot show its plan is not a question: the
  // token stays behind with the plan, and the refusal says why.
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const unasked = await narrow.execute(makeRef(op, plan.stateVersion));

  assert.equal(unasked.outcome, 'refused');
  assert.equal(unasked.reason, 'needs_confirmation');
  assert.equal(unasked.dataOmitted, true);
  assert.equal('data' in unasked, false);
  assert.equal('confirmToken' in unasked, false);
  assert.match(unasked.detail, /over the response limit/);

  // It still names the plan, so a client can tell which one it was not shown.
  assert.equal(unasked.planHash, plan.planHash);

  // Where the plan can be read the question is asked, and the answer is good on any surface.
  const asked = await wide.execute(makeRef(op, plan.stateVersion));

  assert.equal(asked.data.planHash, plan.planHash);
  assert.equal(typeof asked.confirmToken, 'string');

  // And the apply keeps its receipt: the caller always learns what was claimed.
  const applied = await narrow.execute(makeRef(op, plan.stateVersion, asked.confirmToken));

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.dataOmitted, true);
  assert.deepEqual(applied.receipt, {
    kind: 'infra',
    stack: 'demo',
    seq: 1,
    op: 'infra_apply',
    planHash: plan.planHash,
    status: 'applied',
  });
  assert.equal(Object.keys(readLive(world.liveDir)).length, 300);

  // The status always arrives as well: every recovery path starts there. What the one
  // sequence changed stays behind, still counted, and what the stack offers is kept.
  const status = await narrow.send('infra.status', { stack: 'demo' });
  const [only] = status.result.status.revisions;

  assert.equal(only.seq, 1);
  assert.equal('changes' in only, false);
  assert.deepEqual(only.summary, { add: 300, change: 0, destroy: 0 });
  assert.ok(status.result.actions.some((action) => action.id === 'infraPlan'));

  const whole = await wide.send('infra.status', { stack: 'demo' });

  assert.equal(whole.result.status.revisions[0].changes.length, 300);

  // The same result through a server with room is whole.
  const drift = await wide.execute(makeRef({ op: 'infra_drift' }, 1));

  assert.equal(drift.data.kind, 'infra_drift');
  assert.equal('dataOmitted' in drift, false);

  // With no room for the actions either, they go too.
  const tiny = inProcess(serve, {
    authority: world.authority,
    allow: ['infra_apply'],
    limits: { maxResponseBytes: 256 },
  });

  const again = await tiny.execute(makeRef(op, plan.stateVersion));

  assert.equal(again.reason, 'stale_state');
  assert.equal('actions' in again, false);

  // A status has nothing left to shed by then, and says so without advice that does not apply.
  const none = await tiny.send('infra.status', { stack: 'demo' });

  assert.equal(none.error.code, 'result_too_large');
  assert.doesNotMatch(none.error.message, /limit"/);

  const fresh = await wide.execute(makeRef({ op: 'infra_plan' }, 1));

  assert.deepEqual(fresh.data.summary, { add: 0, change: 0, destroy: 0 });
});

test('a request with anything unknown in it, at any depth, never reaches the authority', async (t) => {
  const world = await makeWorld(t);
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });
  const good = makeRef({ op: 'infra_plan' });

  const variants = [
    { ...good, force: true },
    { ...good, op: { op: 'infra_plan', force: true } },
    { ...good, op: { op: 'infra_destroy' } },
    { ...good, target: { ...good.target, specRoot: '/etc' } },
    { ...good, target: { kind: 'path', path: '/etc' } },
    { ...good, target: { kind: 'stack', stack: '../demo' } },
    { ...good, subject: { ...good.subject, note: 'x' } },
    { ...good, actionId: 'infraNuke' },
    { ...good, stateVersion: -1 },
    { ...good, stateVersion: 0.5 },
    { ...good, stateVersion: '0' },
    { ...good, confirmToken: null },
  ];

  for (const ref of variants) {
    const response = await client.send('execute', { ref });

    assert.equal(response.ok, false, JSON.stringify(ref));
    assert.deepEqual([response.error.code, response.error.phase], ['bad_params', 'rejected']);

    // The message points at what was wrong, as a JSON Pointer into the params.
    assert.match(response.error.message, /^\/params\/ref/);
  }

  const beside = await client.send('execute', { ref: good, dryRun: true });

  assert.equal(beside.error.code, 'bad_params');
  assert.match(beside.error.message, /^\/params\/dryRun/);

  assert.equal(world.executed, 0);
  assert.deepEqual(world.ledgerFiles(), []);

  // The ref with nothing added is fine, so it was the additions that were refused.
  assert.equal((await client.execute(good)).outcome, 'done');
  assert.equal(world.executed, 1);
});

// Any control character, or a bidi control: what could move a cursor or turn text around.
const SHOWN_LINE_UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// The same, but a line feed and a tab are kept in text of more than one line.
const SHOWN_TEXT_UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

// A carriage return and an erase-line rewrite the line above; U+202E turns text around.
const EVIL = 'x\r\u001b[2Kgone\u202e';

test('text a person decides on cannot carry terminal controls, whatever the spec said', async (t) => {
  const world = await makeWorld(t, { [EVIL]: '1' }, { failOn: EVIL });
  const plan = world.provider.plan;

  world.provider.plan = async (...args) => {
    const planned = await plan(...args);
    const changes = planned.changes.map((change) => ({ ...change, summary: `adds ${EVIL}` }));

    return { ...planned, changes };
  };

  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  const assertShown = (value, what) => {
    assert.doesNotMatch(value, SHOWN_TEXT_UNSAFE, what);
    assert.match(value, /xgone/, `${what} keeps the text around the controls`);
  };

  const planned = await client.execute(makeRef({ op: 'infra_plan' }));
  const [change] = planned.data.changes;

  assert.equal(change.address, 'file.xgone');
  assert.equal(change.summary, 'adds xgone');

  for (const action of planned.actions) {
    assert.doesNotMatch(action.label, SHOWN_LINE_UNSAFE, action.id);
  }

  const apply = makeRef({ op: 'infra_apply', planHash: planned.data.planHash });
  const asked = await client.execute(apply);

  assert.equal(asked.data.changes[0].address, 'file.xgone');

  // The provider's own log of the failure quotes the address as it was.
  const failed = await client.execute({ ...apply, confirmToken: asked.confirmToken });

  assert.equal(failed.outcome, 'failed');
  assertShown(failed.detail, 'a failed apply');

  const { status } = await client.call('infra.status', { stack: 'demo' });
  const [revision] = status.revisions;

  assert.equal(revision.changes[0].address, 'file.xgone');
  assert.equal(revision.changes[0].summary, 'adds xgone');
  assertShown(revision.detail, 'a revision');

  // A provider that cannot plan is quoted in a refusal.
  world.provider.plan = async () => {
    throw new InfraProviderError(`no plan for ${EVIL}\nsecond line`);
  };

  const refused = await client.execute(makeRef({ op: 'infra_plan' }));

  assert.equal(refused.reason, 'plan_failed');
  assertShown(refused.detail, 'a refusal');
  assert.match(refused.detail, /\nsecond line$/, 'a line feed is kept in text of many lines');
});

test('what a plan would delete is named as it is shown, not as the spec spelled it', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1', [EVIL]: '1' });
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  const planned = await client.execute(makeRef({ op: 'infra_plan' }));
  const apply = makeRef({ op: 'infra_apply', planHash: planned.data.planHash });
  const asked = await client.execute(apply);
  const applied = await client.execute({ ...apply, confirmToken: asked.confirmToken });

  assert.equal(applied.outcome, 'done');

  // Out of the spec, the file is a delete: the one change a person cannot take back.
  writeSpec(world.specRoot, { 'a.txt': '1' });

  const removal = await client.execute(makeRef({ op: 'infra_plan' }, 1));

  assert.deepEqual(removal.data.summary, { add: 0, change: 0, destroy: 1 });
  assert.deepEqual(removal.data.irreversible, ['file.xgone']);

  const askedAgain = await client.execute(
    makeRef({ op: 'infra_apply', planHash: removal.data.planHash }, 1)
  );

  assert.equal(askedAgain.reason, 'needs_confirmation');
  assert.deepEqual(askedAgain.data.irreversible, ['file.xgone']);
});

test('a client that never builds a ref: it sends back the one an action carried', async (t) => {
  const world = await makeWorld(t);
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  // The status issues the first ref, so a client starts from a stack name and nothing else.
  const status = (await client.send('infra.status', { stack: 'demo' })).result;
  const planned = await client.execute(status.actions[0].effect.ref);
  const actions = planned.actions;
  const apply = actions.find((action) => action.id === 'infraApply');

  // What the server issues is what a holder of the plan alone would resolve, sealed.
  const runtime = new Set(['infra_plan', 'infra_apply', 'infra_drift']);

  assert.deepEqual(actions, sealActions(resolveInfraActions(planned.data, { runtime })));

  // The ref comes back as it arrived.
  const ref = apply.effect.ref;
  const asked = await client.execute(ref);

  assert.equal(asked.reason, 'needs_confirmation');

  const applied = await client.execute({ ...ref, confirmToken: asked.confirmToken });

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.receipt.status, 'applied');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // The other refs the plan offered are requests as they stand too.
  for (const action of actions.filter((entry) => entry.id !== 'infraApply')) {
    const result = await client.execute(action.effect.ref);

    assert.equal(result.outcome, 'done', action.id);
  }
});

test('a read-only server shows what it will not run, and says so before being asked', async (t) => {
  const world = await makeWorld(t);
  const writer = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });
  const reader = inProcess(serve, { authority: world.authority });

  const planned = await writer.execute(makeRef({ op: 'infra_plan' }));
  const applyRef = planned.actions.find((action) => action.id === 'infraApply').effect.ref;
  const asked = await writer.execute(applyRef);

  await writer.execute({ ...applyRef, confirmToken: asked.confirmToken });
  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });

  const again = await writer.execute(makeRef({ op: 'infra_plan' }, 1));
  const second = again.actions.find((action) => action.id === 'infraApply').effect.ref;
  const askedAgain = await writer.execute(second);

  await writer.execute({ ...second, confirmToken: askedAgain.confirmToken });

  const availability = (result) =>
    Object.fromEntries(result.actions.map((action) => [action.id, action.availability]));

  const unsupported = { ok: false, reason: 'unsupported' };
  const available = { ok: true };

  // The same stack, seen through each server: an action is offered or shown as out of reach
  // by what the server was spawned to carry.
  const writerStatus = (await writer.send('infra.status', { stack: 'demo' })).result;
  const readerStatus = (await reader.send('infra.status', { stack: 'demo' })).result;

  assert.deepEqual(availability(writerStatus), {
    infraPlan: available,
    infraRevert: unsupported,
    infraDrift: available,
  });
  assert.deepEqual(availability(readerStatus), availability(writerStatus));

  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });

  const readerPlan = await reader.execute(readerStatus.actions[0].effect.ref);
  const writerPlan = await writer.execute(writerStatus.actions[0].effect.ref);

  assert.deepEqual(availability(readerPlan).infraApply, unsupported);
  assert.deepEqual(availability(writerPlan).infraApply, available);

  // What the reader shows as out of reach is what it would turn away: the ref is the same
  // one, and the answer is not_permitted before the authority hears of it.
  const before = world.executed;
  const shown = readerPlan.actions.find((action) => action.id === 'infraApply').effect.ref;
  const refused = await reader.send('execute', { ref: shown });

  assert.equal(refused.error.code, 'not_permitted');
  assert.equal(refused.error.phase, 'rejected');
  assert.equal(world.executed, before);
});

test('an issued ref comes back as it was issued, or it is not a request', async (t) => {
  const world = await makeWorld(t);
  const client = inProcess(serve, { authority: world.authority, allow: ['infra_apply'] });

  const status = await client.call('infra.status', { stack: 'demo' });
  const planRef = status.actions[0].effect.ref;
  const planned = await client.execute(planRef);
  const ref = planned.actions.find((action) => action.id === 'infraApply').effect.ref;
  const { seal, ...unsealed } = ref;
  const { argsHash: _argsHash, ...withoutTag } = ref;
  const { actionId: _actionId, ...withoutId } = ref;

  assert.match(seal, /^ae1:[0-9a-f]{64}$/);

  const changed = [
    ['an older state', { ...ref, stateVersion: 7 }],
    ['another plan', { ...ref, op: { ...ref.op, planHash: `hmac-sha256:${'0'.repeat(64)}` } }],
    ['another op', { ...ref, op: planRef.op }],
    ['another stack', { ...ref, target: { kind: 'stack', stack: 'other' } }],
    ['a display tag left out', withoutTag],
    ['an action id left out', withoutId],
    ['a property added', { ...ref, force: true }],
    ['the seal of another ref', { ...ref, seal: planRef.seal }],
  ];

  const before = world.executed;

  for (const [what, sent] of changed) {
    const { error } = await client.send('execute', { ref: sent });

    assert.deepEqual([error?.code, error?.phase], ['bad_params', 'rejected'], what);
    assert.match(error.message, /^\/params\/ref is not the ref that was issued/, what);
  }

  // A seal is the server's to write: one in another form was never issued by it.
  for (const made of ['v9:abcdefabcdefabcdef', 'sealed-by-a-client!', 7, null]) {
    const { error } = await client.send('execute', { ref: { ...unsealed, seal: made } });

    assert.equal(error.code, 'bad_params', String(made));
    assert.match(error.message, /^\/params\/ref carries a seal this server could not have made/);
  }

  assert.equal(world.executed, before);
  assert.deepEqual(world.ledgerFiles(), []);

  // Equal means equal as a JSON value: key order and the spelling of a number are not it.
  const reordered = Object.fromEntries(Object.entries(ref).reverse());
  const respelled = JSON.stringify(ref).replace('"stateVersion":0', '"stateVersion":0.0e0');

  assert.notEqual(respelled, JSON.stringify(ref));
  assert.equal((await client.execute(reordered)).reason, 'needs_confirmation');

  client.raw(`{"id":"respelled","method":"execute","params":{"ref":${respelled}}}\n`);

  const asked = (await client.responseFor('respelled')).result;

  assert.equal(asked.reason, 'needs_confirmation');

  // The one thing a client adds is the token, and the seal does not cover it.
  const applied = await client.execute({ ...ref, confirmToken: asked.confirmToken });

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.receipt.status, 'applied');

  // A seal is not authority. A ref without one is a ref the client wrote, and it goes
  // through every gate like any other: this one names a state the stack has left.
  assert.equal((await client.execute(unsealed)).reason, 'stale_state');
});

/** Every string in a JSON value, keys included. */
function stringsIn(value) {
  if (typeof value === 'string') {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.flatMap(stringsIn);
  }

  if (value === null || typeof value !== 'object') {
    return [];
  }

  return Object.entries(value).flatMap(([key, entry]) => [key, ...stringsIn(entry)]);
}

/** A server whose lines are read as they are: a greased line is not in the strict schema. */
function rawServer(options) {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = [];
  let rest = '';

  output.setEncoding('utf8');

  output.on('data', (chunk) => {
    rest += chunk;

    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      waiting.shift()?.(JSON.parse(rest.slice(0, at)));
      rest = rest.slice(at + 1);
    }
  });

  serve({ input, output, ...options });

  let nextId = 1;

  /** Sends one request and gives back the line that answers it. One at a time. */
  return (method, params) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      input.write(`${JSON.stringify({ id: nextId++, method, params })}\n`);
    });
}

test('a greased server seals over its grease: a ref a client decoded and re-encoded is refused', async (t) => {
  const world = await makeWorld(t);
  const ask = rawServer({ authority: world.authority, grease: 7 });

  const status = await ask('infra.status', { stack: 'demo' });
  const ref = status.result.actions[0].effect.ref;

  assert.notDeepEqual(stripGrease(ref), ref);
  assert.match(ref.seal, /^ae1:/);

  // A client that decodes a ref into the fields it knows sends back less than it was given.
  // What is left is a well-formed ref, which is why only a seal can tell.
  const decoded = readContract('ActionRef', ref, { forDisplay: true });

  assert.deepEqual(checkContract('ActionRef', decoded, { strict: true }), []);

  for (const stripped of [decoded, stripGrease(ref)]) {
    const { error } = await ask('execute', { ref: stripped });

    assert.deepEqual([error?.code, error?.phase], ['bad_params', 'rejected']);
    assert.match(error.message, /^\/params\/ref is not the ref that was issued/);
  }

  assert.equal(world.executed, 0);

  // The likelier client drops the seal with everything else it has no field for. No seal is
  // left to fail, so a greased server remembers what it issued: the same ref with seal and
  // grease both gone is told apart from one a client wrote, with a token on it or without.
  const { seal: _seal, ...unsealed } = stripGrease(ref);

  assert.deepEqual(checkContract('ActionRef', unsealed, { strict: true }), []);

  for (const rebuilt of [unsealed, { ...unsealed, confirmToken: 'a-token-of-16-chars' }]) {
    const { error } = await ask('execute', { ref: rebuilt });

    assert.deepEqual([error?.code, error?.phase], ['bad_params', 'rejected']);
    assert.match(error.message, /^\/params\/ref was issued with a seal and came back without it/);
  }

  assert.equal(world.executed, 0);

  // A server that does not grease has nothing to hold such a ref to, and takes it.
  const plain = rawServer({ authority: world.authority });
  const taken = await plain('execute', { ref: unsealed });

  assert.equal(taken.result.outcome, 'done');
  assert.equal(world.executed, 1);

  // A ref the client wrote itself, from nothing it was issued, is a request like any other.
  const own = await ask('execute', { ref: { target: unsealed.target, op: unsealed.op } });

  assert.equal(own.result.outcome, 'done');
  assert.equal(world.executed, 2);

  // The ref as it came, grease and all, is the request.
  const planned = await ask('execute', { ref });

  assert.equal(planned.ok, true);
  assert.equal(planned.result.outcome, 'done');
  assert.equal(world.executed, 3);
});

/** A config root whose one session ran a command with half a surrogate pair in it. */
function loneSurrogateRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-surrogate-'));
  const projDir = join(root, 'projects', '-Users-dev-app');
  const sid = 'sess-surrogate-001';
  const lone = '\ud83d';

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const record = (uuid, parentUuid, type, content, second) => ({
    type,
    uuid,
    parentUuid,
    isSidechain: false,
    sessionId: sid,
    cwd: '/Users/dev/app',
    timestamp: `2026-11-25T12:00:0${second}.000Z`,
    message: { role: type, content },
  });

  const lines = [
    record('u1', null, 'user', `Say ${lone}`, 0),
    record(
      'a1',
      'u1',
      'assistant',
      [
        {
          type: 'tool_use',
          id: 'toolu_cut',
          name: 'Bash',
          input: { command: `echo "rocket ${lone}"`, description: `Cut ${lone} short` },
        },
      ],
      1
    ),
    record(
      'tr1',
      'a1',
      'user',
      [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_cut',
          content: `rocket ${lone}`,
          is_error: false,
        },
      ],
      2
    ),
  ];

  mkdirSync(projDir, { recursive: true });

  // JSON.stringify writes the lone half as an escape, which is how a harness's file has one.
  const text = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;

  assert.match(text, /\\ud83d/);
  writeFileSync(join(projDir, `${sid}.jsonl`), text, 'utf8');

  return { root, sid };
}

test('every string on the wire is well-formed Unicode, whatever the transcript holds', async (t) => {
  const { root, sid } = loneSurrogateRoot(t);
  const client = inProcess(serve, { roots: [root] });

  const results = [
    await client.call('sessions', {}),
    await client.call('commands', { session: sid }),
    await client.call('explain', { session: sid, command: '1' }),
    await client.call('output', { session: sid, command: '1' }),
    await client.call('output', { session: sid, command: '1', raw: true }),
  ];

  for (const result of results) {
    for (const text of stringsIn(result)) {
      assert.equal(text.isWellFormed(), true, JSON.stringify(text));
    }
  }

  // The lone half is replaced, one unit for one unit, so a count is of the text as sent.
  const [, commands, , output] = results;

  assert.equal(commands.commands[0].command.command, 'echo "rocket �"');
  assert.equal(output.text, 'rocket �');
  assert.equal(output.units, output.text.length);

  // The documents ae prints are held to the same rule.
  let printed = '';

  const io = { stdout: (chunk) => (printed += chunk), stderr: () => undefined, roots: [root] };

  assert.equal(runCli(['commands', sid, '--json'], io), 0);
  assert.equal(printed.includes('\\ud83d'), false);
  assert.equal(JSON.parse(printed).commands[0].command.command, 'echo "rocket �"');
});
