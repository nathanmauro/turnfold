import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_METHODS,
  CONTRACT_SCHEMA,
  GREASE_PREFIX,
  checkContract,
  contractGrease,
  dropGreaseActions,
  isGreaseAction,
  formatIssues,
  readContract,
  stripGrease,
} from '../../core/dist/contract/index.js';
import { assertConforms, assertResponse } from '../../core/test/helpers/contract.mjs';
import { coverageGaps } from '../../../scripts/contract-coverage.mjs';
import {
  AE_BIN,
  listTranscripts,
  loadTranscript,
  runTranscript,
} from '../../../scripts/transcripts.mjs';

/**
 * The kit in `contract/`: what somebody writing a client in another language is handed.
 * Golden vectors, transcripts recorded from the real binary, a server that greases its
 * responses, and a Python client written from the schema file alone. Each is held here to
 * the TypeScript that ships, and the Python is run.
 */

const CONTRACT_DIR = fileURLToPath(new URL('../../../contract/', import.meta.url));
const KIT = join(CONTRACT_DIR, 'kit/replay.py');

const vectors = (name) => JSON.parse(readFileSync(join(CONTRACT_DIR, 'vectors', name), 'utf8'));
const transcripts = listTranscripts().map((path) => loadTranscript(path));
const recvSteps = transcripts.flatMap(({ steps }) => steps.filter((step) => 'recv' in step));

/** The method each recorded response answers, by replaying the ids its transcript sent. */
function recordedExchanges() {
  const exchanges = [];

  for (const { steps } of transcripts) {
    const methods = new Map();

    for (const step of steps) {
      if ('send' in step) {
        methods.set(JSON.stringify(step.send.id), step.send.method);
      } else if ('recv' in step) {
        exchanges.push({ response: step.recv, method: methods.get(JSON.stringify(step.recv.id)) });
      }
    }
  }

  return exchanges;
}

/**
 * A response as a client reads it: the envelope, then the result as its method's result.
 * `forDisplay` reads the refs inside as well, for a copy to compare; the ones a client sends
 * back are never read.
 */
function readResponse(response, method, opts = {}) {
  const read = readContract('Response', response, opts);

  if (read.ok === true && method !== undefined && Object.hasOwn(CONTRACT_METHODS, method)) {
    read.result = readContract(CONTRACT_METHODS[method].result, response.result, opts);
  }

  return read;
}

/** Every ref a value carries, wherever it is. */
function refsIn(value) {
  if (Array.isArray(value)) {
    return value.flatMap(refsIn);
  }

  if (value === null || typeof value !== 'object') {
    return [];
  }

  const own = value.kind === 'invoke' && value.ref ? [value.ref] : [];

  return [...own, ...Object.values(value).flatMap(refsIn)];
}

/**
 * What a client of a greased server compares: the copy it reads to show, refs included,
 * without their seals. A greased server seals over its grease, so its seals are its own.
 */
function readToCompare(response, method) {
  const read = readResponse(response, method, { forDisplay: true });

  for (const ref of refsIn(read)) {
    delete ref.seal;
  }

  return read;
}

/**
 * Where `read` is not `sent`: each place the reader cut a union member down to its
 * discriminator, as `discriminator=value`. Anything else it changed fails the test.
 */
function cutDown(sent, read, path = '') {
  if (Array.isArray(sent) && Array.isArray(read) && sent.length === read.length) {
    return sent.flatMap((entry, index) => cutDown(entry, read[index], `${path}/${index}`));
  }

  const objects = [sent, read].every(
    (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  );

  if (!objects) {
    assert.deepEqual(read, sent, path);

    return [];
  }

  const [only, ...others] = Object.keys(read);
  const isCut = others.length === 0 && Object.keys(sent).length > 1 && read[only] === sent[only];

  if (isCut) {
    return [`${only}=${read[only]}`];
  }

  assert.deepEqual(Object.keys(read), Object.keys(sent), path);

  return Object.keys(sent).flatMap((key) => cutDown(sent[key], read[key], `${path}/${key}`));
}

function hasGrease(value) {
  return JSON.stringify(value) !== JSON.stringify(stripGrease(value));
}

test('validation vectors: the validator agrees with every golden case, in both modes', () => {
  const { cases } = vectors('validate.json');

  assert.ok(cases.length >= 60);

  for (const item of cases) {
    for (const mode of ['tolerant', 'strict']) {
      const issues = checkContract(item.def, item.value, { strict: mode === 'strict' });
      const what = `${item.name} (${mode}): ${formatIssues(issues) || 'accepted'}`;

      assert.equal(issues.length === 0, item[mode], what);

      if (issues.length > 0 && item.at !== undefined) {
        assert.ok(
          issues.some((issue) => issue.path === item.at),
          `${what}; wanted an issue at "${item.at}"`
        );
      }
    }
  }
});

test('validation vectors: a case can only be stricter in strict mode', () => {
  for (const item of vectors('validate.json').cases) {
    assert.ok(item.tolerant || !item.strict, item.name);
  }
});

test('reading vectors: the reader agrees with every golden case', () => {
  const { cases } = vectors('read.json');

  assert.ok(cases.length >= 15);

  for (const item of cases) {
    // `display` marks a copy read to be shown: the one reading that looks inside a ref.
    const opts = { forDisplay: item.display === true };

    assert.deepEqual(readContract(item.def, item.value, opts), item.reads, item.name);

    // Reading is for values a client accepts, and it settles: reading twice changes nothing.
    assert.deepEqual(checkContract(item.def, item.value), [], item.name);
    assert.deepEqual(readContract(item.def, item.reads, opts), item.reads, item.name);
  }

  assert.ok(cases.some((item) => item.display === true));
});

test('every response a transcript recorded is in the schema, strictly', () => {
  assert.ok(recvSteps.length >= 40);

  for (const { response, method } of recordedExchanges()) {
    assertResponse(response, method);
  }
});

test('every request a transcript sent and the server ran is in the schema, strictly', () => {
  let ran = 0;

  for (const { steps } of transcripts) {
    const rejected = new Set(
      steps
        .filter((step) => step.recv?.error?.phase === 'rejected')
        .map((step) => JSON.stringify(step.recv.id))
    );

    for (const step of steps) {
      if ('send' in step && !rejected.has(JSON.stringify(step.send.id))) {
        assertConforms('Request', step.send, `a request of ${step.send.method}`);
        ran += 1;
      }
    }
  }

  assert.ok(ran >= 30);
});

test('the kit alone shows a conforming value of every definition in the schema', () => {
  const shown = new Set();

  const show = (def, value) => {
    const seen = new Set([def]);
    const issues = checkContract(def, value, { strict: true, onVisit: (name) => seen.add(name) });

    if (issues.length === 0) {
      seen.forEach((name) => shown.add(name));
    }
  };

  for (const item of vectors('validate.json').cases) {
    show(item.def, item.value);
  }

  for (const { steps } of transcripts) {
    for (const step of steps.filter((entry) => 'send' in entry)) {
      show('Request', step.send);
    }
  }

  for (const { response, method } of recordedExchanges()) {
    show('Response', response);

    if (response.ok) {
      show(CONTRACT_METHODS[method].result, response.result);
    }
  }

  // Somebody who runs only the kit has still exercised the whole contract.
  assert.deepEqual(
    Object.keys(CONTRACT_SCHEMA.$defs).filter((name) => !shown.has(name)),
    []
  );
});

test('the coverage gate: a stable shape must be produced, an experimental one shown', () => {
  const names = Object.keys(CONTRACT_SCHEMA.$defs);
  const experimental = names.filter(
    (name) => CONTRACT_SCHEMA.$defs[name]['x-agentic-stability'] === 'experimental'
  );
  const stable = names.filter((name) => !experimental.includes(name));

  assert.ok(experimental.includes('OpSend') && stable.includes('ExecuteFailed'));

  const gaps = (visited, shown) => coverageGaps(CONTRACT_SCHEMA, new Set(visited), new Set(shown));

  assert.deepEqual(gaps(stable, experimental).unproduced, []);
  assert.deepEqual(gaps(stable, experimental).unshown, []);

  // A vector is not evidence about the code, and a test run is not a golden example.
  const withoutOne = stable.filter((name) => name !== 'ExecuteFailed');

  assert.deepEqual(gaps(withoutOne, names).unproduced, ['ExecuteFailed']);
  assert.deepEqual(gaps(names, []).unshown, experimental);

  // The mark says no server implements the shape. One that a server wrote breaks its word.
  const served = (written) =>
    coverageGaps(CONTRACT_SCHEMA, new Set(names), new Set(names), new Set(written)).served;

  assert.deepEqual(served(stable), []);
  assert.deepEqual(served([...stable, 'OpSend']), ['OpSend']);
});

test('reading a response this build fully knows changes nothing: no server writes an unpromised union member', () => {
  const cuts = new Set();

  for (const { response, method } of recordedExchanges()) {
    const read = readResponse(response, method);

    cutDown(response, read).forEach((cut) => cuts.add(cut));

    // Reading settles, and what it leaves is still a response.
    assert.deepEqual(readResponse(read, method), read);
    assert.deepEqual(checkContract('Response', read), []);
  }

  // A reader cuts an unpromised union member down to its kind. Nothing recorded from the
  // binary is one (the coverage gate holds experimental shapes off the wire), so nothing
  // is cut. The vectors show the cut itself.
  assert.deepEqual([...cuts], []);
});

/** Every action in a value, wherever it is. */
function actionsIn(value) {
  if (Array.isArray(value)) {
    return value.flatMap(actionsIn);
  }

  if (value === null || typeof value !== 'object') {
    return [];
  }

  const own = Array.isArray(value.actions) ? value.actions : [];

  return [...own, ...Object.values(value).flatMap(actionsIn)];
}

test('grease adds what the schema lacks, and a reader sees one more action it cannot take', () => {
  const grease = contractGrease(20261128);
  let greased = 0;
  let refs = 0;
  let invented = 0;

  for (const { response, method } of recordedExchanges()) {
    const def = response.ok ? CONTRACT_METHODS[method].result : 'Response';
    const plain = response.ok ? response.result : response;
    const oily = grease(def, plain);

    // Tolerant readers accept it, a closed reader does not, and nothing real was lost.
    assert.deepEqual(checkContract(def, oily), []);
    assert.notDeepEqual(checkContract(def, oily, { strict: true }), []);
    assert.deepEqual(stripGrease(oily), plain);
    assert.deepEqual(
      readContract(def, dropGreaseActions(oily), { forDisplay: true }),
      readContract(def, plain, { forDisplay: true })
    );

    // Every list of actions that had one gains one, and a reader is left with an action
    // that is not available and whose effect it knows only by a kind nobody defines.
    const added = actionsIn(readContract(def, oily)).filter(isGreaseAction);
    const lists = [plain, ...Object.values(plain)].filter((at) => at?.actions?.length > 0);

    assert.equal(added.length, lists.length);

    for (const action of added) {
      assert.equal(action.availability.ok, false);
      assert.deepEqual(Object.keys(action.effect), ['kind']);
    }

    invented += added.length;

    // A ref is the one thing a reader leaves as it came, grease and all: it goes back.
    const kept = refsIn(readContract(def, oily));

    assert.deepEqual(kept, refsIn(oily));
    assert.ok(kept.every(hasGrease));

    greased += 1;
    refs += kept.length;
  }

  assert.ok(greased >= 40);
  assert.ok(refs >= 20, 'the transcripts carry refs the server issued');
  assert.ok(invented >= 10, 'the transcripts carry lists of actions');
});

test('grease leaves maps and free-form objects alone, and is a function of its seed', () => {
  const diagnostics = { lines: 6, unknownByType: { 'queue-operation': 2 } };

  assert.deepEqual(contractGrease(1)('Diagnostics', diagnostics), diagnostics);

  // The envelope says nothing about a result, so grease has no business inside one.
  const line = { schema: 'agentic/1', id: 1, ok: true, result: { anything: { at: 'all' } } };
  const oily = contractGrease(1)('Response', line);

  assert.deepEqual(oily.result, line.result);
  assert.equal(hasGrease(oily), true);

  // An object the schema closes is closed for a tolerant reader too. Nothing is added to it.
  const request = { id: 1, method: 'hello', params: { schema: 'agentic/1' } };

  assert.deepEqual(contractGrease(1)('Request', request), request);

  const limits = { maxLineBytes: 1, maxInFlight: 1, maxResponseBytes: 1 };
  const run = (seed) => JSON.stringify(contractGrease(seed)('WireLimits', limits));

  assert.equal(run(7), run(7));

  // Where the property lands moves about: a client cannot learn to skip the first key.
  const positions = new Set();

  for (let seed = 0; seed < 64; seed++) {
    const keys = Object.keys(JSON.parse(run(seed)));

    positions.add(keys.findIndex((key) => key.startsWith(GREASE_PREFIX)));
  }

  assert.deepEqual([...positions].sort(), [0, 1, 2, 3]);
});

for (const transcript of transcripts) {
  const { name } = transcript.header;

  test(`transcript ${name}: the real binary says today what it said when recorded`, async (t) => {
    const result = await runTranscript(transcript, {
      check: (response, method) => assertResponse(response, method),
    });

    if (result.skipped) {
      t.skip(result.skipped);
    }
  });

  test(`transcript ${name}: under --grease a tolerant client reads the same thing`, async (t) => {
    let lines = 0;

    const result = await runTranscript(transcript, {
      grease: 20261128,
      read: readToCompare,

      check(response, method) {
        lines += 1;

        // Every line is greased, is still a response to a tolerant reader, and is exactly
        // the contract again once the grease is taken off.
        assert.equal(hasGrease(response), true, JSON.stringify(response));
        assert.equal(hasGrease(response.ok ? response.result : response.error), true);
        assert.deepEqual(checkContract('Response', response), []);
        assertResponse(stripGrease(response), method);
      },
    });

    if (result.skipped) {
      t.skip(result.skipped);
    } else {
      assert.equal(lines, transcript.steps.filter((step) => 'recv' in step).length);
    }
  });
}

test('replay notices a server that says something else', async () => {
  const reads = structuredClone(transcripts.find(({ header }) => header.name === 'reads'));
  const sessions = reads.steps.find((step) => step.recv?.result?.sessions);

  sessions.recv.result.sessions[0].title.text = 'Another Title';

  await assert.rejects(runTranscript(reads), /the server said/);
  await assert.rejects(runTranscript(reads, { grease: 1, read: readResponse }), /the server said/);
});

/** One request line to a fresh server; the lines it answered with. */
function ask(args, request) {
  const done = spawnSync(process.execPath, [AE_BIN, 'serve', '--stdio', ...args], {
    input: `${JSON.stringify(request)}\n`,
    encoding: 'utf8',
    env: { ...process.env, AGENTIC_STATE_DIR: join(tmpdir(), 'agentic-kit-no-such-state') },
  });

  return {
    status: done.status,
    stderr: done.stderr,
    lines: done.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line)),
  };
}

test('a greased ref comes back verbatim and is accepted; grease anywhere else is not', () => {
  const ref = {
    actionId: 'infraPlan',
    subject: { kind: 'stack', uri: 'infra://stack/kit-none' },
    target: { kind: 'stack', stack: 'kit-none' },
    op: { op: 'infra_plan' },
    stateVersion: 0,
    argsHash: '',
  };

  const oily = contractGrease(5)('ActionRef', ref);
  const request = { id: 1, method: 'execute', params: { ref: oily } };

  assert.equal(hasGrease(oily.op) && hasGrease(oily.target) && hasGrease(oily.subject), true);

  // The server that greases takes its own grease back: the request reaches the authority.
  const greased = ask(['--grease=5'], request);
  const result = readContract('ExecuteResult', greased.lines[0].result);

  assert.deepEqual(result, {
    outcome: 'refused',
    reason: 'unsupported',
    detail: 'unknown_stack: run "ae infra init --stack kit-none ..." first',
  });

  assert.match(greased.stderr, /grease is on \(--grease=5\)/);

  // A server that does not grease is as strict about a ref as about anything else.
  const plain = ask([], request);

  assert.equal(plain.lines[0].error.code, 'bad_params');
  assert.match(plain.lines[0].error.message, /^\/params\/ref\/.*x-grease-/);

  // And grease is taken off the ref only.
  const beside = ask(['--grease=5'], {
    id: 2,
    method: 'execute',
    params: { ref, 'x-grease-0001': true },
  });

  assert.equal(readContract('Response', beside.lines[0]).error.code, 'bad_params');
});

test('--grease takes a seed attached to it, or none', () => {
  const run = (...args) =>
    spawnSync(process.execPath, [AE_BIN, 'serve', '--stdio', ...args], {
      input: '',
      encoding: 'utf8',
    });

  assert.equal(run('--grease').status, 0);
  assert.match(run('--grease').stderr, /grease is on \(--grease=\d+\)/);
  assert.equal(run('--grease=4294967295').status, 0);

  for (const bad of ['--grease=', '--grease=x', '--grease=-1', '--grease=4294967296']) {
    assert.equal(run(bad).status, 2, bad);
  }

  // A detached seed is somebody's stray argument, not a seed.
  assert.equal(run('--grease', '7').status, 2);
  assert.equal(run().stderr, '');
});

// ---------------------------------------------------------------------------------------
// The second language.

/** Python, or the reason the kit cannot be run. Opting out is explicit, never silent. */
function python(t) {
  if (process.env['AGENTIC_KIT_NO_PYTHON'] === '1') {
    t.skip('AGENTIC_KIT_NO_PYTHON=1');

    return null;
  }

  const found = spawnSync('python3', ['--version'], { encoding: 'utf8' });

  assert.equal(
    found.status,
    0,
    'python3 is needed to run contract/kit/replay.py; set AGENTIC_KIT_NO_PYTHON=1 to skip it'
  );

  return (kit, ...args) =>
    spawnSync('python3', [kit, '--ae', `${process.execPath} ${AE_BIN}`, ...args], {
      encoding: 'utf8',
      timeout: 300_000,
    });
}

/** The kit's last line: how many checks passed, failed and were skipped. */
function kitSummary(done) {
  const match = /kit: (\d+) passed, (\d+) failed, (\d+) skipped\n$/.exec(done.stdout);

  assert.ok(match, `the kit did not finish: ${done.stdout.slice(-2000)}\n${done.stderr}`);

  return { passed: Number(match[1]), failed: Number(match[2]), skipped: Number(match[3]) };
}

const KIT_CASES = vectors('validate.json').cases.length + vectors('read.json').cases.length;

test('the Python kit: vectors and every transcript, against the real binary', (t) => {
  const run = python(t);

  if (!run) {
    return;
  }

  const done = run(KIT);
  const summary = kitSummary(done);

  assert.equal(done.status, 0, done.stdout);
  assert.equal(summary.failed, 0);
  assert.equal(summary.passed + summary.skipped, KIT_CASES + transcripts.length);
});

test('the Python kit: the same transcripts against a greased server', (t) => {
  const run = python(t);

  if (!run) {
    return;
  }

  const done = run(KIT, '--grease', '20261128');

  assert.equal(done.status, 0, done.stdout);
  assert.equal(kitSummary(done).failed, 0);
});

test('the Python kit fails when a vector, a transcript or the schema is not what it holds', (t) => {
  const run = python(t);

  if (!run) {
    return;
  }

  const copy = mkdtempSync(join(tmpdir(), 'agentic-kit-copy-'));

  t.after(() => rmSync(copy, { recursive: true, force: true }));

  const edits = [
    // A transcript that expects a different answer.
    ['transcripts/errors.ndjson', '"code":"unknown_method"', '"code":"not_found"', 1],
    // A vector that calls a rejected value conforming.
    ['vectors/read.json', '"reads": "in_doubt"', '"reads": "applied"', 1],
    // A schema file that is not the one the server was built from: every hello disagrees.
    ['agentic-1.schema.json', '"title"', ' "title"', 5],
  ];

  for (const [file, from, to, failures] of edits) {
    cpSync(CONTRACT_DIR, copy, { recursive: true });

    const text = readFileSync(join(copy, file), 'utf8');

    assert.ok(text.includes(from), `${file} has ${from}`);
    writeFileSync(join(copy, file), text.replace(from, to));

    const done = run(join(copy, 'kit/replay.py'), '--only', 'errors', '--only', 'reads');

    assert.equal(done.status, 1, `${file}: ${done.stdout}`);
    assert.ok(kitSummary(done).failed >= Math.min(failures, 2), `${file}: ${done.stdout}`);
  }
});

test('the Python kit imports nothing but the standard library', () => {
  const source = readFileSync(KIT, 'utf8');
  const imported = [...source.matchAll(/^(?:import|from) ([a-z_.]+)/gm)].map((match) => match[1]);

  const stdlib = [
    'argparse',
    'hashlib',
    'json',
    'os',
    're',
    'shlex',
    'shutil',
    'subprocess',
    'sys',
    'tempfile',
    'threading',
  ];

  assert.deepEqual(imported, stdlib);
});
