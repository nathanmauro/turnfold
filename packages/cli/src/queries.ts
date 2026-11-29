import {
  type ActionDescriptor,
  type AssistantMessageFact,
  type CommandFact,
  type CommandView,
  type FoldDiagnostics,
  type Harness,
  type OutputView,
  type SessionFact,
  type SurfaceCap,
  checkConservation,
  createEmptyDiagnostics,
  describeCommand,
  projectOutput,
  resolveCommandActions,
} from '@nathanmauro/agentic-sdk-core';
import {
  ClaudeTranscriptAdapter,
  CodexThreadAdapter,
  type DoctorFileReport,
  type DoctorReport,
  type LoadedSession,
  type ReadCommandOutputResult,
  type SessionListItem,
  TailCursorCache,
  type TranscriptSource,
  sumDiagnostics,
} from '@nathanmauro/agentic-sdk-node';

/**
 * The read verbs, as data. `ae <verb> --json` and `ae serve --stdio` both print exactly what
 * these return, so there is one wire shape per verb and a surface can move from spawning the
 * CLI to holding a server without changing its parser.
 */

export interface QueryContext {
  readonly sources: HarnessSources;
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
  readonly harness?: string;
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

/**
 * A command and its one-based place among the commands of the session that ran it, every
 * branch included. The place never moves, so with `command.sessionUri` it names the command.
 */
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
  /** A one-based index, `=` and an exact id, an id, or a unique id prefix. */
  readonly command: string;
}

export interface ExplainBody {
  readonly index: number;
  readonly command: CommandView;
  readonly output: OutputView;
  readonly actions: readonly ActionDescriptor[];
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

/** Newest first; a session that never said when it was active goes last. */
function newestFirst(left: SessionListItem, right: SessionListItem): number {
  const leftAt = left.lastActivityAtMs ?? Number.NEGATIVE_INFINITY;
  const rightAt = right.lastActivityAtMs ?? Number.NEGATIVE_INFINITY;

  return rightAt - leftAt;
}

function mergeDoctorReports(files: readonly DoctorFileReport[]): DoctorReport {
  const aggregate = createEmptyDiagnostics();

  for (const file of files) {
    sumDiagnostics(aggregate, file.diagnostics);
  }

  return {
    filesScanned: files.length,
    conservationFailures: files.filter((file) => !file.conservationOk).length,
    aggregate,
    files,
  };
}

/**
 * Every harness the read verbs consult, as one. A selector names a session in exactly one
 * of them: one that two harnesses both resolve names neither, as an id two subagents share
 * does. A transcript path goes to the first source that claims the file, so a source that
 * takes any file (Claude's) is listed last.
 */
export class HarnessSources {
  constructor(readonly sources: readonly TranscriptSource[]) {}

  find(
    selector: string,
    roots: readonly string[] | undefined,
    idsOnly: boolean
  ): { readonly source: TranscriptSource; readonly path: string } | null {
    const named = this.sources.flatMap((source) => {
      const path = source.resolveSessionId(selector, roots);

      return path ? [{ source, path }] : [];
    });

    if (named.length > 0 || idsOnly) {
      return named.length === 1 ? named[0] : null;
    }

    for (const source of this.sources) {
      const path = source.resolveSessionPath(selector, roots);

      if (path) {
        return { source, path };
      }
    }

    return null;
  }

  list(params: SessionsParams, roots?: readonly string[]): SessionListItem[] {
    const limit = params.limit ?? 20;
    const sources = params.harness
      ? this.sources.filter((source) => source.harness === params.harness)
      : this.sources;

    const rows = sources.flatMap((source) =>
      source.listSessions({ limit, project: params.project, roots })
    );

    // Each source picks its most recently active; the rows are then ordered by when each
    // session was last active, whichever harness it is.
    return rows.sort(newestFirst).slice(0, limit);
  }

  doctor(params: DoctorParams, roots?: readonly string[]): DoctorReport {
    if (params.paths && params.paths.length > 0) {
      return mergeDoctorReports(params.paths.flatMap((path) => this.doctorPath(path, roots)));
    }

    const recent = params.recent ?? 25;

    // The most recently active sessions, as `sessions` lists them, one harness or several.
    const listed = this.list({ limit: recent }, roots);

    const files = this.sources.flatMap((source) => {
      const paths = listed
        .filter((row) => row.harness === source.harness && row.sourcePath !== null)
        .map((row) => row.sourcePath as string);

      return paths.length > 0 ? source.doctor({ paths, roots }).files : [];
    });

    const order = new Map(listed.map((row, at) => [row.sourcePath, at]));

    files.sort((left, right) => (order.get(left.path) ?? 0) - (order.get(right.path) ?? 0));

    return mergeDoctorReports(files);
  }

  private doctorPath(path: string, roots?: readonly string[]): readonly DoctorFileReport[] {
    const found = this.sources.find((source) => source.resolveSessionPath(path, roots) === path);

    if (!found) {
      throw new QueryError('not_found', `Not a transcript: ${path}`);
    }

    return found.doctor({ paths: [path], roots }).files;
  }
}

/**
 * The sources a surface reads: Codex, then Claude, or the one harness asked for. A resident
 * process passes `cursors` so a session that only grew is folded from where it stopped.
 */
export function readSources(opts: {
  readonly roots?: readonly string[];
  readonly harness?: Harness;
  readonly cursors?: boolean;
}): HarnessSources {
  const roots = opts.roots;
  const cache = () => (opts.cursors ? new TailCursorCache() : undefined);

  const all: TranscriptSource[] = [
    new CodexThreadAdapter({ roots, cursors: cache() }),
    new ClaudeTranscriptAdapter({ roots, cursors: cache() }),
  ];

  return new HarnessSources(
    opts.harness ? all.filter((source) => source.harness === opts.harness) : all
  );
}

export interface ResolvedCommand {
  readonly index: number;
  readonly command: CommandFact;
}

function commentaryTextFor(loaded: LoadedSession, cmd: CommandFact): string | undefined {
  const commentaryId = cmd.commentaryItemId;

  if (!commentaryId) {
    return undefined;
  }

  // An item id is unique within one session and no further: look where the command ran.
  const ran = loaded.subagents.find((sub) => sub.session.uri === cmd.ref.session);
  const items: readonly { ref: { itemId: string }; kind: string }[] = ran?.items ?? loaded.items;

  const said = items.find(
    (it): it is AssistantMessageFact =>
      it.kind === 'assistant_message' && it.ref.itemId === commentaryId
  );

  return said?.text;
}

/** The session that ran `cmd`: the transcript's own, or the subagent's it belongs to. */
function sessionThatRan(loaded: LoadedSession, cmd: CommandFact): SessionFact {
  const ran = loaded.subagents.find((sub) => sub.session.uri === cmd.ref.session);

  return ran?.session ?? loaded.session;
}

/**
 * The session a selector named, as loaded: the transcript's own session or one of its
 * subagents. An index counts in `own`; an id is looked for there first, then in `nested`.
 */
export interface SessionScope {
  /** The harness that loaded it, which reads its outputs too. */
  readonly source: TranscriptSource;
  readonly loaded: LoadedSession;
  readonly session: SessionFact;
  readonly diagnostics: FoldDiagnostics;
  /** The session's own commands, every branch, in the order they were issued. */
  readonly own: readonly ResolvedCommand[];
  /** Its subagents' commands, each with its place in the subagent that ran it. */
  readonly nested: readonly ResolvedCommand[];
}

function indexed(commands: readonly CommandFact[]): ResolvedCommand[] {
  return commands.map((command, at) => ({ index: at + 1, command }));
}

const SUBAGENT_PART = '/sub/';

function scopeOf(
  source: TranscriptSource,
  loaded: LoadedSession,
  selector: string
): SessionScope | null {
  const names = selector.startsWith('agent://') && selector.includes(SUBAGENT_PART);

  if (names) {
    const subagent = loaded.subagents.find((sub) => sub.session.uri === selector);

    return subagent
      ? {
          source,
          loaded,
          session: subagent.session,
          diagnostics: subagent.diagnostics,
          own: indexed(subagent.commands),
          nested: [],
        }
      : null;
  }

  const ownUri = loaded.session.uri;

  return {
    source,
    loaded,
    session: loaded.session,
    diagnostics: loaded.diagnostics,
    own: indexed(loaded.commands.filter((command) => command.ref.session === ownUri)),
    nested: loaded.subagents.flatMap((sub) => indexed(sub.commands)),
  };
}

function matchCommand(scope: SessionScope, selector: string): ResolvedCommand | null {
  // All digits is an index and nothing else, so a numeric id can never be taken for one.
  if (/^[0-9]+$/.test(selector)) {
    const oneBased = Number.parseInt(selector, 10);

    return scope.own[oneBased - 1] ?? null;
  }

  const exact = selector.startsWith('=');
  const id = exact ? selector.slice(1) : selector;
  const pools = [scope.own, scope.nested];

  // An id is unique within one session. Two subagents may both have it, and then it names
  // neither: picking one would be picking by the order files were found in.
  for (const pool of pools) {
    const found = pool.filter((entry) => entry.command.ref.itemId === id);

    if (found.length > 0) {
      return found.length === 1 ? found[0] : null;
    }
  }

  if (exact) {
    return null;
  }

  for (const pool of pools) {
    const matches = pool.filter((entry) => entry.command.ref.itemId.startsWith(id));

    if (matches.length > 0) {
      return matches.length === 1 ? matches[0] : null;
    }
  }

  return null;
}

function loadOrThrow(ctx: QueryContext, session: string, includeSubagents: boolean): SessionScope {
  // Resolved first so a missing session is `not_found`, not whatever the fold would throw.
  const found = ctx.sources.find(session, ctx.roots, ctx.idsOnly === true);

  if (!found) {
    throw new QueryError('not_found', `Session not found: ${session}`);
  }

  // A subagent is found in what its session loads, so naming one always loads them.
  const names = session.includes(SUBAGENT_PART);
  const loaded = found.source.loadSession(found.path, {
    includeSubagents: includeSubagents || names,
    roots: ctx.roots,
  });

  const scope = scopeOf(found.source, loaded, session);

  if (!scope) {
    throw new QueryError('not_found', `Session not found: ${session}`);
  }

  return scope;
}

export function resolveCommand(scope: SessionScope, selector: string): ResolvedCommand {
  const resolved = matchCommand(scope, selector);

  if (!resolved) {
    throw new QueryError('not_found', `Command not found: ${selector}`);
  }

  return resolved;
}

export function loadCommand(
  ctx: QueryContext,
  params: CommandParams
): { source: TranscriptSource; loaded: LoadedSession; resolved: ResolvedCommand } {
  const scope = loadOrThrow(ctx, params.session, true);

  return {
    source: scope.source,
    loaded: scope.loaded,
    resolved: resolveCommand(scope, params.command),
  };
}

/**
 * The session as the contract promises it. Revision 1 marks a fork's and a continuation's
 * lineage experimental, which a server does not write: until one is promised, such a session
 * goes out as `root`, whose description allows it, since no other session started it.
 */
function promisedSession(session: SessionFact): SessionFact {
  const { kind } = session.lineage;

  return kind === 'fork' || kind === 'continuation'
    ? { ...session, lineage: { kind: 'root' } }
    : session;
}

export function querySessions(ctx: QueryContext, params: SessionsParams = {}): SessionsBody {
  return { sessions: ctx.sources.list(params, ctx.roots) };
}

export function queryCommands(ctx: QueryContext, params: CommandsParams): CommandsBody {
  const scope = loadOrThrow(ctx, params.session, params.subagents === true);
  const { loaded } = scope;
  const commands: CommandRow[] = [];

  // The session's own commands, then each subagent's. An index is a command's place in the
  // session that ran it and is fixed before any filter, so no filter can move it.
  const listed = params.subagents ? [...scope.own, ...scope.nested] : scope.own;

  for (const { index, command: fact } of listed) {
    if (!params.allBranches && fact.liveness !== 'active') {
      continue;
    }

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
    session: promisedSession(scope.session),
    commands: params.limit ? commands.slice(-params.limit) : commands,
    diagnostics: scope.diagnostics,
  };
}

export function queryExplain(ctx: QueryContext, params: CommandParams): ExplainBody {
  const { source, loaded, resolved } = loadCommand(ctx, params);
  const fact = resolved.command;
  const view = describeCommand(fact, commentaryTextFor(loaded, fact));
  const readOut = source.readCommandOutput(loaded, fact.ref, { stream: 'merged' });

  const output = projectOutput(fact.output, readOut.ok ? { merged: readOut.text } : {}, {
    preset: 'detail',
  });

  const surface = new Set<SurfaceCap>(['clipboard', 'blob_fetch']);
  const actions = resolveCommandActions(sessionThatRan(loaded, fact), view, output, { surface });

  return {
    index: resolved.index,
    command: view,
    output,
    actions,
  };
}

export function queryOutput(ctx: QueryContext, params: OutputParams): OutputBody {
  const { source, loaded, resolved } = loadCommand(ctx, params);
  const itemId = resolved.command.ref.itemId;

  const out = source.readCommandOutput(loaded, resolved.command.ref, {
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
  const report = ctx.sources.doctor(params, ctx.roots);

  const conservationOk = report.conservationFailures === 0 && checkConservation(report.aggregate);

  return { conservationOk, ...report };
}
