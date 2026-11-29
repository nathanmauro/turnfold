import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { holdToContract } from '../../core/test/helpers/contract.mjs';
import {
  StackLedger,
  createAuthority,
  isConfirmTokenOutstanding,
  processStartTime,
  specDigest,
} from '../dist/index.js';
import {
  applyCount,
  fakeProvider,
  readEvents,
  readLive,
  writeSpec,
} from './helpers/fake-provider.mjs';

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
    subject: { kind: 'stack', uri: `infra://stack/${stack}` },
    target: { kind: 'stack', stack },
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

  // Every result the authority returns in these tests is held to the published schema.
  holdToContract(world.authority);

  world.plan = async () => {
    const res = await world.authority.execute(makeRef({ op: 'infra_plan' }));

    assert.equal(res.outcome, 'done');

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

  assert.equal(asked.outcome, 'refused');
  assert.equal(asked.reason, 'needs_confirmation');
  assert.equal(typeof asked.confirmToken, 'string');
  assert.equal(asked.data.planHash, plan.planHash);
  assert.equal(asked.receipt, undefined);
  assert.deepEqual(readLive(world.liveDir), {});

  const applied = await world.authority.execute(makeRef(op, 0, asked.confirmToken));

  assert.equal(applied.outcome, 'done');
  assert.deepEqual(applied.receipt, {
    kind: 'infra',
    stack: 'demo',
    seq: 1,
    op: 'infra_apply',
    planHash: plan.planHash,
    status: 'applied',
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

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  writeSpec(world.specRoot, { 'a.txt': '1', 'b.txt': '2' });

  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 1));

  assert.equal(asked.reason, 'needs_confirmation');

  // Someone deletes a.txt out of band between the confirmation prompt and the confirm.
  rmSync(join(world.liveDir, 'a.txt'));

  const refused = await world.authority.execute(makeRef(op, 1, asked.confirmToken));

  assert.equal(refused.outcome, 'refused');
  assert.equal(refused.reason, 'plan_drifted');
  assert.equal(refused.receipt, undefined);
  assert.equal(refused.confirmToken, undefined);

  // The refusal carries the plan as it is now, so the caller can review the surprise, and
  // names it beside the plan: a surface with no room for the plan still says which it was.
  assert.notEqual(refused.data.planHash, plan.planHash);
  assert.equal(refused.planHash, refused.data.planHash);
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

  assert.equal(racing.outcome, 'refused');
  assert.equal(racing.reason, 'plan_drifted');

  // No plan stands behind this refusal, so it names none.
  assert.equal('planHash' in racing, false);
  assert.equal('data' in racing, false);
});

test('a confirm token is single-use, expires, and is bound to op, plan and state version', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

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

  // A made-up token is asked about again and spends nothing: a string anyone can send must
  // not cancel someone else's confirmation. Two clients asking at once both keep theirs.
  const real = await ask();
  const other = await ask();
  const guessed = await world.authority.execute(makeRef(applyOp, 1, 'not-the-token'));

  assert.equal(guessed.reason, 'needs_confirmation');
  assert.equal(isConfirmTokenOutstanding(join(world.stateDir, 'infra', 'demo'), real), true);
  assert.equal(isConfirmTokenOutstanding(join(world.stateDir, 'infra', 'demo'), other), true);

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

  assert.equal(first.outcome, 'done');
  assert.equal(second.outcome, 'refused');
  assert.equal(applyCount(world.metaDir), 2);
});

test('a ref for an older state version is refused stale_state', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const early = await world.plan();

  assert.equal((await world.applyConfirmed()).outcome, 'done');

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

  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.reason, 'apply_failed');
  assert.equal(failed.receipt.status, 'failed');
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

  assert.equal((await world.applyConfirmed()).outcome, 'done');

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
  const winners = children.filter(
    (child) => child.result?.outcome === 'done' && child.result.receipt
  );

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

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  const revisionOne = readFileSync(join(world.specRoot, 'spec.json'));

  writeSpec(world.specRoot, { 'a.txt': '2', 'b.txt': 'new' });

  const second = await world.applyConfirmed();

  assert.equal(second.outcome, 'done');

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

  const working = readFileSync(join(world.specRoot, 'spec.json'));

  // Step 1: a plan of revision 1's spec comes back and nothing changed, the working spec
  // included. A refusal that left the spec rewritten would not be a refusal.
  const asked = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 1 }, 2)
  );

  assert.equal(asked.reason, 'needs_confirmation');
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), working);

  // The refusal names the plan its token is bound to, apart from showing it.
  assert.equal(asked.planHash, asked.data.planHash);

  // The plan can be read again without asking to revert: a plan of revision 1's spec is the
  // plan the revert showed, and reading it leaves the working spec alone too.
  const reread = await world.authority.execute(makeRef({ op: 'infra_plan', targetRevision: 1 }));

  assert.equal(reread.outcome, 'done');
  assert.equal(reread.data.planHash, asked.planHash);
  assert.deepEqual(reread.data.changes, asked.data.changes);
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), working);

  const noSuch = await world.authority.execute(makeRef({ op: 'infra_plan', targetRevision: 9 }));

  assert.equal(noSuch.reason, 'unsupported');
  assert.match(noSuch.detail, /unknown_revision/);

  // The same holds for every other way a revert ends before it claims a sequence: here the
  // token is not one the authority issued. It asks again, and the token it had issued is
  // spent by the attempt.
  const forged = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 1 }, 2, 'x'.repeat(24))
  );

  assert.equal(forged.reason, 'needs_confirmation');
  assert.notEqual(forged.confirmToken, asked.confirmToken);
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), working);
  assert.deepEqual(asked.data.summary, { add: 0, change: 1, destroy: 1 });

  // The revert plan deletes b.txt, and says so instead of calling itself reversible.
  assert.equal(asked.data.reversible, false);
  assert.deepEqual(asked.data.irreversible, ['file.b.txt']);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });
  assert.equal(applyCount(world.metaDir), 2);

  // With revision 1's bytes put in the spec by hand, a plain apply of it has the same plan
  // hash. A token minted for that apply must not confirm the revert: the binding includes
  // the op kind.
  writeFileSync(join(world.specRoot, 'spec.json'), revisionOne);

  const applyAsked = await world.authority.execute(
    makeRef({ op: 'infra_apply', planHash: asked.data.planHash }, 2)
  );

  assert.equal(applyAsked.reason, 'needs_confirmation');

  const crossed = await world.authority.execute(
    makeRef({ op: 'infra_revert', targetRevision: 1 }, 2, applyAsked.confirmToken)
  );

  assert.equal(crossed.reason, 'needs_confirmation');
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });
  assert.equal(applyCount(world.metaDir), 2);

  writeFileSync(join(world.specRoot, 'spec.json'), working);

  // Step 2: the same ref with the token. The token is what binds it to the plan shown.
  const revertOp = { op: 'infra_revert', targetRevision: 1 };
  const reverted = await world.authority.execute(makeRef(revertOp, 2, crossed.confirmToken));

  assert.equal(reverted.outcome, 'done');
  assert.equal(reverted.receipt.op, 'infra_revert');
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

  assert.equal(declined.outcome, 'done');
  assert.equal(declined.receipt, undefined);
  assert.deepEqual(readFileSync(join(world.specRoot, 'spec.json')), revisionOne);
  assert.equal(world.authority.status('demo').stateVersion, 3);
});

test('plans of an earlier revision never touch the working tree, across processes and kills', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  writeSpec(world.specRoot, { 'a.txt': '2', 'b.txt': 'new' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  const specFile = join(world.specRoot, 'spec.json');
  // Outside the world's root: that root is removed first when the test ends, and the release
  // has to outlive it.
  const holdDir = mkdtempSync(join(tmpdir(), 'agentic-hold-'));
  const release = join(holdDir, 'release-plans');
  const expected = await world.authority.execute(makeRef({ op: 'infra_plan', targetRevision: 1 }));

  assert.equal(expected.outcome, 'done');

  const input = {
    stateDir: world.stateDir,
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    planRelease: release,
    ref: makeRef({ op: 'infra_plan', targetRevision: 1 }, 2),
  };

  // Two processes plan revision 1 at once and a third is killed while its plan is open. Each
  // has its own lane, so nothing but the design keeps them off the working tree.
  const planners = [runChild(input), runChild(input)];
  const doomed = spawn(process.execPath, [CHILD, JSON.stringify(input)], { stdio: 'ignore' });

  // Whatever fails below, no child is left holding a plan open for ever.
  t.after(() => {
    doomed.kill('SIGKILL');
    writeFileSync(release, '');
    setTimeout(() => rmSync(holdDir, { recursive: true, force: true }), 2000).unref();
  });
  const started = () => readEvents(world.metaDir).filter((e) => e.event === 'plan-start').length;
  const before = started();

  for (let waited = 0; started() < before + 3; waited += 10) {
    assert.ok(waited < 20000, 'three plans did not start');

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  // All three plans are open. The tree still holds the owner's spec, and the owner edits it.
  assert.deepEqual(JSON.parse(readFileSync(specFile, 'utf8')).files, {
    'a.txt': '2',
    'b.txt': 'new',
  });

  writeSpec(world.specRoot, { 'a.txt': 'edited while they planned' });

  const killed = new Promise((resolve) => doomed.on('exit', resolve));

  doomed.kill('SIGKILL');
  await killed;
  writeFileSync(release, '');

  const results = await Promise.all(planners);

  for (const { result } of results) {
    assert.equal(result.outcome, 'done');
    assert.equal(result.data.planHash, expected.data.planHash);
  }

  // The edit survived every plan and the kill, and nothing was claimed or applied.
  assert.deepEqual(JSON.parse(readFileSync(specFile, 'utf8')).files, {
    'a.txt': 'edited while they planned',
  });
  assert.equal(world.authority.status('demo').stateVersion, 2);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2', 'b.txt': 'new' });
});

test('a revert whose working spec is edited while it plans refuses spec_dirty and keeps the edit', async (t) => {
  let editDuringPlan = null;
  const world = await makeWorld(t, { 'a.txt': '1' }, { onPlan: () => editDuringPlan?.() });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  writeSpec(world.specRoot, { 'a.txt': '2' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  const revert = { op: 'infra_revert', targetRevision: 1 };
  const asked = await world.authority.execute(makeRef(revert, 2));

  assert.equal(asked.reason, 'needs_confirmation');

  // The confirmed revert plans revision 1 while the owner starts an edit no revision holds.
  editDuringPlan = () => writeSpec(world.specRoot, { 'a.txt': 'owner edit' });

  const refused = await world.authority.execute(makeRef(revert, 2, asked.confirmToken));

  assert.equal(refused.reason, 'spec_dirty');
  assert.deepEqual(JSON.parse(readFileSync(join(world.specRoot, 'spec.json'), 'utf8')).files, {
    'a.txt': 'owner edit',
  });
  assert.equal(world.authority.status('demo').stateVersion, 2);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2' });
});

test('the wire names a stack, never a path: unregistered or malformed targets are refused', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const exec = (ref) => world.authority.execute(ref);

  const unknown = await exec(makeRef({ op: 'infra_plan' }, 0, undefined, 'never-registered'));

  assert.equal(unknown.reason, 'unsupported');
  assert.match(unknown.detail, /unknown_stack/);

  for (const stack of ['../demo', '/etc', 'Demo', '', 'a/b']) {
    const res = await exec({ ...makeRef({ op: 'infra_plan' }), target: { kind: 'stack', stack } });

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
    target: { kind: 'session', session: 'agent://claude/abc' },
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

function spawnWriter(input) {
  const proc = spawn(process.execPath, [CHILD, JSON.stringify(input)], { stdio: 'ignore' });
  const exited = new Promise((resolve) => proc.once('exit', resolve));

  return { proc, exited };
}

async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;

  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);

    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

function readLedger(world, name) {
  return JSON.parse(readFileSync(join(world.stateDir, 'infra', 'demo', 'ledger', name), 'utf8'));
}

test('a cancel before the claim refuses cancelled and leaves no ledger record', async (t) => {
  let planDelayMs = 0;
  const world = await makeWorld(t, { 'a.txt': '1' }, { planDelayMs: () => planDelayMs });
  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const token = (await world.authority.execute(makeRef(op, 0))).confirmToken;
  const stackDirectory = join(world.stateDir, 'infra', 'demo');

  // Cancelled before it started: the provider is never run and the token is not spent.
  const before = readEvents(world.metaDir).length;
  const gone = new AbortController();

  gone.abort();

  const early = await world.authority.execute(makeRef(op, 0, token), { cancel: gone.signal });

  assert.equal(early.outcome, 'refused');
  assert.equal(early.reason, 'cancelled');
  assert.equal(early.receipt, undefined);
  assert.equal(early.confirmToken, undefined);
  assert.deepEqual(readEvents(world.metaDir).slice(before), []);
  assert.equal(isConfirmTokenOutstanding(stackDirectory, token), true);

  // Cancelled while the plan runs: the plan is stopped, not waited for. A minute-long plan
  // that comes back at once was cancelled, whatever the machine's load.
  planDelayMs = 60_000;

  const midPlan = new AbortController();
  const running = world.authority.execute(makeRef(op, 0, token), { cancel: midPlan.signal });

  await waitFor(() => readEvents(world.metaDir).at(-1)?.event === 'plan-start', 'the plan');
  midPlan.abort();

  const during = await running;

  planDelayMs = 0;

  assert.equal(during.reason, 'cancelled');
  assert.equal(readEvents(world.metaDir).at(-1).event, 'plan-cancelled');

  // This time the token went with the request: it was consumed before the plan began.
  assert.equal(isConfirmTokenOutstanding(stackDirectory, token), false);

  const replay = await world.authority.execute(makeRef(op, 0, token));

  assert.equal(replay.reason, 'needs_confirmation');

  // A read cancelled before it started does not run the provider either.
  const quiet = readEvents(world.metaDir).length;
  const unread = await world.authority.execute(makeRef({ op: 'infra_plan' }), {
    cancel: gone.signal,
  });

  assert.equal(unread.reason, 'cancelled');
  assert.deepEqual(readEvents(world.metaDir).slice(quiet), []);

  // A read cancelled while its plan runs is refused the same way.
  planDelayMs = 60_000;

  const readGone = new AbortController();
  const reading = world.authority.execute(makeRef({ op: 'infra_drift' }), {
    cancel: readGone.signal,
  });

  await waitFor(() => readEvents(world.metaDir).at(-1)?.event === 'plan-start', 'the drift plan');
  readGone.abort();

  assert.equal((await reading).reason, 'cancelled');

  // Through all of it: nothing claimed, nothing applied, and the version did not move.
  assert.deepEqual(ledgerFiles(world), []);
  assert.deepEqual(readLive(world.liveDir), {});
  assert.equal(applyCount(world.metaDir), 0);
  assert.equal(world.authority.status('demo').stateVersion, 0);
});

test('the last moment a cancel counts is the claim; after it the apply runs to its outcome', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentic-infra-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const specRoot = join(root, 'spec');
  const liveDir = join(root, 'live');
  const metaDir = join(root, 'meta');
  const fake = fakeProvider({ liveDir, metaDir, applyDelayMs: 100 });

  // Aborts as the authority reads the spec for the Nth time, which places the cancel at an
  // exact step of the pipeline without a timer.
  let specReads = 0;
  let abortOnRead = null;
  let abortAfterPlan = null;

  const provider = {
    ...fake,

    // A provider that finishes its plan anyway when asked to stop.
    async plan(dir, cancel) {
      const planned = await fake.plan(dir, new AbortController().signal);

      abortAfterPlan?.abort();

      return planned;
    },

    async specFiles(dir) {
      specReads += 1;

      if (abortOnRead?.at === specReads) {
        abortOnRead.controller.abort();
      }

      return fake.specFiles(dir);
    },
  };

  writeSpec(specRoot, { 'a.txt': '1' });

  const authority = holdToContract(createAuthority({ stateDir, providers: { fake: provider } }));
  const world = { stateDir };

  await authority.initStack({ stack: 'demo', provider: 'fake', specRoot });

  const plan = (await authority.execute(makeRef({ op: 'infra_plan' }))).data;
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const ask = async () => (await authority.execute(makeRef(op, 0))).confirmToken;

  // The plan is done, matches and is confirmed; the caller goes away as the spec is read back.
  // That is past every provider call and still before the claim.
  const lateToken = await ask();
  const late = new AbortController();

  abortOnRead = { at: specReads + 2, controller: late };

  const refused = await authority.execute(makeRef(op, 0, lateToken), { cancel: late.signal });

  assert.equal(refused.reason, 'cancelled');
  assert.deepEqual(ledgerFiles(world), []);
  assert.deepEqual(readLive(liveDir), {});
  assert.equal(applyCount(metaDir), 0);

  // A plan that came back after the caller left is thrown away, not returned or applied.
  abortOnRead = null;
  abortAfterPlan = new AbortController();

  const unwanted = await authority.execute(makeRef({ op: 'infra_plan' }), {
    cancel: abortAfterPlan.signal,
  });

  assert.equal(unwanted.reason, 'cancelled');
  assert.equal(unwanted.data, undefined);

  abortAfterPlan = null;

  // The same abort as before, one step later: the sequence is claimed, so it is ignored.

  const token = await ask();
  const afterClaim = new AbortController();
  const running = authority.execute(makeRef(op, 0, token), { cancel: afterClaim.signal });

  await waitFor(() => readEvents(metaDir).at(-1)?.event === 'apply-start', 'the apply');

  assert.deepEqual(ledgerFiles(world), ['000001.intent.json']);
  assert.equal(authority.status('demo').head, 'in_progress');

  afterClaim.abort();

  const applied = await running;

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.receipt.status, 'applied');
  assert.equal(readEvents(metaDir).at(-1).event, 'apply-end');
  assert.deepEqual(readLive(liveDir), { 'a.txt': '1' });
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json', '000001.outcome.json']);

  const outcome = readLedger(world, '000001.outcome.json');

  assert.equal(outcome.status, 'applied');
  assert.equal(outcome.interrupted, undefined);

  // The intent says who asked and how long the confirmation was outstanding.
  const intent = readLedger(world, '000001.intent.json');

  assert.deepEqual(intent.origin, { surface: 'api', ppid: process.ppid });
  assert.ok(intent.confirm.consumedAtMs >= intent.confirm.mintedAtMs);
});

test('two applies at once in one process: one runs, the other is refused owned_elsewhere', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' }, { applyDelayMs: 120 });
  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 0));
  const before = readEvents(world.metaDir).length;

  // Both carry the one valid token. Whichever is second must not plan, must not spend the
  // token, and must not wait its turn only to be told the version is stale.
  const first = world.authority.execute(makeRef(op, 0, asked.confirmToken));
  const second = world.authority.execute(makeRef(op, 0, asked.confirmToken));
  const revert = world.authority.execute(makeRef({ op: 'infra_revert', targetRevision: 1 }, 0));

  // A read queues behind the apply and sees the stack as the apply left it.
  const read = world.authority.execute(makeRef({ op: 'infra_plan' }));

  const refused = await second;

  assert.equal(refused.outcome, 'refused');
  assert.equal(refused.reason, 'owned_elsewhere');
  assert.equal(refused.receipt, undefined);
  assert.equal((await revert).reason, 'owned_elsewhere');

  // The refusals came back while the first apply was still planning.
  assert.deepEqual(ledgerFiles(world), []);

  const applied = await first;

  assert.equal(applied.outcome, 'done');
  assert.equal(applied.receipt.seq, 1);

  const after = await read;

  assert.equal(after.outcome, 'done');
  assert.equal(after.data.stateVersion, 1);
  assert.deepEqual(after.data.changes, []);

  // One plan and one apply for the winner, one plan for the queued read, never two at once.
  const events = readEvents(world.metaDir).slice(before);

  assert.deepEqual(
    events.map((e) => e.event),
    ['plan-start', 'plan-end', 'apply-start', 'apply-end', 'plan-start', 'plan-end']
  );
  assert.ok(events.every((e) => e.active <= 1));
  assert.equal(applyCount(world.metaDir), 1);
  assert.deepEqual(ledgerFiles(world), ['000001.intent.json', '000001.outcome.json']);

  // The lane is free again: the next mutation is judged on its merits, not refused as busy.
  const next = await world.authority.execute(makeRef(op, 0, asked.confirmToken));

  assert.equal(next.reason, 'stale_state');
});

test('a provider that outlives its writer keeps the stack owned until it exits, then in doubt', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });
  const releaseFile = join(world.root, 'release');
  const plan = await world.plan();
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await world.authority.execute(makeRef(op, 0));

  const writer = spawnWriter({
    stateDir: world.stateDir,
    liveDir: world.liveDir,
    metaDir: world.metaDir,
    isolatedApplyRelease: releaseFile,
    ref: makeRef(op, 0, asked.confirmToken),
  });

  let providerPid = null;

  t.after(() => {
    writer.proc.kill('SIGKILL');

    if (providerPid !== null && isRunning(providerPid)) {
      process.kill(providerPid, 'SIGKILL');
    }
  });

  await waitFor(() => ledgerFiles(world).includes('000001.child.json'), 'the child record');

  const intent = readLedger(world, '000001.intent.json');
  const child = readLedger(world, '000001.child.json');

  providerPid = child.pid;

  // The provider is its own process, not the writer, and both are recorded with start times.
  assert.equal(intent.pid, writer.proc.pid);
  assert.notEqual(child.pid, intent.pid);
  assert.equal(child.seq, 1);
  assert.equal(typeof child.processStart, 'string');
  assert.equal(typeof intent.processStart, 'string');

  // While the writer lives, another process is refused.
  const anyApply = makeRef({ op: 'infra_apply', planHash: plan.planHash }, 1);

  assert.equal(world.authority.status('demo').head, 'in_progress');
  assert.equal((await world.authority.execute(anyApply)).reason, 'owned_elsewhere');

  // Kill the writer. The provider is in its own process group and carries on.
  writer.proc.kill('SIGKILL');
  await writer.exited;

  assert.equal(isRunning(providerPid), true);
  assert.deepEqual(readLive(world.liveDir), {});

  // The writer is dead and the stack is still owned: the apply is still happening.
  assert.equal(world.authority.status('demo').head, 'in_progress');

  const stillOwned = await world.authority.execute(anyApply);

  assert.equal(stillOwned.reason, 'owned_elsewhere');
  assert.deepEqual(ledgerFiles(world), ['000001.child.json', '000001.intent.json']);

  // Reads are not refused: a plan against a stack mid-apply is still a true plan.
  assert.equal((await world.authority.execute(makeRef({ op: 'infra_plan' }))).outcome, 'done');

  // Let the orphan finish. It changes live state with nobody left to record an outcome.
  writeFileSync(releaseFile, '');
  await waitFor(() => !isRunning(providerPid), 'the provider to exit');

  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  assert.deepEqual(ledgerFiles(world), ['000001.child.json', '000001.intent.json']);
  assert.equal(world.authority.status('demo').head, 'in_doubt');

  // Reading the status never writes the verdict; only the next mutator does.
  assert.equal(ledgerFiles(world).includes('000001.outcome.json'), false);

  // A mutation that is refused for another reason still records the unknown outcome first.
  const stale = await world.authority.execute(makeRef(op, 0));

  assert.equal(stale.reason, 'stale_state');
  assert.equal(readLedger(world, '000001.outcome.json').status, 'unknown');
  assert.equal(world.authority.status('demo').head, 'unknown');

  // And the stack moves on from what is live.
  writeSpec(world.specRoot, { 'a.txt': '2' });

  const next = await world.applyConfirmed();

  assert.equal(next.outcome, 'done');
  assert.equal(next.receipt.seq, 2);
  assert.deepEqual(readLive(world.liveDir), { 'a.txt': '2' });
  assert.equal(applyCount(world.metaDir), 2);
});

test('a reused pid is not mistaken for the writer or the provider it replaced', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  // An open intent whose writer pid and provider pid both belong to live processes that
  // started at some other time: this process, standing in for a pid the kernel reused.
  const ledger = new StackLedger(join(world.stateDir, 'infra', 'demo'));
  const head = ledger.head().intent;
  const open = { ...head, seq: 2, pid: process.ppid, processStart: 'Thu Jan  1 00:00:00 1970' };

  assert.equal(ledger.claim(open), true);
  assert.equal(world.authority.status('demo').head, 'in_doubt');

  ledger.recordChild({ seq: 2, pid: process.pid, processStart: 'Thu Jan  1 00:00:00 1970' });

  assert.equal(world.authority.status('demo').head, 'in_doubt');

  // With no start time on record a live pid is all there is, and it counts as alive.
  const noStart = { ...head, seq: 3, pid: process.ppid, processStart: null };

  ledger.conclude({ seq: 2, status: 'unknown', finishedAtMs: world.nowMs });

  assert.equal(ledger.claim(noStart), true);
  assert.equal(world.authority.status('demo').head, 'in_progress');
});

test('an earlier process that had this pid is not taken for this one', async (t) => {
  const world = await makeWorld(t, { 'a.txt': '1' });

  assert.equal((await world.applyConfirmed()).outcome, 'done');

  // An earlier writer had this pid and died; the provider it started is still applying.
  const provider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore',
  });

  t.after(() => provider.kill('SIGKILL'));

  await new Promise((resolve) => provider.once('spawn', resolve));

  const ledger = new StackLedger(join(world.stateDir, 'infra', 'demo'));
  const head = ledger.head().intent;
  const earlier = { ...head, seq: 2, pid: process.pid, processStart: 'Thu Jan  1 00:00:00 1970' };

  assert.equal(ledger.claim(earlier), true);

  ledger.recordChild({ seq: 2, pid: provider.pid, processStart: processStartTime(provider.pid) });

  // Its provider still owns the stack, so no second writer may start.
  assert.equal(world.authority.status('demo').head, 'in_progress');

  const plan = await world.plan();
  const apply = makeRef({ op: 'infra_apply', planHash: plan.planHash }, 2);

  assert.equal((await world.authority.execute(apply)).reason, 'owned_elsewhere');

  const exited = new Promise((resolve) => provider.once('exit', resolve));

  provider.kill('SIGKILL');
  await exited;

  assert.equal(world.authority.status('demo').head, 'in_doubt');
});
