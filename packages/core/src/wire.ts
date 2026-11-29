import type { ActionDescriptor, ActionRef, ExecuteResult, MutatingOpKind } from './actions.js';
import type { InfraPlanChange, SchemaVersion } from './model.js';

/**
 * The `ae serve --stdio` envelope: one JSON object per line in each direction, UTF-8, split
 * on 0x0A. It is deliberately not JSON-RPC. A refusal from the authority is a result, not an
 * error, and a client that maps errors to exceptions must not be able to lose one.
 *
 * The published form of everything here is `contract/agentic-1.schema.json`. The server
 * checks requests against that file, and the tests check every response against it.
 *
 * Three rules a client can rely on:
 *
 * 1. Every accepted request gets exactly one response line carrying its `id`.
 * 2. A response with `id: null` is the last line the server writes. Every request it started
 *    was answered before it; anything still unanswered never ran.
 * 3. `error.phase` says whether a failed request started, whatever its `code` is.
 */

export const WIRE_METHODS = [
  'hello',
  'sessions',
  'commands',
  'explain',
  'output',
  'doctor',
  'infra.status',
  'execute',
] as const;

export type WireMethod = (typeof WIRE_METHODS)[number];

/** A string of 1 to 128 characters or a safe integer, echoed back with its type. */
export type WireId = string | number;

export interface WireRequest {
  readonly id: WireId;
  readonly method: WireMethod;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type WireErrorCode =
  // Sent with `id: null`: the server could not tell which request it was looking at.
  | 'parse_error'
  | 'line_too_long'
  | 'truncated_line'
  | 'duplicate_id'
  // Sent with `id: null` when the id itself is unusable, with the id otherwise.
  | 'invalid_request'
  | 'unknown_method'
  | 'bad_params'
  // `hello` named a schema this server does not speak.
  | 'unsupported_schema'
  // The server was started without `--allow` for this op. Fixed at spawn, never by a message.
  | 'not_permitted'
  | 'not_found'
  | 'unavailable'
  | 'result_too_large'
  // The server is stopping and the request was never started.
  | 'shutting_down'
  | 'internal_error';

/**
 * The classification a client acts on. `code` explains and may gain values; `phase` never
 * will.
 *
 * - `rejected`: the server did not start the request. Nothing was read, run or changed.
 * - `failed`: the server started it and could not answer. A read changed nothing. An
 *   `execute` of a mutating op may have claimed a ledger sequence: read `infra.status`
 *   before sending it again.
 */
export type WireErrorPhase = 'rejected' | 'failed';

export interface WireError {
  readonly code: WireErrorCode;
  readonly phase: WireErrorPhase;
  readonly message: string;
}

export interface WireSuccess<R = unknown> {
  readonly schema: SchemaVersion;
  readonly id: WireId;
  readonly ok: true;
  readonly result: R;
}

/**
 * `ok: false` is transport only: the request has no result. An `ExecuteResult`, refusals
 * and failed applies included, always travels in a `WireSuccess`.
 */
export interface WireFailure {
  readonly schema: SchemaVersion;
  readonly id: WireId | null;
  readonly ok: false;
  readonly error: WireError;
}

export type WireResponse<R = unknown> = WireSuccess<R> | WireFailure;

export interface WireLimits {
  /** Longest request line the server reads, in bytes. A longer one ends the connection. */
  readonly maxLineBytes: number;
  /** Requests accepted and not yet answered before the server stops reading. */
  readonly maxInFlight: number;
  /** Longest response line the server writes. A larger result is an error naming `limit`. */
  readonly maxResponseBytes: number;
}

/** Which contract a server speaks, down to the bytes of the schema file it was built with. */
export interface WireContract {
  readonly id: string;
  /** 1 is the first frozen revision. Every change after it is an addition and bumps this. */
  readonly revision: number;
  /** `sha256:` and the hex digest of the schema file, as `ae schema --digest` prints it. */
  readonly digest: string;
}

export interface WireHello {
  /** The name of the server. `ae` is this one; another implementation says its own. */
  readonly server: string;
  readonly version: string;
  readonly contract: WireContract;
  /** null when the server is not a process its client could look up or signal. */
  readonly pid: number | null;
  /** Opaque. With `pid`, names the server process across pid reuse. */
  readonly pidStart: string | null;
  readonly methods: readonly WireMethod[];
  /** The mutating ops this server was spawned to carry. Empty means read-only. */
  readonly allow: readonly MutatingOpKind[];
  readonly limits: WireLimits;
}

export interface WireExecuteParams {
  readonly ref: ActionRef;
}

/** The result of `execute` is the `ExecuteResult` itself. */
export type WireExecuteResult = ExecuteResult;

export type HeadStatus = 'none' | 'applied' | 'failed' | 'unknown' | 'in_progress' | 'in_doubt';

export interface InfraStackRecord {
  readonly stack: string;
  readonly provider: string;
  /** Canonical directory holding the declarative spec. Display only. */
  readonly specRoot: string;
  readonly createdAtMs: number;
}

/**
 * One ledger sequence as a surface sees it. This is a view: how the ledger stores a
 * sequence (its files, the writer's pid, the spec manifest) is not part of the contract.
 */
export interface InfraRevision {
  readonly seq: number;
  readonly op: 'infra_apply' | 'infra_revert';
  readonly planHash: string;
  readonly status: 'applied' | 'failed' | 'unknown' | 'in_progress' | 'in_doubt';
  readonly startedAtMs: number;
  /** Absent until the sequence has an outcome. */
  readonly finishedAtMs?: number;
  /** For a revert: the revision whose spec the stack was converged to. */
  readonly targetRevision?: number;
  readonly summary: { readonly add: number; readonly change: number; readonly destroy: number };
  /** Absent when a surface left it out to fit a response limit; `summary` still counts it. */
  readonly changes?: readonly InfraPlanChange[];
  /** The provider was asked to stop before it finished. */
  readonly interrupted?: boolean;
  readonly detail?: string;
  /** Which surface asked (`cli`, `serve-stdio`, ...). */
  readonly surface?: string;
}

export interface InfraStackStatus {
  readonly stack: InfraStackRecord;
  /** Sequence of the last intent: the value a mutating ref must carry as `stateVersion`. */
  readonly stateVersion: number;
  readonly head: HeadStatus;
  /**
   * The most recent sequences, oldest first. A surface may leave out older ones to fit a
   * response limit, never the latest: the first one's `seq` says where the list starts.
   */
  readonly revisions: readonly InfraRevision[];
}

export interface InfraStatusResult {
  readonly status: InfraStackStatus;
  /** What the surface that answered offers to do about the stack as it stands. */
  readonly actions?: readonly ActionDescriptor[];
}

// A backslash escape in JSON text. The group is set when it spells a surrogate code unit.
const JSON_ESCAPE = /\\(?:u(d[89a-f][0-9a-f]{2})|.)/g;

/**
 * JSON for the wire or a `--json` document: every string in it is well-formed Unicode.
 *
 * A transcript can hold half of a surrogate pair (a tool cut its output by code unit), and
 * `JSON.stringify` passes one on as a `\udXXX` escape. A strict decoder refuses the whole
 * line for it and a lenient one rewrites it, so the text a client sees is no longer the text
 * a `...Units` count measured. The lone half becomes U+FFFD here, one unit for one unit.
 *
 * `JSON.stringify` writes a paired surrogate as the character itself, so every surrogate
 * escape in its output is a lone one, in a value or in a key.
 */
export function encodeWireJson(value: unknown, indent?: number): string {
  const text = JSON.stringify(value, null, indent);

  if (!text.includes('\\ud')) {
    return text;
  }

  return text.replace(JSON_ESCAPE, (escape: string, surrogate: string | undefined) =>
    surrogate === undefined ? escape : '\\ufffd'
  );
}
