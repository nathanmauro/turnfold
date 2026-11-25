import type {
  Attention,
  Binding,
  BlobHandle,
  InfraPlanArtifact,
  ItemRef,
  SessionFact,
  SessionUri,
  SlotUri,
} from './model.js';
import { redactForEgress, sanitizeDisplayText } from './sanitize.js';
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
  | 'plan_hash_mismatch'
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
  | {
      readonly op: 'infra_plan';
      readonly provider: string;
      readonly stack: string;
      readonly specPath: string;
    }
  | {
      readonly op: 'infra_apply';
      readonly provider: string;
      readonly stack: string;
      readonly specPath: string;
      readonly planHash: string;
    }
  | {
      readonly op: 'infra_revert';
      readonly provider: string;
      readonly stack: string;
      readonly specPath: string;
      readonly targetRevision: string;
      readonly planHash?: string;
    }
  | {
      readonly op: 'infra_drift';
      readonly provider: string;
      readonly stack: string;
      readonly specPath: string;
    };

export type InvokeTarget =
  | { readonly slot: SlotUri; readonly expectSession: SessionUri; readonly epoch: number }
  | { readonly session: SessionUri };

/** Wire-safe invocation reference. Authority re-resolves and recomputes safety server-side. */
export interface ActionRef {
  readonly actionId: ActionId;
  readonly subject: ItemRef | SessionUri;
  readonly stateVersion: number;
  readonly approvalItemId?: string;
  readonly planHash?: string;
  readonly argsHash: string;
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
      readonly target: InvokeTarget;
      readonly op: Op;
      readonly cliArgv: readonly string[];
    };

export type ActionAvailability =
  { readonly ok: true } | { readonly ok: false; readonly reason: RefusalCode };

export interface ActionDescriptor {
  readonly id: ActionId;
  readonly label: string;
  readonly subject: ItemRef | SessionUri;
  readonly availability: ActionAvailability;
  readonly effect: ActionEffect;
}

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
      switch (effect.op.op) {
        case 'diff':
        case 'infra_plan':
        case 'infra_drift':
          return {
            readOnly: true,
            destructive: false,
            idempotent: true,
            requiresConfirmation: false,
            sideEffect: 'none',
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
          stateVersion,
          argsHash: hashArgs(JSON.stringify(sendOp)),
        },
        target,
        op: sendOp,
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
          stateVersion,
          argsHash: hashArgs(JSON.stringify(interruptOp)),
        },
        target,
        op: interruptOp,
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
        stateVersion,
        argsHash: hashArgs(JSON.stringify(resumeOp)),
      },
      target: { session: session.uri },
      op: resumeOp,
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
        stateVersion,
        argsHash: hashArgs(JSON.stringify(forkOp)),
      },
      target: { session: session.uri },
      op: forkOp,
      cliArgv: forkArgvFor(session),
    },
  });

  return actions;
}

export interface ResolveInfraActionsOptions {
  readonly stateVersion?: number;
  readonly targetRevision?: string;
  readonly runtime?: ReadonlySet<RuntimeCap>;
}

/**
 * Resolves declarative Infrastructure-as-Code actions (Invariant #13) bound strictly
 * to the plan's exact `planHash` and `stateVersion`.
 */
export function resolveInfraActions(
  session: SessionFact,
  plan: InfraPlanArtifact,
  opts: ResolveInfraActionsOptions = {}
): ActionDescriptor[] {
  const runtime = opts.runtime ?? new Set<RuntimeCap>();
  const stateVersion = opts.stateVersion ?? 0;
  const target: InvokeTarget = { session: session.uri };
  const subject = plan.producedBy;

  const planOp: Op = {
    op: 'infra_plan',
    provider: plan.provider,
    stack: plan.stack,
    specPath: plan.specPath,
  };
  const applyOp: Op = {
    op: 'infra_apply',
    provider: plan.provider,
    stack: plan.stack,
    specPath: plan.specPath,
    planHash: plan.planHash,
  };
  const revertOp: Op = {
    op: 'infra_revert',
    provider: plan.provider,
    stack: plan.stack,
    specPath: plan.specPath,
    targetRevision: opts.targetRevision ?? 'HEAD~1',
    planHash: plan.planHash,
  };
  const driftOp: Op = {
    op: 'infra_drift',
    provider: plan.provider,
    stack: plan.stack,
    specPath: plan.specPath,
  };

  return [
    {
      id: 'infraPlan',
      label: `Plan ${plan.stack}`,
      subject,
      availability: runtime.has('infra_plan') ? { ok: true } : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'infraPlan',
          subject,
          stateVersion,
          argsHash: hashArgs(JSON.stringify(planOp)),
        },
        target,
        op: planOp,
        cliArgv:
          plan.provider === 'cockpit-svc'
            ? ['cockpit-svc', 'plan', plan.stack]
            : [plan.provider === 'terraform' ? 'terraform' : 'tofu', 'plan'],
      },
    },
    {
      id: 'infraApply',
      label: `Apply ${plan.stack} (+${plan.summary.add} ~${plan.summary.change} -${plan.summary.destroy})`,
      subject,
      availability: runtime.has('infra_apply')
        ? { ok: true }
        : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'infraApply',
          subject,
          stateVersion,
          planHash: plan.planHash,
          argsHash: hashArgs(JSON.stringify(applyOp)),
        },
        target,
        op: applyOp,
        cliArgv:
          plan.provider === 'cockpit-svc'
            ? ['cockpit-svc', 'up', plan.stack]
            : [plan.provider === 'terraform' ? 'terraform' : 'tofu', 'apply', plan.planHash],
      },
    },
    {
      id: 'infraRevert',
      label: `Revert ${plan.stack}`,
      subject,
      availability:
        runtime.has('infra_revert') && plan.reversible
          ? { ok: true }
          : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'infraRevert',
          subject,
          stateVersion,
          planHash: plan.planHash,
          argsHash: hashArgs(JSON.stringify(revertOp)),
        },
        target,
        op: revertOp,
        cliArgv:
          plan.provider === 'cockpit-svc'
            ? ['cockpit-svc', 'down', plan.stack]
            : [plan.provider === 'terraform' ? 'terraform' : 'tofu', 'apply', '-revert'],
      },
    },
    {
      id: 'infraDrift',
      label: `Check drift for ${plan.stack}`,
      subject,
      availability: runtime.has('infra_drift')
        ? { ok: true }
        : { ok: false, reason: 'unsupported' },
      effect: {
        kind: 'invoke',
        ref: {
          actionId: 'infraDrift',
          subject,
          stateVersion,
          argsHash: hashArgs(JSON.stringify(driftOp)),
        },
        target,
        op: driftOp,
        cliArgv:
          plan.provider === 'cockpit-svc'
            ? ['cockpit-svc', 'ls']
            : [plan.provider === 'terraform' ? 'terraform' : 'tofu', 'plan', '-detailed-exitcode'],
      },
    },
  ];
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
