import {
  type ActionRef,
  type ExecuteRefusal,
  type ExecuteResult,
  type InfraPlanArtifact,
  type Op,
  SCHEMA_VERSION,
  encodeWireJson,
  isValidStackId,
  makeStackUri,
  sanitizeDisplayText,
} from '@nathanmauro/agentic-sdk-core';
import {
  type Authority,
  createAuthority,
  stackStatusResult,
  withNextActions,
} from '@nathanmauro/agentic-sdk-node';
import type { CliIo } from './cli.js';

/**
 * `ae infra`: the command-line face of the infrastructure lifecycle. Every verb builds an
 * `ActionRef` and hands it to the node authority, the same contract a sidebar or phone
 * surface uses, so the CLI has no path to infrastructure that skips the gates.
 */

export interface InfraCliOptions {
  /** Tests inject an authority with a fake provider and a scratch state dir. */
  readonly authority?: Authority;
  /** Aborted by the first stop signal: nothing that has not claimed a sequence goes on. */
  readonly cancel?: AbortSignal;
  /** Aborted by a repeated stop signal: the provider is asked to stop at a safe point. */
  readonly interrupt?: AbortSignal;
}

export const INFRA_EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  needsConfirmation: 3,
  refused: 4,
  notInSync: 5,
} as const;

const VALUE_FLAGS = new Set([
  'stack',
  'provider',
  'spec',
  'plan',
  'at',
  'to',
  'confirm',
  'revision',
]);

export const INFRA_USAGE = [
  '  ae infra init --stack <id> --provider terraform|opentofu --spec <dir>',
  '  ae infra plan <stack> [--revision <revision>] [--json]',
  '  ae infra apply <stack> --plan <planHash> --at <stateVersion> [--confirm <token>] [--json]',
  '  ae infra revert <stack> --to <revision> --at <stateVersion> [--confirm <token>] [--json]',
  '  ae infra drift <stack> [--json]',
  '  ae infra log <stack> [--json]',
];

interface ParsedArgs {
  readonly positional: string[];
  readonly values: Map<string, string>;
  readonly json: boolean;
}

function parseArgs(args: readonly string[]): ParsedArgs | string {
  const positional: string[] = [];
  const values = new Map<string, string>();
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--json') {
      json = true;

      continue;
    }

    if (!arg.startsWith('--')) {
      positional.push(arg);

      continue;
    }

    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);

    if (!VALUE_FLAGS.has(key)) {
      return `Unknown option: --${key}`;
    }

    const value = eq > 2 ? arg.slice(eq + 1) : args[i + 1];

    if (value === undefined) {
      return `Option --${key} needs a value`;
    }

    values.set(key, value);
    i += eq > 2 ? 0 : 1;
  }

  return { positional, values, json };
}

/** A non-negative integer, or undefined when the text is anything else. */
function parseCount(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d{1,9}$/.test(text)) {
    return undefined;
  }

  return Number.parseInt(text, 10);
}

function makeRef(
  actionId: ActionRef['actionId'],
  stack: string,
  op: Op,
  stateVersion: number,
  confirmToken?: string
): ActionRef {
  return {
    actionId,
    subject: { kind: 'stack', uri: makeStackUri(stack) },
    target: { kind: 'stack', stack },
    op,
    stateVersion,
    argsHash: '',
    ...(confirmToken === undefined ? {} : { confirmToken }),
  };
}

function planLines(plan: InfraPlanArtifact): string[] {
  const marks = { create: '+', update: '~', delete: '-', replace: '±', adopt: '>' } as const;
  const { add, change, destroy } = plan.summary;
  const lines: string[] = [];

  for (const entry of plan.changes) {
    const summary = entry.summary ? `  (${sanitizeDisplayText(entry.summary)})` : '';

    lines.push(
      `  ${marks[entry.action]} ${sanitizeDisplayText(entry.address)}  ${entry.action}${summary}`
    );
  }

  if (plan.changes.length === 0) {
    lines.push('  No changes. Live state matches the spec.');
  }

  lines.push(`  +${add} to add, ~${change} to change, -${destroy} to destroy`);

  if (plan.irreversible.length > 0) {
    const addresses = plan.irreversible.map((address) => sanitizeDisplayText(address)).join(', ');

    lines.push(`  Not reversible from the spec alone: deletes ${addresses}`);
  }

  return lines;
}

function emitJson(io: CliIo, body: object): void {
  io.stdout(`${encodeWireJson({ schema: SCHEMA_VERSION, ...body }, 2)}\n`);
}

/** The plan a result carries, when it carries one. */
function planOf(result: ExecuteResult): InfraPlanArtifact | undefined {
  const data = result.outcome === 'failed' ? undefined : result.data;

  return data?.kind === 'infra_plan' ? data : undefined;
}

/**
 * Maps a refusal or failure to output and an exit code. Shared by every verb. With `--json`
 * the document is the `ExecuteResult` itself, the same one `execute` returns over the wire.
 */
function reportFailure(
  io: CliIo,
  json: boolean,
  result: Exclude<ExecuteResult, { outcome: 'done' }>,
  confirmArgv: (token: string, plan: InfraPlanArtifact) => string
): number {
  if (json) {
    emitJson(io, result);
  }

  if (result.outcome === 'failed') {
    const { receipt } = result;

    if (!json && receipt.kind === 'infra') {
      io.stderr(`Apply failed at sequence ${receipt.seq}. Some resources may have changed.\n`);
      io.stderr(`${sanitizeDisplayText(result.detail)}\n`);
      io.stderr(`Next: ae infra plan ${receipt.stack}\n`);
    }

    return INFRA_EXIT.error;
  }

  const plan = planOf(result);

  if (result.reason === 'needs_confirmation' && result.confirmToken && plan) {
    if (!json) {
      io.stdout(`Confirmation needed for ${plan.stack} at state ${plan.stateVersion}:\n`);
      io.stdout(`${planLines(plan).join('\n')}\n`);
      io.stdout(`Confirm: ${confirmArgv(result.confirmToken, plan)}\n`);
    }

    return INFRA_EXIT.needsConfirmation;
  }

  if (!json) {
    const detail = result.detail ? `: ${sanitizeDisplayText(result.detail)}` : '';

    io.stderr(`Refused (${result.reason})${detail}\n`);

    if (result.reason === 'plan_drifted' && plan) {
      io.stderr(`The plan is now:\n${planLines(plan).join('\n')}\n`);
      io.stderr(`Next: ae infra plan ${plan.stack}\n`);
    }
  }

  return INFRA_EXIT.refused;
}

function isConfirmation(result: ExecuteResult): result is ExecuteRefusal {
  return result.outcome === 'refused' && result.reason === 'needs_confirmation';
}

function formatWhen(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export async function runInfraCli(
  argv: readonly string[],
  io: CliIo,
  opts: InfraCliOptions = {}
): Promise<number> {
  const [verb, ...rest] = argv;
  const parsed = parseArgs(rest);

  const usage = (message?: string): number => {
    if (message) {
      io.stderr(`${message}\n`);
    }

    io.stderr(`Usage:\n${INFRA_USAGE.join('\n')}\n`);

    return INFRA_EXIT.usage;
  };

  if (typeof parsed === 'string') {
    return usage(parsed);
  }

  if (!verb || verb === '--help' || verb === 'help') {
    io.stdout(`Usage:\n${INFRA_USAGE.join('\n')}\n`);

    return INFRA_EXIT.ok;
  }

  const { values, json } = parsed;
  const authority = opts.authority ?? createAuthority({ surface: 'cli' });
  const control = { cancel: opts.cancel, interrupt: opts.interrupt };

  // The result as `execute` returns it over the wire: with the actions that follow from it.
  const execute = async (ref: ActionRef): Promise<ExecuteResult> =>
    withNextActions(authority, ref, await authority.execute(ref, control));

  try {
    if (verb === 'init') {
      const stack = values.get('stack');
      const provider = values.get('provider');
      const specRoot = values.get('spec');

      if (!stack || !provider || !specRoot) {
        return usage('init needs --stack, --provider and --spec');
      }

      const { record } = await authority.initStack({ stack, provider, specRoot }, control);

      if (json) {
        emitJson(io, { stack: record });
      } else {
        io.stdout(`Registered ${record.stack} (${record.provider}) at ${record.specRoot}\n`);
        io.stdout(`Next: ae infra plan ${record.stack}\n`);
      }

      return INFRA_EXIT.ok;
    }

    const stack = parsed.positional[0];

    if (!stack || !isValidStackId(stack)) {
      return usage(`${verb} needs a stack id`);
    }

    if (verb === 'log') {
      const status = await authority.inspect(stack);

      if (!status) {
        io.stderr(`Unknown stack: ${stack}\n`);

        return INFRA_EXIT.refused;
      }

      if (json) {
        emitJson(io, stackStatusResult(status));

        return INFRA_EXIT.ok;
      }

      io.stdout(
        `${stack} (${status.stack.provider}) at state ${status.stateVersion}, head ${status.head}\n`
      );

      for (const { intent, outcome } of status.entries) {
        const { add, change, destroy } = intent.summary;
        const target = intent.targetRevision === undefined ? '' : ` to ${intent.targetRevision}`;
        const result = outcome?.status ?? 'no outcome recorded';

        io.stdout(
          `  ${intent.seq}  ${formatWhen(intent.startedAtMs)}  ${intent.kind}${target}  ` +
            `+${add} ~${change} -${destroy}  ${result}\n`
        );
      }

      return INFRA_EXIT.ok;
    }

    if (verb === 'plan') {
      // --revision plans the spec an earlier revision recorded: what a revert to it would do.
      const revision = parseCount(values.get('revision'));

      if (values.has('revision') && revision === undefined) {
        return usage('plan --revision needs a revision number (listed by "ae infra log")');
      }

      const op: Op =
        revision === undefined
          ? { op: 'infra_plan' }
          : { op: 'infra_plan', targetRevision: revision };

      const ref = makeRef('infraPlan', stack, op, 0);
      const result = await execute(ref);

      if (result.outcome !== 'done') {
        return reportFailure(io, json, result, () => '');
      }

      const plan = planOf(result);

      if (!plan) {
        throw new Error('the authority returned no plan');
      }

      if (json) {
        emitJson(io, result);

        return INFRA_EXIT.ok;
      }

      const of = revision === undefined ? '' : `, of the spec of revision ${revision}`;

      io.stdout(`Plan for ${plan.stack} (${plan.provider}) at state ${plan.stateVersion}${of}:\n`);
      io.stdout(`${planLines(plan).join('\n')}\n`);

      if (plan.changes.length === 0) {
        return INFRA_EXIT.ok;
      }

      io.stdout(`planHash: ${plan.planHash}\n`);

      // A plan of an earlier spec is not in the working tree, so it is reached by a revert.
      const next =
        revision === undefined
          ? `ae infra apply ${stack} --plan ${plan.planHash} --at ${plan.stateVersion}`
          : `ae infra revert ${stack} --to ${revision} --at ${plan.stateVersion}`;

      io.stdout(`Next: ${next}\n`);

      return INFRA_EXIT.ok;
    }

    if (verb === 'drift') {
      const ref = makeRef('infraDrift', stack, { op: 'infra_drift' }, 0);
      const result = await execute(ref);

      if (result.outcome !== 'done') {
        return reportFailure(io, json, result, () => '');
      }

      const report = result.data;

      if (report?.kind !== 'infra_drift') {
        throw new Error('the authority returned no drift report');
      }

      if (json) {
        emitJson(io, result);
      } else {
        const headline = {
          in_sync: 'In sync: live state matches the spec.',
          drifted: 'Drifted: live state no longer matches the applied spec.',
          pending: 'Pending: the spec has changes that were never applied.',
        }[report.status];

        io.stdout(`${stack}: ${headline}\n`);

        if (report.status !== 'in_sync') {
          io.stdout(`${planLines(report.plan).join('\n')}\n`);
          io.stdout(`Next: ae infra plan ${stack}\n`);
        }
      }

      return report.status === 'in_sync' ? INFRA_EXIT.ok : INFRA_EXIT.notInSync;
    }

    if (verb === 'apply' || verb === 'revert') {
      const at = parseCount(values.get('at'));
      const planHash = values.get('plan');
      const confirm = values.get('confirm');

      // No default for --at: the caller must say which state they looked at.
      if (at === undefined) {
        return usage(`${verb} needs --at <stateVersion> (shown by "ae infra plan ${stack}")`);
      }

      let ref: ActionRef;
      let confirmArgv: (token: string, plan: InfraPlanArtifact) => string;

      if (verb === 'apply') {
        if (!planHash) {
          return usage('apply needs --plan <planHash>');
        }

        ref = makeRef('infraApply', stack, { op: 'infra_apply', planHash }, at, confirm);

        confirmArgv = (token, plan) =>
          `ae infra apply ${stack} --plan ${plan.planHash} --at ${plan.stateVersion} --confirm ${token}`;
      } else {
        const to = parseCount(values.get('to'));

        if (to === undefined) {
          return usage('revert needs --to <revision> (listed by "ae infra log")');
        }

        // The token names the plan. A revert that named one as well could disagree with it.
        if (planHash !== undefined) {
          return usage('revert takes no --plan: the confirm token is bound to the plan shown');
        }

        const op: Op = { op: 'infra_revert', targetRevision: to };

        ref = makeRef('infraRevert', stack, op, at, confirm);

        confirmArgv = (token, plan) =>
          `ae infra revert ${stack} --to ${to} --at ${plan.stateVersion} --confirm ${token}`;
      }

      const result = await execute(ref);

      if (result.outcome !== 'done') {
        const code = reportFailure(io, json, result, confirmArgv);
        const plan = planOf(result);

        // Nothing moves until the confirm: say so, since the plan is of a spec not on disk.
        if (verb === 'revert' && isConfirmation(result) && plan && !json) {
          io.stdout(
            `The spec in ${sanitizeDisplayText(plan.specPath)} is unchanged until you confirm.\n`
          );
        }

        return code;
      }

      if (json) {
        emitJson(io, result);

        return INFRA_EXIT.ok;
      }

      const { receipt } = result;
      const plan = planOf(result);

      // No receipt means nothing was claimed: the plan was empty.
      if (receipt?.kind !== 'infra' || !plan) {
        io.stdout(`${stack}: nothing to change. Live state already matches the spec.\n`);

        return INFRA_EXIT.ok;
      }

      const { add, change, destroy } = plan.summary;
      const done = verb === 'apply' ? 'Applied' : 'Reverted';

      io.stdout(`${done} ${stack} as revision ${receipt.seq} (+${add} ~${change} -${destroy}).\n`);

      // The revert the result offers goes to the last revision that applied, which is not
      // always the one before this.
      const revert = result.actions?.find((action) => action.id === 'infraRevert');
      const undo = revert?.effect;

      if (revert?.availability.ok && undo?.kind === 'invoke' && undo.cliArgv) {
        io.stdout(`Undo: ${undo.cliArgv.join(' ')}\n`);
      }

      return INFRA_EXIT.ok;
    }

    return usage(`Unknown infra command: ${verb}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    io.stderr(`Error: ${sanitizeDisplayText(message)}\n`);

    return INFRA_EXIT.error;
  }
}
