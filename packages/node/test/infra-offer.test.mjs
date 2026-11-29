import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertConforms, holdToContract } from '../../core/test/helpers/contract.mjs';
import {
  INFRA_RUNTIME,
  createAuthority,
  stackStatusResult,
  withNextActions,
} from '../dist/index.js';
import { fakeProvider, readLive, writeSpec } from './helpers/fake-provider.mjs';

/**
 * What a surface offers next: the refs it issues with a status and with a result. The claim
 * under test is that a client never has to build a ref, and that nothing offered is
 * something the authority would not take.
 */

async function makeWorld(t, files = { 'a.txt': '1' }, providerOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-offer-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = {
    specRoot: join(root, 'spec'),
    liveDir: join(root, 'live'),
  };

  writeSpec(world.specRoot, files);

  world.authority = holdToContract(
    createAuthority({
      stateDir: join(root, 'state'),
      providers: {
        fake: fakeProvider({
          liveDir: world.liveDir,
          metaDir: join(root, 'meta'),
          ...providerOpts,
        }),
      },
    })
  );

  await world.authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.specRoot });

  /** What a surface answers: the authority's result with the actions that follow from it. */
  world.execute = async (ref, runtime = INFRA_RUNTIME) => {
    const result = await withNextActions(
      world.authority,
      ref,
      await world.authority.execute(ref),
      runtime
    );

    assertConforms('ExecuteResult', result);

    return result;
  };

  world.status = (runtime = INFRA_RUNTIME) => {
    const result = stackStatusResult(world.authority.status('demo'), runtime);

    assertConforms('InfraStatusResult', result);

    return result;
  };

  return world;
}

/** The ref of the action named `id`, after the trip over a wire that any ref makes. */
function issued(result, id) {
  const action = result.actions.find((entry) => entry.id === id);

  assert.ok(action, `${id} is offered among ${result.actions.map((entry) => entry.id)}`);
  assert.deepEqual(action.availability, { ok: true }, id);

  return JSON.parse(JSON.stringify(action.effect.ref));
}

const offeredIds = (result) => result.actions.map((action) => action.id);

test('a client that builds no ref: the status offers the first and every result the next', async (t) => {
  const world = await makeWorld(t);
  const start = world.status();

  // Nothing is applied and nothing is planned: there is nothing to apply or go back to.
  assert.deepEqual(offeredIds(start), ['infraPlan', 'infraDrift']);

  const planned = await world.execute(issued(start, 'infraPlan'));

  assert.deepEqual(offeredIds(planned), ['infraPlan', 'infraApply', 'infraDrift']);

  // The apply names exactly the plan that came with it, at the state it was made on.
  const applyRef = issued(planned, 'infraApply');

  assert.deepEqual(applyRef.op, { op: 'infra_apply', planHash: planned.data.planHash });
  assert.equal(applyRef.stateVersion, planned.data.stateVersion);
  assert.equal('confirmToken' in applyRef, false);

  const asked = await world.execute(applyRef);

  // The refusal offers the same apply again: it is the ref the token goes on.
  assert.equal(asked.reason, 'needs_confirmation');
  assert.deepEqual(issued(asked, 'infraApply'), applyRef);

  const applied = await world.execute({ ...applyRef, confirmToken: asked.confirmToken });

  assert.equal(applied.receipt.seq, 1);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // The plan has run. It is not offered again, and there is no revision to go back to.
  assert.deepEqual(offeredIds(applied), ['infraPlan', 'infraDrift']);
  assert.equal(issued(applied, 'infraPlan').stateVersion, 1);

  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });

  // A drift check that finds an unapplied edit offers to apply it.
  const drift = await world.execute(issued(applied, 'infraDrift'));

  assert.equal(drift.data.status, 'pending');

  const second = issued(drift, 'infraApply');
  const askedAgain = await world.execute(second);
  const appliedAgain = await world.execute({ ...second, confirmToken: askedAgain.confirmToken });

  assert.equal(appliedAgain.receipt.seq, 2);
  assert.deepEqual(offeredIds(appliedAgain), ['infraPlan', 'infraRevert', 'infraDrift']);

  // The revert is offered to the revision before. The refusal that asks for its
  // confirmation offers the same ref again, seal and all: "the same ref plus the token" is
  // the whole next request, whichever of the two the client kept.
  const revertRef = issued(appliedAgain, 'infraRevert');

  assert.deepEqual(revertRef.op, { op: 'infra_revert', targetRevision: 1 });

  const revertAsked = await world.execute(revertRef);

  assert.equal(revertAsked.reason, 'needs_confirmation');
  assert.deepEqual(offeredIds(revertAsked), ['infraPlan', 'infraRevert', 'infraDrift']);

  const confirmRef = issued(revertAsked, 'infraRevert');

  assert.deepEqual(confirmRef, revertRef);
  assert.equal(revertAsked.planHash, revertAsked.data.planHash);

  // Reading that plan again offers the revert it belongs to, and never an apply: the spec
  // it plans is not the one in the working tree.
  const reread = await world.execute({
    target: revertRef.target,
    op: { op: 'infra_plan', targetRevision: 1 },
  });

  assert.equal(reread.data.planHash, revertAsked.planHash);
  assert.deepEqual(offeredIds(reread), ['infraPlan', 'infraRevert', 'infraDrift']);
  assert.deepEqual(issued(reread, 'infraRevert'), revertRef);

  const reverted = await world.execute({ ...confirmRef, confirmToken: revertAsked.confirmToken });

  assert.equal(reverted.receipt.seq, 3);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // Going back is itself a revision, so the one before it is now revision 2.
  assert.deepEqual(issued(reverted, 'infraRevert').op, { op: 'infra_revert', targetRevision: 2 });
  assert.deepEqual(world.status().actions, reverted.actions);
});

test('a revert sent again as it was, with the token, goes ahead: the token names the plan', async (t) => {
  const world = await makeWorld(t);

  await world.execute({ ...(await planAndAsk(world)).ref, confirmToken: world.token });
  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });
  await world.execute({ ...(await planAndAsk(world)).ref, confirmToken: world.token });

  const ref = issued(world.status(), 'infraRevert');
  const asked = await world.execute(ref);

  assert.equal(asked.reason, 'needs_confirmation');

  // Live state moves between the question and the answer: the plan is no longer the one
  // the token was minted for, so the same ref with the token is asked again, not run.
  rmSync(join(world.liveDir, 'a.txt'));

  const moved = await world.execute({ ...ref, confirmToken: asked.confirmToken });

  assert.equal(moved.reason, 'needs_confirmation');
  assert.notEqual(moved.data.planHash, asked.data.planHash);
  assert.equal(world.authority.status('demo').stateVersion, 2);

  // The spent token confirms nothing, and the new one confirms the plan now shown.
  const spent = await world.execute({ ...ref, confirmToken: asked.confirmToken });

  assert.equal(spent.reason, 'needs_confirmation');

  const reverted = await world.execute({ ...ref, confirmToken: spent.confirmToken });

  assert.equal(reverted.outcome, 'done');
  assert.equal(reverted.receipt.op, 'infra_revert');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
});

test('a revert further back than the one a status offers is offered again as itself', async (t) => {
  const world = await makeWorld(t);

  // Three revisions, so the revert a status offers (to 2) is not the one asked for (to 1).
  for (const files of [{ 'a.txt': '1' }, { 'a.txt': '2' }, { 'a.txt': '3' }]) {
    writeSpec(world.specRoot, files);
    await world.execute({ ...(await planAndAsk(world)).ref, confirmToken: world.token });
  }

  assert.deepEqual(issued(world.status(), 'infraRevert').op, {
    op: 'infra_revert',
    targetRevision: 2,
  });

  const far = { op: 'infra_revert', targetRevision: 1 };
  const written = { target: { kind: 'stack', stack: 'demo' }, op: far, stateVersion: 3 };
  const asked = await world.execute(written);

  // The refusal is about the revert that was asked for, and that is the one it offers.
  assert.equal(asked.reason, 'needs_confirmation');
  assert.deepEqual(issued(asked, 'infraRevert').op, far);

  // So is a plan of that revision's spec, which shows the same plan.
  const preview = await world.execute({
    target: written.target,
    op: { op: 'infra_plan', targetRevision: 1 },
  });

  assert.equal(preview.data.planHash, asked.planHash);
  assert.deepEqual(issued(preview, 'infraRevert'), issued(asked, 'infraRevert'));

  const reverted = await world.execute({
    ...issued(asked, 'infraRevert'),
    confirmToken: asked.confirmToken,
  });

  assert.equal(reverted.receipt.seq, 4);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
});

/** Plans, asks to apply, and leaves the token on the world. Returns the apply ref. */
async function planAndAsk(world) {
  const planned = await world.execute(issued(world.status(), 'infraPlan'));
  const ref = issued(planned, 'infraApply');
  const asked = await world.execute(ref);

  assert.equal(asked.reason, 'needs_confirmation');
  world.token = asked.confirmToken;

  return { ref, asked };
}

test('nothing is offered that could only be refused', async (t) => {
  const world = await makeWorld(t);
  const { ref } = await planAndAsk(world);

  // A plan that changes nothing leaves nothing to apply.
  await world.execute({ ...ref, confirmToken: world.token });

  const quiet = await world.execute(issued(world.status(), 'infraPlan'));

  assert.equal(quiet.data.changes.length, 0);
  assert.deepEqual(offeredIds(quiet), ['infraPlan', 'infraDrift']);

  // A stale ref is refused with refs that are not stale.
  const stale = await world.execute(ref);

  assert.equal(stale.reason, 'stale_state');
  assert.deepEqual(
    stale.actions.map((action) => action.effect.ref.stateVersion),
    [1, 1]
  );

  // The plan a refused revert shows is of a spec that is not in the working tree. Applying
  // it is never offered; reverting with it is.
  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });
  await world.execute({ ...(await planAndAsk(world)).ref, confirmToken: world.token });

  const revertAsked = await world.execute(issued(world.status(), 'infraRevert'));

  assert.equal(revertAsked.data.changes.length, 1);
  assert.deepEqual(offeredIds(revertAsked), ['infraPlan', 'infraRevert', 'infraDrift']);

  // A surface that cannot run an op still shows it, and says it cannot.
  const readOnly = new Set(['infra_plan', 'infra_drift']);
  const shown = await world.execute(issued(world.status(), 'infraPlan'), readOnly);

  assert.deepEqual(
    world.status(readOnly).actions.map((action) => [action.id, action.availability]),
    [
      ['infraPlan', { ok: true }],
      ['infraRevert', { ok: false, reason: 'unsupported' }],
      ['infraDrift', { ok: true }],
    ]
  );
  assert.deepEqual(offeredIds(shown), ['infraPlan', 'infraRevert', 'infraDrift']);

  // No stack, no offer: the refusal is all there is to say.
  const nowhere = { target: { kind: 'stack', stack: 'nowhere' }, op: { op: 'infra_plan' } };
  const unknown = await world.execute(nowhere);

  assert.equal(unknown.reason, 'unsupported');
  assert.equal('actions' in unknown, false);
});

test('a failed apply offers nothing itself; the status offers the way back', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' }, { failOn: 'c.txt' });

  await world.execute({ ...(await planAndAsk(world)).ref, confirmToken: world.token });
  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });

  const { ref } = await planAndAsk(world);
  const failed = await world.execute({ ...ref, confirmToken: world.token });

  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.receipt.seq, 2);
  assert.equal('actions' in failed, false);

  // The head failed, so the last revision known to be good is the one to go back to.
  const after = world.status();

  assert.equal(after.status.head, 'failed');
  assert.deepEqual(issued(after, 'infraRevert').op, { op: 'infra_revert', targetRevision: 1 });
  assert.equal(issued(after, 'infraRevert').stateVersion, 2);
});

test('a working spec with edits no revision holds shows its revert as unavailable, spec_dirty', async (t) => {
  const world = await makeWorld(t);
  const plan = await world.execute(issued(world.status(), 'infraPlan'));
  const applyRef = issued(plan, 'infraApply');
  const asked = await world.execute(applyRef);

  await world.execute({ ...applyRef, confirmToken: asked.confirmToken });
  writeSpec(world.specRoot, { 'a.txt': '2' });

  const second = await world.execute(
    issued(await world.execute(issued(plan, 'infraPlan')), 'infraApply')
  );
  const applied = await world.execute({
    ...issued(second, 'infraApply'),
    confirmToken: second.confirmToken,
  });

  assert.equal(applied.receipt.seq, 2);
  assert.deepEqual(revertOf(applied).availability, { ok: true });

  // An edit no revision holds: a revert would overwrite it, so it is not offered as takeable.
  writeSpec(world.specRoot, { 'a.txt': 'scratch' });

  const dirty = await world.execute(issued(applied, 'infraPlan'));
  const inspected = stackStatusResult(await world.authority.inspect('demo'));

  assertConforms('InfraStatusResult', inspected);

  for (const result of [dirty, inspected]) {
    assert.deepEqual(revertOf(result).availability, { ok: false, reason: 'spec_dirty' });
  }

  // The revert it shows is refused for exactly that reason when sent anyway.
  const refused = await world.execute(JSON.parse(JSON.stringify(revertOf(dirty).effect.ref)));

  assert.equal(refused.reason, 'spec_dirty');

  // Back on a spec a revision holds, the revert can be taken again.
  writeSpec(world.specRoot, { 'a.txt': '2' });

  const clean = stackStatusResult(await world.authority.inspect('demo'));

  assert.deepEqual(revertOf(clean).availability, { ok: true });
});

function revertOf(result) {
  const action = result.actions.find((entry) => entry.id === 'infraRevert');

  assert.ok(action, `infraRevert is among ${result.actions.map((entry) => entry.id)}`);

  return action;
}
