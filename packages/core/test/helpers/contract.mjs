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

/**
 * The ones among them that a server or `ae --json` wrote. A shape marked experimental is
 * one no server implements yet, so none may turn up here.
 */
export const served = new Set();

// Test files run in separate processes, so each leaves what it visited where the gate
// (`scripts/contract-coverage.mjs`) can add them up. Only values real code produced come
// through here: a hand-written value proves nothing about the code.
const coverageDir = process.env['AGENTIC_CONTRACT_COVERAGE'];

if (coverageDir) {
  process.on('exit', () => {
    mkdirSync(coverageDir, { recursive: true });
    const seen = { visited: [...visited].sort(), served: [...served].sort() };

    writeFileSync(join(coverageDir, `${process.pid}.json`), JSON.stringify(seen));
  });
}

export function assertConforms(def, value, what = def, into = []) {
  const sets = [visited, ...into];
  const onVisit = (name) => sets.forEach((set) => set.add(name));
  const issues = checkContract(def, value, { strict: true, onVisit });

  onVisit(def);

  assert.equal(
    issues.length,
    0,
    `${what} does not match ${def}: ${formatIssues(issues)}\n${JSON.stringify(value).slice(0, 600)}`
  );
}

/** One response line. With the method of its request, its result is checked too. */
export function assertResponse(response, method) {
  assertConforms('Response', response, 'a response line', [served]);

  if (response.ok && method !== undefined && Object.hasOwn(CONTRACT_METHODS, method)) {
    const result = CONTRACT_METHODS[method].result;

    assertConforms(result, response.result, `the result of ${method}`, [served]);
  }
}

/** The text `ae <verb> --json` printed. Returns the parsed document. */
export function assertDocument(verb, text) {
  const document = JSON.parse(text);
  const { schema, ...body } = document;

  assert.equal(schema, 'agentic/1', `ae ${verb} --json names its schema`);
  assert.ok(Object.hasOwn(CONTRACT_DOCUMENTS, verb), `the contract lists a document for ${verb}`);
  assertConforms(CONTRACT_DOCUMENTS[verb], body, `ae ${verb} --json`, [served]);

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
