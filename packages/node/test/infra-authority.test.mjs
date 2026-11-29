import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuthority, specDigest } from '../dist/index.js';
import { applyCount, fakeProvider, readLive, writeSpec } from './helpers/fake-provider.mjs';

const CHILD = fileURLToPath(new URL('./helpers/infra-child.mjs', import.meta.url));

const ACTION_IDS = {
  infra_plan: 'infraPlan',
  infra_apply: 'infraApply',
  infra_revert: 'infraRevert',
  infra_drift: 'infraDrift',
};

function makeRef(op, stateVersion = 0, confirmToken = undefined, stack = 'demo') {
  return {
    actionId: ACTION_IDS[op.op],
    subject: `infra://stack/${stack}`,
    target: { stack },
    op,
    stateVersion,
    argsHash: '',
    ...(confirmToken === undefined ? {} : { confirmToken }),
  };
}

async function makeWorld(t, files = { 'a.txt': '1' }, providerOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-infra-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = {
    root,
    stateDir: join(root, 'state'),
    specRoot: join(root, 'spec'),
    liveDir: join(root, 'live'),
    metaDir: join(root, 'meta'),
    // Starts at the real time so child processes, which use the real clock, agree on expiry.
    nowMs: Date.now(),
  };

  writeSpec(world.specRoot, files);

  world.authority = createAuthority({
    stateDir: world.stateDir,
    now: () => world.nowMs,
    providers: {
      fake: fakeProvider({ liveDir: world.liveDir, metaDir: world.metaDir, ...providerOpts }),
    },
  });

  await world.authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.specRoot });

  world.plan = async () => {
    const res = await world.authority.execute(makeRef({ op: 'infra_plan' }));

    assert.equal(res.ok, true);

    return res.data;
  };

  // Plan, ask, confirm: the full two-step apply a surface would drive.
  world.applyConfirmed = async () => {
    const plan = await world.plan();
    const op = { op: 'infra_apply', planHash: plan.planHash };
    const asked = await world.authority.execute(makeRef(op, plan.stateVersion));

    assert.equal(asked.reason, 'needs_confirmation');

    return world.authority.execute(makeRef(op, plan.stateVersion, asked.confirmToken));
  };

  return world;
}

function runChild(input) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CHILD, JSON.stringify(input)], (err, stdout) => {
      const line = stdout.trim();

      resolve({ exited: err ? err.code : 0, result: line ? JSON.parse(line) : null });
    });
  });
}

function ledgerFiles(world) {
  const dir = join(world.stateDir, 'infra', 'demo', 'ledger');

  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

test('plan -> apply needs a confirmation bound to the plan, then applies and records it', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1', 'b.txt': '2' });
  const plan = await world.plan();

  assert.equal(plan.kind, 'infra_plan');
  assert.equal(plan.stateVersion, 0);
  assert.deepEqual(plan.summary, { add: 2, change: 0, destroy: 0 });
  assert.deepEqual(
    plan.changes.map((c) => [c.address, c.action]),
    [
      ['file.a.txt', 'create'],
      ['file.b.txt', 'create'],
    ]
  );
  assert.match(plan.planHash, /^hmac-sha256:[0-9a-f]{64}$/);

  // Nothing exists to go back to before the first apply.
  assert.equal(plan.reversible, false);

  // Planning is read-only and repeatable: same hash, nothing live, nothing in the ledger.
  assert.equal((await world.plan()).planHash, plan.planHash);
  assert.deepEqual(readLive(world.liveDir), {});
  assert.deepEqual(ledgerFiles(world), []);

  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 0));

  assert.equal(asked.ok, false);
  assert.equal(asked.reason, 'needs_confirmation');
  assert.equal(typeof asked.confirmToken, 'string');
  assert.equal(asked.data.planHash, plan.planHash);
  assert.equal(asked.receipt, undefined);
  assert.deepEqual(readLive(world.liveDir), {});

  const applied = await world.authority.execute(makeRef(op, 0, asked.confirmToken));

  assert.equal(applied.ok, true);
  assert.deepEqual(applied.receipt, {
    status: 'applied',
    stack: 'demo',
    seq: 1,
    kind: 'apply',
    planHash: plan.planHash,
  });
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1', 'b.txt': '2' });
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json', '000001.outcome.json']);

  const status = world.authority.status('demo');

  assert.equal(status.stateVersion, 1);
  assert.equal(status.head, 'applied');

  const drift = await world.authority.execute(makeRef({ op: 'infra_drift' }));

  assert.equal(drift.data.status, 'in_sync');

  // The used token cannot apply anything again.
  const replay = await world.authority.execute(makeRef(op, 0, asked.confirmToken));

  assert.equal(replay.reason, 'stale_state');
  assert.equal(applyCount(world.metaDir), 1);
});

test('apply is fail-closed: live state moving after the confirmation refuses plan_drifted', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).ok, true);

  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });

  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 1));

  assert.equal(asked.reason, 'needs_confirmation');

  // Someone deletes a.txt out of band between the confirmation prompt and the confirm.
  rmSync(join(world.liveDir, 'a.txt'));

  const refused = await world.authority.execute(makeRef(op, 1, asked.confirmToken));

  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'plan_drifted');
  assert.equal(refused.receipt, undefined);
  assert.equal(refused.confirmToken, undefined);

  // The refusal carries the plan as it is now, so the caller can review the surprise.
  assert.notEqual(refused.data.planHash, plan.planHash);
  assert.deepEqual(refused.data.summary, { add: 2, change: 0, destroy: 0 });

  // Nothing was claimed and nothing was applied.
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json', '000001.outcome.json']);
  assert.deepEqual(readLive(world.liveDir), {});
  assert.equal(applyCount(world.metaDir), 1);

  // The token was spent by the refused attempt: restoring the old state does not revive it.
  writeFileSync(join(world.liveDir, 'a.txt'), '1');

  const replay = await world.authority.execute(makeRef(op, 1, asked.confirmToken));

  assert.equal(replay.reason, 'needs_confirmation');
  assert.equal(applyCount(world.metaDir), 1);

  // Drift is named as drift while the spec is the applied one, and as pending otherwise.
  rmSync(join(world.liveDir, 'a.txt'));

  const pending = await world.authority.execute(makeRef({ op: 'infra_drift' }));

  assert.equal(pending.data.status, 'pending');

  writeSpec(world.specRoot, { 'a.txt': '1' });

  const drifted = await world.authority.execute(makeRef({ op: 'infra_drift' }));

  assert.equal(drifted.data.status, 'drifted');
  assert.deepEqual(drifted.data.plan.summary, { add: 1, change: 0, destroy: 0 });
});

test('a spec edit after planning refuses plan_drifted; a spec edit during planning too', async (t) => {
  let editDuringPlan = null;
  const world = await makeWorld(t, { 'a.txt': '1' }, { onPlan: () => editDuringPlan?.() });
  const plan = await world.plan();

  writeSpec(world.specRoot, { 'a.txt': 'changed' });

  const op = { op: 'infra_apply', planHash: plan.planHash };
  const refused = await world.authority.execute(makeRef(op, 0));

  assert.equal(refused.reason, 'plan_drifted');
  assert.deepEqual(readLive(world.liveDir), {});

  // The editor is not under the authority's lock: an edit landing mid-plan must not be
  // hashed as if the plan described it.
  editDuringPlan = () => writeSpec(world.specRoot, { 'a.txt': 'edited mid-plan' });

  const racing = await world.authority.execute(makeRef({ op: 'infra_plan' }));

  assert.equal(racing.ok, false);
  assert.equal(racing.reason, 'plan_drifted');
});

test('a confirm token is single-use, expires, and is bound to op, plan and state version', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).ok, true);

  writeSpec(world.specRoot, { 'a.txt': '2' });

  const plan = await world.plan();
  const applyOp = { op: 'infra_apply', planHash: plan.planHash };
  const ask = async () => (await world.authority.execute(makeRef(applyOp, 1))).confirmToken;

  // Expired.
  const expired = await ask();

  world.nowMs += 11 * 60 * 1000;

  const late = await world.authority.execute(makeRef(applyOp, 1, expired));

  assert.equal(late.reason, 'needs_confirmation');
  assert.notEqual(late.confirmToken, expired);

  // A made-up token burns the outstanding one, so the real token no longer works either.
  const real = await ask();
  const guessed = await world.authority.execute(makeRef(applyOp, 1, 'not-the-token'));

  assert.equal(guessed.reason, 'needs_confirmation');

  const afterGuess = await world.authority.execute(makeRef(applyOp, 1, real));

  assert.equal(afterGuess.reason, 'needs_confirmation');

  // Confirm one plan, apply another: the token for the a=2 plan must not apply an a=3 plan,
  // even though the a=3 hash in the ref is correct for the spec as it now stands.
  const forTwo = await ask();

  writeSpec(world.specRoot, { 'a.txt': '3' });

  const planThree = await world.plan();
  const swapped = await world.authority.execute(
    makeRef({ op: 'infra_apply', planHash: planThree.planHash }, 1, forTwo)
  );

  assert.equal(swapped.reason, 'needs_confirmation');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // A token minted for one state version does not work at another.
  const forVersionOne = (
    await world.authority.execute(makeRef({ op: 'infra_apply', planHash: planThree.planHash }, 1))
  ).confirmToken;
  const wrongVersion = await world.authority.execute(
    makeRef({ op: 'infra_apply', planHash: planThree.planHash }, 0, forVersionOne)
  );

  assert.equal(wrongVersion.reason, 'stale_state');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  writeSpec(world.specRoot, { 'a.txt': '2' });

  // A fresh token, used once, applies; used twice, it does not.
  writeSpec(world.specRoot, { 'a.txt': '2' });

  const token = await ask();
  const first = await world.authority.execute(makeRef(applyOp, 1, token));
  const second = await world.authority.execute(makeRef(applyOp, 1, token));

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(applyCount(world.metaDir), 2);
});

test('a ref for an older state version is refused stale_state', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const early = await world.plan();

  assert.equal((await world.applyConfirmed()).ok, true);

  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });

  // The ref still names version 0; the stack is at 1.
  const stale = await world.authority.execute(
    makeRef({ op: 'infra_apply', planHash: early.planHash }, 0)
  );

  assert.equal(stale.reason, 'stale_state');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
});

test('a failed apply is not a refusal: it carries a receipt and moves the state version', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1', 'b.txt': '2' }, { failOn: 'b.txt' });
  const failed = await world.applyConfirmed();

  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'apply_failed');
  assert.equal(failed.receipt.status, 'apply_failed');
  assert.equal(failed.receipt.seq, 1);
  assert.match(failed.detail, /could not create file\.b\.txt/);

  // The partial change is live and there is no automatic rollback.
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  const status = world.authority.status('demo');

  assert.equal(status.head, 'failed');
  assert.equal(status.stateVersion, 1);

  // The next plan is made against what is actually live.
  const next = await world.plan();

  assert.equal(next.stateVersion, 1);
  assert.deepEqual(
    next.changes.map((c) => c.address),
    ['file.b.txt']
  );
});

test('a writer that dies mid-apply leaves the stack in doubt, and the ledger says so', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 0));

  const child = await runChild({
    stateDir: world.stateDir,
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    crashAfterApply: true,
    ref: makeRef(op, 0, asked.confirmToken),
  });

  // The child changed live state and exited before it could report or record an outcome.
  assert.equal(child.result, null);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json']);
  assert.equal(applyCount(world.metaDir), 1);

  const status = world.authority.status('demo');

  assert.equal(status.head, 'in_doubt');
  assert.equal(status.stateVersion, 1);

  // The spec of the crashed revision was snapshotted before the apply ran.
  const intent = JSON.parse(
    readFileSync(join(world.stateDir, 'infra', 'demo', 'ledger', '000001.intent.json'), 'utf8')
  );

  assert.deepEqual(
    intent.manifest.map((m) => m.path),
    ['spec.json']
  );

  // Refs made before the crash are stale: the version is the last intent, not the last success.
  const old = await world.authority.execute(makeRef(op, 0));

  assert.equal(old.reason, 'stale_state');

  // The next plan diffs against live state, so it is true by construction.
  const next = await world.plan();

  assert.equal(next.stateVersion, 1);
  assert.deepEqual(next.changes, []);

  // The next mutator records the unknown outcome before it does anything else.
  writeSpec(world.specRoot, { 'a.txt': '2' });

  assert.equal((await world.applyConfirmed()).ok, true);

  const outcome = JSON.parse(
    readFileSync(join(world.stateDir, 'infra', 'demo', 'ledger', '000001.outcome.json'), 'utf8')
  );

  assert.equal(outcome.status, 'unknown');
  assert.equal(world.authority.status('demo').stateVersion, 2);
  assert.equal(applyCount(world.metaDir), 2);
});

test('eight processes confirming the same token: exactly one applies', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 0));

  const input = {
    stateDir: world.stateDir,
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    ref: makeRef(op, 0, asked.confirmToken),
  };

  const children = await Promise.all(Array.from({ length: 8 }, () => runChild(input)));
  const winners = children.filter((child) => child.result?.ok === true && child.result.receipt);

  assert.equal(winners.length, 1);
  assert.equal(applyCount(world.metaDir), 1);
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json', '000001.outcome.json']);

  for (const child of children) {
    if (child === winners[0]) {
      continue;
    }

    // Losers are refused, or see an already-converged stack. None of them applies.
    assert.equal(child.result.receipt, undefined);
  }
});

test('revert converges to an earlier revision in two confirmed steps and is a new revision', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).ok, true);

  const revisionOne = readFileSync(join(world.specRoot, 'spec.json'));

  writeSpec(world.specRoot, { 'a.txt': '2', 'b.txt': 'new' });

  const second = await world.applyConfirmed();

  assert.equal(second.ok, true);

  // Revision 2 exists to go back from, but it deletes nothing, so it was reversible.
  assert.equal(second.data.reversible, true);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });

  // There is no spec before revision 1, and revision 9 does not exist.
  const belowFirst = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 0 }, 2)
  );
  const missing = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 9 }, 2)
  );

  assert.equal(belowFirst.reason, 'unsupported');
  assert.match(belowFirst.detail, /no_prior_revision/);
  assert.equal(missing.reason, 'unsupported');

  // Unapplied edits would be lost by the restore, so a dirty spec refuses.
  writeSpec(world.specRoot, { 'a.txt': 'scratch edit' });

  const dirty = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 1 }, 2)
  );

  assert.equal(dirty.reason, 'spec_dirty');
  assert.equal(
    JSON.parse(readFileSync(join(world.specRoot, 'spec.json'))).files['a.txt'],
    'scratch edit'
  );

  writeSpec(world.specRoot, { 'a.txt': '2', 'b.txt': 'new' });

  // Step 1: the spec goes back to revision 1's bytes, a plan comes back, nothing is applied.
  const asked = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 1 }, 2)
  );

  assert.equal(asked.reason, 'needs_confirmation');
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), revisionOne);
  assert.deepEqual(asked.data.summary, { add: 0, change: 1, destroy: 1 });

  // The revert plan deletes b.txt, and says so instead of calling itself reversible.
  assert.equal(asked.data.reversible, false);
  assert.deepEqual(asked.data.irreversible, ['file.b.txt']);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });
  assert.equal(applyCount(world.metaDir), 2);

  // The spec now equals revision 1, so a plain apply of it has the same plan hash. A token
  // minted for that apply must not confirm the revert: the binding includes the op kind.
  const applyAsked = await world.authority.execute(
    makeRef({ op: 'infra_apply', planHash: asked.data.planHash }, 2)
  );

  assert.equal(applyAsked.reason, 'needs_confirmation');

  const crossed = await world.authority.execute(
    makeRef(
      { op: 'infra_revert', targetRevision: 1, inversePlanHash: asked.data.planHash },
      2,
      applyAsked.confirmToken
    )
  );

  assert.equal(crossed.reason, 'needs_confirmation');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });
  assert.equal(applyCount(world.metaDir), 2);

  // Step 2: the same path as an apply, bound to the plan step 1 returned.
  const revertOp = {
    op: 'infra_revert',
    targetRevision: 1,
    inversePlanHash: asked.data.planHash,
  };
  const reverted = await world.authority.execute(makeRef(revertOp, 2, crossed.confirmToken));

  assert.equal(reverted.ok, true);
  assert.equal(reverted.receipt.kind, 'revert');
  assert.equal(reverted.receipt.seq, 3);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });

  // A revert is itself a forward revision holding revision 1's spec.
  const status = world.authority.status('demo');
  const [one, , three] = status.entries;

  assert.equal(three.intent.kind, 'revert');
  assert.equal(three.intent.targetRevision, 1);
  assert.equal(three.intent.specDigest, one.intent.specDigest);
  assert.equal(three.intent.specDigest, specDigest([{ path: 'spec.json', bytes: revisionOne }]));

  const drift = await world.authority.execute(makeRef({ op: 'infra_drift' }));

  assert.equal(drift.data.status, 'in_sync');

  // A declined revert is undone the same way: revert to the head restores the spec, and
  // with nothing to change it is a no-op that leaves no ledger record.
  const back = await world.authority.execute(makeRef({ op: 'infra_revert', targetRevision: 2 }, 3));

  assert.equal(back.reason, 'needs_confirmation');

  const declined = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 3 }, 3)
  );

  assert.equal(declined.ok, true);
  assert.equal(declined.receipt, undefined);
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), revisionOne);
  assert.equal(world.authority.status('demo').stateVersion, 3);
});

test('the wire names a stack, never a path: unregistered or malformed targets are refused', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const exec = (ref) => world.authority.execute(ref);

  const unknown = await exec(makeRef({ op: 'infra_plan' }, 0, undefined, 'never-registered'));

  assert.equal(unknown.reason, 'unsupported');
  assert.match(unknown.detail, /unknown_stack/);

  for (const stack of ['../demo', '/etc', 'Demo', '', 'a/b']) {
    const res = await exec({ ...makeRef({ op: 'infra_plan' }), target: { stack } });

    assert.equal(res.reason, 'unsupported', `stack ${JSON.stringify(stack)}`);
  }

  // Refs are wire JSON: a missing target or a missing op is refused, not thrown on.
  const noTarget = await exec({ ...makeRef({ op: 'infra_plan' }), target: undefined });
  const noOp = await exec({ ...makeRef({ op: 'infra_plan' }), op: undefined });

  assert.equal(noTarget.reason, 'unsupported');
  assert.equal(noOp.reason, 'unsupported');

  // A session target, a mismatched action id and a non-infra op are all refused.
  const sessionTarget = await exec({
    ...makeRef({ op: 'infra_plan' }),
    target: { session: 'agent://claude/abc' },
  });
  const mismatched = await exec({
    ...makeRef({ op: 'infra_apply', planHash: 'x' }),
    actionId: 'infraPlan',
  });
  const send = await exec({ ...makeRef({ op: 'send', text: 'hi' }), actionId: 'send' });

  assert.equal(sessionTarget.reason, 'unsupported');
  assert.equal(mismatched.reason, 'unsupported');
  assert.equal(send.reason, 'unsupported');

  // A stack with history cannot be silently pointed at a different spec root.
  await assert.rejects(
    world.authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.root }),
    /already registered/
  );

  assert.deepEqual(readLive(world.liveDir), {});
});
