import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveInfraActions } from '../../core/dist/index.js';
import { createAuthority, sealActions } from '../../node/dist/index.js';
import { fakeProvider, readLive, writeSpec } from '../../node/test/helpers/fake-provider.mjs';
import { serve } from '../dist/cli.js';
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

// Room for what a stack offers next, sealed refs and all, and for nothing as long as a plan.
const NARROW_BYTES = 4096;

test('an execute result too large to send loses its data, never its token or its receipt', async (t) => {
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

  // The refusal that asks for confirmation keeps the token it exists to deliver.
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await narrow.execute(makeRef(op, plan.stateVersion));

  assert.equal(asked.outcome, 'refused');
  assert.equal(asked.reason, 'needs_confirmation');
  assert.equal(asked.dataOmitted, true);
  assert.equal('data' in asked, false);
  assert.equal(typeof asked.confirmToken, 'string');

  // It still names the plan the token is bound to, so the plan can be read and compared.
  assert.equal(asked.planHash, plan.planHash);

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

  // The same result through a server with room is whole.
  const drift = await wide.execute(makeRef({ op: 'infra_drift' }, 1));

  assert.equal(drift.data.kind, 'infra_drift');
  assert.equal('dataOmitted' in drift, false);

  // With no room for the actions either, they go too. The token never does.
  const tiny = inProcess(serve, {
    authority: world.authority,
    allow: ['infra_apply'],
    limits: { maxResponseBytes: 256 },
  });

  const again = await tiny.execute(makeRef(op, plan.stateVersion));

  assert.equal(again.reason, 'stale_state');
  assert.equal('actions' in again, false);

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
