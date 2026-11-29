import {
  type ActionRef,
  type ExecuteResult,
  type InfraPlanArtifact,
  type InfraStatusResult,
  type RevertOffer,
  type RuntimeCap,
  isValidStackId,
  resolveStackActions,
} from '@agentic-sdk/core';
import { type Authority, type StackStatus, stackStatusView } from './execute.js';

/**
 * What a surface offers next. The authority decides what runs; this only says what could be
 * asked for, as refs the caller sends back verbatim, so a client never has to build one.
 *
 * Nothing here is authority. Every ref it issues goes through every gate when it comes back,
 * and one that has gone stale in the meantime is refused like any other.
 */

/** Every infra op. A surface that carries fewer says so in `runtime`. */
export const INFRA_RUNTIME: ReadonlySet<RuntimeCap> = new Set<RuntimeCap>([
  'infra_plan',
  'infra_apply',
  'infra_revert',
  'infra_drift',
]);

/** A stack's status with the actions a surface with `runtime` offers about it. */
export function stackStatusResult(
  status: StackStatus,
  runtime: ReadonlySet<RuntimeCap> = INFRA_RUNTIME
): InfraStatusResult {
  const view = stackStatusView(status);

  return { status: view, actions: resolveStackActions(view, { runtime }) };
}

/** The plan a result shows, when it shows one. */
function shownPlan(result: ExecuteResult): InfraPlanArtifact | undefined {
  const data = result.outcome === 'failed' ? undefined : result.data;

  if (data?.kind === 'infra_drift') {
    return data.plan;
  }

  return data?.kind === 'infra_plan' ? data : undefined;
}

/** The stack a ref names, when it names one this process could have a ledger for. */
function stackOf(ref: ActionRef): string | undefined {
  const target: unknown = ref?.target;

  if (typeof target !== 'object' || target === null || !('stack' in target)) {
    return undefined;
  }

  return typeof target.stack === 'string' && isValidStackId(target.stack)
    ? target.stack
    : undefined;
}

/**
 * `result` with the actions that follow from it, for the stack `ref` named. A failed result
 * is returned as it is: what to do after a failed apply is a question for the ledger, so
 * read the status.
 *
 * The plan a result shows is offered for apply unless it has already run (there is a
 * receipt) or it was a revert's: a revert plans a spec that is not in the working tree, so
 * what follows a refused revert is that revert, naming the plan it showed.
 */
export function withNextActions(
  authority: Pick<Authority, 'status'>,
  ref: ActionRef,
  result: ExecuteResult,
  runtime: ReadonlySet<RuntimeCap> = INFRA_RUNTIME
): ExecuteResult {
  const stack = stackOf(ref);

  if (result.outcome === 'failed' || stack === undefined) {
    return result;
  }

  const status = authority.status(stack);

  if (!status) {
    return result;
  }

  const op = ref.op;
  const plan = shownPlan(result);
  const ran = result.outcome === 'done' && result.receipt !== undefined;
  const asksRevert = op.op === 'infra_revert';

  const pendingRevert: RevertOffer | undefined =
    asksRevert && result.outcome === 'refused' && plan
      ? { targetRevision: op.targetRevision, inversePlanHash: plan.planHash }
      : undefined;

  const actions = resolveStackActions(stackStatusView(status), {
    runtime,
    ...(plan && !ran && !asksRevert ? { plan } : {}),
    ...(pendingRevert ? { revert: pendingRevert } : {}),
  });

  return { ...result, actions };
}
