import type { ActionRef, ExecuteResult, Op } from './actions.js';
import type { SchemaVersion } from './model.js';

/**
 * The `ae serve --stdio` envelope: one JSON object per line in each direction, UTF-8, split
 * on 0x0A. It is deliberately not JSON-RPC. A refusal from the authority is a result, not an
 * error, and a client that maps errors to exceptions must not be able to lose one.
 *
 * Two rules a client can rely on:
 *
 * 1. Every accepted request gets exactly one response line carrying its `id`.
 * 2. A response with `id: null` means the connection is ending because the server could not
 *    tell what it was sent. Anything still unanswered never ran.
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
  | 'unsupported_schema'
  // The server was started without `--allow` for this op. Fixed at spawn, never by a message.
  | 'not_permitted'
  | 'not_found'
  | 'unavailable'
  | 'result_too_large'
  // The server is stopping and the request was never started.
  | 'shutting_down'
  | 'internal_error';

export interface WireError {
  readonly code: WireErrorCode;
  readonly message: string;
}

export interface WireSuccess<R = unknown> {
  readonly schema: SchemaVersion;
  readonly id: WireId;
  readonly ok: true;
  readonly result: R;
}

/**
 * `ok: false` is transport only: the request never reached the code that would answer it.
 * An `ExecuteResult`, refusals included, always travels in a `WireSuccess`.
 */
export interface WireFailure {
  readonly schema: SchemaVersion;
  readonly id: WireId | null;
  readonly ok: false;
  readonly error: WireError;
}

export type WireResponse<R = unknown> = WireSuccess<R> | WireFailure;

export type OpKind = Op['op'];

/** Ops that change nothing. A server always carries these. */
export const READ_ONLY_OPS = [
  'diff',
  'infra_plan',
  'infra_drift',
] as const satisfies readonly OpKind[];

/** Ops a server carries only when its parent spawned it with `--allow <op>`. */
export const MUTATING_OPS = [
  'send',
  'interrupt',
  'approve',
  'resume',
  'fork',
  'infra_apply',
  'infra_revert',
] as const satisfies readonly OpKind[];

export type MutatingOpKind = (typeof MUTATING_OPS)[number];

export interface WireLimits {
  /** Longest request line the server reads, in bytes. A longer one ends the connection. */
  readonly maxLineBytes: number;
  /** Requests accepted and not yet answered before the server stops reading. */
  readonly maxInFlight: number;
  /** Longest response line the server writes. A larger result is an error naming `limit`. */
  readonly maxResponseBytes: number;
}

export interface WireHello {
  readonly server: 'ae';
  readonly version: string;
  readonly pid: number;
  /** Start time of the server process: with `pid`, names it across pid reuse. */
  readonly pidStart: string | null;
  readonly methods: readonly WireMethod[];
  /** The mutating ops this server was spawned to carry. Empty means read-only. */
  readonly allow: readonly MutatingOpKind[];
  readonly limits: WireLimits;
}

export interface WireExecuteParams {
  readonly ref: ActionRef;
}

export interface WireExecuteResult {
  readonly result: ExecuteResult;
}
