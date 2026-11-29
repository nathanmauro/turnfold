#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

/**
 * Recorded conversations with the real `ae serve --stdio`, and the means to hold a server
 * to them again.
 *
 *   node scripts/transcripts.mjs record   run every scenario below and write what the
 *                                         server said to contract/transcripts/<name>.ndjson
 *   node scripts/transcripts.mjs check    replay every transcript; exit 1 on a difference
 *
 * A transcript is NDJSON: a header, then steps in the order they happen (the format is
 * described in contract/README.md). Every `send` and `recv` in one is a line that really
 * crossed the pipe, so a client in any language can be written against the file.
 *
 * A scenario is a transcript with its `recv` steps still empty. Recording is replaying with
 * nothing to compare against: the same code sends, waits and captures either way.
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));

export const AE_BIN = join(HERE, '../packages/cli/dist/cli.js');
export const TRANSCRIPT_DIR = join(HERE, '../contract/transcripts');
export const FIXTURE_DIR = join(TRANSCRIPT_DIR, 'fixture');

const ROOT_MARK = '@ROOT@';
const LINE_TIMEOUT_MS = 60_000;
const GREASE_PREFIX = 'x-grease-';

// ---------------------------------------------------------------------------------------
// What a greased server adds to a list of actions: one that cannot be taken, whose id and
// effect kind are grease. A recorded conversation points into lists by position, so those
// go first; everything else stays as it came, the grease inside a ref included.

function isGreaseAction(value) {
  const isGrease = (text) => typeof text === 'string' && text.startsWith(GREASE_PREFIX);

  return isGrease(value?.id) && isGrease(value?.effect?.kind);
}

function dropGreaseActions(value) {
  if (Array.isArray(value)) {
    return value.filter((entry) => !isGreaseAction(entry)).map(dropGreaseActions);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, dropGreaseActions(entry)])
  );
}

// ---------------------------------------------------------------------------------------
// JSON Pointer, as much of it as a transcript uses.

function pointerKeys(pointer) {
  return pointer
    .split('/')
    .slice(1)
    .map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function pointerGet(document, pointer) {
  return pointerKeys(pointer).reduce((at, key) => at?.[key], document);
}

function pointerSet(document, pointer, value) {
  const keys = pointerKeys(pointer);
  const parent = keys.slice(0, -1).reduce((at, key) => at[key], document);

  parent[keys.at(-1)] = value;
}

/** Takes what `pointer` names out of a comparison. Something that is not there is left alone. */
function pointerDelete(document, pointer) {
  const keys = pointerKeys(pointer);
  const parent = keys.slice(0, -1).reduce((at, key) => at?.[key], document);
  const last = keys.at(-1);

  if (Array.isArray(parent)) {
    // An element is blanked, not removed: the ones after it keep their places.
    if (Number(last) < parent.length) {
      parent[Number(last)] = null;
    }
  } else if (parent !== null && typeof parent === 'object') {
    delete parent[last];
  }
}

/** Replaces `from` with `to` in every string of a JSON value, keys excepted. */
function mapStrings(value, from, to) {
  if (typeof value === 'string') {
    return value.split(from).join(to);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => mapStrings(entry, from, to));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, mapStrings(entry, from, to)])
    );
  }

  return value;
}

// ---------------------------------------------------------------------------------------
// The fixture: a directory copied to a fresh place, with @ROOT@ in any file made real.

function eachFile(dir, visit) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);

    if (statSync(path).isDirectory()) {
      eachFile(path, visit);
    } else {
      visit(path);
    }
  }
}

/** A private copy of the fixture. The caller removes it. */
export function materializeFixture() {
  // realpath: on macOS the temp dir is a symlink, and the server reports canonical paths.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-transcript-')));

  cpSync(FIXTURE_DIR, root, { recursive: true });

  eachFile(root, (path) => {
    const bytes = readFileSync(path);

    if (bytes.includes(ROOT_MARK)) {
      writeFileSync(path, bytes.toString('utf8').split(ROOT_MARK).join(root));
    }
  });

  return root;
}

// ---------------------------------------------------------------------------------------
// The server under replay.

function startServer(args, env) {
  const child = spawn(process.execPath, [AE_BIN, 'serve', '--stdio', ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  const waiters = [];
  let rest = '';
  let ended = false;
  let stderr = '';

  const wake = () => {
    while (waiters.length > 0 && (lines.length > 0 || ended)) {
      waiters.shift()(lines.length > 0 ? lines.shift() : null);
    }
  };

  child.stdout.setEncoding('utf8');

  child.stdout.on('data', (chunk) => {
    rest += chunk;

    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      lines.push(rest.slice(0, at));
      rest = rest.slice(at + 1);
    }

    wake();
  });

  child.stdout.on('end', () => {
    ended = true;
    wake();
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  // A scenario that ends the connection on purpose must not die of the EPIPE it caused.
  child.stdin.on('error', () => undefined);

  const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));

  return {
    child,
    exited,
    stderr: () => stderr,
    write: (data) => child.stdin.write(data),
    close: () => child.stdin.end(),

    /** The next line the server wrote, or null once it has closed its output. */
    nextLine() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no line from the server in ${LINE_TIMEOUT_MS} ms`)),
          LINE_TIMEOUT_MS
        );

        waiters.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });

        wake();
      });
    },
  };
}

// ---------------------------------------------------------------------------------------
// Replay.

export class TranscriptMismatch extends Error {
  name = 'TranscriptMismatch';
}

/** Reads a transcript file into its header and steps. */
export function loadTranscript(path) {
  const [header, ...steps] = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));

  return { header, steps };
}

export function listTranscripts() {
  return readdirSync(TRANSCRIPT_DIR)
    .filter((name) => name.endsWith('.ndjson'))
    .sort()
    .map((name) => join(TRANSCRIPT_DIR, name));
}

function missingRequirement(header) {
  return (header.requires ?? []).find((tool) => spawnSync(tool, ['version']).status !== 0);
}

/**
 * Runs a transcript against the real binary.
 *
 * - `record: true` returns the steps with every `recv` and `exit` filled in from what the
 *   server did, instead of comparing.
 * - `grease: N` starts the server with `--grease=N`. What it says is then compared the way a
 *   client reads it (`read`), since the lines themselves are no longer the recorded ones,
 *   and with the actions it added to each list dropped first.
 * - `read(response, method)` turns a response into what the comparison looks at. Default:
 *   the response itself, so a replay without grease is exact.
 * - `check(response, method)` is told every line the server wrote.
 *
 * Returns `{ skipped }` when the transcript needs a tool this machine lacks.
 */
export async function runTranscript(transcript, opts = {}) {
  const { header, steps } = transcript;
  const read = opts.read ?? ((response) => response);
  const lacking = missingRequirement(header);

  if (lacking) {
    return { skipped: `${lacking} is not installed`, steps: [] };
  }

  const root = materializeFixture();
  const real = (value) => mapStrings(value, ROOT_MARK, root);
  const marked = (value) => mapStrings(value, root, ROOT_MARK);
  const env = { ...process.env, ...real(header.env ?? {}) };
  const variables = new Map();
  const methods = new Map();
  const recorded = [];

  let server;

  const fail = (index, message) => {
    const where = `${header.name}, step ${index + 1} (${Object.keys(steps[index])[0]})`;

    return new TranscriptMismatch(`${where}: ${message}\nstderr: ${server?.stderr() ?? ''}`);
  };

  try {
    for (const argv of real(header.setup ?? [])) {
      const done = spawnSync(process.execPath, [AE_BIN, ...argv], { env, encoding: 'utf8' });

      if (done.status !== 0) {
        throw new Error(`${header.name}: setup "ae ${argv.join(' ')}" failed: ${done.stderr}`);
      }
    }

    const grease = opts.grease === undefined ? [] : [`--grease=${opts.grease}`];

    server = startServer([...real(header.args ?? []), ...grease], env);

    for (const [index, step] of steps.entries()) {
      if ('send' in step) {
        const request = structuredClone(step.send);

        // Shortest pointer first: a whole ref is in place before a token is added to it. A
        // copy each time, so what was captured stays as it arrived for the next use.
        const uses = Object.entries(step.use ?? {}).sort(
          ([left], [right]) => left.length - right.length
        );

        for (const [pointer, name] of uses) {
          pointerSet(request, pointer, structuredClone(variables.get(name)));
        }

        methods.set(JSON.stringify(request.id), request.method);
        server.write(`${JSON.stringify(request)}\n`);
        recorded.push({ ...step, send: request });
      } else if ('sendText' in step) {
        server.write(step.sendText);
        recorded.push(step);
      } else if ('sendHex' in step) {
        server.write(Buffer.from(step.sendHex.replace(/\s+/g, ''), 'hex'));
        recorded.push(step);
      } else if ('write' in step) {
        writeFileSync(join(root, step.write), step.text);
        recorded.push(step);
      } else if ('close' in step) {
        server.close();
        recorded.push(step);
      } else if ('recv' in step) {
        const line = await server.nextLine();

        if (line === null) {
          throw fail(index, 'the server closed its output; a response was expected');
        }

        const said = JSON.parse(line);
        const method = methods.get(JSON.stringify(said.id));

        opts.check?.(said, method);

        const response = opts.grease === undefined ? said : dropGreaseActions(said);

        for (const [name, pointer] of Object.entries(step.capture ?? {})) {
          variables.set(name, pointerGet(response, pointer));
        }

        if (opts.record) {
          recorded.push({ ...step, recv: marked(response) });

          continue;
        }

        const actual = read(structuredClone(response), method);
        const expected = read(real(step.recv), method);

        for (const pointer of step.ignore ?? []) {
          pointerDelete(actual, pointer);
          pointerDelete(expected, pointer);
        }

        if (!isDeepStrictEqual(actual, expected)) {
          throw fail(
            index,
            `the server said\n  ${JSON.stringify(actual)}\nthe transcript has\n  ${JSON.stringify(expected)}`
          );
        }
      } else if ('exit' in step) {
        const extra = await server.nextLine();

        if (extra !== null) {
          throw fail(index, `a line nobody expected: ${extra.slice(0, 300)}`);
        }

        const code = await server.exited;

        if (code !== step.exit) {
          throw fail(index, `the server exited ${code}, not ${step.exit}`);
        }

        recorded.push(step);
      } else {
        throw fail(index, 'is not a step this replayer knows');
      }
    }

    return { steps: recorded };
  } finally {
    server?.child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------
// The scenarios. Each `recv` here is a slot: recording fills it with what the server said.

const SESSION = 'sess-cli-test-001';
const SUBAGENT = `agent://claude/${SESSION}/sub/sub1`;

/** What `hello` reports about one process and one build, not about the contract. */
const HELLO_IGNORE = [
  '/result/pid',
  '/result/pidStart',
  '/result/version',
  '/result/contract/revision',
  '/result/contract/digest',
];

const READ_ONLY = {
  args: ['--root', `${ROOT_MARK}/claude`],
  env: { AGENTIC_STATE_DIR: `${ROOT_MARK}/state` },
};

const recv = (extra = {}) => ({ recv: null, ...extra });

/**
 * A ref as a client writes one for a stack it names itself: the target and the op, and for an
 * op that mutates, the state the client last read. The display fields a server-issued ref
 * carries are left out, as a client has no use for them.
 */
function stackRef(op, stateVersion = 0, stack = 'demo') {
  const mutates = op.op === 'infra_apply' || op.op === 'infra_revert';

  return {
    target: { kind: 'stack', stack },
    op,
    ...(mutates ? { stateVersion } : {}),
  };
}

const execute = (id, ref) => ({ id, method: 'execute', params: { ref } });

// A plan names the machine and the moment it was made on; an apply names the plan.
const PLAN_IGNORE = ['/result/data/id', '/result/data/planHash'];

// A refusal names the plan it is about beside the plan itself, and its token is new each time.
const REFUSAL_IGNORE = [...PLAN_IGNORE, '/result/planHash', '/result/confirmToken'];
const PLACEHOLDER_HASH = 'sha256:'.padEnd(71, '0');

const CREATED_AT = '/result/status/stack/createdAtMs';
const APPLY_USE = { '/params/ref/op/planHash': 'planHash', '/params/ref/confirmToken': 'token' };

/** Stands where a step's `use` puts a ref the server issued. */
const ISSUED = 'a ref the server issued';

/** Where a result's nth action carries the ref to send back. */
const action = (index) => `/result/actions/${index}/effect/ref`;

/** An issued ref with the confirm token added: the one thing a client adds to one. */
const confirming = (name) => ({ '/params/ref': name, '/params/ref/confirmToken': 'token' });

// Where `ae infra apply` carries the plan hash on its command line.
const APPLY_HASH_ARG = 5;

/**
 * The apply a result offers names a plan, so it differs between recordings wherever the
 * plan's hash shows: in its op, in the tag and the seal made from the op, and in its command
 * line. A revert names only a revision, and is the same ref every time.
 */
const applyIgnore = (index) => [
  `/result/actions/${index}/effect/ref/op/planHash`,
  `/result/actions/${index}/effect/ref/argsHash`,
  `/result/actions/${index}/effect/ref/seal`,
  `/result/actions/${index}/effect/cliArgv/${APPLY_HASH_ARG}`,
];

const revisionIgnore = (index) =>
  ['planHash', 'startedAtMs', 'finishedAtMs'].map(
    (name) => `/result/status/revisions/${index}/${name}`
  );

const SCENARIOS = [
  {
    ...READ_ONLY,
    name: 'reads',
    about:
      'Every read method against one small session, then end of input. The server answers in order and exits 0.',
    steps: [
      { send: { id: 1, method: 'hello', params: { schema: 'agentic/1' } } },
      recv({ ignore: HELLO_IGNORE }),
      { send: { id: 2, method: 'sessions', params: { limit: 5, project: 'dev-app' } } },
      recv({ ignore: ['/result/sessions/0/sizeBytes'] }),
      { send: { id: 3, method: 'commands', params: { session: SESSION, subagents: true } } },
      recv(),
      { send: { id: 4, method: 'commands', params: { session: 'sess-cli', failed: true } } },
      recv(),
      { send: { id: 'explain-1', method: 'explain', params: { session: SESSION, command: '1' } } },
      recv(),
      { send: { id: 6, method: 'output', params: { session: SESSION, command: '1' } } },
      recv(),
      {
        send: {
          id: 7,
          method: 'output',
          params: { session: SESSION, command: '2', stream: 'merged', raw: true },
        },
      },
      recv(),
      // A command the agent never got an answer to: there is no output to copy.
      { send: { id: 'explain-4', method: 'explain', params: { session: SESSION, command: '4' } } },
      recv(),
      { send: { id: 8, method: 'doctor', params: { recent: 5 } } },
      recv({ ignore: ['/result/files/0/sizeBytes'] }),
      // A session named by its uri: the whole name, harness included.
      {
        send: {
          id: 9,
          method: 'commands',
          params: { session: `agent://claude/${SESSION}`, limit: 1 },
        },
      },
      recv(),
      // A subagent's session is named by its uri, as a command of it or a handle says it.
      {
        send: { id: 10, method: 'commands', params: { session: SUBAGENT } },
      },
      recv(),
      // An index counts in the session that ran the command: this is the subagent's first.
      { send: { id: 11, method: 'explain', params: { session: SUBAGENT, command: '1' } } },
      recv(),
      // = names exactly the id the server handed out, which a handle carries as itemId.
      {
        send: { id: 12, method: 'output', params: { session: SESSION, command: '=toolu_cmd1' } },
      },
      recv(),
      { close: true },
      { exit: 0 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'errors',
    about:
      'Requests the server answers with an error and survives. rejected: it never started. failed: it started and could not answer. The last hello shows the connection is still good.',
    steps: [
      { send: { id: 1, method: 'frobnicate' } },
      recv(),
      { send: { id: 2, method: 'commands' } },
      recv(),
      { send: { id: 3, method: 'commands', params: { session: SESSION, verbose: true } } },
      recv(),
      { send: { id: 4, method: 'sessions', params: { limit: 'ten' } } },
      recv(),
      { send: { id: 5, method: 'hello', params: { schema: 'agentic/2' } } },
      recv(),
      { sendText: '{"id": 6, "method": "hello", "trace": true}\n' },
      recv(),
      { send: { id: 7, method: 'commands', params: { session: 'no-such-session' } } },
      recv(),
      { send: { id: 8, method: 'explain', params: { session: SESSION, command: '99' } } },
      recv(),
      { send: { id: 9, method: 'infra.status', params: { stack: 'nowhere' } } },
      recv(),
      { send: { id: 10, method: 'commands', params: { session: '../etc/passwd' } } },
      recv(),
      // The same id under another harness is another session, and this server has none.
      {
        send: { id: 'uri-1', method: 'commands', params: { session: `agent://codex/${SESSION}` } },
      },
      recv(),
      // A uri is a whole name, never a prefix.
      {
        send: { id: 'uri-2', method: 'commands', params: { session: 'agent://claude/sess-cli' } },
      },
      recv(),
      // = is the whole id or nothing: what would do as a prefix does not do here.
      {
        send: {
          id: 'exact-1',
          method: 'explain',
          params: { session: SESSION, command: '=toolu_cmd' },
        },
      },
      recv(),
      // An index counts the session's own commands: its subagent's are not the fifth.
      { send: { id: 'index-1', method: 'explain', params: { session: SESSION, command: '5' } } },
      recv(),
      { send: { id: 11, method: 'hello' } },
      recv({ ignore: HELLO_IGNORE }),
      { close: true },
      { exit: 0 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'read-only',
    about:
      'A server started without --allow. A mutating op is not_permitted before the authority sees it; a read-only op reaches the authority, and its refusal is a result, not an error.',
    steps: [
      { send: { id: 1, method: 'hello' } },
      recv({ ignore: HELLO_IGNORE }),
      { send: execute(2, stackRef({ op: 'infra_apply', planHash: PLACEHOLDER_HASH })) },
      recv(),
      { send: execute(3, stackRef({ op: 'infra_plan' })) },
      recv(),
      {
        send: execute(4, {
          ...stackRef({ op: 'infra_plan' }),
          target: { kind: 'stack', stack: 'demo', region: 'us-east1' },
        }),
      },
      recv(),
      { send: execute(5, { ...stackRef({ op: 'infra_plan' }), op: { op: 'infra_teleport' } }) },
      recv(),
      // A seal is the server's to write. One it could not have made is refused unread.
      { send: execute(6, { ...stackRef({ op: 'infra_plan' }), seal: 'made-up-by-a-client' }) },
      recv(),
      { close: true },
      { exit: 0 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'fault-not-json',
    about:
      'A line that is not JSON ends the connection. The requests that arrived whole before it still run, in order; the one after it never does. The id null line is last, and the exit code is 65.',
    steps: [
      { send: { id: 1, method: 'hello' } },
      { send: { id: 2, method: 'sessions' } },
      { sendText: 'GET / HTTP/1.1\n' },
      { send: { id: 3, method: 'sessions' } },
      recv({ ignore: HELLO_IGNORE }),
      recv({ ignore: ['/result/sessions/0/sizeBytes'] }),
      recv(),
      { exit: 65 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'fault-not-utf8',
    about: 'Bytes that are not UTF-8 are not a request, whatever they look like.',
    steps: [
      { sendHex: '7b 22 69 64 22 3a 31 2c 22 6d 22 3a 22 ff fe 22 7d 0a' },
      recv(),
      { exit: 65 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'fault-json-rpc',
    about:
      'This is not JSON-RPC, and a server that answered as if it were would let a client library hide refusals in a catch block. The line is refused.',
    steps: [{ sendText: '{"jsonrpc": "2.0", "id": 1, "method": "hello"}\n' }, recv(), { exit: 65 }],
  },
  {
    ...READ_ONLY,
    name: 'fault-bad-id',
    about: 'An id the server cannot echo leaves it nothing to answer under.',
    steps: [{ sendText: '{"id": 1.5, "method": "hello"}\n' }, recv(), { exit: 65 }],
  },
  {
    ...READ_ONLY,
    name: 'fault-repeated-name',
    about:
      'One member name twice in one object means one thing to one parser and another to the next, so the line is not a request, at any depth and however the name is spelled.',
    steps: [
      {
        sendText:
          '{"id": 1, "method": "hello", "params": {"schema": "agentic/1", "\\u0073chema": "agentic/9"}}\n',
      },
      recv(),
      { exit: 65 },
    ],
  },
  {
    ...READ_ONLY,
    name: 'fault-lone-surrogate-id',
    about:
      'A string id with a surrogate standing alone could only be echoed as another string, since every line a server writes is well-formed Unicode. It is not a usable id.',
    steps: [{ sendText: '{"id": "\\ud800", "method": "hello"}\n' }, recv(), { exit: 65 }],
  },
  {
    ...READ_ONLY,
    name: 'fault-truncated',
    about:
      'Input that ends in the middle of a line was cut off. The half line is never run as a request.',
    steps: [
      { send: { id: 1, method: 'hello' } },
      { sendText: '{"id": 2, "method": "sessions"}' },
      { close: true },
      recv({ ignore: HELLO_IGNORE }),
      recv(),
      { exit: 65 },
    ],
  },
  {
    name: 'infra-lifecycle',
    about:
      'Plan, apply and revert on real Terraform, by a client that writes no ref: it sends back the ones the server issues in actions, adding only the confirm token. An apply is refused until the token comes back; a ref issued before a change is stale after it; every mutation leaves a receipt.',
    requires: ['terraform'],
    setup: [
      [
        'infra',
        'init',
        '--stack',
        'demo',
        '--provider',
        'terraform',
        '--spec',
        `${ROOT_MARK}/spec`,
      ],
    ],
    args: ['--allow', 'infra_apply,infra_revert', '--root', `${ROOT_MARK}/claude`],
    env: { AGENTIC_STATE_DIR: `${ROOT_MARK}/state` },
    steps: [
      { send: { id: 1, method: 'hello' } },
      recv({ ignore: HELLO_IGNORE }),

      // The status offers what can be done about the stack. Nothing is applied yet, so that
      // is a plan and a drift check.
      { send: { id: 2, method: 'infra.status', params: { stack: 'demo' } } },
      recv({ ignore: [CREATED_AT], capture: { planRef: action(0) } }),

      // The plan comes back with the ref that applies exactly it.
      { send: execute(3, ISSUED), use: { '/params/ref': 'planRef' } },
      recv({
        ignore: [...PLAN_IGNORE, ...applyIgnore(1)],
        capture: {
          planHash: '/result/data/planHash',
          applyRef: action(1),
          applyOp: `${action(1)}/op`,
        },
      }),

      // A ref that was issued and comes back as something else is not a request. Here the
      // plan's ref carries the apply's op: the seal no longer holds, and nothing runs.
      {
        send: execute('swapped', ISSUED),
        use: { '/params/ref': 'planRef', '/params/ref/op': 'applyOp' },
      },
      recv(),

      // Without the token: refused, with the plan to review and the token to send back.
      { send: execute(4, ISSUED), use: { '/params/ref': 'applyRef' } },
      recv({
        ignore: [...REFUSAL_IGNORE, ...applyIgnore(1)],
        capture: { token: '/result/confirmToken' },
      }),

      // A ref a client writes itself still works, and an apply that names no state is
      // refused: saying nothing is not saying "latest".
      {
        send: execute('no-state', {
          target: { kind: 'stack', stack: 'demo' },
          op: { op: 'infra_apply', planHash: PLACEHOLDER_HASH },
        }),
        use: { '/params/ref/op/planHash': 'planHash' },
      },
      recv(),

      // Asked again, since any token presented or minted replaces the one before it.
      { send: execute('ask-again', ISSUED), use: { '/params/ref': 'applyRef' } },
      recv({
        ignore: [...REFUSAL_IGNORE, ...applyIgnore(1)],
        capture: { token: '/result/confirmToken' },
      }),

      // The issued ref with the token added, and nothing else touched.
      { send: execute(5, ISSUED), use: confirming('applyRef') },
      recv({
        ignore: [...PLAN_IGNORE, '/result/receipt/planHash'],
        capture: { planRef: action(0), driftRef: action(1) },
      }),

      // The same ref again: the stack has moved on, so the version it names is stale.
      { send: execute(6, ISSUED), use: confirming('applyRef') },
      recv(),

      { send: execute(7, ISSUED), use: { '/params/ref': 'driftRef' } },
      recv({ ignore: ['/result/data/plan/id', '/result/data/plan/planHash'] }),

      // The spec changes on disk, as an engineer's edit would change it.
      {
        write: 'spec/main.tf',
        text: 'resource "terraform_data" "note" {\n  input = "two"\n}\n',
      },

      { send: execute(8, ISSUED), use: { '/params/ref': 'planRef' } },
      recv({
        ignore: [...PLAN_IGNORE, ...applyIgnore(1)],
        capture: { applyRef: action(1) },
      }),

      { send: execute(9, ISSUED), use: { '/params/ref': 'applyRef' } },
      recv({
        ignore: [...REFUSAL_IGNORE, ...applyIgnore(1)],
        capture: { token: '/result/confirmToken' },
      }),

      // With a revision to go back to, the applied result offers the revert.
      { send: execute(10, ISSUED), use: confirming('applyRef') },
      recv({
        ignore: [...PLAN_IGNORE, '/result/receipt/planHash'],
        capture: { revertRef: action(1) },
      }),

      // What a revert to revision 1 would do can be read first, without asking for it.
      { send: execute('preview', stackRef({ op: 'infra_plan', targetRevision: 1 })) },
      recv({ ignore: PLAN_IGNORE }),

      // Revert converges the stack on the spec of revision 1. It is gated like an apply: the
      // refusal shows the plan, names it, and carries the token that is bound to it.
      { send: execute(11, ISSUED), use: { '/params/ref': 'revertRef' } },
      recv({ ignore: REFUSAL_IGNORE, capture: { token: '/result/confirmToken' } }),

      // The same ref again with the token: that is the whole of confirming, for any op.
      { send: execute(12, ISSUED), use: confirming('revertRef') },
      recv({ ignore: [...PLAN_IGNORE, '/result/receipt/planHash'] }),

      { send: { id: 13, method: 'infra.status', params: { stack: 'demo' } } },
      recv({ ignore: [CREATED_AT, ...[0, 1, 2].flatMap(revisionIgnore)] }),

      { close: true },
      { exit: 0 },
    ],
  },
  {
    name: 'infra-failed-apply',
    about:
      'An apply that Terraform fails, by a client that writes its own refs. It is a result, not an error: ok is true, the outcome is failed, and the receipt names the ledger sequence that holds what happened. A failed result offers no actions; the status does, and the stack says it is left failed.',
    requires: ['terraform'],
    setup: [
      [
        'infra',
        'init',
        '--stack',
        'broken',
        '--provider',
        'terraform',
        '--spec',
        `${ROOT_MARK}/spec-broken`,
      ],
    ],
    args: ['--allow', 'infra_apply', '--root', `${ROOT_MARK}/claude`],
    env: { AGENTIC_STATE_DIR: `${ROOT_MARK}/state` },
    steps: [
      { send: execute(1, stackRef({ op: 'infra_plan' }, 0, 'broken')) },
      recv({
        ignore: [...PLAN_IGNORE, ...applyIgnore(1)],
        capture: { planHash: '/result/data/planHash' },
      }),

      {
        send: execute(2, stackRef({ op: 'infra_apply', planHash: PLACEHOLDER_HASH }, 0, 'broken')),
        use: { '/params/ref/op/planHash': 'planHash' },
      },
      recv({
        ignore: [...REFUSAL_IGNORE, ...applyIgnore(1)],
        capture: { token: '/result/confirmToken' },
      }),

      {
        send: execute(3, {
          ...stackRef({ op: 'infra_apply', planHash: PLACEHOLDER_HASH }, 0, 'broken'),
          confirmToken: 'placeholder',
        }),
        use: APPLY_USE,
      },
      // The detail is Terraform's own account of the failure, for a person.
      recv({ ignore: ['/result/receipt/planHash', '/result/detail'] }),

      { send: { id: 4, method: 'infra.status', params: { stack: 'broken' } } },
      recv({ ignore: [CREATED_AT, ...revisionIgnore(0), '/result/status/revisions/0/detail'] }),

      { close: true },
      { exit: 0 },
    ],
  },
];

// ---------------------------------------------------------------------------------------

function render({ header, steps }) {
  return `${[header, ...steps].map((line) => JSON.stringify(line)).join('\n')}\n`;
}

async function record(only) {
  for (const { steps, ...header } of SCENARIOS) {
    if (only.length > 0 && !only.includes(header.name)) {
      continue;
    }

    const transcript = { header: { transcript: 'agentic/1', ...header }, steps };
    const result = await runTranscript(transcript, { record: true });

    if (result.skipped) {
      console.error(`skipped ${header.name}: ${result.skipped}`);

      continue;
    }

    writeFileSync(
      join(TRANSCRIPT_DIR, `${header.name}.ndjson`),
      render({ header: transcript.header, steps: result.steps })
    );

    console.error(`recorded ${header.name}: ${result.steps.length} steps`);
  }
}

async function check() {
  let failed = 0;

  for (const path of listTranscripts()) {
    const transcript = loadTranscript(path);

    try {
      const result = await runTranscript(transcript);

      console.error(`${result.skipped ? `skipped (${result.skipped})` : 'ok'} ${path}`);
    } catch (err) {
      failed += 1;
      console.error(`FAILED ${path}\n${err.message}`);
    }
  }

  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [verb, ...rest] = process.argv.slice(2);

  if (verb === 'record') {
    await record(rest);
  } else if (verb === 'check') {
    process.exitCode = await check();
  } else {
    console.error('usage: node scripts/transcripts.mjs record [name...] | check');
    process.exitCode = 2;
  }
}
