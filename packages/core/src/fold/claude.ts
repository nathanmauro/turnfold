import {
  type ApprovalFact,
  type AssistantMessageFact,
  type BlobHandle,
  type CommandFact,
  type CommandPhase,
  type CompactionFact,
  type FileLocation,
  type FoldDiagnostics,
  type HumanPromptFact,
  type Lineage,
  type Liveness,
  type OutputFact,
  type ReasoningFact,
  type SessionFact,
  type SessionTitle,
  type SessionUri,
  type SubagentFact,
  type CountedTokenUsage,
  type ToolCallFact,
  type ToolKind,
  type TurnEdge,
  type TurnFact,
  type TurnItemFact,
  cloneDiagnostics,
  createEmptyDiagnostics,
  createEmptyUsage,
} from '../model.js';
import { hasEscapeSequences, sanitizeDisplayText } from '../sanitize.js';
import { isValidNativeId, makeSessionUri } from '../uri.js';
import {
  KNOWN_BLOAT_TYPES,
  OVERSIZED_LINE_UNITS,
  type OversizedEnvelope,
  extractOversizedEnvelope,
  scanTopLevelType,
} from './envelope.js';
import type { Fold, FoldEvent, LinePos } from './events.js';

export const CLAUDE_FOLD_VERSION = 1;

/** Known non-conversation metadata/state rows ignored without polluting unknown counts. */
const KNOWN_IGNORED_TYPES = new Set<string>([
  'file-history-snapshot',
  'file-history-delta',
  'session-owner',
  'mode',
  'permission-mode',
  'bridge-session',
  'atis-latch',
  'queue-operation',
  'tools-used',
  'derived-from',
  'continued-in',
  'frame-link',
  'summary',
  'pr-link',
  'progress',
]);

const INJECTED_USER_PREFIXES = [
  '<task-notification>',
  '<system-reminder>',
  '<local-command-',
  '<command-name>',
  '<command-message>',
  '<command-stdout>',
  '<command-stderr>',
  '[Request interrupted',
];

const REFUSED_RE = new RegExp(
  [
    "doesn't want to (?:proceed|take)",
    'tool use was rejected',
    'needs approval',
    'requires approval',
    'approval required',
    "haven't granted",
    'has been denied',
    'was denied',
    'was blocked\\b',
    'hook error: Blocked',
    '^Blocked:',
    '^Permission to use .+ denied',
    'gave no verdict',
    'Auto mode is unavailable',
  ].join('|'),
  'i'
);

const INTERRUPTED_RE = /^\[?(?:Request|Tool call) interrupted|interrupted by user/i;
const EXIT_CODE_RE = /^(?:Error: )?Exit code (\d+)$/;

/** Server-internal locator captured during folding so @nathanmauro/agentic-sdk-node builds safe BlobRefs. */
export interface ClaudeBlobLocator {
  readonly itemId: string;
  readonly lineOffset: number;
  readonly lineLength: number;
  readonly rowUuid: string | null;
  readonly blockIndex: number;
  readonly hasSplitStreams: boolean;
  readonly persistedOutputPath?: string;
  readonly persistedOutputSize?: number;
  readonly isError: boolean;
}

interface TurnRecord {
  id: string;
  parentTurn: number;
  edge: TurnEdge;
  liveness: Liveness;
  startedAtMs: number;
  endedAtMs: number | null;
  prompt?: HumanPromptFact;
  finalAnswerItemId?: string;
  itemIds: string[];
  lastAssistantTextItemId?: string;
  commandsSinceLastText: string[];
  messageIds: string[];
}

export interface ClaudeFoldState {
  sessionId: string | null;
  agentId: string | null;
  isSubagentFile: boolean | null;
  cwd: string | null;
  gitBranch?: string;
  version?: string;
  startedAtMs: number | null;
  lastActivityAtMs: number | null;
  customTitle?: string;
  agentName?: string;
  aiTitle?: string;
  firstPromptTitle?: string;
  lastPromptTitle?: string;
  costUsd?: number;
  /** Conversation DAG row uuid -> turn index in `turns`. */
  rows: Map<string, number>;
  turns: TurnRecord[];
  headTurn: number;
  /** All folded items keyed by native itemId (never deleted on rewind; liveness flips instead). */
  items: Map<string, TurnItemFact>;
  /** Open tool_use_id -> itemId awaiting tool_result. */
  openCalls: Map<string, string>;
  /** Deduplicated per-message token usage using max per field. */
  openUsage: Map<string, CountedTokenUsage>;
  /** Internal byte/spillover locators for @nathanmauro/agentic-sdk-node BlobStore (never serialized on wire). */
  blobLocators: Map<string, ClaudeBlobLocator>;
  diag: FoldDiagnostics;
}

function defaultSessionUri(state: ClaudeFoldState): SessionUri {
  const sid = state.sessionId && isValidNativeId(state.sessionId) ? state.sessionId : 'unknown';

  if (state.isSubagentFile && state.agentId && isValidNativeId(state.agentId)) {
    return makeSessionUri('claude', sid, state.agentId);
  }

  return makeSessionUri('claude', sid);
}

function computeTitle(state: ClaudeFoldState): SessionTitle {
  if (state.customTitle) {
    return { text: state.customTitle, source: 'custom' };
  }

  if (state.agentName) {
    return { text: state.agentName, source: 'agent_name' };
  }

  if (state.aiTitle) {
    return { text: state.aiTitle, source: 'ai' };
  }

  if (state.firstPromptTitle) {
    return { text: state.firstPromptTitle, source: 'first_prompt' };
  }

  if (state.lastPromptTitle) {
    return { text: state.lastPromptTitle, source: 'last_prompt' };
  }

  return { text: state.sessionId ?? 'Untitled session', source: 'fallback' };
}

function sumUsage(usages: Iterable<CountedTokenUsage>, costUsd?: number): CountedTokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  let lastModel: string | undefined;

  for (const u of usages) {
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    cacheReadTokens += u.cacheReadTokens;
    cacheWriteTokens += u.cacheWriteTokens;

    if (typeof u.reasoningTokens === 'number') {
      reasoningTokens += u.reasoningTokens;
      hasReasoning = true;
    }

    if (u.model) {
      lastModel = u.model;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(typeof costUsd === 'number' ? { costUsd } : {}),
    ...(lastModel ? { model: lastModel } : {}),
  };
}

function turnUsageOf(state: ClaudeFoldState, turn: TurnRecord): CountedTokenUsage | undefined {
  if (turn.messageIds.length === 0) {
    return undefined;
  }

  const list: CountedTokenUsage[] = [];

  for (const mid of turn.messageIds) {
    const u = state.openUsage.get(mid);

    if (u) {
      list.push(u);
    }
  }

  return list.length > 0 ? sumUsage(list) : undefined;
}

export function buildTurnFact(state: ClaudeFoldState, idx: number): TurnFact {
  const rec = state.turns[idx];
  const parentTurnId = rec.parentTurn >= 0 ? state.turns[rec.parentTurn].id : null;
  const usage = turnUsageOf(state, rec);

  return {
    id: rec.id,
    session: defaultSessionUri(state),
    parentTurnId,
    edge: rec.edge,
    liveness: rec.liveness,
    startedAtMs: rec.startedAtMs,
    endedAtMs: rec.endedAtMs,
    ...(rec.prompt ? { prompt: rec.prompt } : {}),
    ...(rec.finalAnswerItemId ? { finalAnswerItemId: rec.finalAnswerItemId } : {}),
    itemIds: [...rec.itemIds],
    ...(usage ? { usage } : {}),
  };
}

export function buildSessionFact(state: ClaudeFoldState): SessionFact {
  const uri = defaultSessionUri(state);
  const isSubagent = state.isSubagentFile && state.agentId !== null && state.agentId !== '';

  // A subagent's lines carry the id of the session that started it. Its own id, the one the
  // harness tells it from that session by, is the agent id.
  const nativeId = isSubagent && state.agentId ? state.agentId : (state.sessionId ?? 'unknown');
  let activeTurnCount = 0;

  for (const t of state.turns) {
    if (t.liveness === 'active') {
      activeTurnCount += 1;
    }
  }

  // No message said what it used: that is "not reported", which a row of zeros would hide.
  const reportsUsage = state.openUsage.size > 0 || typeof state.costUsd === 'number';

  // Which item started a subagent is not in its own transcript. Whoever folds the session
  // that started it knows, and adds `parent` (`withSubagentParent`).
  const lineage: Lineage =
    isSubagent && state.agentId ? { kind: 'subagent', agentId: state.agentId } : { kind: 'root' };

  return {
    uri,
    harness: 'claude',
    nativeId,
    title: computeTitle(state),
    cwd: state.cwd,
    ...(state.gitBranch ? { gitBranch: state.gitBranch } : {}),
    ...(state.version ? { version: state.version } : {}),
    lineage,
    startedAtMs: state.startedAtMs,
    lastActivityAtMs: state.lastActivityAtMs,
    ...(reportsUsage ? { usage: sumUsage(state.openUsage.values(), state.costUsd) } : {}),
    turnCount: state.turns.length,
    activeTurnCount,
  };
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw) {
    return 0;
  }

  const parsed = Date.parse(raw);

  return Number.isFinite(parsed) ? parsed : 0;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];

  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
      const text = (b as { text?: unknown }).text;

      if (typeof text === 'string') {
        parts.push(text);
      }
    }
  }

  return parts.join('\n');
}

function hasToolResultBlock(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }

  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result') {
      return true;
    }
  }

  return false;
}

function isRealHumanPromptRow(row: Record<string, unknown>): {
  ok: boolean;
  text: string;
  source: HumanPromptFact['source'];
} {
  if (
    row.isMeta === true ||
    row.isCompactSummary === true ||
    row.isVisibleInTranscriptOnly === true
  ) {
    return { ok: false, text: '', source: 'unknown' };
  }

  const origin = row.origin as { kind?: unknown } | undefined;

  if (origin && origin.kind === 'task-notification') {
    return { ok: false, text: '', source: 'unknown' };
  }

  const promptSource = row.promptSource;

  if (promptSource === 'system' || promptSource === 'sdk') {
    return { ok: false, text: '', source: 'unknown' };
  }

  const message = row.message as { content?: unknown } | undefined;
  const content = message?.content;

  if (hasToolResultBlock(content)) {
    return { ok: false, text: '', source: 'unknown' };
  }

  const rawText = extractTextFromContent(content).trim();

  if (!rawText) {
    return { ok: false, text: '', source: 'unknown' };
  }

  for (const prefix of INJECTED_USER_PREFIXES) {
    if (rawText.startsWith(prefix)) {
      return { ok: false, text: '', source: 'unknown' };
    }
  }

  const source: HumanPromptFact['source'] =
    promptSource === 'typed' || promptSource === 'queued' || promptSource === 'suggestion_accepted'
      ? promptSource
      : 'unknown';

  return { ok: true, text: rawText, source };
}

function updateTurnLiveness(state: ClaudeFoldState, events: FoldEvent[]): void {
  const activeSet = new Set<number>();
  let cur = state.headTurn;

  while (cur >= 0 && !activeSet.has(cur)) {
    activeSet.add(cur);
    cur = state.turns[cur].parentTurn;
  }

  for (let i = 0; i < state.turns.length; i++) {
    const turn = state.turns[i];
    const nextLiveness: Liveness = activeSet.has(i) ? 'active' : 'abandoned';

    if (turn.liveness === nextLiveness) {
      continue;
    }

    turn.liveness = nextLiveness;
    events.push({ t: 'turn', turn: buildTurnFact(state, i) });

    for (const itemId of turn.itemIds) {
      const existing = state.items.get(itemId);

      if (existing && existing.liveness !== nextLiveness) {
        const updated: TurnItemFact = { ...existing, liveness: nextLiveness };

        state.items.set(itemId, updated);
        events.push({ t: 'item', item: updated });
      }
    }
  }
}

function markEarlierOpenCommandsUnresolved(state: ClaudeFoldState, events: FoldEvent[]): void {
  for (const [toolUseId, itemId] of [...state.openCalls.entries()]) {
    const item = state.items.get(itemId);

    if (!item) {
      continue;
    }

    if (item.kind === 'command' && item.state.phase === 'running' && !item.state.background) {
      const updated: CommandFact = {
        ...item,
        state: { phase: 'unresolved' },
      };

      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    } else if (item.kind === 'tool_call' && item.status === 'running') {
      const updated: ToolCallFact = {
        ...item,
        status: 'unresolved',
      };

      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    }

    // Keep openCalls entry so a late tool_result can still settle it cleanly.
    void toolUseId;
  }
}

function ensureSyntheticTurn(state: ClaudeFoldState, atMs: number, events: FoldEvent[]): number {
  if (state.headTurn >= 0) {
    return state.headTurn;
  }

  const turn: TurnRecord = {
    id: 'pre-prompt',
    parentTurn: -1,
    edge: 'adopted',
    liveness: 'active',
    startedAtMs: atMs,
    endedAtMs: null,
    itemIds: [],
    commandsSinceLastText: [],
    messageIds: [],
  };

  state.turns.push(turn);
  state.headTurn = 0;
  events.push({ t: 'turn', turn: buildTurnFact(state, 0) });

  return 0;
}

function openNewTurn(
  state: ClaudeFoldState,
  opts: {
    turnId: string;
    rowUuid?: string;
    parentUuid: string | null;
    logicalParentUuid: string | null;
    isCompactBoundary: boolean;
    atMs: number;
    prompt?: HumanPromptFact;
  },
  events: FoldEvent[]
): number {
  let parentTurn = -1;
  let edge: TurnEdge = 'chain';
  const lookupParent = opts.parentUuid ?? opts.logicalParentUuid;

  if (lookupParent !== null) {
    const found = state.rows.get(lookupParent);

    if (found !== undefined) {
      parentTurn = found;
      edge = opts.parentUuid !== null ? 'chain' : 'logical';
    } else {
      // Unresolved parent (torn line or cross-file logical parent) adopts headTurn.
      parentTurn = state.headTurn;
      edge = 'adopted';
      state.diag.adoptedParents += 1;
    }
  } else if (opts.isCompactBoundary && state.headTurn >= 0) {
    parentTurn = state.headTurn;
    edge = 'logical';
  } else {
    parentTurn = -1;
    edge = 'chain';
  }

  const isRewind = state.headTurn >= 0 && parentTurn !== state.headTurn;

  if (!opts.isCompactBoundary) {
    markEarlierOpenCommandsUnresolved(state, events);
  }

  const idx = state.turns.length;
  const rec: TurnRecord = {
    id: opts.turnId,
    parentTurn,
    edge,
    liveness: 'active',
    startedAtMs: opts.atMs,
    endedAtMs: null,
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
    itemIds: [],
    commandsSinceLastText: [],
    messageIds: [],
  };

  state.turns.push(rec);

  if (opts.rowUuid) {
    state.rows.set(opts.rowUuid, idx);
  }

  state.headTurn = idx;

  if (isRewind) {
    state.diag.rewinds += 1;
    updateTurnLiveness(state, events);
  }

  events.push({ t: 'turn', turn: buildTurnFact(state, idx) });

  return idx;
}

function resolveNonOpenerTurn(
  state: ClaudeFoldState,
  rowUuid: string | undefined,
  parentUuid: string | null,
  logicalParentUuid: string | null,
  atMs: number,
  events: FoldEvent[]
): number {
  const lookupParent = parentUuid ?? logicalParentUuid;
  let turnIdx: number;

  if (lookupParent !== null) {
    const found = state.rows.get(lookupParent);

    if (found !== undefined) {
      turnIdx = found;
    } else {
      state.diag.adoptedParents += 1;
      turnIdx = ensureSyntheticTurn(state, atMs, events);
    }
  } else {
    turnIdx = ensureSyntheticTurn(state, atMs, events);
  }

  if (rowUuid) {
    state.rows.set(rowUuid, turnIdx);
  }

  return turnIdx;
}

function updateUsageMax(
  state: ClaudeFoldState,
  messageId: string,
  rawUsage: Record<string, unknown>,
  model: string | undefined,
  turn: TurnRecord
): void {
  const prev = state.openUsage.get(messageId) ?? createEmptyUsage();
  const nextInput = typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0;
  const nextOutput = typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0;
  const nextCacheRead =
    typeof rawUsage.cache_read_input_tokens === 'number' ? rawUsage.cache_read_input_tokens : 0;
  const nextCacheWrite =
    typeof rawUsage.cache_creation_input_tokens === 'number'
      ? rawUsage.cache_creation_input_tokens
      : 0;
  const nextReasoning =
    typeof rawUsage.reasoning_tokens === 'number' ? rawUsage.reasoning_tokens : undefined;

  const merged: CountedTokenUsage = {
    inputTokens: Math.max(prev.inputTokens, nextInput),
    outputTokens: Math.max(prev.outputTokens, nextOutput),
    cacheReadTokens: Math.max(prev.cacheReadTokens, nextCacheRead),
    cacheWriteTokens: Math.max(prev.cacheWriteTokens, nextCacheWrite),
    ...(nextReasoning !== undefined || prev.reasoningTokens !== undefined
      ? { reasoningTokens: Math.max(prev.reasoningTokens ?? 0, nextReasoning ?? 0) }
      : {}),
    ...(model || prev.model ? { model: model ?? prev.model } : {}),
    messageId,
  };

  state.openUsage.set(messageId, merged);

  if (!turn.messageIds.includes(messageId)) {
    turn.messageIds.push(messageId);
  }
}

function mapToolKind(name: string): { kind: ToolKind; mcp?: ToolCallFact['mcp'] } {
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    const server = sep >= 0 ? rest.slice(0, sep) : rest;
    const tool = sep >= 0 ? rest.slice(sep + 2) : '';

    return { kind: 'mcp', mcp: { server, tool } };
  }

  switch (name) {
    case 'Read':
      return { kind: 'read' };
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'edit' };
    case 'Grep':
    case 'Glob':
      return { kind: 'search' };
    case 'WebFetch':
    case 'WebSearch':
      return { kind: 'fetch' };
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return { kind: 'switch_mode' };
    default:
      return { kind: 'other' };
  }
}

function extractToolLocations(input: Record<string, unknown>): FileLocation[] {
  const path =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : null;

  if (!path) {
    return [];
  }

  const line = typeof input.offset === 'number' ? input.offset : undefined;

  return [{ path, ...(line !== undefined ? { line } : {}) }];
}

function addItemToTurn(
  state: ClaudeFoldState,
  turn: TurnRecord,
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

function settleClaudeBash(
  block: Record<string, unknown>,
  record: unknown
): {
  phase: CommandPhase;
  streams: 'split' | 'merged';
  stdoutUnits?: number;
  stderrUnits?: number;
  mergedUnits?: number;
  hasAnsi: boolean;
  persistedOutputPath?: string;
  persistedOutputSize?: number;
  sourceComplete: boolean;
} {
  const rawText = extractTextFromContent(block.content)
    .replace(/\r/g, '')
    .replace(/^<tool_use_error>|<\/tool_use_error>$/g, '');
  const isError = block.is_error === true;
  const rec =
    record && typeof record === 'object' && !Array.isArray(record)
      ? (record as Record<string, unknown>)
      : null;

  const hasSplit =
    rec !== null && (typeof rec.stdout === 'string' || typeof rec.stderr === 'string');
  const stdoutStr = hasSplit && typeof rec.stdout === 'string' ? rec.stdout : '';
  const stderrStr = hasSplit && typeof rec.stderr === 'string' ? rec.stderr : '';
  const persistedOutputPath =
    rec && typeof rec.persistedOutputPath === 'string' ? rec.persistedOutputPath : undefined;
  const persistedOutputSize =
    rec && typeof rec.persistedOutputSize === 'number' ? rec.persistedOutputSize : undefined;

  const hasPersistedMarker = rawText.includes('<persisted-output>');
  const sourceComplete = persistedOutputPath !== undefined || !hasPersistedMarker;
  const hasAnsi =
    hasEscapeSequences(rawText) ||
    (hasSplit && (hasEscapeSequences(stdoutStr) || hasEscapeSequences(stderrStr)));

  const streamMeta = hasSplit
    ? {
        streams: 'split' as const,
        stdoutUnits: stdoutStr.length,
        stderrUnits: stderrStr.length,
        ...(persistedOutputSize !== undefined ? { mergedUnits: persistedOutputSize } : {}),
      }
    : {
        streams: 'merged' as const,
        mergedUnits: persistedOutputSize ?? rawText.length,
      };

  if (isError) {
    const allLines = rawText.split('\n');
    const exitIdx = allLines.findIndex((l) => EXIT_CODE_RE.test(l.trim()));

    if (exitIdx >= 0) {
      const m = EXIT_CODE_RE.exec(allLines[exitIdx].trim());
      const code = m ? Number.parseInt(m[1], 10) : null;

      return {
        phase: {
          phase: 'settled',
          outcome: 'failed',
          exitCode: Number.isFinite(code) ? code : null,
          exitEvidence: code !== null ? 'parsed' : 'none',
          background: false,
          note: code !== null ? `exit ${code}` : 'failed',
        },
        ...streamMeta,
        hasAnsi,
        ...(persistedOutputPath ? { persistedOutputPath } : {}),
        ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
        sourceComplete,
      };
    }

    const firstLine = allLines.map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    const note = sanitizeDisplayText(firstLine).slice(0, 200);

    if (INTERRUPTED_RE.test(firstLine)) {
      return {
        phase: {
          phase: 'settled',
          outcome: 'interrupted',
          exitCode: null,
          exitEvidence: 'none',
          background: false,
          note,
        },
        ...streamMeta,
        hasAnsi,
        ...(persistedOutputPath ? { persistedOutputPath } : {}),
        ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
        sourceComplete,
      };
    }

    if (REFUSED_RE.test(rawText.slice(0, 600))) {
      return {
        phase: {
          phase: 'settled',
          outcome: 'denied',
          exitCode: null,
          exitEvidence: 'none',
          background: false,
          note,
        },
        ...streamMeta,
        hasAnsi,
        ...(persistedOutputPath ? { persistedOutputPath } : {}),
        ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
        sourceComplete,
      };
    }

    return {
      phase: {
        phase: 'settled',
        outcome: 'failed',
        exitCode: null,
        exitEvidence: 'none',
        background: false,
        note,
      },
      ...streamMeta,
      hasAnsi,
      ...(persistedOutputPath ? { persistedOutputPath } : {}),
      ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
      sourceComplete,
    };
  }

  if (rec?.interrupted === true) {
    return {
      phase: {
        phase: 'settled',
        outcome: 'interrupted',
        exitCode: null,
        exitEvidence: 'none',
        background: false,
        note: 'interrupted',
      },
      ...streamMeta,
      hasAnsi,
      ...(persistedOutputPath ? { persistedOutputPath } : {}),
      ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
      sourceComplete,
    };
  }

  if (rec && typeof rec.backgroundTaskId === 'string') {
    const why =
      rec.backgroundedToDeliverMessage === true
        ? 'moved to background · '
        : typeof rec.timedOutAfterMs === 'number'
          ? `timed out after ${Math.round(rec.timedOutAfterMs / 1000)}s · `
          : '';

    return {
      phase: {
        phase: 'settled',
        outcome: 'ok',
        exitCode: null,
        exitEvidence: 'none',
        background: true,
        backgroundTaskId: rec.backgroundTaskId,
        note: `${why}task ${rec.backgroundTaskId}`,
      },
      ...streamMeta,
      hasAnsi,
      ...(persistedOutputPath ? { persistedOutputPath } : {}),
      ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
      sourceComplete,
    };
  }

  const note =
    rec && typeof rec.returnCodeInterpretation === 'string'
      ? sanitizeDisplayText(rec.returnCodeInterpretation).slice(0, 160)
      : undefined;

  return {
    phase: {
      phase: 'settled',
      outcome: 'ok',
      exitCode: null,
      exitEvidence: 'none',
      background: false,
      ...(note ? { note } : {}),
    },
    ...streamMeta,
    hasAnsi,
    ...(persistedOutputPath ? { persistedOutputPath } : {}),
    ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
    sourceComplete,
  };
}

function buildOutputHandles(
  sessionUri: SessionUri,
  itemId: string,
  streams: 'split' | 'merged'
): {
  handle: BlobHandle;
  stdoutHandle?: BlobHandle;
  stderrHandle?: BlobHandle;
} {
  const handle: BlobHandle = { sessionUri, itemId, part: 'merged' };

  if (streams === 'split') {
    return {
      handle,
      stdoutHandle: { sessionUri, itemId, part: 'stdout' },
      stderrHandle: { sessionUri, itemId, part: 'stderr' },
    };
  }

  return { handle };
}

function recordCommonHeader(
  state: ClaudeFoldState,
  row: {
    sessionId?: unknown;
    agentId?: unknown;
    isSidechain?: unknown;
    cwd?: unknown;
    gitBranch?: unknown;
    version?: unknown;
    timestamp?: unknown;
  }
): number {
  if (typeof row.sessionId === 'string' && row.sessionId && !state.sessionId) {
    state.sessionId = row.sessionId;
  }

  if (state.isSubagentFile === null && typeof row.isSidechain === 'boolean') {
    state.isSubagentFile = row.isSidechain;
  }

  if (state.isSubagentFile && typeof row.agentId === 'string' && row.agentId && !state.agentId) {
    state.agentId = row.agentId;
  }

  if (typeof row.cwd === 'string' && row.cwd) {
    state.cwd = row.cwd;
  }

  if (typeof row.gitBranch === 'string' && row.gitBranch) {
    state.gitBranch = row.gitBranch;
  }

  if (typeof row.version === 'string' && row.version) {
    state.version = row.version;
  }

  const atMs = parseTimestampMs(row.timestamp);

  if (atMs > 0) {
    if (state.startedAtMs === null || atMs < state.startedAtMs) {
      state.startedAtMs = atMs;
    }

    if (state.lastActivityAtMs === null || atMs > state.lastActivityAtMs) {
      state.lastActivityAtMs = atMs;
    }
  }

  return atMs;
}

function handleOversizedRow(
  state: ClaudeFoldState,
  env: OversizedEnvelope,
  pos: LinePos,
  events: FoldEvent[]
): void {
  state.diag.oversizedEnvelopeOnly += 1;

  if (KNOWN_IGNORED_TYPES.has(env.type)) {
    state.diag.ignoredKnown += 1;
    state.diag.ignoredByType[env.type] = (state.diag.ignoredByType[env.type] ?? 0) + 1;

    return;
  }

  if (
    env.type !== 'user' &&
    env.type !== 'assistant' &&
    env.type !== 'system' &&
    env.type !== 'attachment'
  ) {
    state.diag.unknown += 1;
    state.diag.unknownByType[env.type] = (state.diag.unknownByType[env.type] ?? 0) + 1;

    if (env.uuid && state.headTurn >= 0) {
      state.rows.set(env.uuid, state.headTurn);
    }

    return;
  }

  state.diag.consumed += 1;
  const atMs = recordCommonHeader(state, env);

  if (state.isSubagentFile === false && env.isSidechain === true) {
    return;
  }

  const parentUuid = env.parentUuid ?? null;
  const logicalParentUuid = env.logicalParentUuid ?? null;

  const isCompactBoundary = env.type === 'system' && env.subtype === 'compact_boundary';
  const isPromptOpener =
    env.type === 'user' &&
    !env.isMeta &&
    !env.isCompactSummary &&
    !env.isVisibleInTranscriptOnly &&
    env.originKind !== 'task-notification' &&
    env.promptSource !== 'system' &&
    env.promptSource !== 'sdk' &&
    env.toolResults.length === 0;

  let turnIdx: number;

  if (isCompactBoundary || isPromptOpener) {
    turnIdx = openNewTurn(
      state,
      {
        turnId: env.uuid ?? `line-${pos.offset}`,
        rowUuid: env.uuid,
        parentUuid,
        logicalParentUuid,
        isCompactBoundary,
        atMs,
      },
      events
    );
  } else {
    turnIdx = resolveNonOpenerTurn(state, env.uuid, parentUuid, logicalParentUuid, atMs, events);
  }

  const turn = state.turns[turnIdx];
  const sessionUri = defaultSessionUri(state);

  if (atMs > 0) {
    turn.endedAtMs = turn.endedAtMs === null ? atMs : Math.max(turn.endedAtMs, atMs);
  }

  if (env.type === 'assistant' && env.messageId && env.usage) {
    updateUsageMax(state, env.messageId, env.usage as Record<string, unknown>, undefined, turn);
  }

  for (const tu of env.toolUses) {
    if (tu.name === 'Bash') {
      const cmdFact: CommandFact = {
        kind: 'command',
        ref: { session: sessionUri, turnId: turn.id, itemId: tu.id },
        liveness: turn.liveness,
        atMs,
        durationMs: null,
        raw: {},
        command: tu.command ?? '',
        cwd: state.cwd,
        ...(tu.description ? { explicitDescription: tu.description } : {}),
        state: { phase: 'running', background: null },
        output: { streams: 'merged', source: 'transcript', sourceComplete: true },
      };

      state.openCalls.set(tu.id, tu.id);
      addItemToTurn(state, turn, cmdFact, events);
    }
  }

  for (let bIdx = 0; bIdx < env.toolResults.length; bIdx++) {
    const tr = env.toolResults[bIdx];
    const openItemId = state.openCalls.get(tr.toolUseId);

    if (!openItemId) {
      continue;
    }

    const existing = state.items.get(openItemId);

    if (!existing || existing.kind !== 'command') {
      continue;
    }

    const hasSplit = env.stdoutUnits !== undefined || env.stderrUnits !== undefined;
    const streams: 'split' | 'merged' = hasSplit ? 'split' : 'merged';
    const handles = buildOutputHandles(sessionUri, openItemId, streams);
    const phase: CommandPhase = env.interrupted
      ? {
          phase: 'settled',
          outcome: 'interrupted',
          exitCode: null,
          exitEvidence: 'none',
          background: false,
          note: 'interrupted',
        }
      : env.backgroundTaskId
        ? {
            phase: 'settled',
            outcome: 'ok',
            exitCode: null,
            exitEvidence: 'none',
            background: true,
            backgroundTaskId: env.backgroundTaskId,
            note: `task ${env.backgroundTaskId}`,
          }
        : {
            phase: 'settled',
            outcome: tr.isError ? 'failed' : 'ok',
            exitCode: null,
            exitEvidence: 'none',
            background: false,
          };

    const updated: CommandFact = {
      ...existing,
      durationMs: existing.atMs > 0 && atMs > 0 ? Math.max(0, atMs - existing.atMs) : null,
      state: phase,
      output: {
        streams,
        source: 'transcript',
        sourceComplete: true,
        ...(env.stdoutUnits !== undefined ? { stdoutUnits: env.stdoutUnits } : {}),
        ...(env.stderrUnits !== undefined ? { stderrUnits: env.stderrUnits } : {}),
        ...(env.persistedOutputSize !== undefined
          ? { mergedUnits: env.persistedOutputSize }
          : !hasSplit
            ? { mergedUnits: tr.contentUnits }
            : {}),
        ...(env.persistedOutputPath ? { hasSpillover: true } : {}),
        ...handles,
      },
    };

    state.blobLocators.set(openItemId, {
      itemId: openItemId,
      lineOffset: pos.offset,
      lineLength: pos.length,
      rowUuid: env.uuid ?? null,
      blockIndex: bIdx,
      hasSplitStreams: hasSplit,
      ...(env.persistedOutputPath ? { persistedOutputPath: env.persistedOutputPath } : {}),
      ...(env.persistedOutputSize !== undefined
        ? { persistedOutputSize: env.persistedOutputSize }
        : {}),
      isError: tr.isError,
    });

    state.openCalls.delete(tr.toolUseId);
    state.items.set(openItemId, updated);
    events.push({ t: 'item', item: updated });
  }

  events.push({ t: 'session', session: buildSessionFact(state) });
}

function handleAssistantRow(
  state: ClaudeFoldState,
  row: Record<string, unknown>,
  turnIdx: number,
  atMs: number,
  events: FoldEvent[]
): void {
  const turn = state.turns[turnIdx];
  const sessionUri = defaultSessionUri(state);
  const message = row.message as Record<string, unknown> | undefined;

  if (!message || typeof message !== 'object') {
    return;
  }

  const messageId =
    typeof message.id === 'string' && message.id
      ? message.id
      : typeof row.uuid === 'string'
        ? row.uuid
        : `msg-${atMs}`;
  const model =
    typeof message.model === 'string'
      ? message.model
      : typeof row.requestedModel === 'string'
        ? row.requestedModel
        : undefined;

  if (message.usage && typeof message.usage === 'object') {
    updateUsageMax(state, messageId, message.usage as Record<string, unknown>, model, turn);
  }

  const content = Array.isArray(message.content) ? message.content : [];
  const apiBlockIndex = typeof row.apiBlockIndex === 'number' ? row.apiBlockIndex : undefined;
  const stopReason = typeof message.stop_reason === 'string' ? message.stop_reason : null;

  for (let localIdx = 0; localIdx < content.length; localIdx++) {
    const rawBlock = content[localIdx];

    if (!rawBlock || typeof rawBlock !== 'object') {
      continue;
    }

    const block = rawBlock as Record<string, unknown>;
    const bType = block.type;
    const blockIdx = apiBlockIndex !== undefined && content.length === 1 ? apiBlockIndex : localIdx;

    if (bType === 'text' && typeof block.text === 'string') {
      const itemId =
        apiBlockIndex !== undefined && content.length > 1
          ? `${messageId}#${apiBlockIndex}:${localIdx}`
          : `${messageId}#${blockIdx}`;
      const phase =
        stopReason === 'end_turn'
          ? 'final_answer'
          : stopReason === 'tool_use'
            ? 'commentary'
            : 'unknown';

      const msgItem: AssistantMessageFact = {
        kind: 'assistant_message',
        ref: { session: sessionUri, turnId: turn.id, itemId },
        liveness: turn.liveness,
        atMs,
        messageId,
        blockIndex: blockIdx,
        text: block.text,
        phase,
      };

      addItemToTurn(state, turn, msgItem, events);

      if (block.text.trim()) {
        turn.lastAssistantTextItemId = itemId;
        turn.commandsSinceLastText = [];
        turn.finalAnswerItemId = itemId;
      }
    } else if (bType === 'thinking') {
      const itemId =
        apiBlockIndex !== undefined && content.length > 1
          ? `${messageId}#${apiBlockIndex}:${localIdx}`
          : `${messageId}#${blockIdx}`;
      const thinkingText = typeof block.thinking === 'string' ? block.thinking : undefined;
      const reasonItem: ReasoningFact = {
        kind: 'reasoning',
        ref: { session: sessionUri, turnId: turn.id, itemId },
        liveness: turn.liveness,
        atMs,
        messageId,
        blockIndex: blockIdx,
        ...(thinkingText ? { summary: sanitizeDisplayText(thinkingText).slice(0, 240) } : {}),
        ...(typeof row.thinkingDurationMs === 'number'
          ? { durationMs: row.thinkingDurationMs }
          : {}),
      };

      addItemToTurn(state, turn, reasonItem, events);
    } else if (
      bType === 'tool_use' &&
      typeof block.id === 'string' &&
      typeof block.name === 'string'
    ) {
      const input =
        block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      const itemId = block.id;

      if (block.name === 'Bash') {
        const command = typeof input.command === 'string' ? input.command : '';
        const explicitDescription =
          typeof input.description === 'string' && input.description.trim()
            ? input.description.trim()
            : undefined;
        const background = input.run_in_background === true;

        // Attach commentary ONLY when exactly one command follows an assistant text message.
        let commentaryItemId: string | undefined;

        if (turn.lastAssistantTextItemId) {
          if (turn.commandsSinceLastText.length === 0) {
            commentaryItemId = turn.lastAssistantTextItemId;
          } else if (turn.commandsSinceLastText.length === 1) {
            const firstCmdId = turn.commandsSinceLastText[0];
            const firstCmd = state.items.get(firstCmdId);

            if (firstCmd && firstCmd.kind === 'command' && firstCmd.commentaryItemId) {
              const { commentaryItemId: _removed, ...rest } = firstCmd;
              const cleared: CommandFact = rest;

              state.items.set(firstCmdId, cleared);
              events.push({ t: 'item', item: cleared });
            }
          }

          turn.commandsSinceLastText.push(itemId);
        }

        const cmdFact: CommandFact = {
          kind: 'command',
          ref: { session: sessionUri, turnId: turn.id, itemId },
          liveness: turn.liveness,
          atMs,
          durationMs: null,
          raw: {},
          command,
          cwd: state.cwd,
          ...(explicitDescription ? { explicitDescription } : {}),
          ...(commentaryItemId ? { commentaryItemId } : {}),
          state: { phase: 'running', background },
          output: { streams: 'merged', source: 'transcript', sourceComplete: true },
        };

        state.openCalls.set(itemId, itemId);
        addItemToTurn(state, turn, cmdFact, events);
      } else if (block.name === 'Agent' || block.name === 'Task') {
        const subFact: SubagentFact = {
          kind: 'subagent',
          ref: { session: sessionUri, turnId: turn.id, itemId },
          liveness: turn.liveness,
          atMs,
          ...(typeof input.subagent_type === 'string' ? { role: input.subagent_type } : {}),
          description:
            typeof input.description === 'string'
              ? input.description
              : typeof input.prompt === 'string'
                ? input.prompt.slice(0, 160)
                : 'Subagent task',
          status: 'running',
          ...(typeof input.model === 'string' ? { model: input.model } : {}),
        };

        state.openCalls.set(itemId, itemId);
        addItemToTurn(state, turn, subFact, events);
      } else if (block.name === 'AskUserQuestion') {
        const question =
          typeof input.question === 'string'
            ? input.question
            : Array.isArray(input.questions) &&
                input.questions[0] &&
                typeof (input.questions[0] as { question?: unknown }).question === 'string'
              ? (input.questions[0] as { question: string }).question
              : 'User input requested';

        const approvalFact: ApprovalFact = {
          kind: 'approval',
          ref: { session: sessionUri, turnId: turn.id, itemId },
          liveness: turn.liveness,
          atMs,
          promptKind: 'question',
          question,
        };

        state.openCalls.set(itemId, itemId);
        addItemToTurn(state, turn, approvalFact, events);
      } else {
        const mapped = mapToolKind(block.name);
        const toolFact: ToolCallFact = {
          kind: 'tool_call',
          ref: { session: sessionUri, turnId: turn.id, itemId },
          liveness: turn.liveness,
          atMs,
          durationMs: null,
          toolName: block.name,
          toolKind: mapped.kind,
          ...(mapped.mcp ? { mcp: mapped.mcp } : {}),
          locations: extractToolLocations(input),
          status: 'running',
        };

        state.openCalls.set(itemId, itemId);
        addItemToTurn(state, turn, toolFact, events);
      }
    }
  }
}

function handleUserToolResults(
  state: ClaudeFoldState,
  row: Record<string, unknown>,
  pos: LinePos,
  atMs: number,
  events: FoldEvent[]
): void {
  const message = row.message as { content?: unknown } | undefined;

  if (!Array.isArray(message?.content)) {
    return;
  }

  const rowUuid = typeof row.uuid === 'string' ? row.uuid : null;
  const sessionUri = defaultSessionUri(state);
  const record = row.toolUseResult;

  for (let bIdx = 0; bIdx < message.content.length; bIdx++) {
    const rawBlock = message.content[bIdx];

    if (!rawBlock || typeof rawBlock !== 'object') {
      continue;
    }

    const block = rawBlock as Record<string, unknown>;

    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') {
      continue;
    }

    const itemId = state.openCalls.get(block.tool_use_id) ?? block.tool_use_id;
    const existing = state.items.get(itemId);

    if (!existing) {
      continue;
    }

    if (existing.kind === 'command') {
      const settled = settleClaudeBash(block, record);
      const handles = buildOutputHandles(sessionUri, itemId, settled.streams);
      const durationMs =
        settled.phase.phase === 'settled' && settled.phase.background
          ? null
          : existing.atMs > 0 && atMs > 0
            ? Math.max(0, atMs - existing.atMs)
            : null;

      const outputFact: OutputFact = {
        streams: settled.streams,
        source: 'transcript',
        sourceComplete: settled.sourceComplete,
        ...(settled.stdoutUnits !== undefined ? { stdoutUnits: settled.stdoutUnits } : {}),
        ...(settled.stderrUnits !== undefined ? { stderrUnits: settled.stderrUnits } : {}),
        ...(settled.mergedUnits !== undefined ? { mergedUnits: settled.mergedUnits } : {}),
        hasAnsi: settled.hasAnsi,
        ...(settled.persistedOutputPath ? { hasSpillover: true } : {}),
        ...handles,
      };

      const updated: CommandFact = {
        ...existing,
        durationMs,
        state: settled.phase,
        output: outputFact,
      };

      state.blobLocators.set(itemId, {
        itemId,
        lineOffset: pos.offset,
        lineLength: pos.length,
        rowUuid,
        blockIndex: bIdx,
        hasSplitStreams: settled.streams === 'split',
        ...(settled.persistedOutputPath
          ? { persistedOutputPath: settled.persistedOutputPath }
          : {}),
        ...(settled.persistedOutputSize !== undefined
          ? { persistedOutputSize: settled.persistedOutputSize }
          : {}),
        isError: block.is_error === true,
      });

      state.openCalls.delete(block.tool_use_id);
      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    } else if (existing.kind === 'subagent') {
      const rec =
        record && typeof record === 'object' && !Array.isArray(record)
          ? (record as Record<string, unknown>)
          : null;
      const agentId = typeof rec?.agentId === 'string' ? rec.agentId : existing.agentId;
      const childSessionUri =
        agentId && state.sessionId && isValidNativeId(state.sessionId) && isValidNativeId(agentId)
          ? makeSessionUri('claude', state.sessionId, agentId)
          : existing.childSessionUri;

      const updated: SubagentFact = {
        ...existing,
        status: 'settled',
        ...(agentId ? { agentId } : {}),
        ...(childSessionUri ? { childSessionUri } : {}),
      };

      state.openCalls.delete(block.tool_use_id);
      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    } else if (existing.kind === 'approval') {
      const updated: ApprovalFact = {
        ...existing,
        resolution: 'answered',
      };

      state.openCalls.delete(block.tool_use_id);
      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    } else if (existing.kind === 'tool_call') {
      const rawText = extractTextFromContent(block.content);
      const updated: ToolCallFact = {
        ...existing,
        durationMs: existing.atMs > 0 && atMs > 0 ? Math.max(0, atMs - existing.atMs) : null,
        status: 'settled',
        ...(block.is_error === true ? { isError: true } : {}),
        output: {
          streams: 'merged',
          source: 'transcript',
          sourceComplete: !rawText.includes('<persisted-output>'),
          mergedUnits: rawText.length,
          hasAnsi: hasEscapeSequences(rawText),
          handle: { sessionUri, itemId, part: 'merged' },
        },
      };

      state.blobLocators.set(itemId, {
        itemId,
        lineOffset: pos.offset,
        lineLength: pos.length,
        rowUuid,
        blockIndex: bIdx,
        hasSplitStreams: false,
        isError: block.is_error === true,
      });

      state.openCalls.delete(block.tool_use_id);
      state.items.set(itemId, updated);
      events.push({ t: 'item', item: updated });
    }
  }
}

export const claudeFold: Fold<ClaudeFoldState> = {
  version: CLAUDE_FOLD_VERSION,

  init(): ClaudeFoldState {
    return {
      sessionId: null,
      agentId: null,
      isSubagentFile: null,
      cwd: null,
      startedAtMs: null,
      lastActivityAtMs: null,
      rows: new Map(),
      turns: [],
      headTurn: -1,
      items: new Map(),
      openCalls: new Map(),
      openUsage: new Map(),
      blobLocators: new Map(),
      diag: createEmptyDiagnostics(),
    };
  },

  push(state: ClaudeFoldState, line: string, pos: LinePos): FoldEvent[] {
    state.diag.lines += 1;
    const events: FoldEvent[] = [];

    // Stage 1: Depth-aware offset-0 type prefilter for known telemetry bloat.
    const quickType = scanTopLevelType(line);

    if (quickType !== null && KNOWN_BLOAT_TYPES.has(quickType)) {
      state.diag.ignoredKnown += 1;
      state.diag.ignoredByType[quickType] = (state.diag.ignoredByType[quickType] ?? 0) + 1;

      return events;
    }

    // Stage 2: Oversized (>256 KiB) lines preserve DAG + tool envelopes without pinning multi-MB strings.
    if (line.length > OVERSIZED_LINE_UNITS) {
      const env = extractOversizedEnvelope(line);

      if (!env) {
        state.diag.malformed += 1;

        return events;
      }

      handleOversizedRow(state, env, pos, events);

      return events;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(line);
    } catch {
      state.diag.malformed += 1;

      return events;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      state.diag.malformed += 1;

      return events;
    }

    const row = parsed as Record<string, unknown>;
    const rowType = typeof row.type === 'string' ? row.type : null;

    if (!rowType) {
      state.diag.malformed += 1;

      return events;
    }

    if (KNOWN_BLOAT_TYPES.has(rowType) || KNOWN_IGNORED_TYPES.has(rowType)) {
      state.diag.ignoredKnown += 1;
      state.diag.ignoredByType[rowType] = (state.diag.ignoredByType[rowType] ?? 0) + 1;

      return events;
    }

    // Title & cost metadata rows (last-write-wins per precedence tier)
    if (rowType === 'custom-title') {
      state.diag.consumed += 1;

      if (typeof row.customTitle === 'string' && row.customTitle.trim()) {
        state.customTitle = sanitizeDisplayText(row.customTitle).trim();
        events.push({ t: 'session', session: buildSessionFact(state) });
      }

      return events;
    }

    if (rowType === 'agent-name') {
      state.diag.consumed += 1;

      if (typeof row.agentName === 'string' && row.agentName.trim()) {
        state.agentName = sanitizeDisplayText(row.agentName).trim();
        events.push({ t: 'session', session: buildSessionFact(state) });
      }

      return events;
    }

    if (rowType === 'ai-title') {
      state.diag.consumed += 1;

      if (typeof row.aiTitle === 'string' && row.aiTitle.trim()) {
        state.aiTitle = sanitizeDisplayText(row.aiTitle).trim();
        events.push({ t: 'session', session: buildSessionFact(state) });
      }

      return events;
    }

    if (rowType === 'last-prompt') {
      state.diag.consumed += 1;

      if (typeof row.lastPrompt === 'string' && row.lastPrompt.trim()) {
        state.lastPromptTitle = sanitizeDisplayText(row.lastPrompt)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        events.push({ t: 'session', session: buildSessionFact(state) });
      }

      return events;
    }

    if (rowType === 'cost-state') {
      state.diag.consumed += 1;

      if (typeof row.totalCostUSD === 'number' && Number.isFinite(row.totalCostUSD)) {
        state.costUsd = row.totalCostUSD;
        events.push({ t: 'session', session: buildSessionFact(state) });
      }

      return events;
    }

    if (
      rowType !== 'user' &&
      rowType !== 'assistant' &&
      rowType !== 'system' &&
      rowType !== 'attachment'
    ) {
      state.diag.unknown += 1;
      state.diag.unknownByType[rowType] = (state.diag.unknownByType[rowType] ?? 0) + 1;

      if (typeof row.uuid === 'string' && state.headTurn >= 0) {
        state.rows.set(row.uuid, state.headTurn);
      }

      return events;
    }

    state.diag.consumed += 1;
    const atMs = recordCommonHeader(state, row);

    // Inline sidechain rows inside a main transcript never disturb main headTurn.
    if (state.isSubagentFile === false && row.isSidechain === true) {
      return events;
    }

    const rowUuid = typeof row.uuid === 'string' ? row.uuid : undefined;
    const parentUuid = typeof row.parentUuid === 'string' ? row.parentUuid : null;
    const logicalParentUuid =
      typeof row.logicalParentUuid === 'string' ? row.logicalParentUuid : null;

    if (rowType === 'system' && row.subtype === 'compact_boundary') {
      const turnId = rowUuid ?? `compact-${pos.offset}`;
      const turnIdx = openNewTurn(
        state,
        {
          turnId,
          rowUuid,
          parentUuid,
          logicalParentUuid,
          isCompactBoundary: true,
          atMs,
        },
        events
      );
      const turn = state.turns[turnIdx];
      const meta = row.compactMetadata as { trigger?: unknown; preTokens?: unknown } | undefined;
      const compactionItem: CompactionFact = {
        kind: 'compaction',
        ref: { session: defaultSessionUri(state), turnId: turn.id, itemId: turnId },
        liveness: turn.liveness,
        atMs,
        ...(logicalParentUuid ? { logicalParentId: logicalParentUuid } : {}),
        ...(typeof meta?.trigger === 'string' ? { trigger: meta.trigger } : {}),
        ...(typeof meta?.preTokens === 'number' ? { preTokens: meta.preTokens } : {}),
      };

      addItemToTurn(state, turn, compactionItem, events);
      events.push({ t: 'session', session: buildSessionFact(state) });

      return events;
    }

    if (rowType === 'user') {
      const human = isRealHumanPromptRow(row);

      if (human.ok) {
        const turnId = rowUuid ?? `turn-${pos.offset}`;
        const promptFact: HumanPromptFact = {
          id: turnId,
          text: human.text,
          source: human.source,
          atMs,
        };

        if (!state.firstPromptTitle) {
          state.firstPromptTitle = sanitizeDisplayText(human.text)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120);
        }

        openNewTurn(
          state,
          {
            turnId,
            rowUuid,
            parentUuid,
            logicalParentUuid,
            isCompactBoundary: false,
            atMs,
            prompt: promptFact,
          },
          events
        );

        events.push({ t: 'session', session: buildSessionFact(state) });

        return events;
      }

      // Non-opener user row (tool_result, isCompactSummary, isMeta, task-notification, etc.)
      const turnIdx = resolveNonOpenerTurn(
        state,
        rowUuid,
        parentUuid,
        logicalParentUuid,
        atMs,
        events
      );
      const turn = state.turns[turnIdx];

      if (atMs > 0) {
        turn.endedAtMs = turn.endedAtMs === null ? atMs : Math.max(turn.endedAtMs, atMs);
      }

      if (row.isCompactSummary === true) {
        const compId = turn.itemIds.find((id) => state.items.get(id)?.kind === 'compaction');

        if (compId) {
          const comp = state.items.get(compId);

          if (comp && comp.kind === 'compaction') {
            const summaryText = extractTextFromContent(
              (row.message as { content?: unknown } | undefined)?.content
            );
            const updated: CompactionFact = {
              ...comp,
              summaryPreview: sanitizeDisplayText(summaryText).slice(0, 240),
            };

            state.items.set(compId, updated);
            events.push({ t: 'item', item: updated });
          }
        }
      }

      handleUserToolResults(state, row, pos, atMs, events);
      events.push({ t: 'session', session: buildSessionFact(state) });

      return events;
    }

    if (rowType === 'assistant') {
      const turnIdx = resolveNonOpenerTurn(
        state,
        rowUuid,
        parentUuid,
        logicalParentUuid,
        atMs,
        events
      );
      const turn = state.turns[turnIdx];

      if (atMs > 0) {
        turn.endedAtMs = turn.endedAtMs === null ? atMs : Math.max(turn.endedAtMs, atMs);
      }

      handleAssistantRow(state, row, turnIdx, atMs, events);
      events.push({ t: 'turn', turn: buildTurnFact(state, turnIdx) });
      events.push({ t: 'session', session: buildSessionFact(state) });

      return events;
    }

    // `system` (non-compact_boundary) and `attachment`: keep in DAG without moving headTurn.
    const turnIdx = resolveNonOpenerTurn(
      state,
      rowUuid,
      parentUuid,
      logicalParentUuid,
      atMs,
      events
    );
    const turn = state.turns[turnIdx];

    if (rowType === 'system' && row.subtype === 'away_summary' && typeof row.content === 'string') {
      const itemId = rowUuid ?? `away-${pos.offset}`;
      const awayMsg: AssistantMessageFact = {
        kind: 'assistant_message',
        ref: { session: defaultSessionUri(state), turnId: turn.id, itemId },
        liveness: turn.liveness,
        atMs,
        messageId: itemId,
        blockIndex: 0,
        text: row.content,
        phase: 'away_summary',
      };

      addItemToTurn(state, turn, awayMsg, events);
    }

    return events;
  },

  snapshot(state: ClaudeFoldState): string {
    return JSON.stringify({
      v: CLAUDE_FOLD_VERSION,
      sessionId: state.sessionId,
      agentId: state.agentId,
      isSubagentFile: state.isSubagentFile,
      cwd: state.cwd,
      gitBranch: state.gitBranch,
      version: state.version,
      startedAtMs: state.startedAtMs,
      lastActivityAtMs: state.lastActivityAtMs,
      customTitle: state.customTitle,
      agentName: state.agentName,
      aiTitle: state.aiTitle,
      firstPromptTitle: state.firstPromptTitle,
      lastPromptTitle: state.lastPromptTitle,
      costUsd: state.costUsd,
      rows: [...state.rows.entries()],
      turns: state.turns,
      headTurn: state.headTurn,
      items: [...state.items.entries()],
      openCalls: [...state.openCalls.entries()],
      openUsage: [...state.openUsage.entries()],
      blobLocators: [...state.blobLocators.entries()],
      diag: cloneDiagnostics(state.diag),
    });
  },

  restore(json: string): ClaudeFoldState {
    const raw = JSON.parse(json) as {
      v: number;
      sessionId: string | null;
      agentId: string | null;
      isSubagentFile: boolean | null;
      cwd: string | null;
      gitBranch?: string;
      version?: string;
      startedAtMs: number | null;
      lastActivityAtMs: number | null;
      customTitle?: string;
      agentName?: string;
      aiTitle?: string;
      firstPromptTitle?: string;
      lastPromptTitle?: string;
      costUsd?: number;
      rows: Array<[string, number]>;
      turns: TurnRecord[];
      headTurn: number;
      items: Array<[string, TurnItemFact]>;
      openCalls: Array<[string, string]>;
      openUsage: Array<[string, CountedTokenUsage]>;
      blobLocators: Array<[string, ClaudeBlobLocator]>;
      diag: FoldDiagnostics;
    };

    if (raw.v !== CLAUDE_FOLD_VERSION) {
      throw new Error(`Unsupported ClaudeFold snapshot version: ${String(raw.v)}`);
    }

    return {
      sessionId: raw.sessionId,
      agentId: raw.agentId,
      isSubagentFile: raw.isSubagentFile,
      cwd: raw.cwd,
      ...(raw.gitBranch !== undefined ? { gitBranch: raw.gitBranch } : {}),
      ...(raw.version !== undefined ? { version: raw.version } : {}),
      startedAtMs: raw.startedAtMs,
      lastActivityAtMs: raw.lastActivityAtMs,
      ...(raw.customTitle !== undefined ? { customTitle: raw.customTitle } : {}),
      ...(raw.agentName !== undefined ? { agentName: raw.agentName } : {}),
      ...(raw.aiTitle !== undefined ? { aiTitle: raw.aiTitle } : {}),
      ...(raw.firstPromptTitle !== undefined ? { firstPromptTitle: raw.firstPromptTitle } : {}),
      ...(raw.lastPromptTitle !== undefined ? { lastPromptTitle: raw.lastPromptTitle } : {}),
      ...(raw.costUsd !== undefined ? { costUsd: raw.costUsd } : {}),
      rows: new Map(raw.rows),
      turns: raw.turns.map((t) => ({
        ...t,
        itemIds: [...t.itemIds],
        commandsSinceLastText: [...t.commandsSinceLastText],
        messageIds: [...t.messageIds],
      })),
      headTurn: raw.headTurn,
      items: new Map(raw.items),
      openCalls: new Map(raw.openCalls),
      openUsage: new Map(raw.openUsage),
      blobLocators: new Map(raw.blobLocators),
      diag: cloneDiagnostics(raw.diag),
    };
  },
};

/** Materializes clean snapshots of session, turns, items, commands, and diagnostics from fold state. */
export function materializeClaudeFold(state: ClaudeFoldState): {
  session: SessionFact;
  turns: TurnFact[];
  items: TurnItemFact[];
  commands: CommandFact[];
  diagnostics: FoldDiagnostics;
} {
  const session = buildSessionFact(state);
  const turns = state.turns.map((_, idx) => buildTurnFact(state, idx));
  const items = [...state.items.values()];
  const commands = items.filter((it): it is CommandFact => it.kind === 'command');

  return {
    session,
    turns,
    items,
    commands,
    diagnostics: cloneDiagnostics(state.diag),
  };
}
