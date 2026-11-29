import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_DIGEST,
  CONTRACT_ID,
  CONTRACT_METHODS,
  CONTRACT_OPS,
  CONTRACT_REVISION,
  CONTRACT_SCHEMA,
  CONTRACT_SCHEMA_TEXT,
  checkContract,
  discriminatorConst,
  lintContract,
} from '../dist/contract/index.js';
import {
  MUTATING_OPS,
  OP_TABLE,
  READ_ONLY_OPS,
  SCHEMA_VERSION,
  WIRE_METHODS,
  describeCommand,
  encodeWireJson,
  makeSessionUri,
  makeSlotUri,
  projectOutput,
  resolveCommandActions,
  resolveInfraActions,
  resolveSessionActions,
  safetyOf,
} from '../dist/index.js';
import { assertConforms, requestIssues } from './helpers/contract.mjs';

/**
 * The contract file against the build that carries it. The file is the published promise;
 * each test here is one way the code and the file could come to disagree without anyone
 * noticing.
 */

const SCHEMA_FILE = fileURLToPath(
  new URL('../../../contract/agentic-1.schema.json', import.meta.url)
);
const GEN_SCRIPT = fileURLToPath(new URL('../../../scripts/gen-contract.mjs', import.meta.url));

/** A deep copy of the schema for a test to break. */
function broken(edit) {
  const copy = structuredClone(CONTRACT_SCHEMA);

  edit(copy.$defs, copy);

  return lintContract(copy).map((issue) => `${issue.path} ${issue.message}`);
}

const SESSION = {
  uri: makeSessionUri('claude', 'sess-1'),
  harness: 'claude',
  nativeId: 'sess-1',
  title: { text: 'Test session', source: 'custom' },
  cwd: '/Users/dev/repo',
  lineage: { kind: 'root' },
  startedAtMs: 1700000000000,
  lastActivityAtMs: 1700000001000,
  usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  turnCount: 1,
  activeTurnCount: 1,
};

const PLAN = {
  kind: 'infra_plan',
  id: 'plan-1',
  fidelity: 'exact',
  provider: 'opentofu',
  stack: 'gcp-lab',
  specPath: 'infra/gcp-lab',
  planHash: `hmac-sha256:${'ab'.repeat(32)}`,
  stateVersion: 7,
  summary: { add: 1, change: 0, destroy: 0 },
  changes: [{ address: 'google_billing_budget.lab', action: 'create' }],
  reversible: true,
  irreversible: [],
};

function commandActions() {
  const session = SESSION.uri;

  const fact = {
    kind: 'command',
    ref: { session, turnId: 'turn-1', itemId: 'toolu_1' },
    liveness: 'active',
    atMs: 1700000000000,
    durationMs: 42,
    raw: {},
    command: 'cd /tmp/x && ls -la',
    cwd: '/Users/dev/repo',
    state: {
      phase: 'settled',
      outcome: 'ok',
      exitCode: null,
      exitEvidence: 'none',
      background: false,
    },
    output: {
      streams: 'merged',
      source: 'transcript',
      sourceComplete: true,
      mergedUnits: 12,
      handle: { sessionUri: session, itemId: 'toolu_1', part: 'merged' },
    },
  };

  const view = describeCommand(fact);
  const output = projectOutput(view.output, { merged: 'total 0\n' });

  return resolveCommandActions(SESSION, view, output, { surface: new Set(['clipboard']) });
}

function sessionActions() {
  return resolveSessionActions(SESSION, {
    binding: {
      slot: makeSlotUri('macbook', 't222'),
      session: SESSION.uri,
      epoch: 3,
      fromMs: 1700000000000,
      evidence: 'hook',
    },
    lastAnswer: 'Done.',
    surfaceLink: 'https://example.test/s/1',
    stateVersion: 4,
    surface: new Set(['clipboard']),
    runtime: new Set(['send', 'interrupt', 'resume', 'fork']),
  });
}

function infraActions() {
  return resolveInfraActions(PLAN, {
    revertTo: 6,
    runtime: new Set(['infra_plan', 'infra_apply', 'infra_revert', 'infra_drift']),
  });
}

test('the schema file is inside its own keyword profile', () => {
  assert.deepEqual(lintContract(CONTRACT_SCHEMA), []);
});

test('the linter turns away each construct the profile rules out', () => {
  const cases = [
    [
      'a keyword outside the profile',
      (defs) => {
        defs.WireLimits.allOf = [];
      },
      /allOf is not a keyword of the profile/,
    ],
    [
      'a property that is both optional and nullable',
      (defs) => {
        defs.Hello.required = defs.Hello.required.filter((name) => name !== 'pidStart');
      },
      /pidStart is both optional and nullable/,
    ],
    [
      'a union of objects with no discriminator',
      (defs) => {
        delete defs.Response['x-agentic-discriminator'];
      },
      /Response a union of objects names its discriminator/,
    ],
    [
      'a union member that does not pin the discriminator',
      (defs) => {
        delete defs.ExecuteDone.properties.outcome.const;
      },
      /must pin "outcome"/,
    ],
    [
      'two union members under one discriminator value',
      (defs) => {
        defs.ExecuteRefused.properties.outcome.const = 'done';
      },
      /repeats the "outcome" value "done"/,
    ],
    [
      'a closed enum that does not say why it can never grow',
      (defs) => {
        delete defs.WireError.properties.phase['x-agentic-closed'];
      },
      /needs x-agentic-closed/,
    ],
    [
      'an open enum with no reading for an unknown value',
      (defs) => {
        delete defs.Safety.properties.sideEffect['x-agentic-unknown'];
      },
      /an open enum says what to read an unknown value as/,
    ],
    [
      'an integer with no bounds',
      (defs) => {
        delete defs.ActionRef.properties.stateVersion.maximum;
      },
      /an integer states its minimum and maximum/,
    ],
    [
      'a pattern that is not anchored',
      (defs) => {
        defs.StackId.pattern = '[a-z]+';
      },
      /must be anchored/,
    ],
    [
      'a pattern that means different things to different engines',
      (defs) => {
        defs.StackId.pattern = '^\\d+$';
      },
      /differs between regex engines/,
    ],
    [
      'a $ref to nothing',
      (defs) => {
        defs.ExecuteParams.properties.ref.$ref = '#/$defs/Missing';
      },
      /must name a definition in \$defs/,
    ],
    [
      'a definition nothing published reaches',
      (defs) => {
        defs.Orphan = { type: 'string', description: 'Nothing refers to this.' };
      },
      /Orphan is not reachable/,
    ],
    [
      'a definition with no description',
      (defs) => {
        delete defs.WireLimits.description;
      },
      /WireLimits needs a description/,
    ],
    [
      'a method the Request union does not carry',
      (_defs, schema) => {
        schema['x-agentic'].methods.ping = { params: 'HelloParams', result: 'Hello' };
      },
      /has no member for the method ping/,
    ],
    [
      'a closed union that does not say why',
      (defs) => {
        defs.ExecuteResult['x-agentic-closed'] = true;
      },
      /says why a union with a discriminator can never gain a member/,
    ],
    [
      'a union by type marked closed, which it already is',
      (defs) => {
        defs.WireId['x-agentic-closed'] = 'An id is a string or an integer.';
      },
      /says why a union with a discriminator can never gain a member/,
    ],
    [
      'a property with a name that belongs to grease',
      (defs) => {
        defs.WireLimits.properties['x-grease-0001'] = { type: 'boolean' };
      },
      /no name in the contract starts with x-grease-/,
    ],
    [
      'a value that belongs to grease, in an open enum',
      (defs) => {
        defs.Harness['x-agentic-known'] = [...defs.Harness['x-agentic-known'], 'x-grease-cli'];
      },
      /no value in the contract starts with x-grease-/,
    ],
    [
      'a value that belongs to grease, pinned by a const',
      (defs) => {
        defs.OpInfraDrift.properties.op.const = 'x-grease-drift';
      },
      /no value in the contract starts with x-grease-/,
    ],
    [
      'a stability mark on a property, where it could never be dropped',
      (defs) => {
        defs.ExecuteDone.properties.dataOmitted['x-agentic-stability'] = 'experimental';
      },
      /dataOmitted\/x-agentic-stability sits on a definition and nowhere else/,
    ],
    [
      'a required name that is not a property',
      (defs) => {
        defs.WireLimits.required = [...defs.WireLimits.required, 'maxWidgets'];
      },
      /required must list names that are in properties/,
    ],
  ];

  for (const [what, edit, expected] of cases) {
    const issues = broken(edit);

    assert.ok(
      issues.some((issue) => expected.test(issue)),
      `${what}: ${issues.join(' | ') || 'no issue reported'}`
    );
  }
});

test('the build carries the schema file byte for byte, and says so', () => {
  const file = readFileSync(SCHEMA_FILE);

  assert.equal(Buffer.from(CONTRACT_SCHEMA_TEXT, 'utf8').equals(file), true);
  assert.equal(CONTRACT_DIGEST, `sha256:${createHash('sha256').update(file).digest('hex')}`);
  assert.equal(CONTRACT_ID, 'urn:agentic-sdk:schema:agentic-1');
  assert.equal(CONTRACT_SCHEMA['x-agentic'].schema, SCHEMA_VERSION);
  assert.equal(CONTRACT_SCHEMA.$defs.SchemaVersion.const, SCHEMA_VERSION);
  assert.equal(Number.isSafeInteger(CONTRACT_REVISION) && CONTRACT_REVISION >= 0, true);

  // The file ends with exactly one newline, so `ae schema` composes with line tools.
  assert.equal(CONTRACT_SCHEMA_TEXT.endsWith('}\n'), true);

  // The generated module is checked in: a stale one fails here, not in a consumer.
  const check = spawnSync(process.execPath, [GEN_SCRIPT, '--check'], { encoding: 'utf8' });

  assert.equal(check.status, 0, check.stderr);
});

test('the op table in the schema is the op table in the code', () => {
  // A row says it is experimental exactly when its op definition does (the linter holds the
  // two together), so the code's table is compared with that mark taken from the schema.
  const stabilityOf = (kind) => {
    const member = CONTRACT_SCHEMA.$defs.Op.oneOf.find(
      (candidate) => discriminatorConst(CONTRACT_SCHEMA, candidate, 'op') === kind
    );
    const stability = CONTRACT_SCHEMA.$defs[member.$ref.split('/').pop()]['x-agentic-stability'];

    return stability === undefined ? {} : { stability };
  };

  const fromCode = Object.fromEntries(
    Object.entries(OP_TABLE).map(([kind, spec]) => [
      kind,
      {
        actionId: spec.actionId,
        mutating: !spec.safety.readOnly,
        data: spec.data,
        ...stabilityOf(kind),
      },
    ])
  );

  assert.deepEqual(CONTRACT_OPS, fromCode);

  // The Op union has one member per op, and the lists a server reads are cut from the table.
  const members = CONTRACT_SCHEMA.$defs.Op.oneOf.map((member) =>
    discriminatorConst(CONTRACT_SCHEMA, member, 'op')
  );

  assert.deepEqual(members.sort(), Object.keys(OP_TABLE).sort());
  assert.deepEqual([...READ_ONLY_OPS, ...MUTATING_OPS].sort(), Object.keys(OP_TABLE).sort());

  // What `hello.allow` may name is exactly the mutating ops.
  const allow = CONTRACT_SCHEMA.$defs.Hello.properties.allow.items['x-agentic-known'];

  assert.deepEqual([...allow].sort(), [...MUTATING_OPS].sort());

  // Every action an op belongs to is one the contract knows, and `data` names a real kind.
  const actionIds = CONTRACT_SCHEMA.$defs.ActionId['x-agentic-known'];

  const dataKinds = CONTRACT_SCHEMA.$defs.ExecuteData.oneOf.map((member) =>
    discriminatorConst(CONTRACT_SCHEMA, member, 'kind')
  );

  for (const spec of Object.values(OP_TABLE)) {
    assert.ok(actionIds.includes(spec.actionId), spec.actionId);
    assert.ok(spec.data === null || dataKinds.includes(spec.data), String(spec.data));
  }
});

test('the method table in the schema is the method list in the code', () => {
  assert.deepEqual(Object.keys(CONTRACT_METHODS), [...WIRE_METHODS]);

  const advertised = CONTRACT_SCHEMA.$defs.Hello.properties.methods.items['x-agentic-known'];

  assert.deepEqual(advertised, [...WIRE_METHODS]);
});

test('every action the resolvers produce is a descriptor the contract describes', () => {
  const all = [...commandActions(), ...sessionActions(), ...infraActions()];
  const ids = new Set(all.map((action) => action.id));

  // Enough variety to mean something: every effect kind and all three subject kinds.
  assert.deepEqual([...new Set(all.map((action) => action.effect.kind))].sort(), [
    'copy',
    'invoke',
    'navigate',
    'present_text',
  ]);
  assert.deepEqual([...new Set(all.map((action) => action.subject.kind))].sort(), [
    'item',
    'session',
    'stack',
  ]);
  assert.ok(ids.has('infraApply') && ids.has('send') && ids.has('copyOutput'));

  for (const action of all) {
    assertConforms('ActionDescriptor', action, `the ${action.id} action`);

    // The stated safety is the table's, never something a resolver made up.
    assert.deepEqual(action.safety, safetyOf(action.effect), action.id);
  }
});

test('a ref round-trips verbatim: what a descriptor carries is a request as it stands', () => {
  const invokes = [...sessionActions(), ...infraActions()].filter(
    (action) => action.effect.kind === 'invoke'
  );

  assert.ok(invokes.length >= 8);

  for (const action of invokes) {
    // Through JSON and back, the way it reaches a client in another process.
    const ref = JSON.parse(JSON.stringify(action.effect.ref));

    assert.deepEqual(ref, action.effect.ref);
    assert.deepEqual(requestIssues({ id: 1, method: 'execute', params: { ref } }), [], action.id);

    // The one thing a client adds.
    const confirmed = { ...ref, confirmToken: 'c'.repeat(43) };

    assert.deepEqual(
      requestIssues({ id: 1, method: 'execute', params: { ref: confirmed } }),
      [],
      action.id
    );
  }
});

test('a request is closed all the way down; a response is open', () => {
  const ref = JSON.parse(JSON.stringify(infraActions()[1].effect.ref));

  const request = (edit) => {
    const copy = structuredClone(ref);

    edit(copy);

    return requestIssues({ id: 1, method: 'execute', params: { ref: copy } }).map(
      (issue) => issue.path
    );
  };

  assert.deepEqual(
    request(() => undefined),
    []
  );

  // One unknown property at each depth of a request.
  assert.deepEqual(
    request((copy) => (copy.force = true)),
    ['/params/ref/force']
  );
  assert.deepEqual(
    request((copy) => (copy.op.force = true)),
    ['/params/ref/op/force']
  );
  assert.deepEqual(
    request((copy) => (copy.target.path = '/etc')),
    ['/params/ref/target/path']
  );
  assert.deepEqual(
    request((copy) => (copy.subject.extra = 1)),
    ['/params/ref/subject/extra']
  );

  // An op, a target kind or an action this build does not know is not guessed at.
  assert.deepEqual(
    request((copy) => (copy.op = { op: 'infra_destroy' })),
    ['/params/ref/op/op']
  );
  assert.deepEqual(
    request((copy) => (copy.target.kind = 'host')),
    ['/params/ref/target/kind']
  );
  assert.deepEqual(
    request((copy) => (copy.actionId = 'infraNuke')),
    ['/params/ref/actionId']
  );

  // A stack is a name. Nothing that could be read as a path gets through.
  for (const stack of ['../etc', '/abs', 'a/b', 'A', '', '.', 'a'.repeat(64)]) {
    assert.notDeepEqual(
      request((copy) => (copy.target.stack = stack)),
      [],
      JSON.stringify(stack)
    );
  }

  assert.deepEqual(requestIssues({ id: 1, method: 'hello', params: {}, trace: 'x' }).length, 1);
  assert.deepEqual(requestIssues({ id: 1, method: 'nope' }).length, 1);

  // The same growth in a response is something a client reads past.
  const result = {
    outcome: 'refused',
    reason: 'quota_exceeded',
    retryAfterMs: 1000,
    data: { kind: 'infra_estimate', cost: 3 },
  };

  assert.deepEqual(checkContract('ExecuteResult', result), []);
  assert.equal(checkContract('ExecuteResult', result, { strict: true }).length, 3);

  // The outcome is the classification, like error.phase, and the union says it is closed:
  // an outcome this schema lacks is not a result for any reader, tolerant or not.
  assert.equal(checkContract('ExecuteResult', { outcome: 'deferred' }).length, 1);

  // An open union is different: a member it lacks passes a client, which cannot act on it.
  assert.deepEqual(checkContract('CommandPhase', { phase: 'queued' }), []);
  assert.equal(checkContract('CommandPhase', { phase: 'queued' }, { strict: true }).length, 1);

  // What stays an error in either mode: the classification a client branches on.
  assert.equal(checkContract('ExecuteResult', { reason: 'cancelled' }).length, 1);
  assert.equal(checkContract('ExecuteResult', { outcome: 'failed', reason: 'x' }).length, 2);

  const error = { code: 'quota', phase: 'deferred', message: 'later' };

  assert.equal(checkContract('WireError', error).length, 1);
  assert.equal(checkContract('WireError', { ...error, phase: 'rejected' }).length, 0);
});

test('the validator counts what other languages count', () => {
  // Length is in code points: 128 astral characters are 256 UTF-16 units and still an id.
  assert.deepEqual(checkContract('WireId', '🙂'.repeat(128)), []);
  assert.equal(checkContract('WireId', '🙂'.repeat(129)).length, 1);
  assert.equal(checkContract('WireId', '').length, 1);

  // An integer is a safe integer. 1.5, 2^53 and a numeric string are not ids.
  assert.deepEqual(checkContract('WireId', 7), []);
  assert.deepEqual(checkContract('WireId', -7), []);
  assert.equal(checkContract('WireId', 1.5).length, 1);
  assert.equal(checkContract('WireId', 2 ** 53).length, 1);
  assert.equal(checkContract('WireId', null).length, 1);
  assert.equal(checkContract('WireId', true).length, 1);
  assert.deepEqual(checkContract('WireIdOrNull', null), []);

  // Issues carry a JSON Pointer, escaped, and stop at the limit asked for.
  const issues = checkContract('SessionsParams', { 'a/b': 1, 'c~d': 2, e: 3 }, { strict: true });

  assert.deepEqual(
    issues.map((issue) => issue.path),
    ['/a~1b', '/c~0d', '/e']
  );

  assert.equal(
    checkContract('SessionsParams', { a: 1, b: 2, c: 3 }, { strict: true, maxIssues: 2 }).length,
    2
  );
});

test('wire JSON is well-formed Unicode: a lone surrogate becomes U+FFFD, a pair is kept', () => {
  const lone = '\ud83d';
  const pair = '🚀';

  const value = {
    cut: `rocket ${lone}`,
    low: `\ude80 first`,
    whole: `rocket ${pair}`,
    [`key ${lone}`]: [lone, pair, `${lone}${lone}${pair}`],

    // Text that only looks like an escape is text, and stays as it is.
    spelled: '\\ud83d and \\\\ud83d',
  };

  const text = encodeWireJson(value);
  const read = JSON.parse(text);

  assert.equal(/\\ud[89a-f]/i.test(text.replaceAll('\\\\', '')), false);

  assert.deepEqual(read, {
    cut: 'rocket �',
    low: '� first',
    whole: `rocket ${pair}`,
    'key �': ['�', pair, `��${pair}`],
    spelled: '\\ud83d and \\\\ud83d',
  });

  // One unit for one unit: a count made before encoding is a count of the text as sent.
  assert.equal(read.cut.length, value.cut.length);

  // A value with nothing to mend is exactly what JSON.stringify writes, indented or not.
  const plain = { a: [1, 'two', null], b: { c: pair } };

  assert.equal(encodeWireJson(plain), JSON.stringify(plain));
  assert.equal(encodeWireJson(plain, 2), JSON.stringify(plain, null, 2));
});
