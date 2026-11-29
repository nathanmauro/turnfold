/**
 * The seam between the authority and whatever reconciles a declarative spec against live
 * infrastructure. Drift and revert are not provider verbs: the authority composes them from
 * `plan`, `apply` and its own ledger, so no provider can define "undo" as "tear it down".
 */

export interface SpecFile {
  /** Relative to the spec root, forward slashes, no `..` segments. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export type InfraChangeAction = 'create' | 'update' | 'delete';

export interface InfraChange {
  readonly address: string;
  /** One action, or `delete` plus `create` for a replace. Never empty: no-ops are dropped. */
  readonly actions: readonly InfraChangeAction[];
  /** Display-safe one-liner. Names what changes, never a value. */
  readonly summary?: string;
  /**
   * sha256 of the unredacted change, unknown-value markers included. It feeds the plan hash
   * and never leaves the authority: a plain hash of a low-entropy secret is a guessing oracle.
   */
  readonly fingerprint: string;
}

export interface ProviderPlan {
  /** No-ops removed, sorted by address. */
  readonly changes: readonly InfraChange[];
  /** Opaque to the authority. For Terraform it is the saved plan file. */
  readonly handle: unknown;
}

export interface ProviderApplyResult {
  readonly ok: boolean;
  readonly log: string;
}

export interface InfraProvider {
  readonly id: string;

  /** The files that make up the declarative spec. Never state, caches or credentials. */
  specFiles(specRoot: string): Promise<readonly SpecFile[]>;

  /** Diffs the spec against live state. Must not change live state. */
  plan(specRoot: string, signal: AbortSignal): Promise<ProviderPlan>;

  /**
   * Applies exactly the change set `plan` returned for this handle, or fails. A provider
   * whose live state moved since the plan must fail instead of applying a different diff.
   */
  apply(handle: unknown, signal: AbortSignal): Promise<ProviderApplyResult>;

  /** Releases whatever the handle holds. Plan files can contain secrets in clear. */
  discard(handle: unknown): Promise<void>;

  /** One-time setup for a spec root (`terraform init`). Runs only on `ae infra init`. */
  init?(specRoot: string, signal: AbortSignal): Promise<ProviderApplyResult>;
}

/** A provider could not plan. Nothing was changed, so the authority reports a refusal. */
export class InfraProviderError extends Error {
  override readonly name = 'InfraProviderError';
}
