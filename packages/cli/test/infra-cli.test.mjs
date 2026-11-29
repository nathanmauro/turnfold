import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

    return { code, out, err };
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

  const revertAsked = await ae(...nextCommand(applied2.out, 'Undo'));

  assert.equal(revertAsked.code, 3);
  assert.match(revertAsked.out, /- file\.b\.txt {2}delete/);
  assert.match(revertAsked.out, /Not reversible from the spec alone: deletes file\.b\.txt/);
  assert.match(revertAsked.out, /Back out: ae infra revert demo --to 2 --at 2/);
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

  await ae('init', '--stack', 'demo', '--provider', 'fake', '--spec', specRoot);

  const plan = JSON.parse((await ae('plan', 'demo', '--json')).out);

  assert.equal(plan.schema, 'agentic/1');
  assert.equal(plan.plan.kind, 'infra_plan');

  const asked = await ae('apply', 'demo', '--plan', plan.plan.planHash, '--at', '0', '--json');
  const body = JSON.parse(asked.out);

  assert.equal(asked.code, 3);
  assert.equal(body.result.reason, 'needs_confirmation');
  assert.equal(typeof body.result.confirmToken, 'string');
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
