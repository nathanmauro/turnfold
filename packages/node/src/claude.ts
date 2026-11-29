import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import {
  type BlobHandle,
  type CommandFact,
  type FoldDiagnostics,
  type Harness,
  type ItemRef,
  type SessionFact,
  type SessionTitle,
  type SessionUri,
  type TurnFact,
  type TurnItemFact,
  checkConservation,
  createEmptyDiagnostics,
  isValidNativeId,
  makeSessionUri,
  sanitizeDisplayText,
} from '@agentic-sdk/core';
import {
  type ClaudeBlobLocator,
  type ClaudeFoldState,
  claudeFold,
  materializeClaudeFold,
} from '@agentic-sdk/core/fold';
import { BlobStore } from './blob.js';
import {
  ByteLineSplitter,
  type FoldFileResult,
  type TailCursorCache,
  foldFileIncremental,
} from './tail.js';

export interface DiscoveredTranscript {
  readonly path: string;
  readonly sessionId: string;
  readonly projectSlug: string;
  readonly rootDir: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/** The last three are null for a harness that keeps no transcript file; this one always does. */
/**
 * `agent://<harness>/<id>[/sub/<agentId>]...`: the form of a session uri a selector may take.
 * The transcript it resolves to is the session's own; which subagent of it was named is for
 * the caller to look up in what it loads.
 */
const SELECTOR_URI_RE = /^agent:\/\/([a-z][a-z0-9-]*)\/([^/#]+)((?:\/sub\/[^/#]+)*)$/;

export interface SessionListItem {
  readonly uri: SessionUri;
  readonly harness: Harness;
  readonly nativeId: string;
  readonly title: SessionTitle;
  readonly cwd: string | null;
  readonly gitBranch?: string;
  readonly projectSlug: string | null;
  readonly lastActivityAtMs: number | null;
  readonly sizeBytes: number | null;
  readonly sourcePath: string | null;
}

/**
 * `session` with the item that started it, when `startedIn` holds that item. A subagent's
 * own transcript does not say which tool call started it; the transcript of the session
 * that made the call does, once the call has come back naming the agent.
 */
export function withSubagentParent(
  session: SessionFact,
  startedIn: readonly TurnItemFact[]
): SessionFact {
  const { lineage } = session;

  if (lineage.kind !== 'subagent' || lineage.parent) {
    return session;
  }

  const call = startedIn.find(
    (item) => item.kind === 'subagent' && item.agentId === lineage.agentId
  );

  return call ? { ...session, lineage: { ...lineage, parent: call.ref } } : session;
}

export interface LoadedSubagent {
  readonly agentId: string;
  readonly sourcePath: string;
  readonly session: SessionFact;
  readonly turns: readonly TurnFact[];
  readonly items: readonly TurnItemFact[];
  readonly commands: readonly CommandFact[];
  readonly diagnostics: FoldDiagnostics;
}

/** A session as a harness's adapter loads it: what the read verbs use, whichever harness. */
export interface LoadedSession {
  readonly sourcePath: string;
  readonly session: SessionFact;
  readonly turns: readonly TurnFact[];
  readonly items: readonly TurnItemFact[];
  /** Its own commands, then its subagents'. */
  readonly commands: readonly CommandFact[];
  readonly subagents: readonly LoadedSubagent[];
  readonly diagnostics: FoldDiagnostics;
}

export interface LoadedClaudeSession extends LoadedSession {
  readonly blobs: BlobStore;
}

export interface ReadCommandOutputResult {
  readonly ok: boolean;
  readonly text: string;
  readonly stream: 'merged' | 'stdout' | 'stderr';
  readonly streams: 'split' | 'merged';
  readonly sourceComplete: boolean;
  readonly raw: boolean;
  readonly units: number;
  readonly reason?: string;
}

export interface DoctorFileReport {
  readonly path: string;
  readonly nativeId: string;
  readonly sizeBytes: number;
  readonly conservationOk: boolean;
  readonly diagnostics: FoldDiagnostics;
}

export interface DoctorReport {
  readonly filesScanned: number;
  readonly conservationFailures: number;
  readonly aggregate: FoldDiagnostics;
  readonly files: readonly DoctorFileReport[];
}

function siblingClaudeHomes(baseHome: string): string[] {
  const parent = dirname(baseHome);
  const name = basename(baseHome).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let names: string[];

  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }

  const pattern = new RegExp(`^${name}-[\\w.-]+$`);

  return names
    .filter((n) => pattern.test(n))
    .map((n) => join(parent, n))
    .filter((dir) => existsSync(join(dir, 'projects')));
}

/** Discovers `~/.claude` and sibling `~/.claude-*` config roots (or uses custom roots for tests). */
export function discoverClaudeRoots(customRoots?: readonly string[]): string[] {
  if (customRoots && customRoots.length > 0) {
    return [...customRoots];
  }

  const defaultHome = join(homedir(), '.claude');
  const homes = [defaultHome, ...siblingClaudeHomes(defaultHome)];
  const out: string[] = [];

  for (const home of homes) {
    if (existsSync(join(home, 'projects'))) {
      out.push(home);
    }
  }

  return out;
}

function projectsDirForRoot(root: string): string {
  const nested = join(root, 'projects');

  return existsSync(nested) ? nested : root;
}

/** Discovers top-level session JSONL files across Claude project directories without reading contents. */
export function discoverSessionFiles(customRoots?: readonly string[]): DiscoveredTranscript[] {
  const roots = discoverClaudeRoots(customRoots);
  const seenProjectsDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const out: DiscoveredTranscript[] = [];

  for (const root of roots) {
    const projectsDir = projectsDirForRoot(root);
    let realProjectsDir: string;

    try {
      realProjectsDir = realpathSync(projectsDir);
    } catch {
      continue;
    }

    // Sibling CLAUDE_CONFIG_DIR profiles (e.g. ~/.claude-stickdoctor) may symlink projects/ to ~/.claude/projects.
    if (seenProjectsDirs.has(realProjectsDir)) {
      continue;
    }

    seenProjectsDirs.add(realProjectsDir);

    let projectSlugs: string[];

    try {
      projectSlugs = readdirSync(projectsDir);
    } catch {
      continue;
    }

    for (const slug of projectSlugs) {
      const projPath = join(projectsDir, slug);
      let projStat;

      try {
        projStat = statSync(projPath);
      } catch {
        continue;
      }

      if (!projStat.isDirectory()) {
        continue;
      }

      let entries: string[];

      try {
        entries = readdirSync(projPath);
      } catch {
        continue;
      }

      for (const name of entries) {
        if (!name.endsWith('.jsonl')) {
          continue;
        }

        const fullPath = join(projPath, name);
        let st;
        let realFile: string;

        try {
          st = statSync(fullPath);
          realFile = realpathSync(fullPath);
        } catch {
          continue;
        }

        if (!st.isFile() || seenFiles.has(realFile)) {
          continue;
        }

        seenFiles.add(realFile);

        out.push({
          path: fullPath,
          sessionId: name.slice(0, -'.jsonl'.length),
          projectSlug: slug,
          rootDir: root,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        });
      }
    }
  }

  // Candidate ordering only; real activity time is read from conversation rows inside each file.
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);

  return out;
}

function readWindowLines(filePath: string, offset: number, length: number): string[] {
  if (length <= 0) {
    return [];
  }

  const fd = openSync(filePath, 'r');

  try {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;

    while (total < length) {
      const n = readSync(fd, buf, total, length - total, offset + total);

      if (n <= 0) {
        break;
      }

      total += n;
    }

    const slice = buf.subarray(0, total);
    const startIdx = offset > 0 ? slice.indexOf(0x0a) + 1 : 0;

    if (offset > 0 && startIdx <= 0) {
      return [];
    }

    const splitter = new ByteLineSplitter(offset + startIdx);

    return splitter
      .push(slice.subarray(startIdx))
      .map((l) => l.line)
      .filter((l) => l.length > 0);
  } finally {
    closeSync(fd);
  }
}

/** Fast bounded head+tail summary read so listing sessions never scans gigabytes eagerly. */
function summarizeSessionFileFast(entry: DiscoveredTranscript): SessionListItem {
  const HEAD_WINDOW = 65_536;
  const TAIL_WINDOW = 262_144;
  let lines: string[];

  if (entry.sizeBytes <= HEAD_WINDOW + TAIL_WINDOW) {
    lines = readWindowLines(entry.path, 0, entry.sizeBytes);
  } else {
    const head = readWindowLines(entry.path, 0, HEAD_WINDOW);
    const tail = readWindowLines(entry.path, entry.sizeBytes - TAIL_WINDOW, TAIL_WINDOW);

    lines = [...head, ...tail];
  }

  const state = claudeFold.init();

  for (let i = 0; i < lines.length; i++) {
    claudeFold.push(state, lines[i], { offset: i, length: lines[i].length });
  }

  const mat = materializeClaudeFold(state);
  const sid = mat.session.nativeId !== 'unknown' ? mat.session.nativeId : entry.sessionId;
  const uri = isValidNativeId(sid) ? makeSessionUri('claude', sid) : mat.session.uri;

  return {
    uri,
    harness: 'claude',
    nativeId: sid,
    title: mat.session.title,
    cwd: mat.session.cwd,
    ...(mat.session.gitBranch ? { gitBranch: mat.session.gitBranch } : {}),
    projectSlug: entry.projectSlug,
    lastActivityAtMs: mat.session.lastActivityAtMs,
    sizeBytes: entry.sizeBytes,
    sourcePath: entry.path,
  };
}

function registerLocatorsInStore(
  sourcePath: string,
  sessionUri: SessionUri,
  commands: CommandFact[],
  locators: Map<string, ClaudeBlobLocator>,
  blobs: BlobStore
): CommandFact[] {
  const updated: CommandFact[] = [];

  for (const cmd of commands) {
    const loc = locators.get(cmd.ref.itemId);

    if (!loc) {
      updated.push(cmd);
      continue;
    }

    const mergedHandle: BlobHandle = {
      sessionUri,
      itemId: cmd.ref.itemId,
      part: 'merged',
    };

    if (loc.hasSplitStreams) {
      blobs.register(
        { sessionUri, itemId: cmd.ref.itemId, part: 'stdout' },
        {
          kind: 'jsonl_slice',
          path: sourcePath,
          lineOffset: loc.lineOffset,
          lineLength: loc.lineLength,
          rowUuid: loc.rowUuid,
          jsonPointer: '/toolUseResult/stdout',
        }
      );
      blobs.register(
        { sessionUri, itemId: cmd.ref.itemId, part: 'stderr' },
        {
          kind: 'jsonl_slice',
          path: sourcePath,
          lineOffset: loc.lineOffset,
          lineLength: loc.lineLength,
          rowUuid: loc.rowUuid,
          jsonPointer: '/toolUseResult/stderr',
        }
      );
    }

    let finalCmd = cmd;

    if (loc.persistedOutputPath) {
      const confined = blobs.checkConfinedFile(loc.persistedOutputPath);

      if (confined.ok) {
        blobs.register(mergedHandle, {
          kind: 'file',
          path: loc.persistedOutputPath,
        });
        finalCmd = {
          ...cmd,
          output: {
            ...cmd.output,
            sourceComplete: true,
            hasSpillover: true,
            handle: mergedHandle,
          },
        };
      } else {
        // Spillover file missing or outside registered roots: report honestly as incomplete!
        blobs.register(mergedHandle, {
          kind: 'jsonl_slice',
          path: sourcePath,
          lineOffset: loc.lineOffset,
          lineLength: loc.lineLength,
          rowUuid: loc.rowUuid,
          jsonPointer: loc.hasSplitStreams
            ? '/toolUseResult'
            : `/message/content/${loc.blockIndex}/content`,
        });
        finalCmd = {
          ...cmd,
          output: {
            ...cmd.output,
            sourceComplete: false,
            hasSpillover: false,
            handle: mergedHandle,
          },
        };
      }
    } else {
      blobs.register(mergedHandle, {
        kind: 'jsonl_slice',
        path: sourcePath,
        lineOffset: loc.lineOffset,
        lineLength: loc.lineLength,
        rowUuid: loc.rowUuid,
        jsonPointer: loc.hasSplitStreams
          ? '/toolUseResult'
          : `/message/content/${loc.blockIndex}/content`,
      });
    }

    updated.push(finalCmd);
  }

  return updated;
}

/** Orders subagents by when they started, then by id; one with no start time comes last. */
function byStart(left: LoadedSubagent, right: LoadedSubagent): number {
  const leftAt = left.session.startedAtMs ?? Number.POSITIVE_INFINITY;
  const rightAt = right.session.startedAtMs ?? Number.POSITIVE_INFINITY;

  if (leftAt !== rightAt) {
    return leftAt < rightAt ? -1 : 1;
  }

  return left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0;
}

function discoverSubagentFiles(
  mainTranscriptPath: string
): Array<{ agentId: string; path: string }> {
  const sessionDir = mainTranscriptPath.replace(/\.jsonl$/, '');
  const subDir = join(sessionDir, 'subagents');

  if (!existsSync(subDir)) {
    return [];
  }

  const out: Array<{ agentId: string; path: string }> = [];

  const scanDir = (dir: string) => {
    let names: string[];

    try {
      names = readdirSync(dir);
    } catch {
      return;
    }

    for (const name of names) {
      const full = join(dir, name);
      let st;

      try {
        st = statSync(full);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        scanDir(full);
      } else if (name.startsWith('agent-') && name.endsWith('.jsonl')) {
        const agentId = name.slice('agent-'.length, -'.jsonl'.length);

        out.push({ agentId, path: full });
      }
    }
  };

  scanDir(subDir);

  return out;
}

/**
 * The seam between the read verbs and a harness: what `ae` and `ae serve` call on an
 * adapter, and nothing more. Every harness's adapter implements it.
 */
export interface TranscriptSource {
  readonly harness: Harness;

  listSessions(opts?: {
    limit?: number;
    project?: string;
    roots?: readonly string[];
  }): SessionListItem[];

  /** An id, a uri, a unique id prefix, or a path to a transcript this harness wrote. */
  resolveSessionPath(selector: string, roots?: readonly string[]): string | null;

  /** The same, never a path: the lookup a wire surface gets. */
  resolveSessionId(selector: string, roots?: readonly string[]): string | null;

  loadSession(
    sessionIdOrPath: string,
    opts?: { includeSubagents?: boolean; roots?: readonly string[] }
  ): LoadedSession;

  readCommandOutput(
    loaded: LoadedSession,
    ref: Pick<ItemRef, 'session' | 'itemId'>,
    opts?: { stream?: 'merged' | 'stdout' | 'stderr'; raw?: boolean }
  ): ReadCommandOutputResult;

  doctor(opts?: {
    paths?: readonly string[];
    recent?: number;
    roots?: readonly string[];
  }): DoctorReport;
}

export interface ClaudeTranscriptAdapterOptions {
  readonly roots?: readonly string[];
  /**
   * Cursors kept between loads, for a resident process: a session that only grew is folded
   * from where the last load stopped. Without it every load folds the whole file.
   */
  readonly cursors?: TailCursorCache;
}

export class ClaudeTranscriptAdapter implements TranscriptSource {
  readonly harness = 'claude' as const;
  private readonly customRoots?: readonly string[];
  private readonly cursors?: TailCursorCache;

  constructor(opts?: ClaudeTranscriptAdapterOptions) {
    this.customRoots = opts?.roots;
    this.cursors = opts?.cursors;
  }

  private foldTranscript(path: string): FoldFileResult<ClaudeFoldState> {
    const folded = foldFileIncremental(path, claudeFold, this.cursors?.get(path));

    this.cursors?.set(path, folded.cursor);

    return folded;
  }

  listSessions(opts?: {
    limit?: number;
    project?: string;
    roots?: readonly string[];
  }): SessionListItem[] {
    const limit = Math.max(1, opts?.limit ?? 20);
    const projectFilter = opts?.project?.toLowerCase();
    const discovered = discoverSessionFiles(opts?.roots ?? this.customRoots);
    const results: SessionListItem[] = [];

    for (const entry of discovered) {
      if (results.length >= limit) {
        break;
      }

      if (projectFilter && !entry.projectSlug.toLowerCase().includes(projectFilter)) {
        // Also allow matching real cwd on the first few candidates? Keep scan bounded.
        const summary = summarizeSessionFileFast(entry);
        const cwdMatch = summary.cwd?.toLowerCase().includes(projectFilter) ?? false;
        const titleMatch = summary.title.text.toLowerCase().includes(projectFilter);

        if (cwdMatch || titleMatch) {
          results.push(summary);
        }

        continue;
      }

      results.push(summarizeSessionFileFast(entry));
    }

    return results;
  }

  resolveSessionPath(sessionIdOrPath: string, roots?: readonly string[]): string | null {
    if (existsSync(sessionIdOrPath) && statSync(sessionIdOrPath).isFile()) {
      return sessionIdOrPath;
    }

    return this.resolveSessionId(sessionIdOrPath, roots);
  }

  /**
   * Resolves a session uri, a session id, or a unique prefix of an id, among the transcripts
   * under the registered roots. The input is never treated as a path, and a transcript that is a
   * symlink out of its root does not resolve: this is the lookup a wire surface gets.
   */
  resolveSessionId(selector: string, roots?: readonly string[]): string | null {
    const named = SELECTOR_URI_RE.exec(selector);

    // A uri names its harness, and this adapter reads one.
    if (named && named[1] !== 'claude') {
      return null;
    }

    const sessionId = named ? named[2] : selector;
    const discovered = discoverSessionFiles(roots ?? this.customRoots);
    const exact = discovered.find((d) => d.sessionId === sessionId);

    // A uri is a whole name: only a bare id may be a prefix.
    const prefixMatches =
      exact || named ? [] : discovered.filter((d) => d.sessionId.startsWith(sessionId));

    const match = exact ?? (prefixMatches.length === 1 ? prefixMatches[0] : undefined);

    if (!match) {
      return null;
    }

    try {
      const projectsDir = realpathSync(projectsDirForRoot(match.rootDir));
      const contained = realpathSync(match.path).startsWith(projectsDir + sep);

      return contained ? match.path : null;
    } catch {
      return null;
    }
  }

  loadSession(
    sessionIdOrPath: string,
    opts?: { includeSubagents?: boolean; roots?: readonly string[] }
  ): LoadedClaudeSession {
    const activeRoots = opts?.roots ?? this.customRoots;
    const sourcePath = this.resolveSessionPath(sessionIdOrPath, activeRoots);

    if (!sourcePath) {
      throw new Error(`Session not found: ${sessionIdOrPath}`);
    }

    const folded = this.foldTranscript(sourcePath);
    const mat = materializeClaudeFold(folded.state);

    const discoveredRoots = discoverClaudeRoots(activeRoots);
    const confinementRoots = [...discoveredRoots, dirname(sourcePath)];
    const blobs = new BlobStore(confinementRoots);

    const mainCommands = registerLocatorsInStore(
      sourcePath,
      mat.session.uri,
      mat.commands,
      folded.state.blobLocators,
      blobs
    );

    const commandById = new Map(mainCommands.map((c) => [c.ref.itemId, c]));
    const items = mat.items.map((it) =>
      it.kind === 'command' ? (commandById.get(it.ref.itemId) ?? it) : it
    );

    const subagents: LoadedSubagent[] = [];
    const combinedCommands: CommandFact[] = [...mainCommands];

    if (opts?.includeSubagents) {
      for (const sub of discoverSubagentFiles(sourcePath)) {
        const subFolded = this.foldTranscript(sub.path);

        if (!subFolded.state.agentId) {
          subFolded.state.agentId = sub.agentId;
        }

        subFolded.state.isSubagentFile = true;
        const subMat = materializeClaudeFold(subFolded.state);

        // An agent id that cannot be part of a uri leaves the subagent with the uri of the
        // session that started it. Served under that name its commands would count as that
        // session's and move its indices, so it is not served at all.
        if (subMat.session.uri === mat.session.uri) {
          continue;
        }

        const subCommands = registerLocatorsInStore(
          sub.path,
          subMat.session.uri,
          subMat.commands,
          subFolded.state.blobLocators,
          blobs
        );
        const subCmdById = new Map(subCommands.map((c) => [c.ref.itemId, c]));
        const subItems = subMat.items.map((it) =>
          it.kind === 'command' ? (subCmdById.get(it.ref.itemId) ?? it) : it
        );

        subagents.push({
          agentId: sub.agentId,
          sourcePath: sub.path,
          session: withSubagentParent(subMat.session, items),
          turns: subMat.turns,
          items: subItems,
          commands: subCommands,
          diagnostics: subMat.diagnostics,
        });
      }
    }

    // The order they started in, not the order a directory listing happened to give.
    subagents.sort(byStart);

    for (const sub of subagents) {
      combinedCommands.push(...sub.commands);
    }

    return {
      sourcePath,
      session: mat.session,
      turns: mat.turns,
      items,
      commands: combinedCommands,
      subagents,
      diagnostics: mat.diagnostics,
      blobs,
    };
  }

  /**
   * Reads the output of the command `ref` names. An item id is unique within one session
   * and no further, so a command is named by its session as well: a subagent may have run
   * one with the id of another's.
   */
  readCommandOutput(
    loaded: LoadedClaudeSession,
    ref: Pick<ItemRef, 'session' | 'itemId'>,
    opts?: { stream?: 'merged' | 'stdout' | 'stderr'; raw?: boolean }
  ): ReadCommandOutputResult {
    const stream = opts?.stream ?? 'merged';
    const raw = opts?.raw === true;

    const cmd = loaded.commands.find(
      (c) => c.ref.itemId === ref.itemId && c.ref.session === ref.session
    );

    if (!cmd) {
      return {
        ok: false,
        text: '',
        stream,
        streams: 'merged',
        sourceComplete: false,
        raw,
        units: 0,
        reason: 'command_not_found',
      };
    }

    let handle: BlobHandle | undefined;

    if (stream === 'stdout') {
      handle = cmd.output.stdoutHandle;
    } else if (stream === 'stderr') {
      handle = cmd.output.stderrHandle;
    } else {
      handle = cmd.output.handle;
    }

    if (!handle) {
      return {
        ok: false,
        text: '',
        stream,
        streams: cmd.output.streams,
        sourceComplete: cmd.output.sourceComplete,
        raw,
        units: 0,
        reason:
          stream !== 'merged' && cmd.output.streams === 'merged'
            ? 'stream_not_separated'
            : 'no_output_handle',
      };
    }

    const resolved = loaded.blobs.resolve(handle);

    if (!resolved.ok) {
      return {
        ok: false,
        text: '',
        stream,
        streams: cmd.output.streams,
        sourceComplete: false,
        raw,
        units: 0,
        reason: resolved.reason,
      };
    }

    const text = raw ? resolved.text : sanitizeDisplayText(resolved.text);

    return {
      ok: true,
      text,
      stream,
      streams: cmd.output.streams,
      sourceComplete: cmd.output.sourceComplete,
      raw,
      units: text.length,
    };
  }

  doctor(opts?: {
    paths?: readonly string[];
    recent?: number;
    roots?: readonly string[];
  }): DoctorReport {
    let targetPaths: Array<{ path: string; sessionId: string; sizeBytes: number }>;

    if (opts?.paths && opts.paths.length > 0) {
      targetPaths = opts.paths.map((p) => {
        const st = statSync(p);

        return {
          path: p,
          sessionId: basename(p, '.jsonl'),
          sizeBytes: st.size,
        };
      });
    } else {
      const limit = Math.max(1, opts?.recent ?? 25);

      targetPaths = discoverSessionFiles(opts?.roots ?? this.customRoots)
        .slice(0, limit)
        .map((d) => ({
          path: d.path,
          sessionId: d.sessionId,
          sizeBytes: d.sizeBytes,
        }));
    }

    const aggregate = createEmptyDiagnostics();
    const files: DoctorFileReport[] = [];
    let conservationFailures = 0;

    for (const target of targetPaths) {
      const folded = foldFileIncremental(target.path, claudeFold);
      const diag = folded.state.diag;
      const conservationOk = checkConservation(diag);

      if (!conservationOk) {
        conservationFailures += 1;
      }

      aggregate.lines += diag.lines;
      aggregate.consumed += diag.consumed;
      aggregate.ignoredKnown += diag.ignoredKnown;
      aggregate.unknown += diag.unknown;
      aggregate.malformed += diag.malformed;
      aggregate.pendingPartial += diag.pendingPartial;
      aggregate.adoptedParents += diag.adoptedParents;
      aggregate.oversizedEnvelopeOnly += diag.oversizedEnvelopeOnly;
      aggregate.rewinds += diag.rewinds;

      for (const [k, v] of Object.entries(diag.unknownByType)) {
        aggregate.unknownByType[k] = (aggregate.unknownByType[k] ?? 0) + v;
      }

      for (const [k, v] of Object.entries(diag.ignoredByType)) {
        aggregate.ignoredByType[k] = (aggregate.ignoredByType[k] ?? 0) + v;
      }

      files.push({
        path: target.path,
        nativeId: target.sessionId,
        sizeBytes: target.sizeBytes,
        conservationOk,
        diagnostics: diag,
      });
    }

    return {
      filesScanned: files.length,
      conservationFailures,
      aggregate,
      files,
    };
  }
}
