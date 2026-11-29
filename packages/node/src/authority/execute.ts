import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type ActionRef,
  type ExecuteData,
  type ExecuteRefusal,
  type ExecuteResult,
  type HeadStatus,
  type InfraDriftReport,
  type InfraPlanArtifact,
  type InfraPlanChange,
  type InfraReceipt,
  type InfraRevision,
  type InfraStackStatus,
  OP_TABLE,
  type Op,
  isOpKind,
  isValidStackId,
  sanitizeDisplayLine,
  sanitizeDisplayText,
} from '@nathanmauro/agentic-sdk-core';
import {
  type ConfirmBinding,
  confirmProof,
  mintConfirmToken,
  presentConfirmToken,
} from '../infra/confirm.js';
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
 *
 * The claim (step C) is the point of no return. Before it, a caller can cancel and nothing
 * has happened. After it, the authority owes the ledger an outcome and nothing short of
 * SIGKILL stops it from recording one.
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
  /** Recorded on every intent as the surface that asked (`cli`, `serve-stdio`, ...). */
  readonly surface?: string;
}

export interface ExecuteOptions {
  /**
   * Aborting before the ledger claim stops any plan in progress and refuses `cancelled`.
   * After the claim it is ignored: a claimed apply runs to an outcome.
   */
  readonly cancel?: AbortSignal;
  /**
   * Aborting during an apply asks the provider to stop at its next safe point. The apply is
   * recorded `failed` and `interrupted`; whatever it had changed stays changed.
   */
  readonly interrupt?: AbortSignal;
}

export interface StackStatus {
  readonly stack: StackRecord;
  /** Sequence of the last intent: the value a mutating ref must carry as `stateVersion`. */
  readonly stateVersion: number;
  readonly head: HeadStatus;
  readonly entries: readonly LedgerEntry[];
  /**
   * The working spec has edits no revision holds, so a revert would be refused. Only
   * `inspect` reads the spec; `status` leaves this out.
   */
  readonly specDirty?: boolean;
}

export interface InitStackInput {
  readonly stack: string;
  readonly provider: string;
  readonly specRoot: string;
}

export interface Authority {
  execute(ref: ActionRef, opts?: ExecuteOptions): Promise<ExecuteResult>;
  /** Registers a stack and runs the provider's one-time init. The only way a stack exists. */
  initStack(
    input: InitStackInput,
    opts?: Pick<ExecuteOptions, 'cancel'>
  ): Promise<{ record: StackRecord; log: string }>;
  status(stack: string): StackStatus | null;
  /** `status`, and whether the working spec holds edits no revision does. Reads the spec. */
  inspect(stack: string): Promise<StackStatus | null>;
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

type InfraOp = Extract<Op, { op: `infra_${string}` }>;

function isInfraOp(op: Op): op is InfraOp {
  return op.op.startsWith('infra_');
}

// Applies this process is running right now. An intent of ours that is not here was abandoned
// by a throw between the claim and the outcome, so it is in doubt, not in progress.
const inFlight = new Set<string>();

/**
 * One lane per stack, per process. Everything that runs the provider goes through it in
 * arrival order, so two requests never plan in one working directory at once. The ledger
 * already makes a second claim impossible; the lane keeps the loser from running a provider
 * at all.
 */
interface StackLane {
  tail: Promise<unknown>;
  users: number;
  mutating: boolean;
}

const lanes = new Map<string, StackLane>();

/** Start time of process `pid` as `ps` prints it, or null when it is not running. */
export function processStartTime(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });

    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * A refusal. One that shows a plan also names it, so the name survives if the plan is cut.
 * Its detail can quote a provider, and a provider's words never reach a terminal as controls.
 */
function refuse(reason: Refusal['reason'], detail?: string, data?: ExecuteData): Refusal {
  return {
    outcome: 'refused',
    reason,
    ...(detail === undefined ? {} : { detail: sanitizeDisplayText(detail) }),
    ...(data?.kind === 'infra_plan' ? { planHash: data.planHash } : {}),
    ...(data === undefined ? {} : { data }),
  };
}

/**
 * A change as a person is shown it. Address and summary come from the provider, which takes
 * them from the spec, so a `\r` or a cursor move in one could rewrite the line a person reads
 * before confirming. The plan hash is of the provider's own changes, not of these. A change
 * read back from the ledger goes through here too: one recorded before this was is not clean.
 */
function shownChange(change: InfraPlanChange): InfraPlanChange {
  const address = sanitizeDisplayLine(change.address);

  return change.summary === undefined
    ? { ...change, address }
    : { ...change, address, summary: sanitizeDisplayLine(change.summary) };
}

function toArtifactChange(change: InfraChange): InfraPlanChange {
  const isReplace = change.actions.includes('create') && change.actions.includes('delete');
  const action = isReplace ? 'replace' : change.actions[0];

  return shownChange(
    change.summary === undefined
      ? { address: change.address, action }
      : { address: change.address, action, summary: change.summary }
  );
}

function summarize(changes: readonly InfraChange[]): InfraPlanArtifact['summary'] {
  let add = 0;
  let change = 0;
  let destroy = 0;

  for (const entry of changes) {
    // Terraform's own summary counts resources only, and a replace once as an add and once
    // as a destroy.
    if (entry.output) {
      continue;
    }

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
  const processStart = opts.processStart ?? processStartTime;

  const providers: Readonly<Record<string, InfraProvider>> = opts.providers ?? {
    terraform: terraformProvider({ binary: 'terraform' }),
    opentofu: terraformProvider({ binary: 'tofu' }),
  };

  const never = new AbortController().signal;
  const origin = { surface: opts.surface ?? 'api', ppid: process.ppid };

  const flightKey = (stack: string, seq: number): string => `${stateDir}\0${stack}\0${seq}`;

  // This process's own start time, read once: an intent with our pid and another start time
  // was written by an earlier process the kernel gave the same pid.
  let ownStart: string | null | undefined;

  const isThisProcess = (pid: number, recordedStart: string | null): boolean => {
    if (pid !== process.pid) {
      return false;
    }

    ownStart = ownStart === undefined ? processStart(process.pid) : ownStart;

    return recordedStart === null || ownStart === null || recordedStart === ownStart;
  };

  /** True while `pid` is the same process that was recorded, not a later reuse of the pid. */
  const isAlive = (pid: number, recordedStart: string | null): boolean => {
    const liveStart = processStart(pid);

    // With no recorded start time, a live pid is all there is to go on. Erring toward
    // "alive" refuses a second writer; erring the other way would let one in.
    return liveStart !== null && (recordedStart === null || liveStart === recordedStart);
  };

  /**
   * Queues `task` behind whatever else this process is doing on the stack. A mutation never
   * queues behind another mutation: it would only wait to be told its state version is stale.
   */
  const onStack = (
    stack: string,
    mutates: boolean,
    task: () => Promise<ExecuteResult>
  ): Promise<ExecuteResult> => {
    const key = `${stateDir}\0${stack}`;
    const lane = lanes.get(key) ?? { tail: Promise.resolve(), users: 0, mutating: false };

    if (mutates && lane.mutating) {
      return Promise.resolve(
        refuse('owned_elsewhere', 'this process is already changing the stack')
      );
    }

    lanes.set(key, lane);
    lane.users += 1;
    lane.mutating = lane.mutating || mutates;

    const run = lane.tail.then(task);

    lane.tail = run.catch(() => undefined);

    return run.finally(() => {
      lane.users -= 1;
      lane.mutating = mutates ? false : lane.mutating;

      if (lane.users === 0) {
        lanes.delete(key);
      }
    });
  };

  const headStatus = (stack: string, head: LedgerEntry | undefined): HeadStatus => {
    if (!head) {
      return 'none';
    }

    if (head.outcome) {
      return head.outcome.status;
    }

    const { pid, processStart: recordedStart, seq } = head.intent;

    if (isThisProcess(pid, recordedStart)) {
      return inFlight.has(flightKey(stack, seq)) ? 'in_progress' : 'in_doubt';
    }

    if (pid !== process.pid && isAlive(pid, recordedStart)) {
      return 'in_progress';
    }

    // The writer is gone, but the provider it started can still be changing things: it runs
    // in its own process group and survives its writer.
    const child = head.child;

    return child && isAlive(child.pid, child.processStart) ? 'in_progress' : 'in_doubt';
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
   * Plans the working spec, or `earlier`, the spec a revision holds. The working spec is read
   * before and after the provider runs: the caller's editor is not under any lock of ours, and
   * a plan of a spec that changed mid-plan describes neither version. An earlier spec comes
   * from the ledger, which nobody edits, and the provider plans it without touching the tree.
   */
  const freshPlan = async (
    ctx: StackContext,
    stateVersion: number,
    cancel: AbortSignal,
    earlier?: readonly SpecFile[]
  ): Promise<FreshPlan | Refusal> => {
    const { provider, record, ledger } = ctx;

    if (cancel.aborted) {
      return cancelled();
    }

    const files = earlier ?? (await provider.specFiles(record.specRoot));
    const digest = specDigest(files);

    let plan: ProviderPlan;

    try {
      plan = earlier
        ? await provider.plan(record.specRoot, cancel, earlier)
        : await provider.plan(record.specRoot, cancel);
    } catch (err) {
      if (cancel.aborted) {
        return cancelled();
      }

      if (err instanceof InfraProviderError) {
        return refuse('plan_failed', err.message);
      }

      throw err;
    }

    if (cancel.aborted) {
      await provider.discard(plan.handle);

      return cancelled();
    }

    const digestAfter = earlier ? digest : specDigest(await provider.specFiles(record.specRoot));

    if (digestAfter !== digest) {
      await provider.discard(plan.handle);

      return refuse('plan_drifted', 'the spec changed while it was being planned');
    }

    const irreversible = plan.changes
      .filter((change) => change.actions.includes('delete'))
      .map((change) => sanitizeDisplayLine(change.address));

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

  const isRefusal = (value: object): value is Refusal =>
    'outcome' in value && value.outcome === 'refused';

  const cancelled = (): Refusal =>
    refuse('cancelled', 'the request was cancelled before anything was claimed');

  /**
   * A plan of the working spec, or of the spec an earlier revision holds: the plan a revert
   * to it would show, for a caller that wants to read it again before confirming. Either way
   * it is a read: the earlier spec is planned apart from the working tree, which it never
   * enters, so no other process and no kill can find it there.
   */
  const runPlan = async (
    ctx: StackContext,
    cancel: AbortSignal,
    targetRevision?: number
  ): Promise<ExecuteResult> => {
    const head = ctx.ledger.head();
    const stateVersion = head?.intent.seq ?? 0;

    if (targetRevision === undefined) {
      return planOnce();
    }

    const earlier = revisionSpec(ctx, targetRevision);

    if (isRefusal(earlier)) {
      return earlier;
    }

    return planOnce(earlier);

    async function planOnce(spec?: readonly SpecFile[]): Promise<ExecuteResult> {
      const fresh = await freshPlan(ctx, stateVersion, cancel, spec);

      if (isRefusal(fresh)) {
        return fresh;
      }

      await ctx.provider.discard(fresh.plan.handle);

      return { outcome: 'done', data: fresh.artifact };
    }
  };

  const runDrift = async (ctx: StackContext, cancel: AbortSignal): Promise<ExecuteResult> => {
    const entries = ctx.ledger.entries();
    const head = entries[entries.length - 1];
    const fresh = await freshPlan(ctx, head?.intent.seq ?? 0, cancel);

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

    const report: InfraDriftReport = {
      kind: 'infra_drift',
      stack: ctx.record.stack,
      status,
      plan: fresh.artifact,
    };

    return { outcome: 'done', data: report };
  };

  /**
   * Revert means "converge live state to the spec of revision N", not "undo apply N+1":
   * out-of-band changes make an inverse delta unknowable. This is revision N's spec, from the
   * ledger. It is planned apart from the working tree and written there only by a revert that
   * has claimed its sequence.
   */
  const revisionSpec = (ctx: StackContext, targetRevision: number): Refusal | SpecFile[] => {
    if (targetRevision < 1) {
      return refuse('unsupported', 'no_prior_revision: there is no spec before revision 1');
    }

    const target = ctx.ledger.read(targetRevision);

    if (!target) {
      return refuse('unsupported', `unknown_revision: ${targetRevision}`);
    }

    return ctx.ledger.readSpec(target.intent.manifest);
  };

  /**
   * The working spec, when a revert may overwrite it: some revision already holds it, so
   * nothing is lost. Otherwise a refusal.
   */
  const workingSpecHeld = async (ctx: StackContext): Promise<Refusal | SpecFile[]> => {
    const current = await ctx.provider.specFiles(ctx.record.specRoot);

    if (!ctx.ledger.holdsSpec(specDigest(current))) {
      return refuse(
        'spec_dirty',
        'the working spec has edits no revision holds; apply or discard them before reverting'
      );
    }

    return [...current];
  };

  const runMutation = async (
    ctx: StackContext,
    ref: ActionRef,
    op: Extract<Op, { op: 'infra_apply' | 'infra_revert' }>,
    cancel: AbortSignal,
    interrupt: AbortSignal
  ): Promise<ExecuteResult> => {
    const { ledger, provider, record } = ctx;
    const kind = op.op === 'infra_apply' ? 'apply' : 'revert';
    // An apply names its plan. A revert does not: its token is what binds it to one.
    const expectedHash = op.op === 'infra_apply' ? op.planHash : undefined;
    const targetRevision = op.op === 'infra_revert' ? op.targetRevision : undefined;

    // G2: one writer at a time. A writer that died mid-apply left an unknown outcome behind;
    // say so in the ledger before anything else moves.
    const head = ledger.head();
    const status = headStatus(record.stack, head);

    if (status === 'in_progress') {
      return refuse('owned_elsewhere', `sequence ${head?.intent.seq} is being applied`);
    }

    if (cancel.aborted) {
      return cancelled();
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

    // A mutation names the state it was decided on. Saying nothing is not saying "latest".
    if (ref.stateVersion !== stateVersion) {
      const asked =
        ref.stateVersion === undefined
          ? 'the request names no stateVersion'
          : `the request is for ${ref.stateVersion}`;

      return refuse('stale_state', `the stack is at ${stateVersion}, ${asked}`);
    }

    // A revert plans the earlier spec where the working tree cannot see it. Until it claims a
    // sequence it has written nothing, so every refusal, a cancel or a throw included, leaves
    // the tree as it was with nothing to put back.
    let earlier: readonly SpecFile[] | undefined;

    if (targetRevision !== undefined) {
      const spec = revisionSpec(ctx, targetRevision);

      if (isRefusal(spec)) {
        return spec;
      }

      const held = await workingSpecHeld(ctx);

      if (isRefusal(held)) {
        return held;
      }

      earlier = spec;
    }

    return proceed();

    async function proceed(): Promise<ExecuteResult> {
      const bindingFor = (hash: string): ConfirmBinding =>
        targetRevision === undefined
          ? { stack: record.stack, kind, planHash: hash, stateVersion }
          : { stack: record.stack, kind, planHash: hash, stateVersion, targetRevision };

      // G4: a presented token is spent here, before the plan, whatever happens next. What
      // it was minted for is compared below, once a fresh plan says what would run.
      const presented =
        typeof ref.confirmToken === 'string'
          ? presentConfirmToken(ctx.dir, ref.confirmToken, now())
          : null;

      // G5: never trust a stored plan. Plan again and compare.
      const fresh = await freshPlan(ctx, stateVersion, cancel, earlier);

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

        return { outcome: 'done', data: artifact };
      }

      // The token is bound to the plan that was shown. A ref that names the plan and one
      // that does not (a revert sent again as it was, with the token) are held to it alike.
      const confirmed = presented ? confirmProof(presented, bindingFor(artifact.planHash)) : null;

      if (!confirmed) {
        await provider.discard(plan.handle);

        const confirmToken = mintConfirmToken(
          ctx.dir,
          bindingFor(artifact.planHash),
          now(),
          confirmTtlMs
        );

        return {
          outcome: 'refused',
          reason: 'needs_confirmation',
          confirmToken,
          planHash: artifact.planHash,
          data: artifact,
        };
      }

      // The last moment a cancel counts. A caller that went away while the plan ran gets no
      // intent written in its name.
      if (cancel.aborted) {
        await provider.discard(plan.handle);

        return cancelled();
      }

      // The owner may have edited the working spec while the revert planned. Read it again
      // just before the claim: an edit no revision holds is never overwritten.
      const overwritten = earlier === undefined ? null : await workingSpecHeld(ctx);

      if (overwritten !== null && isRefusal(overwritten)) {
        await provider.discard(plan.handle);

        return overwritten;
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
        origin,
        confirm: confirmed,
      };

      if (!ledger.claim(intent)) {
        await provider.discard(plan.handle);

        return refuse('stale_state', `sequence ${seq} was claimed by another writer`);
      }

      // A: from here on the result always carries a receipt.
      const flight = flightKey(record.stack, seq);
      const receiptBase = {
        kind: 'infra',
        stack: record.stack,
        seq,
        op: op.op,
        planHash: artifact.planHash,
      } as const;

      inFlight.add(flight);

      // The provider runs in its own process group and can outlive this process. Its pid goes
      // in the ledger so the stack stays owned until it, too, is gone.
      const onChild = (pid: number): void => {
        try {
          ledger.recordChild({ seq, pid, processStart: processStart(pid) });
        } catch {
          // The apply is already running; failing to note its pid must not abandon it.
        }
      };

      let applied: { ok: boolean; log: string };

      try {
        // A claimed revert makes revision N's spec the working spec, then applies the plan
        // made from it. The owner commits the resulting diff; the authority never does.
        if (overwritten !== null) {
          restoreSpec(record.specRoot, fresh.files, overwritten);
        }

        applied = await provider.apply(plan.handle, { interrupt, onChild });
      } catch (err) {
        applied = { ok: false, log: err instanceof Error ? err.message : String(err) };
      }

      // O: record what happened. A failed apply may have changed some resources; there is no
      // automatic rollback, and the next plan diffs against whatever is live.
      try {
        ledger.conclude({
          seq,
          status: applied.ok ? 'applied' : 'failed',
          finishedAtMs: now(),
          ...(applied.ok ? {} : { detail: applied.log.slice(-4000) }),
          ...(!applied.ok && interrupt.aborted ? { interrupted: true as const } : {}),
        });
      } finally {
        inFlight.delete(flight);
      }

      await provider.discard(plan.handle);

      if (!applied.ok) {
        const receipt: InfraReceipt = { ...receiptBase, status: 'failed' };

        return {
          outcome: 'failed',
          reason: 'apply_failed',
          receipt,
          detail: sanitizeDisplayText(applied.log.slice(-4000)),
        };
      }

      const receipt: InfraReceipt = { ...receiptBase, status: 'applied' };

      return { outcome: 'done', receipt, data: artifact };
    }
  };

  /** Refs arrive as wire JSON, so their shape is checked, not assumed. */
  const validateInfraRef = (ref: ActionRef): Refusal | null => {
    const op = ref.op;

    // Display fields may be left out. One that is there still may not lie about the op.
    if (ref.actionId !== undefined && OP_TABLE[op.op].actionId !== ref.actionId) {
      return refuse('unsupported', 'the action id does not match the op');
    }

    const seen = ref.stateVersion;

    if (seen !== undefined && (!Number.isSafeInteger(seen) || seen < 0)) {
      return refuse('unsupported', 'stateVersion must be a non-negative integer');
    }

    if (op.op === 'infra_apply' && typeof op.planHash !== 'string') {
      return refuse('unsupported', 'infra_apply needs a planHash');
    }

    if (op.op === 'infra_revert' && !Number.isSafeInteger(op.targetRevision)) {
      return refuse('unsupported', 'infra_revert needs an integer targetRevision');
    }

    if (
      op.op === 'infra_plan' &&
      op.targetRevision !== undefined &&
      !Number.isSafeInteger(op.targetRevision)
    ) {
      return refuse('unsupported', 'infra_plan takes an integer targetRevision');
    }

    return null;
  };

  const execute = async (ref: ActionRef, runOpts: ExecuteOptions = {}): Promise<ExecuteResult> => {
    const op = ref?.op;
    const cancel = runOpts.cancel ?? never;
    const interrupt = runOpts.interrupt ?? never;

    if (!op || typeof op !== 'object' || !isOpKind(op.op) || !isInfraOp(op)) {
      return refuse('unsupported', 'only infrastructure ops are implemented');
    }

    const shapeRefusal = validateInfraRef(ref);

    if (shapeRefusal) {
      return shapeRefusal;
    }

    const target: unknown = ref.target;

    const names = (value: unknown): value is { kind: unknown; stack: unknown } =>
      typeof value === 'object' && value !== null && 'kind' in value && 'stack' in value;

    if (!names(target) || target.kind !== 'stack') {
      return refuse('unsupported', 'an infrastructure op needs a target of kind "stack"');
    }

    const ctx = resolveStack(target.stack);

    if (isRefusal(ctx)) {
      return ctx;
    }

    // Safety is read here from the op table; a client's idea of it is never read.
    const safety = OP_TABLE[op.op].safety;

    const stack = ctx.record.stack;

    if (safety.readOnly) {
      return onStack(stack, false, () =>
        op.op === 'infra_plan' ? runPlan(ctx, cancel, op.targetRevision) : runDrift(ctx, cancel)
      );
    }

    if (op.op === 'infra_apply' || op.op === 'infra_revert') {
      return onStack(stack, true, () => runMutation(ctx, ref, op, cancel, interrupt));
    }

    return refuse('unsupported');
  };

  const initStack = async (
    input: InitStackInput,
    initOpts: Pick<ExecuteOptions, 'cancel'> = {}
  ): Promise<{ record: StackRecord; log: string }> => {
    const provider = providers[input.provider];

    if (!provider) {
      throw new Error(`Unknown provider: ${input.provider}`);
    }

    const record = registerStack(stateDir, { ...input, nowMs: now() });

    if (!provider.init) {
      return { record, log: '' };
    }

    const initialized = await provider.init(record.specRoot, initOpts.cancel ?? never);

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

  const inspect = async (stack: string): Promise<StackStatus | null> => {
    const base = status(stack);
    const provider = base ? providers[base.stack.provider] : undefined;

    if (!base || !provider) {
      return base;
    }

    try {
      const files = await provider.specFiles(base.stack.specRoot);
      const ledger = new StackLedger(stackDir(stateDir, stack));

      return { ...base, specDirty: !ledger.holdsSpec(specDigest(files)) };
    } catch {
      // A spec root that cannot be read says nothing either way; the revert will say more.
      return base;
    }
  };

  return { execute, initStack, status, inspect };
}

function revisionView(entry: LedgerEntry, head: HeadStatus | null): InfraRevision {
  const { intent, outcome } = entry;

  // Only the head can still be running. An older sequence with no outcome was never settled.
  const unsettled = head === 'in_progress' || head === 'in_doubt' ? head : 'unknown';
  const status = outcome?.status ?? unsettled;

  return {
    seq: intent.seq,
    op: intent.kind === 'apply' ? 'infra_apply' : 'infra_revert',
    planHash: intent.planHash,
    status,
    startedAtMs: intent.startedAtMs,
    ...(outcome ? { finishedAtMs: outcome.finishedAtMs } : {}),
    ...(intent.targetRevision === undefined ? {} : { targetRevision: intent.targetRevision }),
    summary: intent.summary,
    changes: intent.changes.map(shownChange),
    ...(outcome?.interrupted ? { interrupted: true } : {}),
    // The ledger keeps the provider's log as it was; what is shown of it is cleaned here.
    ...(outcome?.detail === undefined ? {} : { detail: sanitizeDisplayText(outcome.detail) }),
    ...(intent.origin ? { surface: intent.origin.surface } : {}),
  };
}

/**
 * A stack's status as a surface sees it. The ledger's own records carry what the authority
 * needs to recover (pids, the spec manifest); none of that is promised to a client.
 */
export function stackStatusView(status: StackStatus): InfraStackStatus {
  const last = status.entries.length - 1;

  return {
    stack: status.stack,
    stateVersion: status.stateVersion,
    head: status.head,
    revisions: status.entries.map((entry, index) =>
      revisionView(entry, index === last ? status.head : null)
    ),
  };
}

/** Executes against the default authority (`AGENTIC_STATE_DIR` or `~/.agentic/state`). */
export function execute(ref: ActionRef, opts?: ExecuteOptions): Promise<ExecuteResult> {
  return createAuthority().execute(ref, opts);
}
