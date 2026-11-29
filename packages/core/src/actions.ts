import type {
  Attention,
  Binding,
  BlobHandle,
  InfraDriftReport,
  InfraPlanArtifact,
  ItemRef,
  SessionFact,
  SessionUri,
  SlotUri,
  StackUri,
} from './model.js';
import { redactForEgress, sanitizeDisplayLine, sanitizeDisplayText } from './sanitize.js';
import { makeStackUri } from './uri.js';
import type { CommandView, OutputView } from './view.js';
import type { InfraStackStatus } from './wire.js';

export type ActionId =
  | 'copyCommand'
  | 'copyOutput'
  | 'copyOutputRaw'
  | 'explain'
  | 'open'
  | 'diff'
  | 'resume'
  | 'fork'
  | 'shareLink'
  | 'lastAnswer'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'infraPlan'
  | 'infraApply'
  | 'infraRevert'
  | 'infraDrift';

export type SurfaceCap =
  | 'clipboard'
  | 'blob_fetch'
  | 'open_editor'
  | 'diff_view'
  | 'pane_focus'
  | 'share_url'
  | 'voice_tts';

export type RuntimeCap =
  | 'commands'
  | 'full_output'
  | 'last_answer'
  | 'diff'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'resume'
  | 'fork'
  | 'infra_plan'
  | 'infra_apply'
  | 'infra_revert'
  | 'infra_drift';

export type RefusalCode =
  | 'no_binding'
  | 'stale_binding'
  | 'owned_elsewhere'
  | 'prompt_open'
  | 'composer_dirty'
  | 'needs_confirmation'
  | 'unsupported'
  | 'no_output'
  | 'missing_surface_cap'
  // The target's state moved since the ref was made (for a stack: another apply landed).
  | 'stale_state'
  // A fresh plan no longer matches the bound planHash: the spec or the live state changed.
  | 'plan_drifted'
  // The working spec has edits no ledger revision holds, so a revert would lose them.
  | 'spec_dirty'
  // The provider could not produce a plan. Nothing was changed.
  | 'plan_failed'
  // The caller went away or asked to stop before anything was claimed. Nothing was changed.
  | 'cancelled'
  | 'imperative_infra_mutation';

export interface Safety {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly requiresConfirmation: boolean;
  readonly sideEffect: 'none' | 'clipboard' | 'navigation' | 'session_write' | 'process_exec';
}

export type Op =
  | { readonly op: 'send'; readonly text: string }
  | { readonly op: 'interrupt' }
  | {
      readonly op: 'approve';
      readonly optionId: string;
      readonly approvalItemId: string;
      readonly promptHash: string;
    }
  | { readonly op: 'resume' }
  | { readonly op: 'fork'; readonly fromTurnId?: string }
  | { readonly op: 'diff' }
  // The stack lives on the target; provider and spec root never cross the wire.
  | {
      readonly op: 'infra_plan';
      /** Plan the spec of this ledger revision, as a revert to it would, not the working one. */
      readonly targetRevision?: number;
    }
  | { readonly op: 'infra_apply'; readonly planHash: string }
  | {
      readonly op: 'infra_revert';
      /** Ledger revision whose spec the stack converges to. */
      readonly targetRevision: number;
    }
  | { readonly op: 'infra_drift' };

/**
 * What the authority resolves and acts on. `kind` says which of the three it is; a reader
 * never has to guess from which properties are present.
 */
export type InvokeTarget =
  | {
      readonly kind: 'slot';
      readonly slot: SlotUri;
      readonly expectSession: SessionUri;
      readonly epoch: number;
    }
  | { readonly kind: 'session'; readonly session: SessionUri }
  | { readonly kind: 'stack'; readonly stack: string };

/** What an action is about, for display and for grouping buttons. No gate reads it. */
export type ActionSubject =
  | { readonly kind: 'item'; readonly ref: ItemRef }
  | { readonly kind: 'session'; readonly uri: SessionUri }
  | { readonly kind: 'stack'; readonly uri: StackUri };

/**
 * Wire-safe invocation reference. The authority re-resolves the target and recomputes safety
 * server-side; nothing here is trusted beyond naming what the caller wants.
 *
 * A ref round-trips verbatim: a caller sends back exactly the object a descriptor carried,
 * adding only `confirmToken`. It never rebuilds one from parts it understood.
 */
/**
 * `target` and `op` are the whole of a ref. A descriptor's ref carries the rest for display;
 * a caller that names a stack itself may leave it out.
 */
export interface ActionRef {
  /** For display. When present it must be the action the op belongs to. */
  readonly actionId?: ActionId;
  /** For display. No gate reads it. */
  readonly subject?: ActionSubject;
  readonly target: InvokeTarget;
  readonly op: Op;
  /**
   * Version of the target's authority-owned state the caller saw: the fold version for a
   * session, the ledger sequence for a stack. A mutating op is refused without it.
   */
  readonly stateVersion?: number;
  /** Display tag for deduping buttons. The authority never compares it. */
  readonly argsHash?: string;
  /**
   * Set by the surface that issued the ref, never by a caller. A ref that carries one must
   * come back equal to what was issued, `confirmToken` apart (`sealRef` in the node package).
   */
  readonly seal?: string;
  /** Server-issued, single-use. Proves that what was confirmed is what runs. */
  readonly confirmToken?: string;
}

export type ActionEffect =
  | {
      readonly kind: 'copy';
      readonly inline: string;
      readonly fullHandle?: BlobHandle;
      readonly complete: boolean;
      readonly rawAvailable: boolean;
    }
  | {
      readonly kind: 'open_location';
      readonly path: string;
      readonly line?: number;
    }
  | {
      readonly kind: 'navigate';
      readonly target: SessionUri | SlotUri;
      readonly fallbackCopyText: string;
    }
  | {
      readonly kind: 'present_text';
      readonly title: string;
      readonly text: string;
      readonly spokenText?: string;
    }
  | {
      readonly kind: 'invoke';
      readonly ref: ActionRef;
      /** The same request as a command line. Absent when the surface has none for it. */
      readonly cliArgv?: readonly string[];
    };

export type ActionAvailability =
  { readonly ok: true } | { readonly ok: false; readonly reason: RefusalCode };

export interface ActionDescriptor {
  readonly id: ActionId;
  readonly label: string;
  readonly subject: ActionSubject;
  readonly availability: ActionAvailability;
  readonly effect: ActionEffect;
  /**
   * What running the action can do, for a surface to show. It is `safetyOf(effect)`, stated
   * so a caller in another language does not need the table. The authority never reads it.
   */
  readonly safety: Safety;
}

/** A descriptor before its safety is looked up. */
type ActionDraft = Omit<ActionDescriptor, 'safety'>;

export interface SendReceipt {
  readonly kind: 'send';
  readonly status: 'delivered' | 'queued' | 'unconfirmed';
  /** The prompt item the text became. Present when `status` is `delivered`. */
  readonly prompt?: ItemRef;
  /** Names the send so a later read can settle it. Present when `status` is `unconfirmed`. */
  readonly sendId?: string;
}

/** Proof that the authority claimed ledger sequence `seq` and ran the provider. */
export interface InfraReceipt {
  readonly kind: 'infra';
  readonly stack: string;
  readonly seq: number;
  readonly op: 'infra_apply' | 'infra_revert';
  readonly planHash: string;
  /** What the ledger recorded for `seq`. */
  readonly status: 'applied' | 'failed';
}

export type Receipt = SendReceipt | InfraReceipt;

/** What an op hands back besides a receipt. `kind` says which. */
export type ExecuteData = InfraPlanArtifact | InfraDriftReport;

export type ExecuteDataKind = ExecuteData['kind'];

/**
 * The op ran. A receipt is present exactly when something was claimed: a read, or an apply
 * that found nothing to change, has none.
 */
export interface ExecuteDone {
  readonly outcome: 'done';
  readonly receipt?: Receipt;
  readonly data?: ExecuteData;
  /** The transport left `data` out to fit its response limit. Ask again with a read. */
  readonly dataOmitted?: boolean;
  /** What the surface that answered offers next for the same target. See `resolveStackActions`. */
  readonly actions?: readonly ActionDescriptor[];
}

/** Nothing was claimed and nothing ran. A refusal never carries a receipt. */
export interface ExecuteRefusal {
  readonly outcome: 'refused';
  readonly reason: RefusalCode;
  readonly detail?: string;
  readonly confirmToken?: string;
  /**
   * The plan the refusal is about: the one `confirmToken` is bound to, or with
   * `plan_drifted` the plan as it is now. It is here even when `data` had to be left out.
   */
  readonly planHash?: string;
  readonly data?: ExecuteData;
  readonly dataOmitted?: boolean;
  /**
   * What the surface that answered offers next. When the refusal shows a plan, the apply or
   * revert here names that plan: it is the ref to send back, with `confirmToken` added.
   */
  readonly actions?: readonly ActionDescriptor[];
}

export type FailureCode = 'apply_failed';

/**
 * Something was claimed and then went wrong. Some of it may have taken effect, which is why
 * this is not a refusal and always carries a receipt.
 */
export interface ExecuteFailure {
  readonly outcome: 'failed';
  readonly reason: FailureCode;
  readonly receipt: Receipt;
  readonly detail: string;
}

/**
 * `outcome` is the whole classification: `reason` explains it and may gain values, so a
 * caller branches on `outcome` and only ever displays or matches `reason`.
 */
export type ExecuteResult = ExecuteDone | ExecuteRefusal | ExecuteFailure;

const READ_SAFETY = {
  readOnly: true,
  destructive: false,
  idempotent: true,
  requiresConfirmation: false,
} as const;

/** What one op is: the action that names it, how safe it is, and what `data` it returns. */
export interface OpSpec {
  readonly actionId: ActionId;
  readonly safety: Safety;
  readonly data: ExecuteDataKind | null;
}

/**
 * The one table of ops. Safety, the read-only and mutating lists, the action an op belongs
 * to and the shape of its `data` are all read from here, so they cannot disagree.
 */
export const OP_TABLE = {
  send: {
    actionId: 'send',
    safety: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      requiresConfirmation: false,
      sideEffect: 'session_write',
    },
    data: null,
  },
  interrupt: {
    actionId: 'interrupt',
    safety: {
      readOnly: false,
      destructive: true,
      idempotent: true,
      requiresConfirmation: false,
      sideEffect: 'session_write',
    },
    data: null,
  },
  approve: {
    actionId: 'approve',
    safety: {
      readOnly: false,
      destructive: true,
      idempotent: false,
      requiresConfirmation: true,
      sideEffect: 'session_write',
    },
    data: null,
  },
  resume: {
    actionId: 'resume',
    safety: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      requiresConfirmation: false,
      sideEffect: 'process_exec',
    },
    data: null,
  },
  fork: {
    actionId: 'fork',
    safety: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      requiresConfirmation: false,
      sideEffect: 'process_exec',
    },
    data: null,
  },
  diff: {
    actionId: 'diff',
    safety: { ...READ_SAFETY, sideEffect: 'none' },
    data: null,
  },
  // Read-only for the infrastructure, but a plan runs provider binaries.
  infra_plan: {
    actionId: 'infraPlan',
    safety: { ...READ_SAFETY, sideEffect: 'process_exec' },
    data: 'infra_plan',
  },
  infra_apply: {
    actionId: 'infraApply',
    safety: {
      readOnly: false,
      destructive: true,
      idempotent: false,
      requiresConfirmation: true,
      sideEffect: 'process_exec',
    },
    data: 'infra_plan',
  },
  infra_revert: {
    actionId: 'infraRevert',
    safety: {
      readOnly: false,
      destructive: true,
      idempotent: false,
      requiresConfirmation: true,
      sideEffect: 'process_exec',
    },
    data: 'infra_plan',
  },
  infra_drift: {
    actionId: 'infraDrift',
    safety: { ...READ_SAFETY, sideEffect: 'process_exec' },
    data: 'infra_drift',
  },
} as const satisfies Readonly<Record<Op['op'], OpSpec>>;

export type OpKind = Op['op'];

type OpsWhereReadOnly<Flag extends boolean> = {
  [K in OpKind]: (typeof OP_TABLE)[K]['safety']['readOnly'] extends Flag ? K : never;
}[OpKind];

export type ReadOnlyOpKind = OpsWhereReadOnly<true>;

export type MutatingOpKind = OpsWhereReadOnly<false>;

const OP_KINDS = Object.keys(OP_TABLE) as OpKind[];

export function isOpKind(value: unknown): value is OpKind {
  return typeof value === 'string' && Object.hasOwn(OP_TABLE, value);
}

/** Ops that change nothing. A server always carries these. */
export const READ_ONLY_OPS: readonly ReadOnlyOpKind[] = OP_KINDS.filter(
  (kind): kind is ReadOnlyOpKind => OP_TABLE[kind].safety.readOnly
);

/** Ops a server carries only when its parent spawned it with `--allow <op>`. */
export const MUTATING_OPS: readonly MutatingOpKind[] = OP_KINDS.filter(
  (kind): kind is MutatingOpKind => !OP_TABLE[kind].safety.readOnly
);

/** Deterministic non-cryptographic FNV-1a 32-bit hex tag for ActionRef args binding. */
function hashArgs(input: string): string {
  let hash = 0x811c9dc5;

  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Static safety table derived strictly from the effect shape.
 * Safety is never read from untrusted wire JSON.
 */
export function safetyOf(effect: ActionEffect): Safety {
  switch (effect.kind) {
    case 'copy':
      return {
        readOnly: true,
        destructive: false,
        idempotent: true,
        requiresConfirmation: false,
        sideEffect: 'clipboard',
      };
    case 'open_location':
    case 'navigate':
      return {
        readOnly: true,
        destructive: false,
        idempotent: true,
        requiresConfirmation: false,
        sideEffect: 'navigation',
      };
    case 'present_text':
      return {
        readOnly: true,
        destructive: false,
        idempotent: true,
        requiresConfirmation: false,
        sideEffect: 'none',
      };

    case 'invoke':
      return OP_TABLE[effect.ref.op.op].safety;
  }
}

/**
 * Every action a surface is handed passes here. A label is shown as it is, on one line, so it
 * carries no control character whatever went into it.
 */
function withSafety(draft: ActionDraft): ActionDescriptor {
  return { ...draft, label: sanitizeDisplayLine(draft.label), safety: safetyOf(draft.effect) };
}

export interface ActionCapabilitySnapshot {
  readonly surface: ReadonlySet<SurfaceCap>;
  readonly runtime?: ReadonlySet<RuntimeCap>;
}

function buildExplainText(cmd: CommandView): string {
  const lines: string[] = [
    `Command: ${sanitizeDisplayText(cmd.command)}`,
    `Program: ${cmd.subcommand ? `${cmd.program} ${cmd.subcommand}` : cmd.program}`,
    `Risk: ${cmd.risk}${cmd.riskReasons.length > 0 ? ` (${cmd.riskReasons.join(', ')})` : ''}`,
    `State: ${cmd.stateLabel}${cmd.exitCode !== null ? ` (exit ${cmd.exitCode})` : ''}`,
  ];

  if (cmd.effectiveCwd) {
    lines.push(`Effective CWD: ${sanitizeDisplayText(cmd.effectiveCwd)}`);
  }

  if (cmd.whatItIs.source !== 'none') {
    lines.push(`Summary (${cmd.whatItIs.source}): ${cmd.whatItIs.text}`);
  }

  if (cmd.chainedSegments > 1 || cmd.hasSubstitution) {
    lines.push(
      `Chained segments: ${cmd.chainedSegments}${cmd.hasSubstitution ? ' (contains shell substitution)' : ''}`
    );
  }

  return lines.join('\n');
}

export function resolveCommandActions(
  session: SessionFact,
  cmdView: CommandView,
  outputView: OutputView,
  caps: ActionCapabilitySnapshot
): ActionDescriptor[] {
  const subject: ActionSubject = {
    kind: 'item',
    ref: { session: session.uri, turnId: cmdView.turnId, itemId: cmdView.id },
  };
  const canCopy = caps.surface.has('clipboard');
  const hasOutput =
    outputView.preview.length > 0 ||
    outputView.fullHandle !== undefined ||
    (outputView.totalUnits ?? 0) > 0;

  const actions: ActionDraft[] = [
    {
      id: 'copyCommand',
      label: 'Copy command',
      subject,
      availability: canCopy ? { ok: true } : { ok: false, reason: 'missing_surface_cap' },
      effect: {
        kind: 'copy',
        // Always copy the raw command (sanitized of terminal escape attacks), never label!
        inline: sanitizeDisplayText(cmdView.command),
        complete: true,
        rawAvailable: false,
      },
    },
    {
      id: 'copyOutput',
      label: outputView.complete ? 'Copy output' : 'Copy output (full)',
      subject,
      availability: !canCopy
        ? { ok: false, reason: 'missing_surface_cap' }
        : !hasOutput
          ? { ok: false, reason: 'no_output' }
          : { ok: true },
      effect: {
        kind: 'copy',
        inline: sanitizeDisplayText(outputView.preview),
        ...(outputView.fullHandle ? { fullHandle: outputView.fullHandle } : {}),
        complete: outputView.complete,
        // The raw form is read through the handle, so without one there is none to offer.
        rawAvailable: outputView.fullHandle !== undefined,
      },
    },
    {
      id: 'explain',
      label: 'Explain command',
      subject,
      availability: { ok: true },
      effect: {
        kind: 'present_text',
        title: cmdView.whatItIs.text || cmdView.label,
        text: buildExplainText(cmdView),
        spokenText: redactForEgress(cmdView.whatItIs.text || cmdView.label).text,
      },
    },
  ];

  return actions.map(withSafety);
}

export interface ResolveSessionActionsOptions {
  readonly binding?: Binding;
  readonly attention?: Attention;
  readonly lastAnswer?: string;
  readonly surfaceLink?: string;
  readonly stateVersion?: number;
  readonly surface: ReadonlySet<SurfaceCap>;
  readonly runtime?: ReadonlySet<RuntimeCap>;
}

function resumeArgvFor(session: SessionFact): readonly string[] {
  if (session.harness === 'claude') {
    return ['claude', '--resume', session.nativeId];
  }

  if (session.harness === 'codex') {
    return ['codex', 'resume', session.nativeId];
  }

  return ['ae', 'commands', session.nativeId];
}

function forkArgvFor(session: SessionFact): readonly string[] {
  if (session.harness === 'claude') {
    return ['claude', '--resume', session.nativeId, '--fork-session'];
  }

  if (session.harness === 'codex') {
    return ['codex', 'fork', session.nativeId];
  }

  return ['ae', 'commands', session.nativeId];
}

export function resolveSessionActions(
  session: SessionFact,
  opts: ResolveSessionActionsOptions
): ActionDescriptor[] {
  const runtime = opts.runtime ?? new Set<RuntimeCap>();
  const stateVersion = opts.stateVersion ?? 0;
  const subject: ActionSubject = { kind: 'session', uri: session.uri };
  const sessionTarget: InvokeTarget = { kind: 'session', session: session.uri };
  const actions: ActionDraft[] = [];

  if (opts.lastAnswer) {
    const clean = sanitizeDisplayText(opts.lastAnswer);
    const spoken = redactForEgress(clean).text.slice(0, 1500);

    actions.push({
      id: 'lastAnswer',
      label: 'Read last answer',
      subject,
      availability: { ok: true },
      effect: {
        kind: 'present_text',
        title: sanitizeDisplayText(session.title.text),
        text: clean,
        spokenText: spoken,
      },
    });
  }

  if (opts.surfaceLink) {
    actions.push({
      id: 'shareLink',
      label: 'Copy link',
      subject,
      availability: opts.surface.has('clipboard')
        ? { ok: true }
        : { ok: false, reason: 'missing_surface_cap' },
      effect: {
        kind: 'copy',
        inline: redactForEgress(opts.surfaceLink).text,
        complete: true,
        rawAvailable: false,
      },
    });
  }

  if (opts.binding) {
    const target: InvokeTarget = {
      kind: 'slot',
      slot: opts.binding.slot,
      expectSession: opts.binding.session,
      epoch: opts.binding.epoch,
    };

    actions.push({
      id: 'focus',
      label: 'Focus terminal',
      subject,
      availability:
        opts.surface.has('pane_focus') || runtime.has('focus')
          ? { ok: true }
          : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'navigate',
        target: opts.binding.slot,
        fallbackCopyText: opts.binding.slot,
      },
    });

    const isBlocked = opts.attention?.state === 'blocked';
    const sendAvailability: ActionAvailability = !runtime.has('send')
      ? { ok: false, reason: 'unsupported' }
      : isBlocked
        ? { ok: false, reason: 'prompt_open' }
        : { ok: true };

    const sendOp: Op = { op: 'send', text: '' };

    actions.push({
      id: 'send',
      label: 'Send message',
      subject,
      availability: sendAvailability,
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'send',
          subject,
          target,
          op: sendOp,
          stateVersion,
          argsHash: hashArgs(JSON.stringify(sendOp)),
        },
        cliArgv: ['ae', 'send', session.nativeId],
      },
    });

    const interruptOp: Op = { op: 'interrupt' };

    actions.push({
      id: 'interrupt',
      label: 'Interrupt turn',
      subject,
      availability: runtime.has('interrupt') ? { ok: true } : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'interrupt',
          subject,
          target,
          op: interruptOp,
          stateVersion,
          argsHash: hashArgs(JSON.stringify(interruptOp)),
        },
        cliArgv: ['ae', 'interrupt', session.nativeId],
      },
    });
  }

  const resumeOp: Op = { op: 'resume' };

  actions.push({
    id: 'resume',
    label: 'Resume session',
    subject,
    availability: runtime.has('resume') ? { ok: true } : { ok: false, reason: 'unsupported' },
    effect: {
      kind: 'invoke',
      ref: {
        actionId: 'resume',
        subject,
        target: sessionTarget,
        op: resumeOp,
        stateVersion,
        argsHash: hashArgs(JSON.stringify(resumeOp)),
      },
      cliArgv: resumeArgvFor(session),
    },
  });

  const forkOp: Op = { op: 'fork' };

  actions.push({
    id: 'fork',
    label: 'Fork session',
    subject,
    availability: runtime.has('fork') ? { ok: true } : { ok: false, reason: 'unsupported' },
    effect: {
      kind: 'invoke',
      ref: {
        actionId: 'fork',
        subject,
        target: sessionTarget,
        op: forkOp,
        stateVersion,
        argsHash: hashArgs(JSON.stringify(forkOp)),
      },
      cliArgv: forkArgvFor(session),
    },
  });

  return actions.map(withSafety);
}

export interface ResolveInfraActionsOptions {
  readonly runtime?: ReadonlySet<RuntimeCap>;
  /** Ledger revision to offer as the revert target. Without it no revert action is offered. */
  readonly revertTo?: number;
}

/**
 * A revert to offer. The ref is the same before and after its plan has been shown: the
 * confirm token, not the ref, is what binds the second step to that plan.
 */
export interface RevertOffer {
  /** Ledger revision whose spec the stack converges to. */
  readonly targetRevision: number;
}

export interface ResolveStackActionsOptions {
  readonly runtime?: ReadonlySet<RuntimeCap>;
  /**
   * A plan of the working spec. Applying it is offered when it would change something and it
   * was made at the state the stack is in. Never the plan a revert showed: that one is of a
   * spec that is not in the working tree, and belongs in `revert`.
   */
  readonly plan?: InfraPlanArtifact;
  /** The revert to offer. Default: back to `revertTargetOf(status)`, when there is one. */
  readonly revert?: RevertOffer;
  /**
   * The working spec has edits no revision holds. A revert would be refused `spec_dirty`, so
   * it is shown as unavailable for that reason instead of offered.
   */
  readonly specDirty?: boolean;
}

type InfraOp = Extract<Op, { op: `infra_${string}` }>;

/** Everything the four infra descriptors are built from. */
interface InfraOffer {
  readonly stack: string;
  readonly stateVersion: number;
  readonly runtime: ReadonlySet<RuntimeCap>;
  /** Another writer holds the stack: nothing that mutates can be offered until it is done. */
  readonly busy: boolean;
  /** A revert would overwrite edits no revision holds. */
  readonly specDirty: boolean;
  readonly plan?: InfraPlanArtifact;
  readonly revert?: RevertOffer;
}

function infraRef(offer: InfraOffer, actionId: ActionId, op: Op): ActionRef {
  const target: InvokeTarget = { kind: 'stack', stack: offer.stack };

  return {
    actionId,
    subject: { kind: 'stack', uri: makeStackUri(offer.stack) },
    target,
    op,
    stateVersion: offer.stateVersion,
    argsHash: hashArgs(JSON.stringify({ target, op })),
  };
}

/**
 * The descriptors for one stack, in the order a surface shows them. Every `cliArgv` goes
 * through `ae infra`, never a raw provider binary: advertising the imperative bypass would
 * contradict Invariant #13.
 */
function infraActions(offer: InfraOffer): ActionDescriptor[] {
  const { stack, plan, revert } = offer;
  const subject: ActionSubject = { kind: 'stack', uri: makeStackUri(stack) };
  const at = String(offer.stateVersion);

  // An infra op and the runtime capability to run it carry one name.
  const availabilityFor = (op: InfraOp['op']): ActionAvailability => {
    if (!offer.runtime.has(op)) {
      return { ok: false, reason: 'unsupported' };
    }

    if (offer.busy && !OP_TABLE[op].safety.readOnly) {
      return { ok: false, reason: 'owned_elsewhere' };
    }

    return op === 'infra_revert' && offer.specDirty
      ? { ok: false, reason: 'spec_dirty' }
      : { ok: true };
  };

  const describe = (
    id: ActionId,
    label: string,
    op: InfraOp,
    cliArgv: readonly string[]
  ): ActionDraft => ({
    id,
    label,
    subject,
    availability: availabilityFor(op.op),
    effect: { kind: 'invoke', ref: infraRef(offer, id, op), cliArgv },
  });

  const actions: ActionDraft[] = [
    describe('infraPlan', `Plan ${stack}`, { op: 'infra_plan' }, ['ae', 'infra', 'plan', stack]),
  ];

  // An apply of a plan that changes nothing claims nothing, so it is not a thing to offer.
  if (plan && plan.changes.length > 0) {
    const { add, change, destroy } = plan.summary;

    actions.push(
      describe(
        'infraApply',
        `Apply ${stack} (+${add} ~${change} -${destroy})`,
        { op: 'infra_apply', planHash: plan.planHash },
        ['ae', 'infra', 'apply', stack, '--plan', plan.planHash, '--at', at]
      )
    );
  }

  if (revert) {
    const { targetRevision } = revert;
    const to = String(targetRevision);

    actions.push(
      describe(
        'infraRevert',
        `Revert ${stack} to revision ${to}`,
        { op: 'infra_revert', targetRevision },
        ['ae', 'infra', 'revert', stack, '--to', to, '--at', at]
      )
    );
  }

  actions.push(
    describe('infraDrift', `Check drift for ${stack}`, { op: 'infra_drift' }, [
      'ae',
      'infra',
      'drift',
      stack,
    ])
  );

  return actions.map(withSafety);
}

/**
 * Resolves the Infrastructure-as-Code actions (Invariant #13) for one plan, by a caller that
 * holds nothing but the plan. Apply binds the plan's exact `planHash` and `stateVersion`.
 */
export function resolveInfraActions(
  plan: InfraPlanArtifact,
  opts: ResolveInfraActionsOptions = {}
): ActionDescriptor[] {
  return infraActions({
    stack: plan.stack,
    stateVersion: plan.stateVersion,
    runtime: opts.runtime ?? new Set<RuntimeCap>(),
    busy: false,
    // A caller with only a plan knows nothing of the working spec; the revert will say.
    specDirty: false,
    plan,
    ...(opts.revertTo === undefined ? {} : { revert: { targetRevision: opts.revertTo } }),
  });
}

/**
 * The revision a revert is offered to: the last one that applied before the stack got to
 * where it is. With an applied head that is the applied revision before it; with a head
 * that failed or has no outcome it is the last revision known to be good.
 */
export function revertTargetOf(status: InfraStackStatus): number | undefined {
  const applied = status.revisions.filter((revision) => revision.status === 'applied');
  const head = status.revisions.at(-1);
  const headApplied = head !== undefined && head === applied.at(-1);

  return applied.at(headApplied ? -2 : -1)?.seq;
}

/**
 * Resolves what can be done about a stack as its ledger stands: plan, check drift, revert to
 * the revision before, and, given a plan of the working spec, apply exactly that plan. This
 * is what a server puts in `actions`, so a client has no ref to write but the first one.
 *
 * Every ref names the state in `status`. A plan made at another state is not offered: an
 * apply of it could only be refused as stale.
 */
export function resolveStackActions(
  status: InfraStackStatus,
  opts: ResolveStackActionsOptions = {}
): ActionDescriptor[] {
  const stack = status.stack.stack;
  const { plan } = opts;
  const planIsCurrent = plan?.stack === stack && plan.stateVersion === status.stateVersion;
  const revertTo = revertTargetOf(status);
  const revert = opts.revert ?? (revertTo === undefined ? undefined : { targetRevision: revertTo });

  return infraActions({
    stack,
    stateVersion: status.stateVersion,
    runtime: opts.runtime ?? new Set<RuntimeCap>(),
    busy: status.head === 'in_progress',
    specDirty: opts.specDirty === true,
    ...(plan && planIsCurrent ? { plan } : {}),
    ...(revert ? { revert } : {}),
  });
}

export interface LocalActionHost {
  copyText?(text: string): Promise<void> | void;
  openLocation?(path: string, line?: number): Promise<void> | void;
  navigate?(target: string, fallbackCopyText: string): Promise<void> | void;
  presentText?(title: string, text: string, spokenText?: string): Promise<void> | void;
}

export type LocalEffectResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'requires_node_authority' | 'unsupported_host_effect' };

/**
 * Runs pure local UI effects on a surface host. Refuses `invoke` effects because
 * authority lives strictly in @nathanmauro/agentic-sdk-node.
 */
export async function runLocalEffect(
  effect: ActionEffect,
  host: LocalActionHost
): Promise<LocalEffectResult> {
  switch (effect.kind) {
    case 'copy':
      if (!host.copyText) {
        return { ok: false, reason: 'unsupported_host_effect' };
      }

      await host.copyText(sanitizeDisplayText(effect.inline));

      return { ok: true };

    case 'open_location':
      if (!host.openLocation) {
        return { ok: false, reason: 'unsupported_host_effect' };
      }

      await host.openLocation(effect.path, effect.line);

      return { ok: true };

    case 'navigate':
      if (!host.navigate) {
        return { ok: false, reason: 'unsupported_host_effect' };
      }

      await host.navigate(effect.target, effect.fallbackCopyText);

      return { ok: true };

    case 'present_text':
      if (!host.presentText) {
        return { ok: false, reason: 'unsupported_host_effect' };
      }

      await host.presentText(effect.title, effect.text, effect.spokenText);

      return { ok: true };

    case 'invoke':
      return { ok: false, reason: 'requires_node_authority' };
  }
}
