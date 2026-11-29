import type {
  Attention,
  Binding,
  BlobHandle,
  InfraPlanArtifact,
  ItemRef,
  SessionFact,
  SessionUri,
  SlotUri,
  StackUri,
} from './model.js';
import { redactForEgress, sanitizeDisplayText } from './sanitize.js';
import { makeStackUri } from './uri.js';
import type { CommandView, OutputView } from './view.js';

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
  | { readonly op: 'infra_plan' }
  | { readonly op: 'infra_apply'; readonly planHash: string }
  | {
      readonly op: 'infra_revert';
      /** Ledger revision whose spec the stack converges to. */
      readonly targetRevision: number;
      /** Hash of the plan the first revert step returned; absent on that first step. */
      readonly inversePlanHash?: string;
    }
  | { readonly op: 'infra_drift' };

export type InvokeTarget =
  | { readonly slot: SlotUri; readonly expectSession: SessionUri; readonly epoch: number }
  | { readonly session: SessionUri }
  | { readonly stack: string };

export type ActionSubject = ItemRef | SessionUri | StackUri;

/**
 * Wire-safe invocation reference. The authority re-resolves the target and recomputes safety
 * server-side; nothing here is trusted beyond naming what the caller wants.
 */
export interface ActionRef {
  readonly actionId: ActionId;
  readonly subject: ActionSubject;
  readonly target: InvokeTarget;
  readonly op: Op;
  /**
   * Version of the target's authority-owned state the caller saw: the fold version for a
   * session, the ledger sequence for a stack.
   */
  readonly stateVersion: number;
  /** Display tag for deduping buttons. The authority never compares it. */
  readonly argsHash: string;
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
      readonly cliArgv: readonly string[];
    };

export type ActionAvailability =
  { readonly ok: true } | { readonly ok: false; readonly reason: RefusalCode };

export interface ActionDescriptor {
  readonly id: ActionId;
  readonly label: string;
  readonly subject: ActionSubject;
  readonly availability: ActionAvailability;
  readonly effect: ActionEffect;
}

export type SendReceipt =
  | { readonly status: 'delivered'; readonly prompt: ItemRef }
  | { readonly status: 'queued' }
  | { readonly status: 'unconfirmed'; readonly sendId: string };

/** Proof that the authority claimed ledger sequence `seq` and ran the provider. */
export interface InfraReceipt {
  readonly status: 'applied' | 'apply_failed';
  readonly stack: string;
  readonly seq: number;
  readonly kind: 'apply' | 'revert';
  readonly planHash: string;
}

export type Receipt = SendReceipt | InfraReceipt;

/** Nothing was claimed and nothing ran. A refusal never carries a receipt. */
export interface ExecuteRefusal {
  readonly ok: false;
  readonly reason: RefusalCode;
  readonly confirmToken?: string;
  readonly detail?: string;
  readonly data?: unknown;
}

/**
 * The authority claimed a ledger sequence and the provider then failed. Some resources may
 * have changed, which is why this is not a refusal and always carries a receipt.
 */
export interface ExecuteApplyFailure {
  readonly ok: false;
  readonly reason: 'apply_failed';
  readonly receipt: InfraReceipt;
  readonly detail: string;
}

export type ExecuteResult =
  | { readonly ok: true; readonly receipt?: Receipt; readonly data?: unknown }
  | ExecuteRefusal
  | ExecuteApplyFailure;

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

    case 'invoke': {
      switch (effect.ref.op.op) {
        case 'diff':
          return {
            readOnly: true,
            destructive: false,
            idempotent: true,
            requiresConfirmation: false,
            sideEffect: 'none',
          };
        // Read-only for the infrastructure, but a plan runs provider binaries.
        case 'infra_plan':
        case 'infra_drift':
          return {
            readOnly: true,
            destructive: false,
            idempotent: true,
            requiresConfirmation: false,
            sideEffect: 'process_exec',
          };
        case 'send':
          return {
            readOnly: false,
            destructive: false,
            idempotent: false,
            requiresConfirmation: false,
            sideEffect: 'session_write',
          };
        case 'interrupt':
          return {
            readOnly: false,
            destructive: true,
            idempotent: true,
            requiresConfirmation: false,
            sideEffect: 'session_write',
          };
        case 'approve':
          return {
            readOnly: false,
            destructive: true,
            idempotent: false,
            requiresConfirmation: true,
            sideEffect: 'session_write',
          };
        case 'infra_apply':
        case 'infra_revert':
          return {
            readOnly: false,
            destructive: true,
            idempotent: false,
            requiresConfirmation: true,
            sideEffect: 'process_exec',
          };
        case 'resume':
        case 'fork':
          return {
            readOnly: false,
            destructive: false,
            idempotent: false,
            requiresConfirmation: false,
            sideEffect: 'process_exec',
          };
      }
    }
  }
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
  const subject: ItemRef = {
    session: session.uri,
    turnId: cmdView.turnId,
    itemId: cmdView.id,
  };
  const canCopy = caps.surface.has('clipboard');
  const hasOutput =
    outputView.preview.length > 0 ||
    outputView.fullHandle !== undefined ||
    (outputView.totalUnits ?? 0) > 0;

  const actions: ActionDescriptor[] = [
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
        rawAvailable: true,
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
        rawAvailable: true,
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

  return actions;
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
  const actions: ActionDescriptor[] = [];

  if (opts.lastAnswer) {
    const clean = sanitizeDisplayText(opts.lastAnswer);
    const spoken = redactForEgress(clean).text.slice(0, 1500);

    actions.push({
      id: 'lastAnswer',
      label: 'Read last answer',
      subject: session.uri,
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
      subject: session.uri,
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
      slot: opts.binding.slot,
      expectSession: opts.binding.session,
      epoch: opts.binding.epoch,
    };

    actions.push({
      id: 'focus',
      label: 'Focus terminal',
      subject: session.uri,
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
      subject: session.uri,
      availability: sendAvailability,
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'send',
          subject: session.uri,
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
      subject: session.uri,
      availability: runtime.has('interrupt') ? { ok: true } : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'interrupt',
          subject: session.uri,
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
    subject: session.uri,
    availability: runtime.has('resume') ? { ok: true } : { ok: false, reason: 'unsupported' },
    effect: {
      kind: 'invoke',
      ref: {
        actionId: 'resume',
        subject: session.uri,
        target: { session: session.uri },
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
    subject: session.uri,
    availability: runtime.has('fork') ? { ok: true } : { ok: false, reason: 'unsupported' },
    effect: {
      kind: 'invoke',
      ref: {
        actionId: 'fork',
        subject: session.uri,
        target: { session: session.uri },
        op: forkOp,
        stateVersion,
        argsHash: hashArgs(JSON.stringify(forkOp)),
      },
      cliArgv: forkArgvFor(session),
    },
  });

  return actions;
}

export interface ResolveInfraActionsOptions {
  readonly runtime?: ReadonlySet<RuntimeCap>;
  /** Ledger revision to offer as the revert target. Without it no revert action is offered. */
  readonly revertTo?: number;
}

function infraRef(actionId: ActionId, plan: InfraPlanArtifact, op: Op): ActionRef {
  const target: InvokeTarget = { stack: plan.stack };

  return {
    actionId,
    subject: makeStackUri(plan.stack),
    target,
    op,
    stateVersion: plan.stateVersion,
    argsHash: hashArgs(JSON.stringify({ target, op })),
  };
}

/**
 * Resolves the Infrastructure-as-Code actions (Invariant #13) for one plan. Apply binds the
 * plan's exact `planHash` and `stateVersion`. Every `cliArgv` goes through `ae infra`, never a
 * raw provider binary: advertising the imperative bypass would contradict the invariant.
 */
export function resolveInfraActions(
  plan: InfraPlanArtifact,
  opts: ResolveInfraActionsOptions = {}
): ActionDescriptor[] {
  const runtime = opts.runtime ?? new Set<RuntimeCap>();
  const subject = makeStackUri(plan.stack);
  const at = String(plan.stateVersion);

  const availabilityFor = (cap: RuntimeCap): ActionAvailability =>
    runtime.has(cap) ? { ok: true } : { ok: false, reason: 'unsupported' };

  const actions: ActionDescriptor[] = [
    {
      id: 'infraPlan',
      label: `Plan ${plan.stack}`,
      subject,
      availability: availabilityFor('infra_plan'),
      effect: {
        kind: 'invoke',
        ref: infraRef('infraPlan', plan, { op: 'infra_plan' }),
        cliArgv: ['ae', 'infra', 'plan', plan.stack],
      },
    },
    {
      id: 'infraApply',
      label: `Apply ${plan.stack} (+${plan.summary.add} ~${plan.summary.change} -${plan.summary.destroy})`,
      subject,
      availability: availabilityFor('infra_apply'),
      effect: {
        kind: 'invoke',
        ref: infraRef('infraApply', plan, { op: 'infra_apply', planHash: plan.planHash }),
        cliArgv: ['ae', 'infra', 'apply', plan.stack, '--plan', plan.planHash, '--at', at],
      },
    },
  ];

  if (opts.revertTo !== undefined) {
    const revision = opts.revertTo;

    actions.push({
      id: 'infraRevert',
      label: `Revert ${plan.stack} to revision ${revision}`,
      subject,
      availability: availabilityFor('infra_revert'),
      effect: {
        kind: 'invoke',
        ref: infraRef('infraRevert', plan, { op: 'infra_revert', targetRevision: revision }),
        cliArgv: ['ae', 'infra', 'revert', plan.stack, '--to', String(revision), '--at', at],
      },
    });
  }

  actions.push({
    id: 'infraDrift',
    label: `Check drift for ${plan.stack}`,
    subject,
    availability: availabilityFor('infra_drift'),
    effect: {
      kind: 'invoke',
      ref: infraRef('infraDrift', plan, { op: 'infra_drift' }),
      cliArgv: ['ae', 'infra', 'drift', plan.stack],
    },
  });

  return actions;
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
 * authority lives strictly in @agentic-sdk/node.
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
