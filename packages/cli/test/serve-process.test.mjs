import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuthority } from '../../node/dist/index.js';
import {
  fakeProvider,
  readEvents,
  readLive,
  writeSpec,
} from '../../node/test/helpers/fake-provider.mjs';
import { createFixtureRoot } from './helpers/fixture-root.mjs';
import {
  AE_BIN,
  SERVE_CHILD,
  makeRef,
  spawnServer,
  track,
  wireClient,
} from './helpers/serve-client.mjs';

/**
 * `ae serve --stdio` as a real child with real pipes and real signals. The question each
 * test asks is the one that matters for a server that can be mid-apply: when its parent
 * stops in some way, does it exit, with what code, and is the ledger true afterwards?
 */

const SERVE_PARENT = fileURLToPath(new URL('./helpers/serve-parent.mjs', import.meta.url));
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
const ALLOW = ['--stdio', '--allow', 'infra_apply'];

/** A registered stack whose state a child process can share. */
async function makeWorld(t, timing = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-serve-proc-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const world = {
    stateDir: join(root, 'state'),
    specRoot: join(root, 'spec'),
    liveDir: join(root, 'live'),
    metaDir: join(root, 'meta'),
    exitFile: join(root, 'exit-code'),
    ...timing,
  };

  writeSpec(world.specRoot, { 'a.txt': '1' });

  // Registration is not on the wire; it happens here, the way `ae infra init` would.
  const authority = createAuthority({
    stateDir: world.stateDir,
    providers: { fake: fakeProvider({ liveDir: world.liveDir, metaDir: world.metaDir }) },
  });

  await authority.initStack({ stack: 'demo', provider: 'fake', specRoot: world.specRoot });

  world.authority = authority;
  world.env = { SERVE_WORLD: JSON.stringify(world) };

  world.ledgerFiles = () => {
    const dir = join(world.stateDir, 'infra', 'demo', 'ledger');

    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  world.outcome = () =>
    JSON.parse(
      readFileSync(join(world.stateDir, 'infra', 'demo', 'ledger', '000001.outcome.json'), 'utf8')
    );

  world.events = () => readEvents(world.metaDir).map((entry) => entry.event);

  return world;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function until(check, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.fail(`timed out waiting for ${what}`);
}

/**
 * Plans and asks over the wire, sends the confirmed apply, and returns once the provider is
 * inside it. The response is handed back unawaited, wrapped so `await` does not wait for it.
 */
async function startApply(client, world) {
  const plan = (await client.execute(makeRef({ op: 'infra_plan' }))).data;
  const op = { op: 'infra_apply', planHash: plan.planHash };
  const asked = await client.execute(makeRef(op, plan.stateVersion));
  const ref = makeRef(op, plan.stateVersion, asked.confirmToken);
  const response = client.send('execute', { ref }, 'apply');

  await until(() => world.events().includes('apply-start'), 'the apply to start');

  return { response };
}

/** Sends a plan and returns once the provider is inside it. */
async function startPlan(client, world) {
  const response = client.send('execute', { ref: makeRef({ op: 'infra_plan' }) }, 'plan');

  await until(() => world.events().includes('plan-start'), 'the plan to start');

  return { response };
}

test('end of input: everything received runs, the server exits 0', async (t) => {
  await t.test('idle', async (t) => {
    const world = await makeWorld(t);
    const server = spawnServer(SERVE_CHILD, ALLOW, world.env);

    assert.equal((await server.call('hello')).server, 'ae');
    server.end();

    assert.equal((await server.exited).code, 0);
  });

  await t.test('a plan in flight finishes and is answered', async (t) => {
    const world = await makeWorld(t, { planDelayMs: 300 });
    const server = spawnServer(SERVE_CHILD, ALLOW, world.env);
    const planned = await startPlan(server, world);

    server.end();

    assert.equal((await planned.response).result.outcome, 'done');
    assert.equal((await server.exited).code, 0);
    assert.deepEqual(world.events(), ['plan-start', 'plan-end']);
  });

  await t.test('an apply in flight finishes, is recorded and is answered', async (t) => {
    const world = await makeWorld(t, { applyDelayMs: 400 });
    const server = spawnServer(SERVE_CHILD, ALLOW, world.env);
    const applying = await startApply(server, world);

    server.end();

    // The input ended while the provider was mid-apply, with no outcome recorded yet.
    assert.deepEqual(world.ledgerFiles(), ['000001.intent.json']);
    assert.equal((await applying.response).result.receipt.status, 'applied');
    assert.equal((await server.exited).code, 0);
    assert.equal(world.outcome().status, 'applied');
    assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  });
});

for (const [name, number] of Object.entries(SIGNALS)) {
  test(`${name}: nothing new starts, a claimed apply finishes, exit ${128 + number}`, async (t) => {
    await t.test('idle', async (t) => {
      const world = await makeWorld(t);
      const server = spawnServer(SERVE_CHILD, ALLOW, world.env);

      await server.call('hello');
      server.child.kill(name);

      const exit = await server.exited;

      assert.equal(exit.code, 128 + number);
      assert.match(exit.stderr, new RegExp(`ae serve: ${name}`));
    });

    await t.test('a plan in flight is cancelled and says so', async (t) => {
      const world = await makeWorld(t, { planDelayMs: 30_000 });
      const server = spawnServer(SERVE_CHILD, ALLOW, world.env);
      const planned = await startPlan(server, world);

      server.child.kill(name);

      const response = await planned.response;

      assert.equal(response.ok, true);
      assert.equal(response.result.reason, 'cancelled');
      assert.equal((await server.exited).code, 128 + number);
      assert.deepEqual(world.events(), ['plan-start', 'plan-cancelled']);
      assert.deepEqual(world.ledgerFiles(), []);
    });

    await t.test('an apply in flight runs to its outcome', async (t) => {
      const world = await makeWorld(t, { applyDelayMs: 400 });
      const server = spawnServer(SERVE_CHILD, ALLOW, world.env);
      const applying = await startApply(server, world);

      server.child.kill(name);

      assert.equal((await applying.response).result.receipt.status, 'applied');
      assert.equal((await server.exited).code, 128 + number);
      assert.equal(world.outcome().status, 'applied');

      // The signal reached the server, never the provider.
      assert.equal(world.events().includes('apply-interrupted'), false);
      assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
    });
  });
}

test('a second signal asks the provider to stop; the ledger says failed and interrupted', async (t) => {
  const world = await makeWorld(t, { applyDelayMs: 30_000 });
  const server = spawnServer(SERVE_CHILD, ALLOW, world.env);
  const applying = await startApply(server, world);

  server.child.kill('SIGTERM');

  await until(() => /finishing what is claimed/.test(server.stderr()), 'the first signal to land');

  // One signal is not enough to touch a claimed apply.
  assert.deepEqual(world.ledgerFiles(), ['000001.intent.json']);

  server.child.kill('SIGTERM');

  assert.equal((await applying.response).result.reason, 'apply_failed');
  assert.equal((await server.exited).code, 143);
  assert.equal(world.outcome().status, 'failed');
  assert.equal(world.outcome().interrupted, true);
  assert.deepEqual(readLive(world.liveDir), {});
});

test('a parent that stops reading: the write fails, the server exits 74, the ledger is true', async (t) => {
  await t.test('idle', async (t) => {
    const world = await makeWorld(t);
    const server = spawnServer(SERVE_CHILD, ALLOW, world.env);

    await server.call('hello');
    server.child.stdout.destroy();

    // Nothing tells an idle server its reader left until it next writes.
    server.raw('{"id":"x","method":"hello"}\n');

    assert.equal((await server.exited).code, 74);
  });

  await t.test('an apply in flight is finished and recorded', async (t) => {
    const world = await makeWorld(t, { applyDelayMs: 400 });
    const server = spawnServer(SERVE_CHILD, ALLOW, world.env);

    await startApply(server, world);

    server.child.stdout.destroy();

    assert.equal((await server.exited).code, 74);
    assert.equal(world.outcome().status, 'applied');
    assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  });
});

test('a killed parent whose pipes stay open: the server notices and exits 74', async (t) => {
  // A third process holds the server's input open and the test holds its output, so the
  // server sees neither end of input nor a failed write when its parent is killed.
  const launch = async (t, world, env = {}) => {
    const parent = track(
      spawn(process.execPath, [SERVE_PARENT, 'serve', ...ALLOW], {
        env: { ...process.env, ...world.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    );

    let stderr = '';

    parent.stdin.on('error', () => undefined);
    parent.stderr.setEncoding('utf8');
    parent.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    await until(() => stderr.includes('\n'), 'the holder to start');

    const { holderPid, serverPid } = JSON.parse(stderr.split('\n')[0]);

    t.after(() => {
      for (const pid of [holderPid, serverPid]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    });

    return {
      parent,
      serverPid,
      client: wireClient(parent.stdin, parent.stdout),
      stderr: () => stderr,
    };
  };

  const exitCode = async (world) => {
    await until(() => existsSync(world.exitFile), 'the server to exit');

    return Number(readFileSync(world.exitFile, 'utf8'));
  };

  await t.test('idle', async (t) => {
    const world = await makeWorld(t);
    const { parent, client, stderr } = await launch(t, world);
    const hello = await client.call('hello');

    assert.notEqual(hello.pid, parent.pid);
    parent.kill('SIGKILL');

    assert.equal(await exitCode(world), 74);

    // It was the parent pid that told it: the server never saw its input end.
    assert.match(stderr(), /the parent process is gone/);
  });

  await t.test(
    'a plan in flight is cancelled; nothing is claimed for a caller that is gone',
    async (t) => {
      const world = await makeWorld(t, { planDelayMs: 30_000 });
      const { parent, client } = await launch(t, world);

      await startPlan(client, world);

      parent.kill('SIGKILL');

      assert.equal(await exitCode(world), 74);
      assert.deepEqual(world.events(), ['plan-start', 'plan-cancelled']);
      assert.deepEqual(world.ledgerFiles(), []);
    }
  );

  await t.test('an apply in flight is finished and recorded', async (t) => {
    const world = await makeWorld(t, { applyDelayMs: 1500 });
    const { parent, client } = await launch(t, world);

    await startApply(client, world);

    parent.kill('SIGKILL');

    assert.equal(await exitCode(world), 74);
    assert.equal(world.outcome().status, 'applied');
    assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
  });

  // A supervisor that captured the server's stdout and stderr takes them with it. Every
  // diagnostic the server writes from then on fails, and a failed diagnostic must not be
  // what keeps it alive: it once reported the failure to the same dead pipe, for ever.
  await t.test('with stdout and stderr dead too, it still exits, and promptly', async (t) => {
    const world = await makeWorld(t);
    const { parent, client, serverPid } = await launch(t, world, { SERVE_PARENT_PIPES: 'own' });

    await client.call('hello');
    parent.kill('SIGKILL');

    assert.equal(await exitCode(world), 74);
    await until(() => !isRunning(serverPid), 'the server process to be gone');
  });

  await t.test(
    'with stdout and stderr dead too, an apply in flight is still recorded',
    async (t) => {
      const world = await makeWorld(t, { applyDelayMs: 1500 });
      const { parent, client, serverPid } = await launch(t, world, { SERVE_PARENT_PIPES: 'own' });

      await startApply(client, world);

      parent.kill('SIGKILL');

      assert.equal(await exitCode(world), 74);
      assert.equal(world.outcome().status, 'applied');
      assert.deepEqual(readLive(world.liveDir), { 'a.txt': '1' });
      await until(() => !isRunning(serverPid), 'the server process to be gone');
    }
  );
});

test('the real ae binary: usage errors, a piped batch, and reads from a transcript root', async (t) => {
  const { root, sid } = createFixtureRoot();
  const state = mkdtempSync(join(tmpdir(), 'agentic-serve-bin-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(state, { recursive: true, force: true }));

  const env = { AGENTIC_STATE_DIR: state };

  const run = async (args, input = '') => {
    const server = spawnServer(AE_BIN, args, env);

    server.raw(input);
    server.end();

    return { ...(await server.exited), lines: server.lines };
  };

  // No transport is assumed, no op is allowed by a wildcard or a typo.
  for (const args of [
    [],
    ['--allow', 'infra_apply'],
    ['--stdio', '--allow', '*'],
    ['--stdio', '--yes'],
  ]) {
    const bad = await run(args);

    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.lines.length, 0);
    assert.match(bad.stderr, /Usage:/);
  }

  const batch = await run(
    ['--stdio', '--root', root],
    [
      { id: 1, method: 'hello' },
      { id: 2, method: 'sessions' },
      { id: 3, method: 'commands', params: { session: sid } },
      { id: 4, method: 'infra.status', params: { stack: 'nope' } },
      { id: 5, method: 'execute', params: { ref: makeRef({ op: 'infra_plan' }) } },
    ]
      .map((request) => `${JSON.stringify(request)}\n`)
      .join('')
  );

  assert.equal(batch.code, 0, batch.stderr);
  assert.deepEqual(
    batch.lines.map((line) => line.id),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(batch.lines[0].result.allow, []);
  assert.equal(batch.lines[1].result.sessions[0].sessionId, sid);
  assert.equal(batch.lines[2].result.commands[0].command.label, 'ls -la');
  assert.equal(batch.lines[3].error.code, 'not_found');

  // The authority's refusal of an unregistered stack arrives as a result.
  assert.equal(batch.lines[4].result.reason, 'unsupported');

  const garbage = await run(['--stdio', '--root', root], 'GET / HTTP/1.1\n');

  assert.equal(garbage.code, 65);
  assert.equal(garbage.lines[0].id, null);
});
