import {
  type Artifact,
  type AssistantMessageFact,
  type AssistantPhase,
  type BlobHandle,
  type CommandFact,
  type CommandPhase,
  type CompactionFact,
  type CountedTokenUsage,
  type FileLocation,
  type FoldDiagnostics,
  type HumanPromptFact,
  type ItemRef,
  type Lineage,
  type OutputFact,
  type ReasoningFact,
  type SessionFact,
  type SessionTitle,
  type SessionUri,
  type SubagentFact,
  type ToolCallFact,
  type ToolKind,
  type TurnFact,
  type TurnItemFact,
  cloneDiagnostics,
  createEmptyDiagnostics,
  createEmptyUsage,
} from '../model.js';
import { hasEscapeSequences, sanitizeDisplayText } from '../sanitize.js';
import { isValidNativeId, makeSessionUri } from '../uri.js';
import { LargeString, OVERSIZED_LINE_UNITS, slimOversizedLine } from './envelope.js';
import type { Fold, FoldEvent, LinePos } from './events.js';

/**
 * The Codex rollout fold: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, one
 * `{ timestamp, ordinal, type, payload }` per line, into the same facts the Claude fold makes.
 *
 * A rollout carries most things twice: the model's own record (`response_item`) and the
 * client's (`event_msg` `item_completed`). Codex 0.171 and later write both, earlier versions
 * only the first, and a thread resumed on a newer version switches in the middle of its file.
 * Every item is keyed by the id the two share, so each is folded once whichever stream, or
 * both, carried it, and the client's record wins where they differ (§4.2).
 */

export const CODEX_FOLD_VERSION = 2;

/** Rows a rollout carries that say nothing a fact holds. */
const IGNORED_ROW_TYPES = new Set<string>([
  'world_state',
  'inter_agent_communication_metadata',
  'realtime_item',
  'compacted',
]);

const IGNORED_RESPONSE_ITEMS = new Set<string>([
  'additional_tools',
  'configuration_update',
  'agent_message',
  'compaction',
  'tool_search_call',
  'tool_search_output',
  'web_search_call',
]);

const IGNORED_EVENTS = new Set<string>(['thread_settings_applied', 'token_count']);

/**
 * What the client puts into a user message that the user did not write, each measured on
 * real rollouts (Codex 0.129 to 0.172). A part that starts with one of these is not a prompt.
 */
export const CODEX_INJECTED_USER_PREFIXES: readonly string[] = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<turn_aborted>',
  '<codex_internal_context',
  '<recommended_plugins>',
  '<in-app-browser-context',
  '<no retained transcript delta entries>',
  '<skill>',
  '<heartbeat>',
  '<guardian_tool_descriptions>',
  '<external_codex_',
  '<image>',
  '</image>',
];

/** Function calls that run a shell command, before 0.171 and after. */
const COMMAND_FUNCTIONS = new Set<string>(['exec_command']);

const SHELL_RE = /(?:^|\/)(?:zsh|bash|sh|dash|ksh)$/;
const BARE_ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

const EXEC_OUTPUT_MARK = 'Output:\n';
const EXEC_HEADER_SCAN_UNITS = 600;
const EXITED_RE = /Process exited with code (-?\d+)/;
const RUNNING_RE = /Process running with session ID (\d+)/;
const TOKENS_RE = /Original token count: (\d+)/;

/** The exec tool cut the middle out of what it handed the model (measured: 4% of outputs). */
const CLIPPED_RE = /\u2026\d+ tokens truncated\u2026/;

const STREAM_RESPONSE = 1;
const STREAM_EVENT = 2;

/** Where a command's output is in the rollout, for the node adapter's BlobStore. */
export interface CodexBlobLocator {
  readonly itemId: string;
  readonly lineOffset: number;
  readonly lineLength: number;
  /** JSON pointers into the row; `stdout` and `stderr` only when they were recorded apart. */
  readonly merged: string;
  readonly stdout?: string;
  readonly stderr?: string;
  /** The text starts with the exec tool's header (`Chunk ID: ...`), which is not output. */
  readonly execHeader: boolean;
}

interface CodexTurnRecord {
  id: string;
  startedAtMs: number;
  endedAtMs: number | null;
  prompt?: HumanPromptFact;
  finalAnswerItemId?: string;
  itemIds: string[];
  lastCommentaryItemId?: string;
  commandsSinceCommentary: string[];
  usage?: CountedTokenUsage;
  model?: string;
}

interface TwinRecord {
  itemId: string;
  streams: number;
}

export interface CodexFoldState {
  /** From the `ordinal === 0` `session_meta` row and nothing else. */
  threadId: string | null;
  forkedFromId?: string;
  parentThreadId?: string;
  agentNickname?: string;
  agentPath?: string;
  agentRole?: string;
  /** Rows with a smaller ordinal are the history this thread was copied from. */
  inheritedBeforeOrdinal: number | null;
  inheritedThroughItemId?: string;
  /** Ids named by `session_meta` rows after the first: the threads a fork copied. */
  copiedMetaIds: string[];
  cwd: string | null;
  gitBranch?: string;
  version?: string;
  startedAtMs: number | null;
  lastActivityAtMs: number | null;
  aiTitle?: string;
  firstPromptTitle?: string;
  turns: CodexTurnRecord[];
  turnIndex: Map<string, number>;
  headTurn: number;
  items: Map<string, TurnItemFact>;
  /** Legacy command calls waiting for their `function_call_output`. */
  openCalls: Map<string, string>;
  /** Commands the client's own record settled: a model-side output never overrides one. */
  nativeSettled: Set<string>;
  /** An item one stream named by another id than the other: that id -> the folded one. */
  aliases: Map<string, string>;
  /** Items by what they say, in fold order: each record pairs once with the other stream. */
  twins: Map<string, TwinRecord[]>;
  /** Child thread id -> the subagent item that started it. */
  subagents: Map<string, string>;
  /** Per-response usage, keyed by response id: never the cumulative thread totals. */
  usage: Map<string, CountedTokenUsage>;
  usageTotal: CountedTokenUsage | null;
  /** A file with no `token_usage_record` rows is counted from `token_count` totals. */
  sawUsageRecords: boolean;
  lastTotals: CountedTokenUsage | null;
  artifacts: Map<string, Artifact>;
  blobLocators: Map<string, CodexBlobLocator>;
  diag: FoldDiagnostics;
}

type Row = Record<string, unknown>;

function recordOf(value: unknown): Row | null {
  return value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof LargeString)
    ? (value as Row)
    : null;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The text of a string, or the start of one a slim parse left out. */
function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  return value instanceof LargeString ? value.head : '';
}

function unitsOf(value: unknown): number {
  if (typeof value === 'string') {
    return value.length;
  }

  return value instanceof LargeString ? value.units : 0;
}

function isStringLike(value: unknown): boolean {
  return typeof value === 'string' || value instanceof LargeString;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw) {
    return 0;
  }

  const parsed = Date.parse(raw);

  return Number.isFinite(parsed) ? parsed : 0;
}

/** Rust's `{ secs, nanos }` as milliseconds. */
export function durationMsOf(raw: unknown): number | null {
  const rec = recordOf(raw);

  if (!rec) {
    return null;
  }

  const secs = numberOf(rec.secs);
  const nanos = numberOf(rec.nanos) ?? 0;

  if (secs === undefined) {
    return null;
  }

  return Math.max(0, Math.round(secs * 1000 + nanos / 1_000_000));
}

/** `file:///a%20b` as `/a b`. Anything that is not a local file uri is returned unchanged. */
export function fileUriToPath(raw: string): string {
  if (!raw.startsWith('file://')) {
    return raw;
  }

  let rest = raw.slice('file://'.length);

  // `file://localhost/x` and `file:///x` name the same file; another host is not local.
  if (rest.startsWith('localhost/')) {
    rest = rest.slice('localhost'.length);
  }

  if (!rest.startsWith('/')) {
    return raw;
  }

  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function quoteArg(arg: string): string {
  if (arg.length > 0 && BARE_ARG_RE.test(arg)) {
    return arg;
  }

  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command a `[shell, -lc, script]` argv runs: the script, as the agent wrote it. Any
 * other argv is joined with the quoting a shell would need to run it again.
 */
export function commandOfArgv(argv: readonly string[]): string {
  const wraps =
    argv.length === 3 && SHELL_RE.test(argv[0]) && (argv[1] === '-lc' || argv[1] === '-c');

  return wraps ? argv[2] : argv.map(quoteArg).join(' ');
}

function argvOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }

  return raw.every((part) => typeof part === 'string') ? (raw as string[]) : null;
}

/** Where the exec tool's header ends and the command's output starts, and what it says. */
export function parseExecOutput(text: string): {
  readonly exitCode: number | null;
  readonly runningSession: string | null;
  readonly originalTokens: number | null;
  readonly bodyStart: number;
} {
  const mark = text.indexOf(EXEC_OUTPUT_MARK);
  const header = mark >= 0 ? text.slice(0, mark) : text.slice(0, EXEC_HEADER_SCAN_UNITS);
  const exited = EXITED_RE.exec(header);
  const running = RUNNING_RE.exec(header);
  const tokens = TOKENS_RE.exec(header);

  return {
    exitCode: exited ? Number.parseInt(exited[1], 10) : null,
    runningSession: running ? running[1] : null,
    originalTokens: tokens ? Number.parseInt(tokens[1], 10) : null,
    bodyStart: mark >= 0 ? mark + EXEC_OUTPUT_MARK.length : 0,
  };
}

/**
 * Whether the exec tool clipped the output it handed back. A whole string shows its marker.
 * Of one too large to keep only the start is seen, so it counts as clipped when it holds
 * fewer characters than the command wrote tokens, which no whole output does.
 */
function isClippedOutput(raw: unknown, parsed: ReturnType<typeof parseExecOutput>): boolean {
  if (typeof raw === 'string') {
    return CLIPPED_RE.test(raw);
  }

  const units = unitsOf(raw) - parsed.bodyStart;

  return parsed.originalTokens !== null && parsed.originalTokens > units;
}

/** What `copy-out` shows of an exec tool's output: what the command wrote, no header. */
export function stripExecOutputHeader(text: string): string {
  return text.slice(parseExecOutput(text).bodyStart);
}

function contentParts(content: unknown): string[] {
  if (typeof content === 'string') {
    return [content];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  const parts: string[] = [];

  for (const block of content) {
    const rec = recordOf(block);

    if (rec && isStringLike(rec.text)) {
      parts.push(textOf(rec.text));
    }
  }

  return parts;
}

function isInjectedPart(text: string): boolean {
  const trimmed = text.trimStart();

  return CODEX_INJECTED_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** The parts of a user message the user wrote, or null when the client wrote all of it. */
export function promptTextOf(content: unknown): string | null {
  const written = contentParts(content).filter((part) => !isInjectedPart(part));
  const text = written.join('\n').trim();

  return text ? text : null;
}

function phaseOf(raw: unknown): AssistantPhase {
  return raw === 'commentary' || raw === 'final_answer' ? raw : 'unknown';
}

function usageOf(raw: unknown, model?: string): CountedTokenUsage | null {
  const rec = recordOf(raw);

  if (!rec) {
    return null;
  }

  const input = numberOf(rec.input_tokens) ?? 0;
  const cached = numberOf(rec.cached_input_tokens) ?? 0;
  const reasoning = numberOf(rec.reasoning_output_tokens);

  // Codex counts cached input inside input_tokens. The model keeps them apart, as Claude
  // reports them, so a sum across harnesses means one thing.
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: numberOf(rec.output_tokens) ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: numberOf(rec.cache_write_input_tokens) ?? 0,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(model ? { model } : {}),
  };
}

function addUsage(
  into: CountedTokenUsage | null | undefined,
  add: CountedTokenUsage,
  sign: 1 | -1
): CountedTokenUsage {
  const base = into ?? createEmptyUsage();
  const reasoning =
    base.reasoningTokens !== undefined || add.reasoningTokens !== undefined
      ? (base.reasoningTokens ?? 0) + sign * (add.reasoningTokens ?? 0)
      : undefined;
  const model = sign > 0 ? (add.model ?? base.model) : base.model;

  return {
    inputTokens: base.inputTokens + sign * add.inputTokens,
    outputTokens: base.outputTokens + sign * add.outputTokens,
    cacheReadTokens: base.cacheReadTokens + sign * add.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + sign * add.cacheWriteTokens,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(model ? { model } : {}),
  };
}

/** What a cumulative total grew by since the last one, never below zero. */
function totalsDelta(now: CountedTokenUsage, before: CountedTokenUsage | null): CountedTokenUsage {
  const was = before ?? createEmptyUsage();
  const reasoning =
    now.reasoningTokens !== undefined
      ? Math.max(0, now.reasoningTokens - (was.reasoningTokens ?? 0))
      : undefined;

  return {
    inputTokens: Math.max(0, now.inputTokens - was.inputTokens),
    outputTokens: Math.max(0, now.outputTokens - was.outputTokens),
    cacheReadTokens: Math.max(0, now.cacheReadTokens - was.cacheReadTokens),
    cacheWriteTokens: Math.max(0, now.cacheWriteTokens - was.cacheWriteTokens),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function sessionUriOf(state: CodexFoldState): SessionUri {
  const id = state.threadId && isValidNativeId(state.threadId) ? state.threadId : 'unknown';

  return makeSessionUri('codex', id);
}

function threadUri(id: string): SessionUri | null {
  return isValidNativeId(id) ? makeSessionUri('codex', id) : null;
}

function titleOf(state: CodexFoldState): SessionTitle {
  if (state.agentNickname) {
    const path = state.agentPath ? ` (${state.agentPath})` : '';

    return { text: `${state.agentNickname}${path}`, source: 'agent_name' };
  }

  if (state.aiTitle) {
    return { text: state.aiTitle, source: 'ai' };
  }

  if (state.firstPromptTitle) {
    return { text: state.firstPromptTitle, source: 'first_prompt' };
  }

  return { text: state.threadId ?? 'Untitled thread', source: 'fallback' };
}

function lineageOf(state: CodexFoldState): Lineage {
  // A subagent's rollout begins with a copy of its parent's history, so it is a fork as
  // well; that it runs inside its parent is the one a reader needs.
  if (state.parentThreadId && state.threadId) {
    return { kind: 'subagent', agentId: state.threadId };
  }

  const copied = state.forkedFromId ?? state.copiedMetaIds[0];
  const of = copied ? threadUri(copied) : null;

  if (of) {
    return {
      kind: 'fork',
      of,
      ...(state.inheritedThroughItemId
        ? { inheritedThroughItemId: state.inheritedThroughItemId }
        : {}),
    };
  }

  return { kind: 'root' };
}

export function buildCodexSessionFact(state: CodexFoldState): SessionFact {
  return {
    uri: sessionUriOf(state),
    harness: 'codex',
    nativeId: state.threadId ?? 'unknown',
    title: titleOf(state),
    cwd: state.cwd,
    ...(state.gitBranch ? { gitBranch: state.gitBranch } : {}),
    ...(state.version ? { version: state.version } : {}),
    lineage: lineageOf(state),
    startedAtMs: state.startedAtMs,
    lastActivityAtMs: state.lastActivityAtMs,
    ...(state.usageTotal ? { usage: state.usageTotal } : {}),
    turnCount: state.turns.length,
    activeTurnCount: state.turns.length,
  };
}

export function buildCodexTurnFact(state: CodexFoldState, idx: number): TurnFact {
  const rec = state.turns[idx];

  return {
    id: rec.id,
    session: sessionUriOf(state),
    parentTurnId: idx > 0 ? state.turns[idx - 1].id : null,
    edge: 'chain',
    liveness: 'active',
    startedAtMs: rec.startedAtMs,
    endedAtMs: rec.endedAtMs,
    ...(rec.prompt ? { prompt: rec.prompt } : {}),
    ...(rec.finalAnswerItemId ? { finalAnswerItemId: rec.finalAnswerItemId } : {}),
    itemIds: [...rec.itemIds],
    ...(rec.usage ? { usage: rec.usage } : {}),
  };
}

function emitSession(state: CodexFoldState, events: FoldEvent[]): void {
  events.push({ t: 'session', session: buildCodexSessionFact(state) });
}

function emitTurn(state: CodexFoldState, idx: number, events: FoldEvent[]): void {
  events.push({ t: 'turn', turn: buildCodexTurnFact(state, idx) });
}

function countIgnored(state: CodexFoldState, key: string): void {
  state.diag.ignoredKnown += 1;
  state.diag.ignoredByType[key] = (state.diag.ignoredByType[key] ?? 0) + 1;
}

function countUnknown(state: CodexFoldState, key: string): void {
  state.diag.unknown += 1;
  state.diag.unknownByType[key] = (state.diag.unknownByType[key] ?? 0) + 1;
}

/** Running commands of earlier turns can no longer be told apart from abandoned ones. */
function markOpenCommandsUnresolved(state: CodexFoldState, events: FoldEvent[]): void {
  for (const itemId of state.openCalls.values()) {
    const item = state.items.get(itemId);

    if (item && item.kind === 'command' && item.state.phase === 'running') {
      const updated: CommandFact = { ...item, state: { phase: 'unresolved' } };

      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    }
  }
}

function openTurn(
  state: CodexFoldState,
  turnId: string,
  atMs: number,
  events: FoldEvent[]
): number {
  markOpenCommandsUnresolved(state, events);

  const idx = state.turns.length;

  state.turns.push({
    id: turnId,
    startedAtMs: atMs,
    endedAtMs: null,
    itemIds: [],
    commandsSinceCommentary: [],
  });

  state.turnIndex.set(turnId, idx);
  state.headTurn = idx;
  emitTurn(state, idx, events);
  emitSession(state, events);

  return idx;
}

/** The turn a row belongs to: the one it names, else the open one, else one made for it. */
function turnFor(
  state: CodexFoldState,
  turnId: string | undefined,
  atMs: number,
  events: FoldEvent[]
): CodexTurnRecord {
  if (turnId) {
    const known = state.turnIndex.get(turnId);

    return state.turns[known ?? openTurn(state, turnId, atMs, events)];
  }

  if (state.headTurn >= 0) {
    return state.turns[state.headTurn];
  }

  return state.turns[openTurn(state, 'pre-prompt', atMs, events)];
}

function turnIdOf(payload: Row): string | undefined {
  const own = stringOf(payload.turn_id);

  if (own) {
    return own;
  }

  const passthrough = recordOf(payload.internal_chat_message_metadata_passthrough);

  return stringOf(passthrough?.turn_id);
}

function addItem(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  item: TurnItemFact,
  events: FoldEvent[]
): void {
  const id = item.ref.itemId;

  if (!turn.itemIds.includes(id)) {
    turn.itemIds.push(id);
  }

  state.items.set(id, item);
  events.push({ t: 'item', item });
}

function replaceItem(state: CodexFoldState, item: TurnItemFact, events: FoldEvent[]): void {
  state.items.set(item.ref.itemId, item);
  events.push({ t: 'item', item });
}

function refOf(state: CodexFoldState, turn: CodexTurnRecord, itemId: string): ItemRef {
  return { session: sessionUriOf(state), turnId: turn.id, itemId };
}

/** The id an item was folded under, following an alias one stream gave it. */
function canonicalId(state: CodexFoldState, id: string): string {
  return state.aliases.get(id) ?? id;
}

/**
 * Finds the item the other stream already folded under another id, by what it says. A
 * repeat from the same stream is a second item, never a twin, and it waits for its own:
 * the n-th copy one stream gives pairs with the n-th copy the other gives.
 */
function claimTwin(state: CodexFoldState, key: string, stream: number, id: string): string | null {
  const records = state.twins.get(key) ?? [];
  const twin = records.find((record) => (record.streams & stream) === 0 && record.itemId !== id);

  if (twin) {
    twin.streams |= stream;
    state.aliases.set(id, twin.itemId);

    return twin.itemId;
  }

  // An item seen again under its own id is not a new copy.
  if (!records.some((record) => record.itemId === id)) {
    records.push({ itemId: id, streams: stream });
    state.twins.set(key, records);
  }

  return null;
}

function outputHandles(
  uri: SessionUri,
  itemId: string,
  split: boolean
): Pick<OutputFact, 'handle' | 'stdoutHandle' | 'stderrHandle'> {
  const handle: BlobHandle = { sessionUri: uri, itemId, part: 'merged' };

  if (!split) {
    return { handle };
  }

  return {
    handle,
    stdoutHandle: { sessionUri: uri, itemId, part: 'stdout' },
    stderrHandle: { sessionUri: uri, itemId, part: 'stderr' },
  };
}

/** Commentary belongs to a command only when exactly one command follows it (§4.2). */
function commentaryFor(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  commandId: string,
  events: FoldEvent[]
): string | undefined {
  if (!turn.lastCommentaryItemId) {
    return undefined;
  }

  const before = turn.commandsSinceCommentary.length;

  turn.commandsSinceCommentary.push(commandId);

  if (before === 0) {
    return turn.lastCommentaryItemId;
  }

  if (before === 1) {
    const firstId = turn.commandsSinceCommentary[0];
    const first = state.items.get(firstId);

    if (first && first.kind === 'command' && first.commentaryItemId) {
      const { commentaryItemId: _dropped, ...rest } = first;

      replaceItem(state, rest, events);
    }
  }

  return undefined;
}

function handleSessionMeta(
  state: CodexFoldState,
  row: Row,
  payload: Row,
  events: FoldEvent[]
): void {
  state.diag.consumed += 1;

  const ordinal = numberOf(row.ordinal);
  const id = stringOf(payload.id);

  // Identity comes from the first row and nowhere else. A later session_meta is the head of
  // the history a fork copied, and names the thread it was copied from.
  if (ordinal !== 0) {
    if (
      id &&
      state.threadId !== null &&
      id !== state.threadId &&
      !state.copiedMetaIds.includes(id)
    ) {
      state.copiedMetaIds.push(id);
      emitSession(state, events);
    }

    return;
  }

  if (state.threadId !== null || !id) {
    return;
  }

  state.threadId = id;

  const source = recordOf(payload.source);
  const spawn = recordOf(recordOf(source?.subagent)?.thread_spawn);
  const parent = stringOf(payload.parent_thread_id) ?? stringOf(spawn?.parent_thread_id);

  if (parent) {
    state.parentThreadId = parent;
  }

  const forkedFrom = stringOf(payload.forked_from_id);

  if (forkedFrom) {
    state.forkedFromId = forkedFrom;
  }

  const nickname = stringOf(payload.agent_nickname) ?? stringOf(spawn?.agent_nickname);
  const agentPath = stringOf(payload.agent_path) ?? stringOf(spawn?.agent_path);
  const role = stringOf(payload.agent_role) ?? stringOf(spawn?.agent_role);

  if (nickname) {
    state.agentNickname = sanitizeDisplayText(nickname).trim();
  }

  if (agentPath) {
    state.agentPath = sanitizeDisplayText(agentPath).trim();
  }

  if (role) {
    state.agentRole = role;
  }

  const startOrdinal = numberOf(payload.subagent_history_start_ordinal);

  if (startOrdinal !== undefined && startOrdinal > 0) {
    state.inheritedBeforeOrdinal = startOrdinal;
  }

  const cwd = stringOf(payload.cwd);

  if (cwd) {
    state.cwd = fileUriToPath(cwd);
  }

  const branch = stringOf(recordOf(payload.git)?.branch);

  if (branch) {
    state.gitBranch = branch;
  }

  const version = stringOf(payload.cli_version);

  if (version) {
    state.version = version;
  }

  const startedAt = parseTimestampMs(payload.timestamp);

  if (startedAt > 0) {
    state.startedAtMs =
      state.startedAtMs === null ? startedAt : Math.min(state.startedAtMs, startedAt);
  }

  emitSession(state, events);
}

/** The last thing the copied history holds, for `inheritedThroughItemId`. */
function noteInherited(state: CodexFoldState, payload: Row): void {
  const item = recordOf(payload.item);
  const id = stringOf(item?.id) ?? stringOf(payload.call_id) ?? stringOf(payload.id);

  if (id) {
    state.inheritedThroughItemId = id;
  }
}

function recordActivity(state: CodexFoldState, atMs: number): void {
  if (atMs <= 0) {
    return;
  }

  if (state.startedAtMs === null || atMs < state.startedAtMs) {
    state.startedAtMs = atMs;
  }

  if (state.lastActivityAtMs === null || atMs > state.lastActivityAtMs) {
    state.lastActivityAtMs = atMs;
  }
}

function setPrompt(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  id: string,
  text: string,
  atMs: number,
  events: FoldEvent[]
): void {
  if (turn.prompt) {
    return;
  }

  turn.prompt = { id, text, source: 'unknown', atMs };

  if (!state.firstPromptTitle) {
    state.firstPromptTitle = sanitizeDisplayText(text).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  emitTurn(state, state.turnIndex.get(turn.id) ?? state.headTurn, events);
  emitSession(state, events);
}

/** The memory-citation block the model appends to an answer, which the client never shows. */
const MEMORY_CITATION = /<oai-mem-citation>[\s\S]*<\/oai-mem-citation>\s*$/;

/**
 * An answer as the client's `AgentMessage` gives it: the model's copy of the same answer
 * carries a trailing citation block the client strips, and is otherwise the same text.
 */
function shownAnswerText(text: string): string {
  return text.replace(MEMORY_CITATION, '');
}

function upsertAssistantMessage(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  id: string,
  modelText: string,
  phase: AssistantPhase,
  atMs: number,
  stream: number,
  events: FoldEvent[]
): void {
  const text = shownAnswerText(modelText);
  const known = canonicalId(state, id);
  const existing = state.items.get(known);

  if (existing && existing.kind === 'assistant_message') {
    if (existing.phase === 'unknown' && phase !== 'unknown') {
      replaceItem(state, { ...existing, phase }, events);
    }

    return;
  }

  const twinKey = `msg\u0000${turn.id}\u0000${phase}\u0000${text.trimEnd()}`;

  if (claimTwin(state, twinKey, stream, id) !== null) {
    return;
  }

  const message: AssistantMessageFact = {
    kind: 'assistant_message',
    ref: refOf(state, turn, id),
    liveness: 'active',
    atMs,
    messageId: id,
    blockIndex: 0,
    text,
    phase,
  };

  addItem(state, turn, message, events);

  // Only an answer the model called final is the turn's answer: commentary never is.
  if (phase === 'final_answer') {
    turn.finalAnswerItemId = id;
    emitTurn(state, state.turnIndex.get(turn.id) ?? state.headTurn, events);
  } else if (text.trim()) {
    turn.lastCommentaryItemId = id;
    turn.commandsSinceCommentary = [];
  }
}

function upsertReasoning(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  id: string,
  summary: string,
  atMs: number,
  events: FoldEvent[]
): void {
  const existing = state.items.get(id);

  if (existing && existing.kind === 'reasoning') {
    if (!existing.summary && summary) {
      replaceItem(state, { ...existing, summary }, events);
    }

    return;
  }

  const reasoning: ReasoningFact = {
    kind: 'reasoning',
    ref: refOf(state, turn, id),
    liveness: 'active',
    atMs,
    messageId: id,
    blockIndex: 0,
    ...(summary ? { summary } : {}),
  };

  addItem(state, turn, reasoning, events);
}

function summaryOf(raw: unknown): string {
  const parts: string[] = [];

  if (Array.isArray(raw)) {
    for (const part of raw) {
      const text = typeof part === 'string' ? part : textOf(recordOf(part)?.text);

      if (text) {
        parts.push(text);
      }
    }
  }

  return sanitizeDisplayText(parts.join('\n')).slice(0, 240);
}

/** A command's state as the client recorded it: its exit code is the real one. */
function nativePhaseOf(status: string | undefined, exitCode: number | null): CommandPhase {
  if (status === 'in_progress') {
    return { phase: 'running', background: false };
  }

  if (status === 'declined') {
    return {
      phase: 'settled',
      outcome: 'denied',
      exitCode: null,
      exitEvidence: 'none',
      background: false,
      note: 'declined',
    };
  }

  const failed = status === 'failed' || (exitCode !== null && exitCode !== 0);

  // A status the fold does not know says nothing about how the command went, so only a
  // failing exit code settles it.
  if (status !== undefined && status !== 'completed' && !failed) {
    return { phase: 'unresolved' };
  }

  return {
    phase: 'settled',
    outcome: failed ? 'failed' : 'ok',
    exitCode,
    exitEvidence: exitCode !== null ? 'native' : 'none',
    background: false,
    ...(failed && exitCode !== null ? { note: `exit ${exitCode}` } : {}),
  };
}

/** The client's record of a command: exit code, duration, output and where it ran. */
function foldCommandExecution(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  payload: Row,
  item: Row,
  id: string,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): void {
  const argv = argvOf(item.command);
  const command = argv ? commandOfArgv(argv) : textOf(item.command);
  const cwdRaw = stringOf(item.cwd);
  const exitCode = numberOf(item.exit_code) ?? null;
  const status = stringOf(item.status);
  const startedAt = numberOf(payload.started_at_ms) ?? atMs;
  const completedAt = numberOf(payload.completed_at_ms);
  const duration =
    durationMsOf(item.duration) ??
    (completedAt !== undefined && startedAt > 0 ? Math.max(0, completedAt - startedAt) : null);

  const phase = nativePhaseOf(status, exitCode);
  const split = isStringLike(item.stdout) || isStringLike(item.stderr);
  const merged = item.aggregated_output ?? item.formatted_output;
  const uri = sessionUriOf(state);
  const probe = `${textOf(merged)}${textOf(item.stdout)}${textOf(item.stderr)}`;

  const output: OutputFact = {
    streams: split ? 'split' : 'merged',
    source: 'transcript',
    sourceComplete: true,
    ...(split ? { stdoutUnits: unitsOf(item.stdout), stderrUnits: unitsOf(item.stderr) } : {}),
    ...(isStringLike(merged) ? { mergedUnits: unitsOf(merged) } : {}),
    hasAnsi: hasEscapeSequences(probe),
    ...outputHandles(uri, id, split),
  };

  const mergedPointer =
    item.aggregated_output !== undefined
      ? '/payload/item/aggregated_output'
      : '/payload/item/formatted_output';

  state.blobLocators.set(id, {
    itemId: id,
    lineOffset: pos.offset,
    lineLength: pos.length,
    merged: mergedPointer,
    ...(split ? { stdout: '/payload/item/stdout', stderr: '/payload/item/stderr' } : {}),
    execHeader: false,
  });

  state.nativeSettled.add(id);
  state.openCalls.delete(id);

  const existing = state.items.get(id);

  // The model's record came first: keep where and when it was issued, take the rest from
  // the client, which saw it run.
  if (existing && existing.kind === 'command') {
    replaceItem(
      state,
      {
        ...existing,
        durationMs: duration,
        raw: argv ? { argv, shell: argv[0] } : existing.raw,
        command: command || existing.command,
        cwd: cwdRaw ? fileUriToPath(cwdRaw) : existing.cwd,
        state: phase,
        output,
      },
      events
    );

    return;
  }

  const commentaryItemId = commentaryFor(state, turn, id, events);

  const fact: CommandFact = {
    kind: 'command',
    ref: refOf(state, turn, id),
    liveness: 'active',
    atMs: startedAt,
    durationMs: duration,
    raw: argv ? { argv, shell: argv[0] } : {},
    command,
    cwd: cwdRaw ? fileUriToPath(cwdRaw) : state.cwd,
    ...(commentaryItemId ? { commentaryItemId } : {}),
    state: phase,
    output,
  };

  addItem(state, turn, fact, events);
}

/** The model's record of a command (before 0.171, or alongside the client's after). */
function foldCommandCall(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  payload: Row,
  callId: string,
  atMs: number,
  events: FoldEvent[]
): void {
  // The client's record of this call came first and says more; this one adds nothing.
  if (state.items.has(callId)) {
    return;
  }

  let args: Row = {};

  try {
    args = recordOf(JSON.parse(textOf(payload.arguments))) ?? {};
  } catch {
    args = {};
  }

  const workdir = stringOf(args.workdir);
  const commentaryItemId = commentaryFor(state, turn, callId, events);

  const fact: CommandFact = {
    kind: 'command',
    ref: refOf(state, turn, callId),
    liveness: 'active',
    atMs,
    durationMs: null,
    raw: {},
    command: stringOf(args.cmd) ?? '',
    cwd: workdir ? fileUriToPath(workdir) : state.cwd,
    ...(commentaryItemId ? { commentaryItemId } : {}),
    state: { phase: 'running', background: false },
    output: { streams: 'merged', source: 'transcript', sourceComplete: true },
  };

  state.openCalls.set(callId, callId);
  addItem(state, turn, fact, events);
}

/** A command's state as the exec tool's header tells it: an exit code read from text. */
function legacyPhaseOf(parsed: ReturnType<typeof parseExecOutput>): CommandPhase {
  // A command still running when the call returned was left to a session the agent polls.
  if (parsed.runningSession !== null) {
    return {
      phase: 'settled',
      outcome: 'ok',
      exitCode: null,
      exitEvidence: 'none',
      background: true,
      backgroundTaskId: parsed.runningSession,
      note: `session ${parsed.runningSession}`,
    };
  }

  const failed = parsed.exitCode !== null && parsed.exitCode !== 0;

  return {
    phase: 'settled',
    outcome: failed ? 'failed' : 'ok',
    exitCode: parsed.exitCode,
    exitEvidence: parsed.exitCode !== null ? 'parsed' : 'none',
    background: false,
    ...(failed ? { note: `exit ${parsed.exitCode}` } : {}),
  };
}

function foldCommandOutput(
  state: CodexFoldState,
  existing: CommandFact,
  payload: Row,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): void {
  const id = existing.ref.itemId;

  state.openCalls.delete(id);

  // The client's record already settled it, with the real exit code: keep that one.
  if (state.nativeSettled.has(id)) {
    return;
  }

  const raw = payload.output;
  const head = textOf(raw);
  const parsed = parseExecOutput(head);
  const units = Math.max(0, unitsOf(raw) - parsed.bodyStart);
  const clipped = isClippedOutput(raw, parsed);

  const background = parsed.runningSession !== null;
  const phase = legacyPhaseOf(parsed);

  state.blobLocators.set(id, {
    itemId: id,
    lineOffset: pos.offset,
    lineLength: pos.length,
    merged: '/payload/output',
    execHeader: true,
  });

  replaceItem(
    state,
    {
      ...existing,
      durationMs:
        background || existing.atMs <= 0 || atMs <= 0 ? null : Math.max(0, atMs - existing.atMs),
      state: phase,
      output: {
        streams: 'merged',
        source: 'transcript',
        sourceComplete: !clipped,
        mergedUnits: units,
        hasAnsi: hasEscapeSequences(head.slice(parsed.bodyStart)),
        ...outputHandles(sessionUriOf(state), id, false),
      },
    },
    events
  );
}

function toolKindOf(name: string): ToolKind {
  switch (name) {
    case 'apply_patch':
      return 'edit';
    case 'view_image':
      return 'read';
    case 'web_search':
      return 'fetch';
    case 'update_plan':
      return 'think';
    default:
      return 'other';
  }
}

function upsertToolCall(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  id: string,
  fields: Omit<ToolCallFact, 'kind' | 'ref' | 'liveness'>,
  events: FoldEvent[]
): ToolCallFact {
  const existing = state.items.get(id);

  if (existing && existing.kind === 'tool_call') {
    const merged: ToolCallFact = {
      ...existing,
      ...fields,
      atMs: existing.atMs > 0 ? existing.atMs : fields.atMs,
      locations: fields.locations.length > 0 ? fields.locations : existing.locations,
    };

    replaceItem(state, merged, events);

    return merged;
  }

  const fact: ToolCallFact = {
    kind: 'tool_call',
    ref: refOf(state, turn, id),
    liveness: 'active',
    ...fields,
  };

  addItem(state, turn, fact, events);

  return fact;
}

function settleToolCall(
  state: CodexFoldState,
  existing: ToolCallFact,
  payload: Row,
  atMs: number,
  events: FoldEvent[]
): void {
  if (existing.status === 'settled') {
    return;
  }

  const units = Array.isArray(payload.output)
    ? payload.output.reduce((sum: number, part) => sum + unitsOf(recordOf(part)?.text), 0)
    : unitsOf(payload.output);

  replaceItem(
    state,
    {
      ...existing,
      durationMs: existing.atMs > 0 && atMs > 0 ? Math.max(0, atMs - existing.atMs) : null,
      status: 'settled',
      output: { streams: 'merged', source: 'transcript', sourceComplete: true, mergedUnits: units },
    },
    events
  );
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

/**
 * One patch, as both streams can name it: the files it touched, by name alone, since the
 * model writes paths relative to the thread and the client writes them absolute.
 */
function patchTwinKey(turn: CodexTurnRecord, paths: readonly string[]): string {
  const names = paths.map((path) => path.slice(path.lastIndexOf('/') + 1)).sort();

  return `patch\u0000${turn.id}\u0000${names.join('\u0000')}`;
}

function dropArtifactsOf(state: CodexFoldState, itemId: string): void {
  for (const [id, artifact] of state.artifacts) {
    if (artifact.kind === 'file_change' && artifact.producedBy.itemId === itemId) {
      state.artifacts.delete(id);
    }
  }
}

/** A `FileChange`: each path it touched as an exact artifact, and the edit as a tool call. */
function foldFileChange(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  item: Row,
  id: string,
  atMs: number,
  events: FoldEvent[]
): void {
  const changes = recordOf(item.changes) ?? {};
  const paths = Object.keys(changes);
  const known = canonicalId(state, id);
  const itemId =
    known !== id ? known : (claimTwin(state, patchTwinKey(turn, paths), STREAM_EVENT, id) ?? id);

  const fact = upsertToolCall(
    state,
    turn,
    itemId,
    {
      atMs,
      durationMs: null,
      toolName: 'apply_patch',
      toolKind: 'edit',
      locations: paths.map((path): FileLocation => ({ path: fileUriToPath(path) })),
      status: 'settled',
      ...(item.status === 'failed' ? { isError: true } : {}),
    },
    events
  );

  dropArtifactsOf(state, itemId);

  paths.forEach((rawPath, index) => {
    const change = recordOf(changes[rawPath]) ?? {};
    const type = stringOf(change.type);
    const path = fileUriToPath(rawPath);
    const movedTo = stringOf(change.move_path);
    const diff = change.unified_diff;
    const exactDiff = typeof diff === 'string';
    const counted = exactDiff ? countDiffLines(diff) : null;
    const added = type === 'add' && typeof change.content === 'string';

    const artifact: Artifact = {
      kind: 'file_change',
      id: `${itemId}#${index}`,
      producedBy: fact.ref,
      fidelity: diff instanceof LargeString ? 'glance' : 'exact',
      path: movedTo ? fileUriToPath(movedTo) : path,
      changeKind:
        type === 'add' ? 'create' : type === 'delete' ? 'delete' : movedTo ? 'rename' : 'modify',
      ...(movedTo ? { oldPath: path } : {}),
      ...(exactDiff ? { unifiedDiff: diff } : {}),
      ...(counted ? counted : {}),
      ...(added ? { additions: (change.content as string).split('\n').length } : {}),
    };

    state.artifacts.set(artifact.id, artifact);
  });
}

const PATCH_HEADER_RE = /^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/;

/** The model's `apply_patch` input: which files, read from its headers, as glance artifacts. */
function foldPatchCall(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  payload: Row,
  callId: string,
  atMs: number,
  events: FoldEvent[]
): void {
  if (state.items.has(canonicalId(state, callId))) {
    return;
  }

  const files: Array<{ path: string; kind: 'create' | 'modify' | 'delete'; movedTo?: string }> = [];

  for (const line of textOf(payload.input).split('\n')) {
    const m = PATCH_HEADER_RE.exec(line);

    if (!m) {
      continue;
    }

    if (m[3] && files.length > 0) {
      files[files.length - 1].movedTo = m[3].trim();
    } else if (m[1] && m[2]) {
      files.push({
        path: m[2].trim(),
        kind: m[1] === 'Add' ? 'create' : m[1] === 'Delete' ? 'delete' : 'modify',
      });
    }
  }

  const absolute = files.map((file) => file.movedTo ?? file.path);

  // The client's FileChange may have named the same patch by another id: it is that edit.
  const patched = files.map((file) => file.path);

  if (claimTwin(state, patchTwinKey(turn, patched), STREAM_RESPONSE, callId) !== null) {
    return;
  }

  const fact = upsertToolCall(
    state,
    turn,
    callId,
    {
      atMs,
      durationMs: null,
      toolName: 'apply_patch',
      toolKind: 'edit',
      locations: absolute.map((path): FileLocation => ({ path })),
      status: 'running',
    },
    events
  );

  files.forEach((file, index) => {
    const artifact: Artifact = {
      kind: 'file_change',
      id: `${callId}#${index}`,
      producedBy: fact.ref,
      fidelity: 'glance',
      path: file.movedTo ?? file.path,
      changeKind: file.movedTo ? 'rename' : file.kind,
      ...(file.movedTo ? { oldPath: file.path } : {}),
    };

    state.artifacts.set(artifact.id, artifact);
  });
}

function foldSubagentActivity(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  item: Row,
  id: string,
  atMs: number,
  events: FoldEvent[]
): void {
  const child = stringOf(item.agent_thread_id);
  const kind = stringOf(item.kind);

  if (!child) {
    return;
  }

  const startedBy = state.subagents.get(child);

  if (kind === 'started' && !startedBy) {
    const childUri = threadUri(child);
    const agentPath = stringOf(item.agent_path);
    const model = stringOf(item.model);

    const fact: SubagentFact = {
      kind: 'subagent',
      ref: refOf(state, turn, id),
      liveness: 'active',
      atMs,
      ...(childUri ? { childSessionUri: childUri } : {}),
      agentId: child,
      description: agentPath ? sanitizeDisplayText(agentPath) : 'Subagent thread',
      status: 'running',
      ...(model ? { model } : {}),
    };

    state.subagents.set(child, id);
    addItem(state, turn, fact, events);

    return;
  }

  const existing = startedBy ? state.items.get(startedBy) : undefined;

  if (kind === 'completed' && existing && existing.kind === 'subagent') {
    replaceItem(state, { ...existing, status: 'settled' }, events);
  }
}

function foldMcpToolCall(
  state: CodexFoldState,
  turn: CodexTurnRecord,
  item: Row,
  id: string,
  atMs: number,
  events: FoldEvent[]
): void {
  const server = stringOf(item.server) ?? '';
  const tool = stringOf(item.tool) ?? '';
  const result = recordOf(item.result);
  const readOnly = typeof item.readOnlyHint === 'boolean' ? item.readOnlyHint : undefined;
  const failed = item.status === 'failed' || result?.isError === true;

  upsertToolCall(
    state,
    turn,
    id,
    {
      atMs,
      durationMs: durationMsOf(item.duration),
      toolName: `mcp__${server}__${tool}`,
      toolKind: 'mcp',
      mcp: { server, tool, ...(readOnly !== undefined ? { readOnlyHint: readOnly } : {}) },
      locations: [],
      status: 'settled',
      ...(failed ? { isError: true } : {}),
    },
    events
  );

  // The thread's title, as the agent set it through the client's own tool.
  if (tool === 'set_thread_title' && !failed) {
    const title = stringOf(recordOf(item.arguments)?.title);

    if (title && title.trim()) {
      state.aiTitle = sanitizeDisplayText(title).replace(/\s+/g, ' ').trim().slice(0, 120);
      emitSession(state, events);
    }
  }
}

/** `event_msg` `item_completed`: the client's record of one item, once it is done. */
function foldItemCompleted(
  state: CodexFoldState,
  payload: Row,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): boolean {
  const item = recordOf(payload.item);
  const type = stringOf(item?.type);
  const id = stringOf(item?.id);

  if (!item || !type || !id) {
    return false;
  }

  const turn = turnFor(state, turnIdOf(payload), atMs, events);

  switch (type) {
    case 'CommandExecution':
      foldCommandExecution(state, turn, payload, item, id, atMs, pos, events);

      return true;

    case 'AgentMessage':
      upsertAssistantMessage(
        state,
        turn,
        id,
        contentParts(item.content).join(''),
        phaseOf(item.phase),
        atMs,
        STREAM_EVENT,
        events
      );

      return true;

    case 'UserMessage': {
      const text = promptTextOf(item.content);

      if (text) {
        setPrompt(state, turn, id, text, atMs, events);
      }

      return true;
    }

    case 'Reasoning':
      upsertReasoning(state, turn, id, summaryOf(item.summary_text), atMs, events);

      return true;

    case 'FileChange':
      foldFileChange(state, turn, item, id, atMs, events);

      return true;

    case 'McpToolCall':
      foldMcpToolCall(state, turn, item, id, atMs, events);

      return true;

    case 'ImageView': {
      const path = stringOf(item.path);

      upsertToolCall(
        state,
        turn,
        id,
        {
          atMs,
          durationMs: null,
          toolName: 'view_image',
          toolKind: 'read',
          locations: path ? [{ path: fileUriToPath(path) }] : [],
          status: 'settled',
        },
        events
      );

      return true;
    }

    case 'WebSearch':
    case 'Extension':
      upsertToolCall(
        state,
        turn,
        id,
        {
          atMs,
          durationMs: numberOf(item.durationMs) ?? null,
          toolName: stringOf(item.kind) ?? 'web_search',
          toolKind: 'fetch',
          locations: [],
          status: 'settled',
        },
        events
      );

      return true;

    case 'CollabAgentToolCall':
      upsertToolCall(
        state,
        turn,
        id,
        {
          atMs,
          durationMs: null,
          toolName: `collab.${stringOf(item.tool) ?? 'call'}`,
          toolKind: 'other',
          locations: [],
          status: item.status === 'in_progress' ? 'running' : 'settled',
        },
        events
      );

      return true;

    case 'DynamicToolCall': {
      const namespace = stringOf(item.namespace);
      const tool = stringOf(item.tool) ?? 'tool';

      upsertToolCall(
        state,
        turn,
        id,
        {
          atMs,
          durationMs: null,
          toolName: namespace ? `${namespace}.${tool}` : tool,
          toolKind: 'other',
          locations: [],
          status: item.status === 'in_progress' ? 'running' : 'settled',
          ...(item.status === 'failed' ? { isError: true } : {}),
        },
        events
      );

      return true;
    }

    case 'Plan':
      upsertToolCall(
        state,
        turn,
        id,
        {
          atMs,
          durationMs: null,
          toolName: 'plan',
          toolKind: 'think',
          locations: [],
          status: 'settled',
        },
        events
      );

      return true;

    case 'SubAgentActivity':
      foldSubagentActivity(state, turn, item, id, atMs, events);

      return true;

    case 'ContextCompaction': {
      const compaction: CompactionFact = {
        kind: 'compaction',
        ref: refOf(state, turn, id),
        liveness: 'active',
        atMs,
      };

      addItem(state, turn, compaction, events);

      return true;
    }

    case 'FunctionCallOutput':
      return true;

    default:
      return false;
  }
}

/** `response_item`: the model's record, the only one before 0.171. */
function foldResponseItem(
  state: CodexFoldState,
  payload: Row,
  type: string,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): boolean {
  const turn = turnFor(state, turnIdOf(payload), atMs, events);
  const callId = stringOf(payload.call_id);

  if (type === 'message') {
    const role = stringOf(payload.role);
    const id = stringOf(payload.id) ?? `line-${pos.offset}`;

    if (role === 'user') {
      const text = promptTextOf(payload.content);

      if (text) {
        setPrompt(state, turn, id, text, atMs, events);
      }
    } else if (role === 'assistant') {
      upsertAssistantMessage(
        state,
        turn,
        id,
        contentParts(payload.content).join(''),
        phaseOf(payload.phase),
        atMs,
        STREAM_RESPONSE,
        events
      );
    }

    return true;
  }

  if (type === 'reasoning') {
    const id = stringOf(payload.id) ?? `line-${pos.offset}`;

    upsertReasoning(state, turn, id, summaryOf(payload.summary), atMs, events);

    return true;
  }

  if (type === 'function_call' && callId) {
    const name = stringOf(payload.name) ?? 'function';

    if (COMMAND_FUNCTIONS.has(name)) {
      foldCommandCall(state, turn, payload, callId, atMs, events);
    } else if (!state.items.has(callId)) {
      upsertToolCall(
        state,
        turn,
        callId,
        {
          atMs,
          durationMs: null,
          toolName: name,
          toolKind: toolKindOf(name),
          locations: [],
          status: 'running',
        },
        events
      );
    }

    return true;
  }

  if (type === 'custom_tool_call' && callId) {
    const name = stringOf(payload.name) ?? 'tool';

    if (name === 'apply_patch') {
      foldPatchCall(state, turn, payload, callId, atMs, events);
    } else if (!state.items.has(callId)) {
      upsertToolCall(
        state,
        turn,
        callId,
        {
          atMs,
          durationMs: null,
          toolName: name,
          toolKind: toolKindOf(name),
          locations: [],
          status: 'running',
        },
        events
      );
    }

    return true;
  }

  if ((type === 'function_call_output' || type === 'custom_tool_call_output') && callId) {
    const existing = state.items.get(canonicalId(state, callId));

    if (existing && existing.kind === 'command') {
      foldCommandOutput(state, existing, payload, atMs, pos, events);
    } else if (existing && existing.kind === 'tool_call') {
      settleToolCall(state, existing, payload, atMs, events);
    }

    return true;
  }

  return false;
}

function foldUsageRecord(
  state: CodexFoldState,
  row: Row,
  payload: Row,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): void {
  const turn = turnFor(state, turnIdOf(payload), atMs, events);
  const usage = usageOf(payload.usage, turn.model);

  state.sawUsageRecords = true;

  if (!usage) {
    return;
  }

  const key = stringOf(payload.response_id) ?? `ordinal-${numberOf(row.ordinal) ?? pos.offset}`;
  const previous = state.usage.get(key);

  // A response reported twice is counted once, as its last report says.
  if (previous) {
    state.usageTotal = addUsage(state.usageTotal, previous, -1);
    turn.usage = addUsage(turn.usage, previous, -1);
  }

  state.usage.set(key, usage);
  state.usageTotal = addUsage(state.usageTotal, usage, 1);
  turn.usage = addUsage(turn.usage, usage, 1);

  emitTurn(state, state.turnIndex.get(turn.id) ?? state.headTurn, events);
  emitSession(state, events);
}

/** Before `token_usage_record`, a running total: what each step added is what it used. */
function foldTokenCount(
  state: CodexFoldState,
  payload: Row,
  atMs: number,
  events: FoldEvent[]
): boolean {
  if (state.sawUsageRecords) {
    return false;
  }

  const totals = usageOf(recordOf(payload.info)?.total_token_usage);

  if (!totals) {
    return false;
  }

  const delta = totalsDelta(totals, state.lastTotals);

  state.lastTotals = totals;

  const turn = turnFor(state, undefined, atMs, events);
  const used = turn.model ? { ...delta, model: turn.model } : delta;

  state.usageTotal = addUsage(state.usageTotal, used, 1);
  turn.usage = addUsage(turn.usage, used, 1);

  emitTurn(state, state.headTurn, events);
  emitSession(state, events);

  return true;
}

function foldEvent(
  state: CodexFoldState,
  payload: Row,
  type: string,
  atMs: number,
  pos: LinePos,
  events: FoldEvent[]
): 'consumed' | 'ignored' | 'unknown' {
  if (type === 'item_completed') {
    return foldItemCompleted(state, payload, atMs, pos, events) ? 'consumed' : 'unknown';
  }

  if (type === 'task_started') {
    const turnId = stringOf(payload.turn_id) ?? `turn-${pos.offset}`;
    const startedAt = numberOf(payload.started_at);
    const known = state.turnIndex.get(turnId);

    if (known === undefined) {
      openTurn(state, turnId, startedAt !== undefined ? startedAt * 1000 : atMs, events);
    }

    return 'consumed';
  }

  if (type === 'task_complete' || type === 'turn_aborted') {
    const turnId = stringOf(payload.turn_id);
    const idx = turnId !== undefined ? state.turnIndex.get(turnId) : state.headTurn;

    if (idx === undefined || idx < 0) {
      return 'consumed';
    }

    const completedAt = numberOf(payload.completed_at);
    const endedAt = completedAt !== undefined ? completedAt * 1000 : atMs;

    state.turns[idx].endedAtMs = endedAt > 0 ? endedAt : null;

    if (type === 'turn_aborted') {
      markOpenCommandsUnresolved(state, events);
    }

    emitTurn(state, idx, events);

    return 'consumed';
  }

  if (type === 'token_count') {
    return foldTokenCount(state, payload, atMs, events) ? 'consumed' : 'ignored';
  }

  return IGNORED_EVENTS.has(type) ? 'ignored' : 'unknown';
}

function foldTurnContext(
  state: CodexFoldState,
  payload: Row,
  atMs: number,
  events: FoldEvent[]
): void {
  const turn = turnFor(state, stringOf(payload.turn_id), atMs, events);
  const cwd = stringOf(payload.cwd);
  const model = stringOf(payload.model);

  if (cwd) {
    state.cwd = fileUriToPath(cwd);
  }

  if (model) {
    turn.model = model;
  }
}

/** Context the client hands the model as a tool's output, with no call that asked for it. */
function isUncalledOutput(type: string, payload: Row): boolean {
  const isOutput = type === 'function_call_output' || type === 'custom_tool_call_output';

  return isOutput && stringOf(payload.call_id) === undefined;
}

function parseRow(line: string): Row | null {
  if (line.length > OVERSIZED_LINE_UNITS) {
    return slimOversizedLine(line);
  }

  try {
    return recordOf(JSON.parse(line));
  } catch {
    return null;
  }
}

function pushRow(state: CodexFoldState, line: string, pos: LinePos): FoldEvent[] {
  const events: FoldEvent[] = [];
  const row = parseRow(line);
  const rowType = row ? stringOf(row.type) : undefined;

  if (!row || !rowType) {
    state.diag.malformed += 1;

    return events;
  }

  if (line.length > OVERSIZED_LINE_UNITS) {
    state.diag.oversizedEnvelopeOnly += 1;
  }

  const payload = recordOf(row.payload) ?? {};

  if (rowType === 'session_meta') {
    handleSessionMeta(state, row, payload, events);

    return events;
  }

  const ordinal = numberOf(row.ordinal);

  // The copied history of a fork is its parent's, already folded there.
  if (
    state.inheritedBeforeOrdinal !== null &&
    ordinal !== undefined &&
    ordinal < state.inheritedBeforeOrdinal
  ) {
    noteInherited(state, payload);
    countIgnored(state, 'inherited');

    return events;
  }

  const atMs = parseTimestampMs(row.timestamp);
  const payloadType = stringOf(payload.type) ?? '';
  const key = payloadType ? `${rowType}:${payloadType}` : rowType;

  recordActivity(state, atMs);

  if (IGNORED_ROW_TYPES.has(rowType)) {
    countIgnored(state, rowType);

    return events;
  }

  if (rowType === 'turn_context') {
    state.diag.consumed += 1;
    foldTurnContext(state, payload, atMs, events);

    return events;
  }

  if (rowType === 'token_usage_record') {
    state.diag.consumed += 1;
    foldUsageRecord(state, row, payload, atMs, pos, events);

    return events;
  }

  if (rowType === 'event_msg') {
    const outcome = foldEvent(state, payload, payloadType, atMs, pos, events);
    const itemType = stringOf(recordOf(payload.item)?.type);

    if (outcome === 'consumed') {
      state.diag.consumed += 1;
    } else if (outcome === 'ignored') {
      countIgnored(state, key);
    } else {
      countUnknown(state, itemType ? `${key}:${itemType}` : key);
    }

    return events;
  }

  if (rowType === 'response_item') {
    if (IGNORED_RESPONSE_ITEMS.has(payloadType)) {
      countIgnored(state, key);
    } else if (isUncalledOutput(payloadType, payload)) {
      countIgnored(state, `${key}:uncalled`);
    } else if (foldResponseItem(state, payload, payloadType, atMs, pos, events)) {
      state.diag.consumed += 1;
    } else {
      countUnknown(state, key);
    }

    return events;
  }

  countUnknown(state, rowType);

  return events;
}

function emptyState(): CodexFoldState {
  return {
    threadId: null,
    inheritedBeforeOrdinal: null,
    copiedMetaIds: [],
    cwd: null,
    startedAtMs: null,
    lastActivityAtMs: null,
    turns: [],
    turnIndex: new Map(),
    headTurn: -1,
    items: new Map(),
    openCalls: new Map(),
    nativeSettled: new Set(),
    aliases: new Map(),
    twins: new Map(),
    subagents: new Map(),
    usage: new Map(),
    usageTotal: null,
    sawUsageRecords: false,
    lastTotals: null,
    artifacts: new Map(),
    blobLocators: new Map(),
    diag: createEmptyDiagnostics(),
  };
}

interface CodexSnapshot {
  readonly v: number;
  readonly scalars: Omit<
    CodexFoldState,
    | 'turns'
    | 'turnIndex'
    | 'items'
    | 'openCalls'
    | 'nativeSettled'
    | 'aliases'
    | 'twins'
    | 'subagents'
    | 'usage'
    | 'artifacts'
    | 'blobLocators'
    | 'diag'
  >;
  readonly turns: CodexTurnRecord[];
  readonly items: Array<[string, TurnItemFact]>;
  readonly openCalls: Array<[string, string]>;
  readonly nativeSettled: string[];
  readonly aliases: Array<[string, string]>;
  readonly twins: Array<[string, TwinRecord[]]>;
  readonly subagents: Array<[string, string]>;
  readonly usage: Array<[string, CountedTokenUsage]>;
  readonly artifacts: Array<[string, Artifact]>;
  readonly blobLocators: Array<[string, CodexBlobLocator]>;
  readonly diag: FoldDiagnostics;
}

export const codexFold: Fold<CodexFoldState> = {
  version: CODEX_FOLD_VERSION,

  init: emptyState,

  push(state: CodexFoldState, line: string, pos: LinePos): FoldEvent[] {
    state.diag.lines += 1;

    return pushRow(state, line, pos);
  },

  snapshot(state: CodexFoldState): string {
    const {
      turns,
      turnIndex: _turnIndex,
      items,
      openCalls,
      nativeSettled,
      aliases,
      twins,
      subagents,
      usage,
      artifacts,
      blobLocators,
      diag,
      ...scalars
    } = state;

    const snapshot: CodexSnapshot = {
      v: CODEX_FOLD_VERSION,
      scalars,
      turns,
      items: [...items.entries()],
      openCalls: [...openCalls.entries()],
      nativeSettled: [...nativeSettled],
      aliases: [...aliases.entries()],
      twins: [...twins.entries()],
      subagents: [...subagents.entries()],
      usage: [...usage.entries()],
      artifacts: [...artifacts.entries()],
      blobLocators: [...blobLocators.entries()],
      diag: cloneDiagnostics(diag),
    };

    return JSON.stringify(snapshot);
  },

  restore(json: string): CodexFoldState {
    const raw = JSON.parse(json) as CodexSnapshot;

    if (raw.v !== CODEX_FOLD_VERSION) {
      throw new Error(`Unsupported CodexFold snapshot version: ${String(raw.v)}`);
    }

    const turns = raw.turns.map((turn) => ({
      ...turn,
      itemIds: [...turn.itemIds],
      commandsSinceCommentary: [...turn.commandsSinceCommentary],
    }));

    return {
      ...raw.scalars,
      copiedMetaIds: [...raw.scalars.copiedMetaIds],
      turns,
      turnIndex: new Map(turns.map((turn, idx) => [turn.id, idx])),
      items: new Map(raw.items),
      openCalls: new Map(raw.openCalls),
      nativeSettled: new Set(raw.nativeSettled),
      aliases: new Map(raw.aliases),
      twins: new Map(raw.twins),
      subagents: new Map(raw.subagents),
      usage: new Map(raw.usage),
      artifacts: new Map(raw.artifacts),
      blobLocators: new Map(raw.blobLocators),
      diag: cloneDiagnostics(raw.diag),
    };
  },
};

/** Clean snapshots of what a rollout folded to: the same shape the Claude fold gives. */
export function materializeCodexFold(state: CodexFoldState): {
  session: SessionFact;
  turns: TurnFact[];
  items: TurnItemFact[];
  commands: CommandFact[];
  artifacts: Artifact[];
  diagnostics: FoldDiagnostics;
} {
  const items = [...state.items.values()];

  return {
    session: buildCodexSessionFact(state),
    turns: state.turns.map((_, idx) => buildCodexTurnFact(state, idx)),
    items,
    commands: items.filter((item): item is CommandFact => item.kind === 'command'),
    artifacts: [...state.artifacts.values()],
    diagnostics: cloneDiagnostics(state.diag),
  };
}

/** The text of a thread's last answer: the last turn's final answer, never its commentary. */
export function lastCodexAnswer(state: CodexFoldState): string | undefined {
  for (let idx = state.turns.length - 1; idx >= 0; idx--) {
    const answerId = state.turns[idx].finalAnswerItemId;
    const answer = answerId ? state.items.get(answerId) : undefined;

    if (answer && answer.kind === 'assistant_message') {
      return answer.text;
    }
  }

  return undefined;
}
