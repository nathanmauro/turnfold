import {
  type ActionDescriptor,
  type AssistantMessageFact,
  type CommandFact,
  type CommandView,
  type FoldDiagnostics,
  type OutputView,
  type Safety,
  type SessionFact,
  type SurfaceCap,
  checkConservation,
  describeCommand,
  projectOutput,
  resolveCommandActions,
  safetyOf,
} from '@agentic-sdk/core';
import type {
  ClaudeTranscriptAdapter,
  DoctorReport,
  LoadedClaudeSession,
  ReadCommandOutputResult,
  SessionListItem,
} from '@agentic-sdk/node';

/**
 * The read verbs, as data. `ae <verb> --json` and `ae serve --stdio` both print exactly what
 * these return, so there is one wire shape per verb and a surface can move from spawning the
 * CLI to holding a server without changing its parser.
 */

export interface QueryContext {
  readonly adapter: ClaudeTranscriptAdapter;
  readonly roots?: readonly string[];
  /**
   * Resolve sessions by id only, never by path. A wire surface sets this so its vocabulary
   * stays closed over what the server already knows about.
   */
  readonly idsOnly?: boolean;
}

export type QueryErrorCode = 'not_found' | 'unavailable';

/** A read could not be answered. `not_found` names a missing session or command. */
export class QueryError extends Error {
  override readonly name = 'QueryError';

  constructor(
    readonly code: QueryErrorCode,
    message: string
  ) {
    super(message);
  }
}

export interface SessionsParams {
  readonly limit?: number;
  readonly project?: string;
}

export interface SessionsBody {
  readonly sessions: readonly SessionListItem[];
}

export interface CommandsParams {
  readonly session: string;
  readonly limit?: number;
  readonly subagents?: boolean;
  readonly failed?: boolean;
  readonly allBranches?: boolean;
}

/** A command and its one-based place among the commands of its branch. */
export interface CommandRow {
  readonly index: number;
  readonly command: CommandView;
}

export interface CommandsBody {
  readonly session: SessionFact;
  readonly commands: readonly CommandRow[];
  readonly diagnostics: FoldDiagnostics;
}

export interface CommandParams {
  readonly session: string;
  /** One-based index among the active commands, a command id, or a unique id prefix. */
  readonly command: string;
}

export type ActionWithSafety = ActionDescriptor & { readonly safety: Safety };

export interface ExplainBody {
  readonly index: number;
  readonly command: CommandView;
  readonly output: OutputView;
  readonly actions: readonly ActionWithSafety[];
}

export interface OutputParams extends CommandParams {
  readonly stream?: 'merged' | 'stdout' | 'stderr';
  /** Keep terminal escapes. The default strips them (Invariant #11). */
  readonly raw?: boolean;
}

export interface OutputBody {
  readonly index: number;
  readonly itemId: string;
  readonly text: string;
  readonly stream: ReadCommandOutputResult['stream'];
  readonly streams: ReadCommandOutputResult['streams'];
  readonly sourceComplete: boolean;
  readonly raw: boolean;
  readonly units: number;
}

export interface DoctorParams {
  readonly paths?: readonly string[];
  readonly recent?: number;
}

export type DoctorBody = DoctorReport & { readonly conservationOk: boolean };

export interface ResolvedCommand {
  readonly index: number;
  readonly command: CommandFact;
}

function commentaryTextFor(loaded: LoadedClaudeSession, cmd: CommandFact): string | undefined {
  const commentaryId = cmd.commentaryItemId;

  if (!commentaryId) {
    return undefined;
  }

  const findIn = (items: readonly { ref: { itemId: string }; kind: string }[]) =>
    items.find(
      (it): it is AssistantMessageFact =>
        it.kind === 'assistant_message' && it.ref.itemId === commentaryId
    );

  const inMain = findIn(loaded.items);

  if (inMain) {
    return inMain.text;
  }

  for (const sub of loaded.subagents) {
    const inSub = findIn(sub.items);

    if (inSub) {
      return inSub.text;
    }
  }

  return undefined;
}

function matchCommand(commands: readonly CommandFact[], indexOrId: string): ResolvedCommand | null {
  if (/^\d+$/.test(indexOrId)) {
    const oneBased = Number.parseInt(indexOrId, 10);

    if (oneBased >= 1 && oneBased <= commands.length) {
      return { index: oneBased, command: commands[oneBased - 1] };
    }

    return null;
  }

  const exactIdx = commands.findIndex((c) => c.ref.itemId === indexOrId);

  if (exactIdx >= 0) {
    return { index: exactIdx + 1, command: commands[exactIdx] };
  }

  const prefixMatches = commands
    .map((command, idx) => ({ index: idx + 1, command }))
    .filter((entry) => entry.command.ref.itemId.startsWith(indexOrId));

  return prefixMatches.length === 1 ? prefixMatches[0] : null;
}

function loadOrThrow(
  ctx: QueryContext,
  session: string,
  includeSubagents: boolean
): LoadedClaudeSession {
  // Resolved first so a missing session is `not_found`, not whatever the fold would throw.
  const path = ctx.idsOnly
    ? ctx.adapter.resolveSessionId(session, ctx.roots)
    : ctx.adapter.resolveSessionPath(session, ctx.roots);

  if (!path) {
    throw new QueryError('not_found', `Session not found: ${session}`);
  }

  return ctx.adapter.loadSession(path, { includeSubagents, roots: ctx.roots });
}

/** Active commands first, so index 3 means the third command a reader of the session sees. */
export function resolveCommand(loaded: LoadedClaudeSession, indexOrId: string): ResolvedCommand {
  const activeOnly = loaded.commands.filter((c) => c.liveness === 'active');
  const resolved = matchCommand(activeOnly, indexOrId) ?? matchCommand(loaded.commands, indexOrId);

  if (!resolved) {
    throw new QueryError('not_found', `Command not found: ${indexOrId}`);
  }

  return resolved;
}

export function loadCommand(
  ctx: QueryContext,
  params: CommandParams
): { loaded: LoadedClaudeSession; resolved: ResolvedCommand } {
  const loaded = loadOrThrow(ctx, params.session, true);

  return { loaded, resolved: resolveCommand(loaded, params.command) };
}

export function querySessions(ctx: QueryContext, params: SessionsParams = {}): SessionsBody {
  const sessions = ctx.adapter.listSessions({
    limit: params.limit ?? 20,
    project: params.project,
    roots: ctx.roots,
  });

  return { sessions };
}

export function queryCommands(ctx: QueryContext, params: CommandsParams): CommandsBody {
  const loaded = loadOrThrow(ctx, params.session, params.subagents === true);
  const commands: CommandRow[] = [];
  let index = 0;

  for (const fact of loaded.commands) {
    if (!params.allBranches && fact.liveness !== 'active') {
      continue;
    }

    // The index counts every command on the branch, so it stays stable under `failed`.
    index += 1;

    const view = describeCommand(fact, commentaryTextFor(loaded, fact));
    const failed =
      view.stateLabel === 'failed' ||
      view.stateLabel === 'denied' ||
      view.stateLabel === 'interrupted';

    if (params.failed && !failed) {
      continue;
    }

    commands.push({ index, command: view });
  }

  return {
    session: loaded.session,
    commands: params.limit ? commands.slice(-params.limit) : commands,
    diagnostics: loaded.diagnostics,
  };
}

export function queryExplain(ctx: QueryContext, params: CommandParams): ExplainBody {
  const { loaded, resolved } = loadCommand(ctx, params);
  const fact = resolved.command;
  const view = describeCommand(fact, commentaryTextFor(loaded, fact));
  const readOut = ctx.adapter.readCommandOutput(loaded, fact.ref.itemId, { stream: 'merged' });

  const output = projectOutput(fact.output, readOut.ok ? { merged: readOut.text } : {}, {
    preset: 'detail',
  });

  const surface = new Set<SurfaceCap>(['clipboard', 'blob_fetch']);
  const actions = resolveCommandActions(loaded.session, view, output, { surface });

  return {
    index: resolved.index,
    command: view,
    output,
    actions: actions.map((action) => ({ ...action, safety: safetyOf(action.effect) })),
  };
}

export function queryOutput(ctx: QueryContext, params: OutputParams): OutputBody {
  const { loaded, resolved } = loadCommand(ctx, params);
  const itemId = resolved.command.ref.itemId;

  const out = ctx.adapter.readCommandOutput(loaded, itemId, {
    stream: params.stream ?? 'merged',
    raw: params.raw === true,
  });

  if (!out.ok) {
    throw new QueryError('unavailable', `Unable to read command output: ${out.reason}`);
  }

  return {
    index: resolved.index,
    itemId,
    text: out.text,
    stream: out.stream,
    streams: out.streams,
    sourceComplete: out.sourceComplete,
    raw: out.raw,
    units: out.units,
  };
}

export function queryDoctor(ctx: QueryContext, params: DoctorParams = {}): DoctorBody {
  const report =
    params.paths && params.paths.length > 0
      ? ctx.adapter.doctor({ paths: params.paths, roots: ctx.roots })
      : ctx.adapter.doctor({ recent: params.recent ?? 25, roots: ctx.roots });

  const conservationOk = report.conservationFailures === 0 && checkConservation(report.aggregate);

  return { conservationOk, ...report };
}
