import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AE_BIN, makeRef, spawnServer } from './helpers/serve-client.mjs';

/**
 * The real `ae serve --stdio` binary driving the real Terraform binary, stopped mid-apply in
 * the three ways a parent can stop it. Nothing here is faked: the state dir comes from
 * `AGENTIC_STATE_DIR`, the stack from `ae infra init`, and the provider is whatever
 * `terraform` is on the PATH.
 *
 * The resource is a `terraform_data` whose provisioner waits for a file, so a test decides
 * when the apply may finish. `terraform_data` is built into Terraform: no plugin download, no
 * network. Skips when Terraform is not installed.
 */

const STACK = 'tf-serve';

const MAIN_TF = `resource "terraform_data" "slow" {
  input = "one"

  provisioner "local-exec" {
    working_dir = path.module
    command     = "touch out/started; while [ ! -f out/release ]; do sleep 0.1; done; touch out/done"
  }
}
`;

function isRunning(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function until(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;

  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);

    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A stack registered through the real CLI, or null when Terraform cannot be used here. */
function makeWorld(t) {
  if (spawnSync('terraform', ['version']).status !== 0) {
    t.skip('terraform is not installed');

    return null;
  }

  // realpath: on macOS the temp dir is a symlink, and the registry stores the canonical path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-serve-tf-')));
  const specRoot = join(root, 'spec');
  const outDir = join(specRoot, 'out');
  const ledgerDir = join(root, 'state', 'infra', STACK, 'ledger');
  const env = { ...process.env, AGENTIC_STATE_DIR: join(root, 'state') };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(specRoot, 'main.tf'), MAIN_TF);

  const ae = (...args) =>
    spawnSync(process.execPath, [AE_BIN, ...args], { env, encoding: 'utf8', timeout: 60_000 });

  const world = {
    root,
    specRoot,
    env,
    ae,
    providerPid: null,
    has: (name) => existsSync(join(outDir, name)),
    release: () => writeFileSync(join(outDir, 'release'), ''),
    ledgerFiles: () => (existsSync(ledgerDir) ? readdirSync(ledgerDir).sort() : []),
    record: (name) => JSON.parse(readFileSync(join(ledgerDir, name), 'utf8')),
    status: () => JSON.parse(ae('infra', 'log', STACK, '--json').stdout).status,
  };

  t.after(() => {
    // Whatever a failed assertion left behind: let the provisioner end, then make sure.
    world.release();

    if (world.providerPid !== null && isRunning(world.providerPid)) {
      process.kill(world.providerPid, 'SIGKILL');
    }

    rmSync(root, { recursive: true, force: true });
  });

  const init = ae('infra', 'init', '--stack', STACK, '--provider', 'terraform', '--spec', specRoot);

  if (init.status !== 0) {
    t.skip(`ae infra init failed: ${init.stderr.slice(0, 200)}`);

    return null;
  }

  return world;
}

/**
 * Starts a server allowed to apply, drives plan -> confirm -> apply over the wire, and
 * returns once Terraform is inside the provisioner with its pid in the ledger.
 */
async function startApply(t, world) {
  const server = spawnServer(AE_BIN, ['--stdio', '--allow', 'infra_apply'], world.env);

  t.after(() => server.child.kill('SIGKILL'));

  const hello = await server.call('hello');

  assert.deepEqual(hello.allow, ['infra_apply']);
  assert.equal(hello.pid, server.child.pid);

  const plan = (await server.execute(makeRef({ op: 'infra_plan' }, 0, undefined, STACK))).data;

  assert.deepEqual(plan.summary, { add: 1, change: 0, destroy: 0 });
  assert.equal(plan.provider, 'terraform');

  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await server.execute(makeRef(op, 0, undefined, STACK));

  assert.equal(asked.reason, 'needs_confirmation');
  assert.deepEqual(world.ledgerFiles(), []);

  const ref = makeRef(op, 0, asked.confirmToken, STACK);
  const response = server.send('execute', { ref }, 'apply');

  await until(() => world.has('started'), 'the provisioner to start');
  await until(() => world.ledgerFiles().includes('000001.child.json'), 'the child record');

  world.providerPid = world.record('000001.child.json').pid;

  // Terraform is its own process, recorded next to the server that claimed the sequence.
  const intent = world.record('000001.intent.json');

  assert.equal(intent.pid, server.child.pid);
  assert.notEqual(world.providerPid, server.child.pid);
  assert.equal(isRunning(world.providerPid), true);
  assert.deepEqual(intent.origin, { surface: 'serve-stdio', ppid: process.pid });

  return { server, response, plan };
}

test('real Terraform, SIGTERM mid-apply: the server finishes the apply, then exits 143', async (t) => {
  const world = makeWorld(t);

  if (!world) {
    return;
  }

  const { server, response } = await startApply(t, world);

  server.child.kill('SIGTERM');
  await until(() => server.stderr().includes('finishing what is claimed'), 'the signal to land');

  // The signal stopped intake and nothing else: the server and Terraform are both still at
  // work, and the sequence is still open.
  assert.equal(server.child.exitCode, null);
  assert.equal(isRunning(world.providerPid), true);
  assert.equal(world.status().head, 'in_progress');
  assert.deepEqual(world.ledgerFiles(), ['000001.child.json', '000001.intent.json']);

  world.release();

  // The parent still gets its answer, and it is the true one.
  const answer = await response;

  assert.equal(answer.ok, true);
  assert.equal(answer.result.result.ok, true);
  assert.deepEqual(answer.result.result.receipt, {
    status: 'applied',
    stack: STACK,
    seq: 1,
    kind: 'apply',
    planHash: answer.result.result.data.planHash,
  });

  const exit = await server.exited;

  assert.equal(exit.code, 143);
  assert.equal(world.has('done'), true);
  assert.equal(world.record('000001.outcome.json').status, 'applied');
  assert.equal(world.record('000001.outcome.json').interrupted, undefined);
  assert.equal(world.status().head, 'applied');

  // Terraform's own state agrees with the ledger.
  assert.equal(world.ae('infra', 'drift', STACK).status, 0);
});

test('real Terraform, SIGKILL mid-apply: Terraform finishes alone and the stack is in doubt', async (t) => {
  const world = makeWorld(t);

  if (!world) {
    return;
  }

  const { server, plan } = await startApply(t, world);

  server.child.kill('SIGKILL');

  const exit = await server.exited;

  assert.equal(exit.signal, 'SIGKILL');
  assert.equal(
    server.lines.some((line) => line.id === 'apply'),
    false
  );

  // The server is gone. Terraform is not: it has its own process group and writes to files,
  // so neither the kill nor the closed pipes reached it.
  assert.equal(isRunning(world.providerPid), true);
  assert.equal(world.has('done'), false);

  // While it runs the stack is still owned, and a new writer is turned away.
  assert.equal(world.status().head, 'in_progress');

  const early = world.ae('infra', 'apply', STACK, '--plan', plan.planHash, '--at', '1');

  assert.equal(early.status, 4);
  assert.match(early.stderr, /owned_elsewhere/);

  world.release();
  await until(() => !isRunning(world.providerPid), 'terraform to exit');

  // Terraform finished the apply with nobody left to record how it went.
  assert.equal(world.has('done'), true);
  assert.deepEqual(world.ledgerFiles(), ['000001.child.json', '000001.intent.json']);
  assert.equal(world.status().head, 'in_doubt');
  assert.equal(world.status().stateVersion, 1);

  // Live state is the truth, and Terraform wrote it: the next plan has nothing left to do.
  const next = JSON.parse(world.ae('infra', 'plan', STACK, '--json').stdout).plan;

  assert.equal(next.stateVersion, 1);
  assert.deepEqual(next.changes, []);
  assert.equal(existsSync(join(world.specRoot, '.terraform.tfstate.lock.info')), false);

  // The next writer records the unknown outcome before it is judged on anything else.
  const late = world.ae('infra', 'apply', STACK, '--plan', plan.planHash, '--at', '0');

  assert.equal(late.status, 4);
  assert.match(late.stderr, /stale_state/);
  assert.equal(world.record('000001.outcome.json').status, 'unknown');
  assert.equal(world.status().head, 'unknown');
});

test('real Terraform, SIGTERM twice mid-apply: Terraform is interrupted and the ledger says so', async (t) => {
  const world = makeWorld(t);

  if (!world) {
    return;
  }

  const { server, response } = await startApply(t, world);

  server.child.kill('SIGTERM');
  await until(() => server.stderr().includes('finishing what is claimed'), 'the first signal');

  assert.equal(isRunning(world.providerPid), true);

  server.child.kill('SIGTERM');
  await until(() => server.stderr().includes('asking the provider to stop'), 'the second signal');

  // No release: Terraform stops because it was asked to, not because the work ended.
  const answer = await response;

  assert.equal(answer.ok, true);
  assert.equal(answer.result.result.ok, false);
  assert.equal(answer.result.result.reason, 'apply_failed');
  assert.equal(answer.result.result.receipt.status, 'apply_failed');
  assert.equal(answer.result.result.receipt.seq, 1);

  const exit = await server.exited;

  assert.equal(exit.code, 143);
  assert.equal(world.has('done'), false);
  assert.equal(isRunning(world.providerPid), false);

  const outcome = world.record('000001.outcome.json');

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.interrupted, true);
  assert.match(outcome.detail, /[Ii]nterrupt/);
  assert.equal(world.status().head, 'failed');

  // Terraform stopped at a safe point: its state is readable and its lock is released, so
  // the next plan runs and shows what is left to do.
  assert.equal(existsSync(join(world.specRoot, '.terraform.tfstate.lock.info')), false);

  world.release();

  const planned = world.ae('infra', 'plan', STACK, '--json');

  assert.equal(planned.status, 0, planned.stderr);

  const next = JSON.parse(planned.stdout).plan;

  assert.equal(next.stateVersion, 1);
  assert.deepEqual(
    next.changes.map((change) => change.address),
    ['terraform_data.slow']
  );
});
