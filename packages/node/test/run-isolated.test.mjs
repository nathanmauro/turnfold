import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InfraProviderError, runIsolated } from '../dist/index.js';

/**
 * How a provider binary is run. Each property here is one way a dying or signalled writer
 * could otherwise corrupt an apply that is in progress.
 */

const WRITER = fileURLToPath(new URL('./helpers/run-isolated-child.mjs', import.meta.url));
const env = process.env;

const node = (script, opts = {}) => runIsolated(process.execPath, ['-e', script], { env, ...opts });

const groupOf = (pid) =>
  Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());

function isRunning(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function until(check, what) {
  for (let i = 0; i < 600; i++) {
    if (check()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.fail(`timed out waiting for ${what}`);
}

test('output and the exit code come back; a binary that cannot run is a provider error', async () => {
  const result = await node(
    `process.stdout.write('out é'); process.stderr.write('err'); process.exit(3);`
  );

  assert.deepEqual(result, { code: 3, stdout: 'out é', stderr: 'err', stopped: false });

  await assert.rejects(
    runIsolated('/nonexistent/agentic-provider', [], { env }),
    (err) => err instanceof InfraProviderError && /could not run/.test(err.message)
  );
});

test('the provider runs in its own process group, away from signals aimed at ours', async () => {
  let pid;

  const result = await node(`process.stdout.write(String(process.pid))`, {
    onChild: (childPid) => {
      pid = childPid;

      // A terminal's Ctrl-C and a hangup go to a process group. This is not ours.
      assert.equal(groupOf(childPid), childPid);
      assert.notEqual(groupOf(childPid), groupOf(process.pid));
    },
  });

  assert.equal(Number(result.stdout), pid);
});

test('cancel interrupts, then kills what will not stop', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-cancel-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Each child says when its SIGINT handler is in place; the cancel waits for that. A fixed
  // delay lost the race whenever a loaded machine took longer to start node.
  const abortWhenReady = (controller, ready) => async () => {
    await until(() => existsSync(ready), 'the child to install its handler');
    controller.abort();
  };

  const politeReady = join(dir, 'polite');
  const polite = new AbortController();

  const stopping = node(
    `process.on('SIGINT', () => { process.stdout.write('bye'); process.exit(0); });
     setInterval(() => undefined, 1000);
     process.stdout.write('up');
     require('node:fs').writeFileSync(${JSON.stringify(politeReady)}, '');`,
    { cancel: polite.signal, onChild: abortWhenReady(polite, politeReady) }
  );

  assert.deepEqual(await stopping, { code: 0, stdout: 'upbye', stderr: '', stopped: true });

  // A plan changes nothing, so one that ignores the interrupt is killed.
  const stubbornReady = join(dir, 'stubborn');
  const stubborn = new AbortController();

  const killed = await node(
    `process.on('SIGINT', () => undefined); setInterval(() => undefined, 1000);
     require('node:fs').writeFileSync(${JSON.stringify(stubbornReady)}, '');`,
    {
      cancel: stubborn.signal,
      killAfterMs: 100,
      onChild: abortWhenReady(stubborn, stubbornReady),
    }
  );

  assert.equal(killed.code, 128 + 9);
  assert.equal(killed.stopped, true);

  // Cancelled before it started: it is stopped as soon as it exists.
  const early = new AbortController();

  early.abort();

  const never = await node(`setInterval(() => undefined, 1000);`, { cancel: early.signal });

  assert.equal(never.stopped, true);
  assert.equal(never.code, 128 + 2);
});

test('interrupt is one request to stop: it waits however long the provider takes, and never kills', async () => {
  const controller = new AbortController();
  const startedAt = Date.now();

  // Stands for Terraform finishing the resource it is on and writing its state.
  const result = await node(
    `let interrupts = 0;
     process.on('SIGINT', () => {
       interrupts += 1;
       setTimeout(() => { process.stdout.write('state saved after ' + interrupts); process.exit(1); }, 400);
     });
     setInterval(() => undefined, 1000);`,
    {
      interrupt: controller.signal,
      killAfterMs: 50,
      onChild: () => setTimeout(() => controller.abort(), 150),
    }
  );

  assert.deepEqual(result, { code: 1, stdout: 'state saved after 1', stderr: '', stopped: true });
  assert.ok(Date.now() - startedAt >= 500);
});

test('a provider outlives a writer that is killed, and finishes its work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-run-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marker = join(dir, 'applied');

  // It writes to stdout before and after: with a pipe to a dead reader this would be EPIPE
  // or SIGPIPE halfway through. With files it is nothing.
  const script = `
    console.log('step 1');
    setTimeout(() => {
      console.log('step 2');
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done');
    }, 600);`;

  const writer = spawn(process.execPath, [WRITER, script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  writer.stdout.setEncoding('utf8');

  const [line] = await once(writer.stdout, 'data');
  const providerPid = Number(line.trim());

  writer.kill('SIGKILL');
  await once(writer, 'close');

  assert.equal(isRunning(providerPid), true);
  assert.equal(existsSync(marker), false);

  await until(() => !isRunning(providerPid), 'the provider to finish');

  assert.equal(readFileSync(marker, 'utf8'), 'done');
});
