import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertResponse } from '../../../core/test/helpers/contract.mjs';

export const SERVE_CHILD = fileURLToPath(new URL('./serve-child.mjs', import.meta.url));
export const AE_BIN = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

const ACTION_IDS = {
  infra_plan: 'infraPlan',
  infra_apply: 'infraApply',
  infra_revert: 'infraRevert',
  infra_drift: 'infraDrift',
};

export function makeRef(op, stateVersion = 0, confirmToken = undefined, stack = 'demo') {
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

/**
 * Speaks the wire to anything with an input to write and an output to read: reads lines,
 * holds every one to the published schema, and matches them to requests by id.
 */
export function wireClient(input, output) {
  const lines = [];
  const waiting = new Map();
  const methods = new Map();
  let nextId = 1;
  let rest = '';
  let broken = null;

  /** A line outside the contract fails whoever is waiting, now, with the reason. */
  const fail = (err) => {
    broken ??= err;

    for (const waiter of waiting.values()) {
      waiter.reject(broken);
    }

    waiting.clear();
  };

  /** Remembers which method each id asked for, so its result can be checked. */
  const note = (bytes) => {
    for (const line of String(bytes).split('\n')) {
      try {
        const request = JSON.parse(line);

        methods.set(JSON.stringify(request.id), request.method);
      } catch {
        // A test writes things that are not requests on purpose.
      }
    }
  };

  output.setEncoding('utf8');

  output.on('data', (chunk) => {
    rest += chunk;

    for (;;) {
      const newline = rest.indexOf('\n');

      if (newline < 0) {
        break;
      }

      const text = rest.slice(0, newline);

      rest = rest.slice(newline + 1);

      let response;

      try {
        response = JSON.parse(text);

        // Every line the server writes is a response in the one schema, result included.
        assertResponse(response, methods.get(JSON.stringify(response.id)));
        assert.equal('result' in response, response.ok);
        assert.equal('error' in response, !response.ok);
      } catch (err) {
        fail(err);

        return;
      }

      const key = JSON.stringify(response.id);

      lines.push(response);
      waiting.get(key)?.resolve(response);
      waiting.delete(key);
    }
  });

  const responseFor = (id) => {
    const key = JSON.stringify(id);
    const already = lines.find((line) => JSON.stringify(line.id) === key);

    if (already) {
      return Promise.resolve(already);
    }

    if (broken) {
      return Promise.reject(broken);
    }

    return new Promise((resolve, reject) => waiting.set(key, { resolve, reject }));
  };

  const client = {
    lines,
    responseFor,

    /** Writes raw bytes: for requests the protocol does not allow. */
    raw: (text) => {
      note(text);

      return input.write(text);
    },

    send(method, params, id = nextId++) {
      methods.set(JSON.stringify(id), method);
      input.write(`${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`);

      return responseFor(id);
    },

    /** Sends and returns the result, failing the test on a transport error. */
    async call(method, params) {
      const response = await client.send(method, params);

      assert.equal(response.ok, true, JSON.stringify(response.error));

      return response.result;
    },

    execute: (ref) => client.call('execute', { ref }),

    end: () => input.end(),
  };

  return client;
}

/** A server in this process, on in-memory streams. */
export function inProcess(serve, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = serve({ input, output, ...options });

  return { ...wireClient(input, output), server, input, output };
}

const spawned = new Set();

/** Remembers a child so that a test that fails half way does not leave it running. */
export function track(child) {
  spawned.add(child);
  child.once('close', () => spawned.delete(child));

  return child;
}

// A leftover child holds this process's pipes open, and the test run would never end.
after(() => {
  for (const child of spawned) {
    child.kill('SIGKILL');
  }
});

/** A server in its own process: `node <script> serve <args>`. */
export function spawnServer(script, args, env = {}) {
  const child = track(
    spawn(process.execPath, [script, 'serve', ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  );

  let stderr = '';

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  // A test that closes the pipe on purpose must not die of the EPIPE it caused.
  child.stdin.on('error', () => undefined);

  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stderr }));

  return { ...wireClient(child.stdin, child.stdout), child, exited, stderr: () => stderr };
}
