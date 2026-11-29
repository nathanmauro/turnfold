import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertDocument } from '../../core/test/helpers/contract.mjs';
import { createAuthority } from '../../node/dist/index.js';
import { fakeProvider, readLive, writeSpec } from '../../node/test/helpers/fake-provider.mjs';
import { main, runInfraCli } from '../dist/cli.js';

function makeCli(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-infra-cli-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const specRoot = join(root, 'spec');
  const liveDir = join(root, 'live');

  writeSpec(specRoot, { 'a.txt': '1' });

  const authority = createAuthority({
    stateDir: join(root, 'state'),
    providers: { fake: fakeProvider({ liveDir, metaDir: join(root, 'meta') }) },
  });

  // Runs one `ae infra ...` invocation and captures what a terminal would show.
  const ae = async (...argv) => {
    let out = '';
    let err = '';

    const io = {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    };

    const code = await runInfraCli(argv, io, { authority });

    // Whatever a verb prints with --json is a document of the published contract.
    const json = argv.includes('--json') && out ? assertDocument(`infra ${argv[0]}`, out) : null;

    return { code, out, err, json };
  };

  return { ae, specRoot, liveDir };
}

/** Pulls the argv of the command a "Label: ae infra ..." line tells the user to run next. */
function nextCommand(out, label) {
  const line = out.split('\n').find((l) => l.startsWith(`${label}: ae infra `));

  assert.ok(line, `no "${label}:" line in:\n${out}`);

  return line.slice(`${label}: ae infra `.length).split(' ');
}

test('ae infra walks plan -> confirm -> apply -> drift -> revert by following its own prompts', async (t) => {
  const { ae, specRoot, liveDir } = makeCli(t);

  const init = await ae('init', '--stack', 'demo', '--provider', 'fake', '--spec', specRoot);

  assert.equal(init.code, 0);

  const plan = await ae('plan', 'demo');

  assert.equal(plan.code, 0);
  assert.match(plan.out, /\+ file\.a\.txt {2}create/);
  assert.match(plan.out, /\+1 to add, ~0 to change, -0 to destroy/);

  // The first apply only asks. Exit 3 is "needs confirmation", and nothing is live yet.
  const asked = await ae(...nextCommand(plan.out, 'Next'));

  assert.equal(asked.code, 3);
  assert.match(asked.out, /Confirmation needed for demo at state 0/);
  assert.deepEqual(readLive(liveDir), {});

  const applied = await ae(...nextCommand(asked.out, 'Confirm'));

  assert.equal(applied.code, 0);
  assert.match(applied.out, /Applied demo as revision 1/);
  assert.deepEqual(readLive(liveDir), { 'a.txt': '1' });

  // Replaying the confirmed command is refused (exit 4) and changes nothing.
  const replay = await ae(...nextCommand(asked.out, 'Confirm'));

  assert.equal(replay.code, 4);
  assert.match(replay.err, /Refused \(stale_state\)/);

  assert.equal((await ae('drift', 'demo')).code, 0);

  // A second revision, then follow the "Undo:" prompt back to revision 1.
  writeSpec(specRoot, { 'a.txt': '2', 'b.txt': 'x' });

  const plan2 = await ae('plan', 'demo');
  const asked2 = await ae(...nextCommand(plan2.out, 'Next'));
  const applied2 = await ae(...nextCommand(asked2.out, 'Confirm'));

  assert.equal(applied2.code, 0);
  assert.deepEqual(readLive(liveDir), { 'a.txt': '2', 'b.txt': 'x' });

  // What going back would do can be read first, without asking for it: a plan of the spec
  // revision 1 recorded. It changes nothing, and what follows it is the revert itself.
  const preview = await ae('plan', 'demo', '--revision', '1');

  assert.equal(preview.code, 0);
  assert.match(preview.out, /Plan for demo \(fake\) at state 2, of the spec of revision 1:/);
  assert.match(preview.out, /- file\.b\.txt {2}delete/);
  assert.deepEqual(nextCommand(preview.out, 'Next'), nextCommand(applied2.out, 'Undo'));
  assert.deepEqual(readLive(liveDir), { 'a.txt': '2', 'b.txt': 'x' });

  const revertAsked = await ae(...nextCommand(applied2.out, 'Undo'));

  assert.equal(revertAsked.code, 3);
  assert.match(revertAsked.out, /- file\.b\.txt {2}delete/);
  assert.match(revertAsked.out, /Not reversible from the spec alone: deletes file\.b\.txt/);
  assert.match(revertAsked.out, /The spec in .* is unchanged until you confirm\./);
  assert.deepEqual(readLive(liveDir), { 'a.txt': '2', 'b.txt': 'x' });

  const reverted = await ae(...nextCommand(revertAsked.out, 'Confirm'));

  assert.equal(reverted.code, 0);
  assert.match(reverted.out, /Reverted demo as revision 3/);
  assert.deepEqual(readLive(liveDir), { 'a.txt': '1' });

  const log = await ae('log', 'demo');

  assert.match(log.out, /demo \(fake\) at state 3, head applied/);
  assert.match(log.out, /3 .* revert to 1 {2}\+0 ~1 -1 {2}applied/);

  // Drift exits 5 so scripts can tell "not in sync" from an error.
  rmSync(join(liveDir, 'a.txt'));

  const drift = await ae('drift', 'demo');

  assert.equal(drift.code, 5);
  assert.match(drift.out, /Drifted/);
});

test('ae infra --json carries the same result the authority returned', async (t) => {
  const { ae, specRoot } = makeCli(t);

  const init = await ae(
    'init',
    '--stack',
    'demo',
    '--provider',
    'fake',
    '--spec',
    specRoot,
    '--json'
  );

  assert.equal(init.json.stack.stack, 'demo');

  // Every verb prints the ExecuteResult itself: one shape whether it went through or not.
  const plan = (await ae('plan', 'demo', '--json')).json;

  assert.equal(plan.outcome, 'done');
  assert.equal(plan.data.kind, 'infra_plan');

  const hash = plan.data.planHash;
  const asked = await ae('apply', 'demo', '--plan', hash, '--at', '0', '--json');

  assert.equal(asked.code, 3);
  assert.equal(asked.json.outcome, 'refused');
  assert.equal(asked.json.reason, 'needs_confirmation');
  assert.equal(asked.json.data.planHash, hash);

  const token = asked.json.confirmToken;
  const applied = await ae(
    'apply',
    'demo',
    '--plan',
    hash,
    '--at',
    '0',
    '--confirm',
    token,
    '--json'
  );

  assert.equal(applied.code, 0);
  assert.equal(applied.json.outcome, 'done');
  assert.equal(applied.json.receipt.seq, 1);

  const drift = await ae('drift', 'demo', '--json');

  assert.equal(drift.code, 0);
  assert.equal(drift.json.data.kind, 'infra_drift');
  assert.equal(drift.json.data.status, 'in_sync');

  // The log is a view of the ledger: what happened, not how it is stored.
  const log = (await ae('log', 'demo', '--json')).json.status;

  assert.equal(log.stateVersion, 1);
  assert.equal(log.head, 'applied');
  assert.equal(log.revisions.length, 1);
  assert.equal(log.revisions[0].op, 'infra_apply');
  assert.equal(log.revisions[0].status, 'applied');
  assert.equal(log.revisions[0].surface, 'api');
  assert.equal('pid' in log.revisions[0], false);
  assert.equal('manifest' in log.revisions[0], false);

  const stale = await ae('apply', 'demo', '--plan', hash, '--at', '0', '--json');

  assert.equal(stale.code, 4);
  assert.equal(stale.json.reason, 'stale_state');

  const revert = await ae('revert', 'demo', '--to', '1', '--at', '1', '--json');

  assert.equal(revert.code, 0);
  assert.equal(revert.json.outcome, 'done');
  assert.equal(revert.json.receipt, undefined);
});

test('ae infra refuses to guess: no default state version, no unknown flags, no --yes', async (t) => {
  const { ae, specRoot, liveDir } = makeCli(t);

  await ae('init', '--stack', 'demo', '--provider', 'fake', '--spec', specRoot);

  const noAt = await ae('apply', 'demo', '--plan', 'hmac-sha256:abc');
  const yes = await ae('apply', 'demo', '--plan', 'hmac-sha256:abc', '--at', '0', '--yes');
  const autoApprove = await ae('apply', 'demo', '--auto-approve');
  const badStack = await ae('plan', '../etc');
  const unknownStack = await ae('plan', 'nope');
  const wrongHash = await ae('apply', 'demo', '--plan', 'hmac-sha256:abc', '--at', '0');

  assert.equal(noAt.code, 2);
  assert.equal(yes.code, 2);
  assert.equal(autoApprove.code, 2);
  assert.equal(badStack.code, 2);
  assert.equal(unknownStack.code, 4);

  // A hash the authority never produced is a drifted plan, not something to confirm.
  assert.equal(wrongHash.code, 4);
  assert.match(wrongHash.err, /Refused \(plan_drifted\)/);
  assert.deepEqual(readLive(liveDir), {});
});

test('the ae entry point routes infra verbs and still serves the read verbs', async () => {
  let out = '';
  const io = { stdout: (text) => (out += text), stderr: (text) => (out += text) };

  assert.equal(await main(['infra', 'help'], io), 0);
  assert.match(out, /ae infra apply <stack> --plan <planHash> --at <stateVersion>/);

  out = '';

  assert.equal(await main(['--help'], io), 0);
  assert.match(out, /ae sessions/);
  assert.match(out, /ae infra plan <stack>/);
});

test('a surface that can only spawn: every step is the command line an action carried', async (t) => {
  const { ae, specRoot, liveDir } = makeCli(t);

  await ae('init', '--stack', 'demo', '--provider', 'fake', '--spec', specRoot);

  /** Runs the command line of the action named `id` in the last document, plus `extra`. */
  const follow = (document, id, ...extra) => {
    const action = document.actions.find((entry) => entry.id === id);

    assert.ok(action, `${id} is offered`);
    assert.deepEqual(action.effect.cliArgv.slice(0, 2), ['ae', 'infra']);

    return ae(...action.effect.cliArgv.slice(2), ...extra, '--json');
  };

  // The log is where a caller with nothing but a stack name starts.
  const log = (await ae('log', 'demo', '--json')).json;
  const plan = (await follow(log, 'infraPlan')).json;
  const asked = (await follow(plan, 'infraApply')).json;

  assert.equal(asked.reason, 'needs_confirmation');

  const applied = await follow(asked, 'infraApply', '--confirm', asked.confirmToken);

  assert.equal(applied.code, 0);
  assert.equal(applied.json.receipt.seq, 1);

  writeSpec(specRoot, { 'a.txt': '1', 'b.txt': 'x' });

  const drift = await follow(applied.json, 'infraDrift');

  assert.equal(drift.code, 5);

  const askedAgain = (await follow(drift.json, 'infraApply')).json;
  const second = (await follow(askedAgain, 'infraApply', '--confirm', askedAgain.confirmToken))
    .json;

  assert.equal(second.receipt.seq, 2);

  // The refused revert carries the command line that names its plan. The token completes it.
  const revertAsked = (await follow(second, 'infraRevert')).json;
  const reverted = await follow(revertAsked, 'infraRevert', '--confirm', revertAsked.confirmToken);

  assert.equal(reverted.code, 0);
  assert.equal(reverted.json.receipt.op, 'infra_revert');
  assert.deepEqual(readLive(liveDir), { 'a.txt': '1' });
});
