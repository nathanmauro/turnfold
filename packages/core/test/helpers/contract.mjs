import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTRACT_DOCUMENTS,
  CONTRACT_METHODS,
  checkContract,
  formatIssues,
} from '../../dist/contract/index.js';

/**
 * Holds real output to the published schema, strictly: every object closed, every open enum
 * limited to its known values. A shape the server grows without the schema fails here.
 */

/** Names of the definitions that validated something, for the coverage gate. */
export const visited = new Set();

// Test files run in separate processes, so each leaves what it visited where the gate
// (`scripts/contract-coverage.mjs`) can add them up. Only values real code produced come
// through here: a hand-written value proves nothing about the code.
const coverageDir = process.env['AGENTIC_CONTRACT_COVERAGE'];

if (coverageDir) {
  process.on('exit', () => {
    mkdirSync(coverageDir, { recursive: true });
    writeFileSync(join(coverageDir, `${process.pid}.json`), JSON.stringify([...visited].sort()));
  });
}

export function assertConforms(def, value, what = def) {
  const issues = checkContract(def, value, { strict: true, onVisit: (name) => visited.add(name) });

  visited.add(def);

  assert.equal(
    issues.length,
    0,
    `${what} does not match ${def}: ${formatIssues(issues)}\n${JSON.stringify(value).slice(0, 600)}`
  );
}

/** One response line. With the method of its request, its result is checked too. */
export function assertResponse(response, method) {
  assertConforms('Response', response, 'a response line');

  if (response.ok && method !== undefined && Object.hasOwn(CONTRACT_METHODS, method)) {
    assertConforms(CONTRACT_METHODS[method].result, response.result, `the result of ${method}`);
  }
}

/** The text `ae <verb> --json` printed. Returns the parsed document. */
export function assertDocument(verb, text) {
  const document = JSON.parse(text);
  const { schema, ...body } = document;

  assert.equal(schema, 'agentic/1', `ae ${verb} --json names its schema`);
  assert.ok(Object.hasOwn(CONTRACT_DOCUMENTS, verb), `the contract lists a document for ${verb}`);
  assertConforms(CONTRACT_DOCUMENTS[verb], body, `ae ${verb} --json`);

  return document;
}

/** A request line, as the server would judge it. */
export function requestIssues(request) {
  return checkContract('Request', request, { strict: true });
}

/** Wraps an authority so every result it returns is held to the schema before a test sees it. */
export function holdToContract(authority) {
  const execute = authority.execute;

  authority.execute = async (ref, opts) => {
    const result = await execute(ref, opts);

    assertConforms('ExecuteResult', result);

    return result;
  };

  return authority;
}
