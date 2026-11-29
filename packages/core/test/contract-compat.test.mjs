import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_REVISION,
  CONTRACT_SCHEMA,
  CONTRACT_SCHEMA_TEXT,
  compatIssues,
  lintContract,
} from '../dist/contract/index.js';

/**
 * The compatibility gate. `contract/frozen/` holds every revision that was frozen, byte for
 * byte. The schema file in use must be one of them or an addition to all of them, and
 * `compatIssues` is what decides. The second half of this file is the proof that it can
 * tell: each kind of breaking edit is made to a copy and must be caught, and each kind of
 * addition must pass.
 */

const FROZEN_DIR = fileURLToPath(new URL('../../../contract/frozen/', import.meta.url));

const frozen = readdirSync(FROZEN_DIR)
  .filter((name) => name.endsWith('.schema.json'))
  .map((name) => {
    const text = readFileSync(join(FROZEN_DIR, name), 'utf8');
    const schema = JSON.parse(text);

    return { name, text, schema, revision: schema['x-agentic'].revision };
  })
  .sort((left, right) => left.revision - right.revision);

const latest = frozen.at(-1);

test('the frozen revisions are numbered from 1 with none missing, and named for it', () => {
  assert.ok(frozen.length >= 1);

  for (const [index, file] of frozen.entries()) {
    assert.equal(file.revision, index + 1);
    assert.equal(file.name, `agentic-1.r${file.revision}.schema.json`);
    assert.deepEqual(lintContract(file.schema), [], file.name);
  }
});

test('the schema in use is the latest frozen revision, or the next one being written', () => {
  if (CONTRACT_REVISION === latest.revision) {
    // Same number, same bytes: one revision has one digest.
    assert.equal(
      CONTRACT_SCHEMA_TEXT,
      latest.text,
      `the schema differs from frozen revision ${latest.revision}: bump x-agentic.revision`
    );
  } else {
    assert.equal(CONTRACT_REVISION, latest.revision + 1);
  }
});

test('the schema in use only adds to every frozen revision', () => {
  for (const file of frozen) {
    assert.deepEqual(compatIssues(file.schema, CONTRACT_SCHEMA), [], file.name);
  }
});

test('each frozen revision only adds to the ones before it', () => {
  for (const [index, file] of frozen.entries()) {
    for (const earlier of frozen.slice(0, index)) {
      assert.deepEqual(compatIssues(earlier.schema, file.schema), [], file.name);
    }
  }
});

// ---------------------------------------------------------------------------------------
// The gate can tell an addition from a break.

/**
 * The issues of the latest frozen revision against a copy of it that `edit` changed. The copy
 * is the next revision, as any changed file must be.
 */
function after(edit) {
  const copy = structuredClone(latest.schema);

  copy['x-agentic'].revision += 1;
  edit(copy.$defs, copy);

  return compatIssues(latest.schema, copy).map((issue) => `${issue.path} ${issue.message}`);
}

test('an addition passes the gate', () => {
  const additions = [
    [
      'a new definition',
      (defs) => {
        defs.Quota = { type: 'object', description: 'New.', properties: {}, required: [] };
      },
    ],
    [
      'a new optional property on a response',
      (defs) => {
        defs.Hello.properties.features = { type: 'array', items: { type: 'string' } };
      },
    ],
    [
      'a new optional param on a request',
      (defs) => {
        defs.SessionsParams.properties.since = { type: 'integer', minimum: 0, maximum: 1 };
      },
    ],
    [
      'a new value of an open enum',
      (defs) => {
        defs.WireErrorCode['x-agentic-known'].push('rate_limited');
      },
    ],
    [
      'a new member of an open union',
      (defs) => {
        defs.ExecuteData.oneOf.push({ $ref: '#/$defs/InfraPlanSummary' });
      },
    ],
    [
      'a new method, with its document and its op',
      (_defs, schema) => {
        schema['x-agentic'].methods.subscribe = { params: 'HelloParams', result: 'Hello' };
        schema['x-agentic'].documents.subscribe = 'Hello';
        schema['x-agentic'].ops.infra_import = { actionId: 'x', mutating: true, data: null };
      },
    ],
    [
      'a new rule',
      (_defs, schema) => {
        schema['x-agentic'].rules.push('A new promise.');
      },
    ],
    [
      'a later revision number',
      (_defs, schema) => {
        schema['x-agentic'].revision += 1;
      },
    ],
    [
      'any change at all to a shape that was never promised',
      (defs) => {
        defs.OpSend.properties.text = { type: 'integer' };
        defs.OpSend.required = ['op'];
        delete defs.Diagnostics.additionalProperties;
      },
    ],
    [
      'a shape that was experimental and is now promised',
      (defs) => {
        delete defs.OpSend['x-agentic-stability'];
      },
    ],
    [
      'a row of the ops table whose op was never promised',
      (_defs, schema) => {
        schema['x-agentic'].ops.diff.data = 'diff';
      },
    ],
    [
      'keys in another order, in a node, a table row and an inline union member',
      (defs, schema) => {
        const reversed = (node) => Object.fromEntries(Object.entries(node).reverse());

        defs.Hello = reversed(defs.Hello);
        defs.WireId.oneOf = defs.WireId.oneOf.map(reversed);
        schema['x-agentic'].methods.hello = reversed(schema['x-agentic'].methods.hello);
        schema['x-agentic'].ops.infra_apply = reversed(schema['x-agentic'].ops.infra_apply);
      },
    ],
  ];

  for (const [what, edit] of additions) {
    assert.deepEqual(after(edit), [], what);
  }
});

test('a break does not pass the gate, whichever kind it is', () => {
  const breaks = [
    [
      'a definition removed',
      (defs) => {
        delete defs.WireLimits;
      },
      /\/\$defs\/WireLimits was removed/,
    ],
    [
      'an experimental definition removed: unpromised is not absent',
      (defs) => {
        delete defs.OpSend;
      },
      /\/\$defs\/OpSend was removed/,
    ],
    [
      'a property removed',
      (defs) => {
        delete defs.Hello.properties.pid;
        defs.Hello.required = defs.Hello.required.filter((name) => name !== 'pid');
      },
      /Hello\/properties\/pid was removed/,
    ],
    [
      'a property renamed',
      (defs) => {
        defs.WireError.properties.msg = defs.WireError.properties.message;
        delete defs.WireError.properties.message;
        defs.WireError.required = ['code', 'phase', 'msg'];
      },
      /WireError\/properties\/message was removed/,
    ],
    [
      'a new property that is required',
      (defs) => {
        defs.Hello.properties.features = { type: 'array', items: { type: 'string' } };
        defs.Hello.required.push('features');
      },
      /Hello\/properties\/features is new, so it must be optional/,
    ],
    [
      'a new param that is required: every client written before it is turned away',
      (defs) => {
        defs.CommandsParams.properties.tenant = { type: 'string' };
        defs.CommandsParams.required.push('tenant');
      },
      /CommandsParams\/properties\/tenant is new, so it must be optional/,
    ],
    [
      'an optional property made required',
      (defs) => {
        defs.ExecuteDone.required.push('receipt');
      },
      /ExecuteDone\/properties\/receipt was optional/,
    ],
    [
      'a required property made optional',
      (defs) => {
        defs.ExecuteFailed.required = ['outcome', 'reason', 'detail'];
      },
      /ExecuteFailed\/properties\/receipt was required and must stay so/,
    ],
    [
      'a type changed',
      (defs) => {
        defs.WireLimits.properties.maxInFlight.type = 'string';
      },
      /WireLimits\/properties\/maxInFlight\/type is frozen: it was "integer"/,
    ],
    [
      'a property that may now be null',
      (defs) => {
        defs.Hello.properties.version.type = ['string', 'null'];
      },
      /Hello\/properties\/version\/type is frozen/,
    ],
    [
      'a const changed',
      (defs) => {
        defs.SchemaVersion.const = 'agentic/2';
      },
      /SchemaVersion\/const is frozen/,
    ],
    [
      'a closed enum that gained a value',
      (defs) => {
        defs.WireError.properties.phase.enum.push('pending');
      },
      /WireError\/properties\/phase\/enum is frozen/,
    ],
    [
      'a closed union that gained a member',
      (defs) => {
        defs.ExecuteResult.oneOf.push({ $ref: '#/$defs/InfraPlanSummary' });
      },
      /ExecuteResult\/oneOf is closed: it cannot gain a member/,
    ],
    [
      'a closed union that is no longer closed',
      (defs) => {
        delete defs.ExecuteResult['x-agentic-closed'];
      },
      /ExecuteResult\/x-agentic-closed is frozen/,
    ],
    [
      'a union by JSON type that gained a type',
      (defs) => {
        defs.WireId.oneOf.push({ type: 'boolean' });
      },
      /WireId\/oneOf is closed: it cannot gain a member/,
    ],
    [
      'a union that lost a member',
      (defs) => {
        defs.Op.oneOf = defs.Op.oneOf.filter((member) => !member.$ref.endsWith('/OpInfraDrift'));
      },
      /Op\/oneOf lost the member OpInfraDrift/,
    ],
    [
      'a discriminator changed',
      (defs) => {
        defs.Receipt['x-agentic-discriminator'] = 'type';
      },
      /Receipt\/x-agentic-discriminator is frozen/,
    ],
    [
      'an open enum that lost a value',
      (defs) => {
        defs.RefusalCode['x-agentic-known'] = defs.RefusalCode['x-agentic-known'].slice(1);
      },
      /RefusalCode\/x-agentic-known lost the value "no_binding"/,
    ],
    [
      'an unknown value read as something else',
      (defs) => {
        defs.HeadStatus['x-agentic-unknown'] = 'none';
      },
      /HeadStatus\/x-agentic-unknown is frozen: it was "in_doubt"/,
    ],
    [
      'a free string that became an enum',
      (defs) => {
        defs.Hello.properties.server['x-agentic-known'] = ['ae'];
        defs.Hello.properties.server['x-agentic-unknown'] = null;
      },
      /Hello\/properties\/server\/x-agentic-known a string that was free/,
    ],
    [
      'a pattern loosened',
      (defs) => {
        defs.StackId.pattern = '^[a-z0-9][a-z0-9_-]{0,62}$';
      },
      /StackId\/pattern is frozen/,
    ],
    [
      'a bound tightened',
      (defs) => {
        defs.SessionsParams.properties.limit.maximum = 100;
      },
      /SessionsParams\/properties\/limit\/maximum is frozen: it was 1000/,
    ],
    [
      'a bound removed',
      (defs) => {
        delete defs.CommandSelector.maxLength;
      },
      /CommandSelector\/maxLength is frozen: it was 1024/,
    ],
    [
      'a request object opened',
      (defs) => {
        delete defs.HelloParams.additionalProperties;
      },
      /HelloParams\/additionalProperties is frozen/,
    ],
    [
      'a response object closed',
      (defs) => {
        defs.WireLimits.additionalProperties = false;
      },
      /WireLimits\/additionalProperties is frozen/,
    ],
    [
      'the items of an array changed',
      (defs) => {
        defs.Hello.properties.methods.items.type = 'integer';
      },
      /Hello\/properties\/methods\/items\/type is frozen/,
    ],
    [
      'a property pointed at another definition',
      (defs) => {
        defs.Hello.properties.limits.$ref = '#/$defs/WireContract';
      },
      /Hello\/properties\/limits\/\$ref is frozen/,
    ],
    [
      'a promised shape marked experimental',
      (defs) => {
        defs.ExecuteFailed['x-agentic-stability'] = 'experimental';
      },
      /ExecuteFailed\/x-agentic-stability a frozen shape cannot become unpromised/,
    ],
    [
      'a method removed',
      (_defs, schema) => {
        delete schema['x-agentic'].methods.doctor;
      },
      /x-agentic\/methods\/doctor was removed/,
    ],
    [
      'a method that returns something else',
      (_defs, schema) => {
        schema['x-agentic'].methods.doctor.result = 'Hello';
      },
      /x-agentic\/methods\/doctor is frozen/,
    ],
    [
      'an op that stopped being mutating',
      (_defs, schema) => {
        schema['x-agentic'].ops.infra_apply.mutating = false;
      },
      /x-agentic\/ops\/infra_apply is frozen/,
    ],
    [
      'a rule taken back',
      (_defs, schema) => {
        schema['x-agentic'].rules.shift();
      },
      /x-agentic\/rules\/0 was removed or reworded/,
    ],
    [
      'two rules that changed places: a rule is cited by its place',
      (_defs, schema) => {
        const rules = schema['x-agentic'].rules;

        [rules[0], rules[1]] = [rules[1], rules[0]];
      },
      /x-agentic\/rules\/0 was moved/,
    ],
    [
      'a profile line moved to the end',
      (_defs, schema) => {
        const profile = schema['x-agentic'].profile;

        profile.push(profile.shift());
      },
      /x-agentic\/profile\/0 was moved/,
    ],
    [
      'the description of the file itself reworded',
      (_defs, schema) => {
        schema.description = 'Another promise.';
      },
      /^\/description is frozen/,
    ],
    [
      'another dialect of JSON Schema',
      (_defs, schema) => {
        schema.$schema = 'http://json-schema.org/draft-07/schema#';
      },
      /^\/\$schema is frozen/,
    ],
    [
      'a keyword at the root the gate has no rule for',
      (_defs, schema) => {
        schema.$comment = 'Read me first.';
      },
      /^\/\$comment is frozen: it was absent/,
    ],
    [
      'a part of x-agentic the gate has no rule for',
      (_defs, schema) => {
        schema['x-agentic'].overrides = ['Rule 3 no longer holds.'];
      },
      /^\/x-agentic\/overrides is frozen: it was absent/,
    ],
    [
      'a key named __proto__ in a row: it must not vanish from the comparison',
      (_defs, schema) => {
        Object.defineProperty(schema['x-agentic'].methods.hello, '__proto__', {
          value: { x: 1 },
          enumerable: true,
          configurable: true,
          writable: true,
        });
      },
      /x-agentic\/methods\/hello is frozen/,
    ],
    [
      'a keyword named __proto__ on a node',
      (defs) => {
        Object.defineProperty(defs.Hello, '__proto__', {
          value: {},
          enumerable: true,
          configurable: true,
          writable: true,
        });
      },
      /Hello\/__proto__ is frozen: it was absent/,
    ],
    [
      'a revision that went backwards',
      (_defs, schema) => {
        schema['x-agentic'].revision = 0;
      },
      /x-agentic\/revision went back/,
    ],
    [
      'another contract under the same file name',
      (_defs, schema) => {
        schema.$id = 'urn:agentic-sdk:schema:agentic-2';
      },
      /\$id is frozen/,
    ],
    [
      'a change under the old revision number: one revision is one digest',
      (defs, schema) => {
        schema['x-agentic'].revision -= 1;
        defs.Hello.description = 'Said better.';
      },
      /\/x-agentic\/revision the schema differs from revision 1 and still carries its number/,
    ],
    [
      'the old revision number with its keys in another order: the digest moved all the same',
      (defs, schema) => {
        schema['x-agentic'].revision -= 1;
        defs.Hello = Object.fromEntries(Object.entries(defs.Hello).reverse());
      },
      /\/x-agentic\/revision the schema differs from revision 1 and still carries its number/,
    ],
    [
      'a description that says something else: it is where order and counting are promised',
      (defs) => {
        defs.CommandsResult.description = 'A session and its commands, newest first.';
      },
      /CommandsResult\/description is frozen/,
    ],
    [
      'a description reworded on a property',
      (defs) => {
        defs.InfraStackStatus.properties.revisions.description = 'Newest first.';
      },
      /InfraStackStatus\/properties\/revisions\/description is frozen: it was "The most recent sequences, oldest first\./,
    ],
    [
      'a description added where there was none',
      (defs) => {
        defs.SessionTitle.properties.text.description = 'Now it means something.';
      },
      /SessionTitle\/properties\/text\/description is frozen: it was absent/,
    ],
    [
      'an unpromised shape that is no longer the JSON type a reader checks it for',
      (defs) => {
        defs.Diagnostics.type = 'array';
        delete defs.Diagnostics.additionalProperties;
      },
      /Diagnostics\/type is frozen: it was "object"/,
    ],
    [
      'an unpromised shape that became a union',
      (defs) => {
        defs.OpSend.oneOf = [{ type: 'string' }, { type: 'integer' }];
      },
      /OpSend\/oneOf is frozen: a union stays a union/,
    ],
    [
      'a revision that is not a number',
      (_defs, schema) => {
        delete schema['x-agentic'].revision;
      },
      /\/x-agentic\/revision must be an integer/,
    ],
    [
      'a keyword the gate has no rule for, on a node that had none',
      (defs) => {
        defs.Hello.properties.methods.minItems = 1;
      },
      /Hello\/properties\/methods\/minItems is frozen: it was absent/,
    ],
    [
      'a keyword from outside the profile',
      (defs) => {
        defs.Hello.properties.version.format = 'semver';
      },
      /Hello\/properties\/version\/format is frozen: it was absent/,
    ],
    [
      'a required name with no property behind it',
      (defs) => {
        defs.Hello.required.push('tenant');
      },
      /Hello\/required gained "tenant"/,
    ],
    [
      'a property of a promised shape marked experimental after the fact',
      (defs) => {
        defs.Hello.properties.pid['x-agentic-stability'] = 'experimental';
      },
      /Hello\/properties\/pid\/x-agentic-stability is frozen inside a promised shape/,
    ],
    [
      'an experimental member of a promised union that now matches as a sibling',
      (defs) => {
        defs.PhaseAwaitingApproval.properties.phase.const = 'running';
      },
      /PhaseAwaitingApproval\/properties\/phase is frozen: a union matches this member by/,
    ],
    [
      'a description put beside the name of a union member',
      (defs) => {
        defs.InvokeTarget.oneOf[2].description = 'A stack, or anything shaped like one.';
      },
      /InvokeTarget\/oneOf\/2\/description is frozen: it was absent/,
    ],
    [
      'an experimental member of a promised union that is no longer an object',
      (defs) => {
        defs.PhaseAwaitingApproval.type = 'string';
      },
      /PhaseAwaitingApproval\/type is frozen: it was "object"/,
    ],
  ];

  for (const [what, edit, expected] of breaks) {
    const issues = after(edit);

    assert.ok(
      issues.some((issue) => expected.test(issue)),
      `${what}: ${issues.join(' | ') || 'passed the gate'}`
    );
  }
});

test('a new property in what a ref asks for is a break until a review lets it in', () => {
  // A client that drops what it does not know would send the ref without it: another request.
  const additions = [
    ['/$defs/OpInfraApply/properties/force', (defs) => (defs.OpInfraApply.properties.force = {})],
    ['/$defs/ActionRef/properties/scope', (defs) => (defs.ActionRef.properties.scope = {})],
    ['/$defs/TargetStack/properties/region', (defs) => (defs.TargetStack.properties.region = {})],
  ];

  for (const [at, edit] of additions) {
    const copy = structuredClone(latest.schema);

    copy['x-agentic'].revision += 1;
    edit(copy.$defs);

    const issues = compatIssues(latest.schema, copy).map(
      (issue) => `${issue.path} ${issue.message}`
    );

    assert.ok(
      issues.some((issue) => issue.startsWith(`${at} is new in what a ref asks for`)),
      `${at}: ${issues.join(' | ') || 'passed the gate'}`
    );

    // Once a review has said it is for display, it is an addition like any other.
    assert.deepEqual(compatIssues(latest.schema, copy, { refAdditions: new Set([at]) }), [], at);
  }

  // A shape that was never promised is free to change, its properties included.
  const copy = structuredClone(latest.schema);

  copy['x-agentic'].revision += 1;
  copy.$defs.OpSend.properties.urgent = {};

  assert.deepEqual(compatIssues(latest.schema, copy), []);
});
