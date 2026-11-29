import { type Grease, type GreaseOptions, createGrease } from './grease.js';
import { type ReadOptions, readContractValue } from './read.js';
import { CONTRACT_DIGEST, CONTRACT_SCHEMA_TEXT } from './schema.gen.js';
import {
  type ContractIssue,
  type ContractSchema,
  type ValidateOptions,
  validateContract,
} from './validate.js';

export * from './compat.js';
export * from './grease.js';
export * from './lint.js';
export * from './read.js';
export * from './validate.js';
export { CONTRACT_DIGEST, CONTRACT_SCHEMA_TEXT };

// The contract as TypeScript types, generated from the schema file, and the comparison that
// holds hand-written types to them at compile time.
export type * as Contract from './types.gen.js';
export type { Assert, Full, Plain, Same, Within } from './conformance.js';

/**
 * The published contract, as this build carries it. `contract/agentic-1.schema.json` is the
 * source; the build embeds it so the bytes `ae schema` prints, the schema the server checks
 * requests against and the digest `hello` reports are one thing.
 */
export const CONTRACT_SCHEMA = JSON.parse(CONTRACT_SCHEMA_TEXT) as ContractSchema;

interface ContractMeta {
  readonly schema: string;
  readonly revision: number;
  readonly methods: Readonly<Record<string, MethodContract>>;
  readonly documents: Readonly<Record<string, string>>;
  readonly ops: Readonly<Record<string, OpContract>>;
}

export interface MethodContract {
  /** Name of the definition a request's `params` must match. */
  readonly params: string;
  /** Name of the definition the method's result matches. */
  readonly result: string;
}

export interface OpContract {
  readonly actionId: string;
  readonly mutating: boolean;
  readonly data: string | null;
}

const META = CONTRACT_SCHEMA['x-agentic'] as ContractMeta;

export const CONTRACT_ID = String(CONTRACT_SCHEMA['$id']);

/** 1 is the first frozen revision. Every change after it is an addition and bumps this. */
export const CONTRACT_REVISION: number = META.revision;

export const CONTRACT_METHODS = META.methods;

/** For each `ae <verb> --json`, the definition its document matches once `schema` is removed. */
export const CONTRACT_DOCUMENTS = META.documents;

export const CONTRACT_OPS = META.ops;

/** Checks `value` against a definition of the published contract. */
export function checkContract(
  def: string,
  value: unknown,
  opts: ValidateOptions = {}
): ContractIssue[] {
  return validateContract(CONTRACT_SCHEMA, def, value, opts);
}

/**
 * Reads a response value as a client must: unknown properties dropped, unknown values of an
 * open enum read as the schema's fallback. See `read.ts`.
 */
export function readContract(def: string, value: unknown, opts: ReadOptions = {}): unknown {
  return readContractValue(CONTRACT_SCHEMA, def, value, opts);
}

/** Grease for the published contract. See `grease.ts`. */
export function contractGrease(seed: number, opts: GreaseOptions = {}): Grease {
  return createGrease(CONTRACT_SCHEMA, seed, opts);
}
