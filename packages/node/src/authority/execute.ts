import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type ActionId,
  type ActionRef,
  type ExecuteRefusal,
  type ExecuteResult,
  type InfraDriftReport,
  type InfraPlanArtifact,
  type InfraPlanChange,
  type InfraReceipt,
  type Op,
  isValidStackId,
  safetyOf,
} from '@agentic-sdk/core';
import { type ConfirmBinding, consumeConfirmToken, mintConfirmToken } from '../infra/confirm.js';
import { type LedgerEntry, type LedgerIntent, StackLedger, restoreSpec } from '../infra/ledger.js';
import { planHash, specDigest } from '../infra/planhash.js';
import {
  type InfraChange,
  type InfraProvider,
  InfraProviderError,
  type ProviderPlan,
  type SpecFile,
} from '../infra/provider.js';
import {
  type StackRecord,
  readStack,
  readStackKey,
  registerStack,
  resolveStateDir,
  stackDir,
} from '../infra/stack.js';
import { terraformProvider } from '../infra/terraform.js';

/**
 * The only place execution authority lives. Every mutating action goes through one gate
 * pipeline: resolve the target server-side, check the caller's state version, require a
 * confirmation bound to exactly what will run, re-plan, claim, act, record.
 *
 * Slice 1 implements the infrastructure ops (Invariant #13). Session ops refuse `unsupported`.
 */

export interface AuthorityOptions {
  /** Defaults to `AGENTIC_STATE_DIR`, then `~/.agentic/state`. */
  readonly stateDir?: string;
  /** Providers by id. Defaults to Terraform and OpenTofu. */
  readonly providers?: Readonly<Record<string, InfraProvider>>;
  readonly now?: () => number;
  readonly confirmTtlMs?: number;
  /**
   * Start time of process `pid`, or null when it is not running. Recorded with every intent
   * so a reused pid is not mistaken for a writer that is still alive.
   */
  readonly processStart?: (pid: number) => string | null;
}

export type HeadStatus = 'none' | 'applied' | 'failed' | 'unknown' | 'in_progress' | 'in_doubt';

export interface StackStatus {
  readonly stack: StackRecord;
  /** Sequence of the last intent: the value a mutating ref must carry as `stateVersion`. */
  readonly stateVersion: number;
  readonly head: HeadStatus;
  readonly entries: readonly LedgerEntry[];
}

export interface InitStackInput {
  readonly stack: string;
  readonly provider: string;
  readonly specRoot: string;
}

export interface Authority {
  execute(ref: ActionRef): Promise<ExecuteResult>;
  /** Registers a stack and runs the provider's one-time init. The only way a stack exists. */
  initStack(input: InitStackInput): Promise<{ record: StackRecord; log: string }>;
  status(stack: string): StackStatus | null;
}

interface StackContext {
  readonly record: StackRecord;
  readonly provider: InfraProvider;
  readonly dir: string;
  readonly ledger: StackLedger;
  readonly key: Uint8Array;
}

interface FreshPlan {
  readonly files: readonly SpecFile[];
  readonly digest: string;
  readonly plan: ProviderPlan;
  readonly artifact: InfraPlanArtifact;
}

type Refusal = ExecuteRefusal;

const DEFAULT_CONFIRM_TTL_MS = 10 * 60 * 1000;

const OP_ACTION: Readonly<Record<string, ActionId>> = {
  infra_plan: 'infraPlan',
  infra_apply: 'infraApply',
  infra_revert: 'infraRevert',
  infra_drift: 'infraDrift',
};

// Applies this process is running right now. An intent of ours that is not here was abandoned
// by a throw between the claim and the outcome, so it is in doubt, not in progress.
const inFlight = new Set<string>();

function defaultProcessStart(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });

    return out.trim() || null;
  } catch {
    return null;
  }
}

function refuse(reason: Refusal['reason'], detail?: string, data?: unknown): Refusal {
  return {
    ok: false,
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(data === undefined ? {} : { data }),
  };
}

function toArtifactChange(change: InfraChange): InfraPlanChange {
  const isReplace = change.actions.includes('create') && change.actions.includes('delete');
  const action = isReplace ? 'replace' : change.actions[0];

  return change.summary === undefined
    ? { address: change.address, action }
    : { address: change.address, action, summary: change.summary };
}

function summarize(changes: readonly InfraChange[]): InfraPlanArtifact['summary'] {
  let add = 0;
  let change = 0;
  let destroy = 0;

  for (const entry of changes) {
    // A replace counts once as an add and once as a destroy, the way Terraform reports it.
    add += entry.actions.includes('create') ? 1 : 0;
    change += entry.actions.includes('update') ? 1 : 0;
    destroy += entry.actions.includes('delete') ? 1 : 0;
  }

  return { add, change, destroy };
}

export function createAuthority(opts: AuthorityOptions = {}): Authority {
  const stateDir = resolveStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const confirmTtlMs = opts.confirmTtlMs ?? DEFAULT_CONFIRM_TTL_MS;
  const processStart = opts.processStart ?? defaultProcessStart;

  const providers: Readonly<Record<string, InfraProvider>> = opts.providers ?? {
    terraform: terraformProvider({ binary: 'terraform' }),
    opentofu: terraformProvider({ binary: 'tofu' }),
  };

  const never = new AbortController().signal;

  const flightKey = (stack: string, seq: number): string => `${stateDir}\0${stack}\0${seq}`;

  const headStatus = (stack: string, head: LedgerEntry | undefined): HeadStatus => {
    if (!head) {
      return 'none';
    }

    if (head.outcome) {
      return head.outcome.status;
    }

    const { pid, processStart: recordedStart, seq } = head.intent;

    if (pid === process.pid) {
      return inFlight.has(flightKey(stack, seq)) ? 'in_progress' : 'in_doubt';
    }

    const liveStart = processStart(pid);

    // With no recorded start time, a live pid is all there is to go on. Erring toward
    // "in progress" refuses a second writer; erring the other way would let one in.
    const sameProcess = recordedStart === null || liveStart === recordedStart;

    return liveStart !== null && sameProcess ? 'in_progress' : 'in_doubt';
  };

  /** G1: the stack must be registered here. The wire names a stack, never a path. */
  const resolveStack = (stack: unknown): StackContext | Refusal => {
    if (typeof stack !== 'string' || !isValidStackId(stack)) {
      return refuse('unsupported', 'invalid_stack_id');
    }

    const record = readStack(stateDir, stack);

    if (!record) {
      return refuse('unsupported', `unknown_stack: run "ae infra init --stack ${stack} ..." first`);
    }

    const provider = providers[record.provider];

    if (!provider) {
      return refuse('unsupported', `unknown_provider: ${record.provider}`);
    }

    const dir = stackDir(stateDir, stack);

    return {
      record,
      provider,
      dir,
      ledger: new StackLedger(dir),
      key: readStackKey(stateDir, stack),
    };
  };

  /**
   * Plans the working spec. The spec is read before and after the provider runs: the caller's
   * editor is not under any lock of ours, and a plan of a spec that changed mid-plan describes
   * neither version.
   */
  const freshPlan = async (
    ctx: StackContext,
    stateVersion: number
  ): Promise<FreshPlan | Refusal> => {
    const { provider, record, ledger } = ctx;
    const files = await provider.specFiles(record.specRoot);
    const digest = specDigest(files);

    let plan: ProviderPlan;

    try {
      plan = await provider.plan(record.specRoot, never);
    } catch (err) {
      if (err instanceof InfraProviderError) {
        return refuse('plan_failed', err.message);
      }

      throw err;
    }

    const digestAfter = specDigest(await provider.specFiles(record.specRoot));

    if (digestAfter !== digest) {
      await provider.discard(plan.handle);

      return refuse('plan_drifted', 'the spec changed while it was being planned');
    }

    const irreversible = plan.changes
      .filter((change) => change.actions.includes('delete'))
      .map((change) => change.address);

    const hasPriorRevision = ledger.entries().length > 0;

    const artifact: InfraPlanArtifact = {
      kind: 'infra_plan',
      id: randomUUID(),
      fidelity: 'exact',
      provider: record.provider,
      stack: record.stack,
      specPath: record.specRoot,
      planHash: planHash(ctx.key, {
        provider: record.provider,
        stack: record.stack,
        specDigest: digest,
        changes: plan.changes,
      }),
      stateVersion,
      summary: summarize(plan.changes),
      changes: plan.changes.map(toArtifactChange),
      reversible: hasPriorRevision && irreversible.length === 0,
      irreversible,
    };

    return { files, digest, plan, artifact };
  };

  const isRefusal = (value: object): value is Refusal => 'ok' in value && value.ok === false;

  const runPlan = async (ctx: StackContext): Promise<ExecuteResult> => {
    const head = ctx.ledger.head();
    const fresh = await freshPlan(ctx, head?.intent.seq ?? 0);

    if (isRefusal(fresh)) {
      return fresh;
    }

    await ctx.provider.discard(fresh.plan.handle);

    return { ok: true, data: fresh.artifact };
  };

  const runDrift = async (ctx: StackContext): Promise<ExecuteResult> => {
    const entries = ctx.ledger.entries();
    const head = entries[entries.length - 1];
    const fresh = await freshPlan(ctx, head?.intent.seq ?? 0);

    if (isRefusal(fresh)) {
      return fresh;
    }

    await ctx.provider.discard(fresh.plan.handle);

    const lastApplied = entries.findLast((entry) => entry.outcome?.status === 'applied');
    const specIsApplied = lastApplied?.intent.specDigest === fresh.digest;

    // A non-empty plan is drift only when the spec is the one last applied. Otherwise the
    // difference is the caller's own unapplied edit.
    const status: InfraDriftReport['status'] =
      fresh.plan.changes.length === 0 ? 'in_sync' : specIsApplied ? 'drifted' : 'pending';

    const report: InfraDriftReport = { stack: ctx.record.stack, status, plan: fresh.artifact };

    return { ok: true, data: report };
  };

  /**
   * Revert means "converge live state to the spec of revision N", not "undo apply N+1":
   * out-of-band changes make an inverse delta unknowable. This step puts revision N's spec
   * in the working tree; the shared mutation path then plans, confirms and applies it.
   */
  const restoreRevision = async (
    ctx: StackContext,
    targetRevision: number
  ): Promise<Refusal | null> => {
    if (targetRevision < 1) {
      return refuse('unsupported', 'no_prior_revision: there is no spec before revision 1');
    }

    const target = ctx.ledger.read(targetRevision);

    if (!target) {
      return refuse('unsupported', `unknown_revision: ${targetRevision}`);
    }

    const current = await ctx.provider.specFiles(ctx.record.specRoot);
    const currentDigest = specDigest(current);

    if (currentDigest === target.intent.specDigest) {
      return null;
    }

    // Overwriting is safe only when some revision already holds the working spec.
    if (!ctx.ledger.holdsSpec(currentDigest)) {
      return refuse(
        'spec_dirty',
        'the working spec has edits no revision holds; apply or discard them before reverting'
      );
    }

    restoreSpec(ctx.record.specRoot, ctx.ledger.readSpec(target.intent.manifest), current);

    return null;
  };

  const runMutation = async (
    ctx: StackContext,
    ref: ActionRef,
    op: Extract<Op, { op: 'infra_apply' | 'infra_revert' }>
  ): Promise<ExecuteResult> => {
    const { ledger, provider, record } = ctx;
    const kind = op.op === 'infra_apply' ? 'apply' : 'revert';
    const expectedHash = op.op === 'infra_apply' ? op.planHash : op.inversePlanHash;
    const targetRevision = op.op === 'infra_revert' ? op.targetRevision : undefined;

    // G2: one writer at a time. A writer that died mid-apply left an unknown outcome behind;
    // say so in the ledger before anything else moves.
    const head = ledger.head();
    const status = headStatus(record.stack, head);

    if (status === 'in_progress') {
      return refuse('owned_elsewhere', `sequence ${head?.intent.seq} is being applied`);
    }

    if (head && status === 'in_doubt') {
      ledger.conclude({
        seq: head.intent.seq,
        status: 'unknown',
        finishedAtMs: now(),
        detail: 'the writer exited before recording an outcome',
      });
    }

    // G3: the version is the sequence of the last intent, not the last success. Failed and
    // crashed applies move live state too.
    const stateVersion = head?.intent.seq ?? 0;

    if (ref.stateVersion !== stateVersion) {
      return refuse(
        'stale_state',
        `the stack is at ${stateVersion}, the request is for ${ref.stateVersion}`
      );
    }

    if (targetRevision !== undefined) {
      const refusal = await restoreRevision(ctx, targetRevision);

      if (refusal) {
        return refusal;
      }
    }

    const bindingFor = (hash: string): ConfirmBinding =>
      targetRevision === undefined
        ? { stack: record.stack, kind, planHash: hash, stateVersion }
        : { stack: record.stack, kind, planHash: hash, stateVersion, targetRevision };

    // G4: a presented token is consumed here, before the plan, so it is spent whatever
    // happens next.
    const confirmed =
      typeof ref.confirmToken === 'string' &&
      expectedHash !== undefined &&
      consumeConfirmToken(ctx.dir, ref.confirmToken, bindingFor(expectedHash), now());

    // G5: never trust a stored plan. Plan again and compare.
    const fresh = await freshPlan(ctx, stateVersion);

    if (isRefusal(fresh)) {
      return fresh;
    }

    const { artifact, plan } = fresh;

    if (expectedHash !== undefined && artifact.planHash !== expectedHash) {
      await provider.discard(plan.handle);

      return refuse(
        'plan_drifted',
        'the spec or the live state changed since this plan was made; review the new plan',
        artifact
      );
    }

    // G6: nothing to do is not a mutation and leaves no ledger record.
    if (plan.changes.length === 0) {
      await provider.discard(plan.handle);

      return { ok: true, data: artifact };
    }

    if (!confirmed) {
      await provider.discard(plan.handle);

      const confirmToken = mintConfirmToken(
        ctx.dir,
        bindingFor(artifact.planHash),
        now(),
        confirmTtlMs
      );

      return { ok: false, reason: 'needs_confirmation', confirmToken, data: artifact };
    }

    // C: claim the next sequence. The spec is snapshotted now, from the bytes that were
    // planned, so a crash during the apply cannot lose the revision.
    const seq = stateVersion + 1;

    const intent: LedgerIntent = {
      seq,
      kind,
      stack: record.stack,
      planHash: artifact.planHash,
      specDigest: fresh.digest,
      manifest: ledger.putSpec(fresh.files),
      pid: process.pid,
      processStart: processStart(process.pid),
      startedAtMs: now(),
      ...(targetRevision === undefined ? {} : { targetRevision }),
      summary: artifact.summary,
      changes: artifact.changes,
    };

    if (!ledger.claim(intent)) {
      await provider.discard(plan.handle);

      return refuse('stale_state', `sequence ${seq} was claimed by another writer`);
    }

    // A: from here on the result always carries a receipt.
    const flight = flightKey(record.stack, seq);
    const receiptBase = { stack: record.stack, seq, kind, planHash: artifact.planHash } as const;

    inFlight.add(flight);

    let applied: { ok: boolean; log: string };

    try {
      applied = await provider.apply(plan.handle, never);
    } catch (err) {
      applied = { ok: false, log: err instanceof Error ? err.message : String(err) };
    }

    // O: record what happened. A failed apply may have changed some resources; there is no
    // automatic rollback, and the next plan diffs against whatever is live.
    ledger.conclude({
      seq,
      status: applied.ok ? 'applied' : 'failed',
      finishedAtMs: now(),
      ...(applied.ok ? {} : { detail: applied.log.slice(-4000) }),
    });

    inFlight.delete(flight);

    await provider.discard(plan.handle);

    if (!applied.ok) {
      const receipt: InfraReceipt = { status: 'apply_failed', ...receiptBase };

      return { ok: false, reason: 'apply_failed', receipt, detail: applied.log.slice(-4000) };
    }

    const receipt: InfraReceipt = { status: 'applied', ...receiptBase };

    return { ok: true, receipt, data: artifact };
  };

  /** Refs arrive as wire JSON, so their shape is checked, not assumed. */
  const validateInfraRef = (ref: ActionRef): Refusal | null => {
    const op = ref.op;

    if (OP_ACTION[op.op] !== ref.actionId) {
      return refuse('unsupported', 'the action id does not match the op');
    }

    if (!Number.isSafeInteger(ref.stateVersion) || ref.stateVersion < 0) {
      return refuse('unsupported', 'stateVersion must be a non-negative integer');
    }

    if (op.op === 'infra_apply' && typeof op.planHash !== 'string') {
      return refuse('unsupported', 'infra_apply needs a planHash');
    }

    if (op.op === 'infra_revert') {
      const hashOk = op.inversePlanHash === undefined || typeof op.inversePlanHash === 'string';

      if (!Number.isSafeInteger(op.targetRevision) || !hashOk) {
        return refuse('unsupported', 'infra_revert needs an integer targetRevision');
      }
    }

    return null;
  };

  const execute = async (ref: ActionRef): Promise<ExecuteResult> => {
    const op = ref?.op;

    if (!op || typeof op !== 'object' || !(op.op in OP_ACTION)) {
      return refuse('unsupported', 'only infrastructure ops are implemented');
    }

    const shapeRefusal = validateInfraRef(ref);

    if (shapeRefusal) {
      return shapeRefusal;
    }

    const target: unknown = ref.target;
    const stack =
      typeof target === 'object' && target !== null && 'stack' in target ? target.stack : undefined;
    const ctx = resolveStack(stack);

    if (isRefusal(ctx)) {
      return ctx;
    }

    // Safety is recomputed here from the op; a client's idea of it is never read.
    const safety = safetyOf({ kind: 'invoke', ref, cliArgv: [] });

    if (safety.readOnly) {
      return op.op === 'infra_drift' ? runDrift(ctx) : runPlan(ctx);
    }

    if (op.op === 'infra_apply' || op.op === 'infra_revert') {
      return runMutation(ctx, ref, op);
    }

    return refuse('unsupported');
  };

  const initStack = async (
    input: InitStackInput
  ): Promise<{ record: StackRecord; log: string }> => {
    const provider = providers[input.provider];

    if (!provider) {
      throw new Error(`Unknown provider: ${input.provider}`);
    }

    const record = registerStack(stateDir, { ...input, nowMs: now() });

    if (!provider.init) {
      return { record, log: '' };
    }

    const initialized = await provider.init(record.specRoot, never);

    if (!initialized.ok) {
      throw new InfraProviderError(initialized.log);
    }

    return { record, log: initialized.log };
  };

  const status = (stack: string): StackStatus | null => {
    const record = readStack(stateDir, stack);

    if (!record) {
      return null;
    }

    const entries = new StackLedger(stackDir(stateDir, stack)).entries();
    const head = entries[entries.length - 1];

    return {
      stack: record,
      stateVersion: head?.intent.seq ?? 0,
      head: headStatus(stack, head),
      entries,
    };
  };

  return { execute, initStack, status };
}

/** Executes against the default authority (`AGENTIC_STATE_DIR` or `~/.agentic/state`). */
export function execute(ref: ActionRef): Promise<ExecuteResult> {
  return createAuthority().execute(ref);
}
