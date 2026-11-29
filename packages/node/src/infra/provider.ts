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
  /** An output, not a resource: listed with the changes, never counted in a plan's summary. */
  readonly output?: true;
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

/** What the authority hands a provider for the one call that changes infrastructure. */
export interface ApplyContext {
  /**
   * Aborting asks the provider to stop at its next safe point. It is a request, not a kill:
   * `apply` still resolves only once nothing of the provider's is running any more.
   */
  readonly interrupt: AbortSignal;

  /**
   * Called with the pid of the process that changes infrastructure, once it is running. The
   * authority records it, so a stack stays owned while that process outlives its writer.
   */
  onChild?(pid: number): void;
}

export interface InfraProvider {
  readonly id: string;

  /** The files that make up the declarative spec. Never state, caches or credentials. */
  specFiles(specRoot: string): Promise<readonly SpecFile[]>;

  /**
   * Diffs the spec against live state. Must not change live state. Aborting `cancel` stops
   * the plan and rejects with `InfraProviderError`.
   *
   * With `spec`, those files are planned in place of the spec files under `specRoot`, and
   * nothing under `specRoot` is written: this is how the authority plans an earlier revision
   * while the working tree belongs to its owner. The handle still applies from `specRoot`.
   * A provider that cannot plan a spec apart from its root rejects instead of planning the
   * working one.
   */
  plan(specRoot: string, cancel: AbortSignal, spec?: readonly SpecFile[]): Promise<ProviderPlan>;

  /**
   * Applies exactly the change set `plan` returned for this handle, or fails. A provider
   * whose live state moved since the plan must fail instead of applying a different diff.
   * Never rejects because of `ctx.interrupt`: an interrupted apply resolves `ok: false`.
   */
  apply(handle: unknown, ctx: ApplyContext): Promise<ProviderApplyResult>;

  /** Releases whatever the handle holds. Plan files can contain secrets in clear. */
  discard(handle: unknown): Promise<void>;

  /** One-time setup for a spec root (`terraform init`). Runs only on `ae infra init`. */
  init?(specRoot: string, signal: AbortSignal): Promise<ProviderApplyResult>;
}

/** A provider could not plan. Nothing was changed, so the authority reports a refusal. */
export class InfraProviderError extends Error {
  override readonly name = 'InfraProviderError';
}
