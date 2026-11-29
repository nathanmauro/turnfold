import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import {
  type Artifact,
  type BlobHandle,
  type CommandFact,
  type FoldDiagnostics,
  type ItemRef,
  type SessionFact,
  type SessionTitle,
  type TitleSource,
  type TurnFact,
  type TurnItemFact,
  checkConservation,
  createEmptyDiagnostics,
  sanitizeDisplayText,
} from '@nathanmauro/agentic-sdk-core';
import {
  type CodexBlobLocator,
  type CodexFoldState,
  codexFold,
  materializeCodexFold,
  scanTopLevelType,
  stripExecOutputHeader,
} from '@nathanmauro/agentic-sdk-core/fold';
import { BlobStore } from '../blob.js';
import {
  type DoctorFileReport,
  type DoctorReport,
  type LoadedSession,
  type LoadedSubagent,
  type ReadCommandOutputResult,
  type SessionListItem,
  type TranscriptSource,
  withSubagentParent,
} from '../claude.js';
import { mostRecentlyActive } from '../listing.js';
import {
  ByteLineSplitter,
  type FoldFileResult,
  type TailCursorCache,
  foldFileIncremental,
} from '../tail.js';

/**
 * Codex threads, read from their rollout files (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
 * and nothing else: no SQLite index, no lock, no IPC. Every read is of a file Codex already
 * wrote, so a thread Codex Desktop holds open is read exactly as one nobody does (§4.2).
 */

const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const THREAD_ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SELECTOR_URI_RE = /^agent:\/\/([a-z][a-z0-9-]*)\/([^/#]+)((?:\/sub\/[^/#]+)*)$/;

/** `sessions/YYYY/MM/DD`: deeper than that is not where Codex writes. */
const MAX_WALK_DEPTH = 4;

const HEAD_WINDOW = 65_536;
const TAIL_WINDOW = 262_144;
const SNIFF_BYTES = 262_144;

/** `session_index.jsonl` past this size is not read for titles. */
const MAX_INDEX_BYTES = 32 * 1024 * 1024;

const TITLE_RANK: Record<TitleSource, number> = {
  custom: 0,
  agent_name: 1,
  ai: 2,
  first_prompt: 3,
  last_prompt: 4,
  fallback: 5,
};

export interface DiscoveredRollout {
  readonly path: string;
  /** From the file name; the fold takes the thread's id from its first line. */
  readonly threadId: string;
  readonly rootDir: string;
  readonly sessionsDir: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface LoadedCodexSession extends LoadedSession {
  readonly artifacts: readonly Artifact[];
  readonly blobs: BlobStore;
  /** Outputs that start with the exec tool's header, keyed as handles are. */
  readonly headered: ReadonlySet<string>;
}

export interface CodexThreadAdapterOptions {
  readonly roots?: readonly string[];
  /** Cursors kept between loads, for a resident process (see `ClaudeTranscriptAdapter`). */
  readonly cursors?: TailCursorCache;
}

function codexHome(): string {
  const configured = process.env['CODEX_HOME'];

  return configured && configured.length > 0 ? configured : join(homedir(), '.codex');
}

/** `~/.codex` (or `$CODEX_HOME`) when it has sessions, or the roots given, for tests. */
export function discoverCodexRoots(customRoots?: readonly string[]): string[] {
  if (customRoots && customRoots.length > 0) {
    return [...customRoots];
  }

  const home = codexHome();

  return existsSync(join(home, 'sessions')) ? [home] : [];
}

function sessionsDirOf(root: string): string {
  const nested = join(root, 'sessions');

  return existsSync(nested) ? nested : root;
}

function threadIdOfFile(name: string): string {
  const match = THREAD_ID_RE.exec(name);

  return match ? match[1] : name.slice(0, -'.jsonl'.length);
}

function walkRollouts(
  dir: string,
  depth: number,
  visit: (path: string, name: string) => void
): void {
  let names: string[];

  try {
    names = readdirSync(dir);
  } catch {
    return;
  }

  for (const name of names) {
    const path = join(dir, name);

    if (ROLLOUT_RE.test(name)) {
      visit(path, name);
    } else if (depth < MAX_WALK_DEPTH) {
      let isDir = false;

      try {
        isDir = statSync(path).isDirectory();
      } catch {
        isDir = false;
      }

      if (isDir) {
        walkRollouts(path, depth + 1, visit);
      }
    }
  }
}

/** Rollout files under each root, newest first by mtime, without reading them. */
export function discoverRolloutFiles(customRoots?: readonly string[]): DiscoveredRollout[] {
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const out: DiscoveredRollout[] = [];

  for (const root of discoverCodexRoots(customRoots)) {
    const sessionsDir = sessionsDirOf(root);
    let realDir: string;

    try {
      realDir = realpathSync(sessionsDir);
    } catch {
      continue;
    }

    if (seenDirs.has(realDir)) {
      continue;
    }

    seenDirs.add(realDir);

    walkRollouts(sessionsDir, 0, (path, name) => {
      let st;
      let real: string;

      try {
        st = statSync(path);
        real = realpathSync(path);
      } catch {
        return;
      }

      if (!st.isFile() || seenFiles.has(real)) {
        return;
      }

      seenFiles.add(real);

      out.push({
        path,
        threadId: threadIdOfFile(name),
        rootDir: root,
        sessionsDir,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      });
    });
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs);

  return out;
}

/** The lines of a byte window; a window that starts mid-file drops its first, torn line. */
function readWindowLines(path: string, offset: number, length: number): string[] {
  if (length <= 0) {
    return [];
  }

  const fd = openSync(path, 'r');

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
    const start = offset > 0 ? slice.indexOf(0x0a) + 1 : 0;

    if (offset > 0 && start <= 0) {
      return [];
    }

    const splitter = new ByteLineSplitter(offset + start);

    return splitter
      .push(slice.subarray(start))
      .map((line) => line.line)
      .filter((line) => line.length > 0);
  } finally {
    closeSync(fd);
  }
}

/** A file is a rollout when its first line is a `session_meta` row. */
function isRolloutFile(path: string): boolean {
  let size: number;

  try {
    size = statSync(path).size;
  } catch {
    return false;
  }

  const [first] = readWindowLines(path, 0, Math.min(size, SNIFF_BYTES));

  return first !== undefined && scanTopLevelType(first) === 'session_meta';
}

/** Thread names Codex keeps beside its sessions, the last one written for each thread. */
function readThreadNames(root: string): Map<string, string> {
  const names = new Map<string, string>();
  const path = join(root, 'session_index.jsonl');

  try {
    if (statSync(path).size > MAX_INDEX_BYTES) {
      return names;
    }
  } catch {
    return names;
  }

  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) {
      continue;
    }

    try {
      const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };

      if (typeof row.id === 'string' && typeof row.thread_name === 'string') {
        names.set(row.id, row.thread_name);
      }
    } catch {
      // A torn last line while Codex writes is the next read's problem.
    }
  }

  return names;
}

/**
 * The thread's name from Codex's index, over a title taken from its first prompt. The index
 * cannot tell a name the user gave from one Codex made up, so it is `ai` either way.
 */
function titleWithName(title: SessionTitle, name: string | undefined): SessionTitle {
  const text = name ? sanitizeDisplayText(name).replace(/\s+/g, ' ').trim() : '';

  if (!text || TITLE_RANK[title.source] <= TITLE_RANK.ai) {
    return title;
  }

  return { text: text.slice(0, 120), source: 'ai' };
}

function handleKey(handle: BlobHandle): string {
  return `${handle.sessionUri}\u0000${handle.itemId}\u0000${handle.part}`;
}

function registerLocators(
  sourcePath: string,
  commands: readonly CommandFact[],
  locators: ReadonlyMap<string, CodexBlobLocator>,
  blobs: BlobStore,
  headered: Set<string>
): void {
  for (const cmd of commands) {
    const loc = locators.get(cmd.ref.itemId);

    if (!loc) {
      continue;
    }

    const slice = (part: BlobHandle['part'], jsonPointer: string): void => {
      const handle: BlobHandle = { sessionUri: cmd.ref.session, itemId: cmd.ref.itemId, part };

      blobs.register(handle, {
        kind: 'jsonl_slice',
        path: sourcePath,
        lineOffset: loc.lineOffset,
        lineLength: loc.lineLength,
        rowUuid: null,
        jsonPointer,
      });

      if (loc.execHeader) {
        headered.add(handleKey(handle));
      }
    };

    slice('merged', loc.merged);

    if (loc.stdout && loc.stderr) {
      slice('stdout', loc.stdout);
      slice('stderr', loc.stderr);
    }
  }
}

/** Adds one file's diagnostics into a running total. */
export function sumDiagnostics(into: FoldDiagnostics, diag: FoldDiagnostics): void {
  into.lines += diag.lines;
  into.consumed += diag.consumed;
  into.ignoredKnown += diag.ignoredKnown;
  into.unknown += diag.unknown;
  into.malformed += diag.malformed;
  into.pendingPartial += diag.pendingPartial;
  into.adoptedParents += diag.adoptedParents;
  into.oversizedEnvelopeOnly += diag.oversizedEnvelopeOnly;
  into.rewinds += diag.rewinds;

  for (const [key, count] of Object.entries(diag.unknownByType)) {
    into.unknownByType[key] = (into.unknownByType[key] ?? 0) + count;
  }

  for (const [key, count] of Object.entries(diag.ignoredByType)) {
    into.ignoredByType[key] = (into.ignoredByType[key] ?? 0) + count;
  }
}

function byStart(left: LoadedSubagent, right: LoadedSubagent): number {
  const leftAt = left.session.startedAtMs ?? Number.POSITIVE_INFINITY;
  const rightAt = right.session.startedAtMs ?? Number.POSITIVE_INFINITY;

  if (leftAt !== rightAt) {
    return leftAt < rightAt ? -1 : 1;
  }

  return left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0;
}

interface FoldedThread {
  readonly session: SessionFact;
  readonly turns: TurnFact[];
  readonly items: TurnItemFact[];
  readonly commands: CommandFact[];
  readonly artifacts: Artifact[];
  readonly diagnostics: FoldDiagnostics;
  readonly state: CodexFoldState;
}

export class CodexThreadAdapter implements TranscriptSource {
  readonly harness = 'codex' as const;
  private readonly customRoots?: readonly string[];
  private readonly cursors?: TailCursorCache;
  private names: { readonly key: string; readonly names: Map<string, string> } | null = null;

  constructor(opts?: CodexThreadAdapterOptions) {
    this.customRoots = opts?.roots;
    this.cursors = opts?.cursors;
  }

  private foldRollout(path: string): FoldFileResult<CodexFoldState> {
    const folded = foldFileIncremental(path, codexFold, this.cursors?.get(path));

    this.cursors?.set(path, folded.cursor);

    return folded;
  }

  /** Every root's thread names, read again only when an index file changed. */
  private threadNames(roots?: readonly string[]): Map<string, string> {
    const dirs = discoverCodexRoots(roots ?? this.customRoots);
    const key = dirs
      .map((dir) => {
        try {
          const st = statSync(join(dir, 'session_index.jsonl'));

          return `${dir}:${st.size}:${st.mtimeMs}`;
        } catch {
          return `${dir}:-`;
        }
      })
      .join('\u0000');

    if (this.names?.key !== key) {
      const names = new Map<string, string>();

      for (const dir of dirs) {
        for (const [id, name] of readThreadNames(dir)) {
          names.set(id, name);
        }
      }

      this.names = { key, names };
    }

    return this.names.names;
  }

  private foldThread(path: string, names: Map<string, string>): FoldedThread {
    const { state } = this.foldRollout(path);
    const mat = materializeCodexFold(state);
    const nativeId = mat.session.nativeId;

    return {
      ...mat,
      session: { ...mat.session, title: titleWithName(mat.session.title, names.get(nativeId)) },
      state,
    };
  }

  /** A bounded read of the head and the tail, enough for a row of the list. */
  private summarize(entry: DiscoveredRollout, names: Map<string, string>): SessionFact {
    let lines: string[];

    if (entry.sizeBytes <= HEAD_WINDOW + TAIL_WINDOW) {
      lines = readWindowLines(entry.path, 0, entry.sizeBytes);
    } else {
      const head = readWindowLines(entry.path, 0, HEAD_WINDOW);
      const tail = readWindowLines(entry.path, entry.sizeBytes - TAIL_WINDOW, TAIL_WINDOW);

      lines = [...head, ...tail];
    }

    const state = codexFold.init();

    lines.forEach((line, idx) => {
      codexFold.push(state, line, { offset: idx, length: line.length });
    });

    const session = materializeCodexFold(state).session;
    const nativeId = state.threadId ?? entry.threadId;

    return {
      ...session,
      nativeId,
      title: titleWithName(session.title, names.get(nativeId)),
    };
  }

  listSessions(opts?: {
    limit?: number;
    project?: string;
    roots?: readonly string[];
  }): SessionListItem[] {
    const limit = Math.max(1, opts?.limit ?? 20);
    const filter = opts?.project?.toLowerCase();
    const names = this.threadNames(opts?.roots);
    const discovered = discoverRolloutFiles(opts?.roots ?? this.customRoots);

    return mostRecentlyActive(discovered, limit, (entry): SessionListItem | null => {
      const session = this.summarize(entry, names);

      // A subagent's thread is listed through the thread that started it, as Claude's are.
      if (session.lineage.kind === 'subagent') {
        return null;
      }

      const matches =
        !filter ||
        (session.cwd?.toLowerCase().includes(filter) ?? false) ||
        session.title.text.toLowerCase().includes(filter);

      if (!matches) {
        return null;
      }

      return {
        uri: session.uri,
        harness: 'codex',
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        projectSlug: null,
        lastActivityAtMs: session.lastActivityAtMs,
        sizeBytes: entry.sizeBytes,
        sourcePath: entry.path,
      };
    });
  }

  resolveSessionPath(selector: string, roots?: readonly string[]): string | null {
    if (existsSync(selector) && statSync(selector).isFile()) {
      return isRolloutFile(selector) ? selector : null;
    }

    return this.resolveSessionId(selector, roots);
  }

  /**
   * A thread uri, a thread id, or a unique prefix of one. Never a path, and a rollout that is
   * a symlink out of its sessions directory does not resolve. A Codex thread is never named
   * with `/sub/`: a subagent's thread has an id of its own.
   */
  resolveSessionId(selector: string, roots?: readonly string[]): string | null {
    const named = SELECTOR_URI_RE.exec(selector);

    if (named && (named[1] !== 'codex' || named[3])) {
      return null;
    }

    const threadId = named ? named[2] : selector;
    const discovered = discoverRolloutFiles(roots ?? this.customRoots);
    const exact = discovered.find((entry) => entry.threadId === threadId);

    // A uri is a whole name: only a bare id may be a prefix.
    const prefixed =
      exact || named || threadId.length === 0
        ? []
        : discovered.filter((entry) => entry.threadId.startsWith(threadId));

    const match = exact ?? (prefixed.length === 1 ? prefixed[0] : undefined);

    return match ? this.confined(match) : null;
  }

  private confined(entry: DiscoveredRollout): string | null {
    try {
      const dir = realpathSync(entry.sessionsDir);

      return realpathSync(entry.path).startsWith(dir + sep) ? entry.path : null;
    } catch {
      return null;
    }
  }

  /** The item in the parent thread that started this one, once the parent says so. */
  private withParent(
    session: SessionFact,
    state: CodexFoldState,
    roots: readonly string[] | undefined,
    parentItems?: readonly TurnItemFact[]
  ): SessionFact {
    if (session.lineage.kind !== 'subagent' || !state.parentThreadId) {
      return session;
    }

    if (parentItems) {
      return withSubagentParent(session, parentItems);
    }

    const parentPath = this.resolveSessionId(state.parentThreadId, roots);

    if (!parentPath) {
      return session;
    }

    const parent = materializeCodexFold(this.foldRollout(parentPath).state);

    return withSubagentParent(session, parent.items);
  }

  private loadChildren(
    items: readonly TurnItemFact[],
    ownUri: string,
    roots: readonly string[] | undefined,
    names: Map<string, string>,
    blobs: BlobStore,
    headered: Set<string>
  ): LoadedSubagent[] {
    const children: LoadedSubagent[] = [];

    for (const item of items) {
      if (item.kind !== 'subagent' || !item.agentId) {
        continue;
      }

      const path = this.resolveSessionId(item.agentId, roots);

      if (!path) {
        continue;
      }

      const child = this.foldThread(path, names);

      if (child.session.uri === ownUri) {
        continue;
      }

      registerLocators(path, child.commands, child.state.blobLocators, blobs, headered);

      children.push({
        agentId: item.agentId,
        sourcePath: path,
        session: this.withParent(child.session, child.state, roots, items),
        turns: child.turns,
        items: child.items,
        commands: child.commands,
        diagnostics: child.diagnostics,
      });
    }

    return children.sort(byStart);
  }

  loadSession(
    sessionIdOrPath: string,
    opts?: { includeSubagents?: boolean; roots?: readonly string[] }
  ): LoadedCodexSession {
    const roots = opts?.roots ?? this.customRoots;
    const sourcePath = this.resolveSessionPath(sessionIdOrPath, roots);

    if (!sourcePath) {
      throw new Error(`Session not found: ${sessionIdOrPath}`);
    }

    const names = this.threadNames(roots);
    const thread = this.foldThread(sourcePath, names);
    const confinement = [...discoverCodexRoots(roots), dirname(sourcePath)];
    const blobs = new BlobStore(confinement);
    const headered = new Set<string>();

    registerLocators(sourcePath, thread.commands, thread.state.blobLocators, blobs, headered);

    const session = this.withParent(thread.session, thread.state, roots);

    const subagents = opts?.includeSubagents
      ? this.loadChildren(thread.items, session.uri, roots, names, blobs, headered)
      : [];

    return {
      sourcePath,
      session,
      turns: thread.turns,
      items: thread.items,
      commands: [...thread.commands, ...subagents.flatMap((sub) => sub.commands)],
      artifacts: thread.artifacts,
      subagents,
      diagnostics: thread.diagnostics,
      blobs,
      headered,
    };
  }

  /** Reads the output of the command `ref` names, from the line that recorded it. */
  readCommandOutput(
    loaded: LoadedCodexSession,
    ref: Pick<ItemRef, 'session' | 'itemId'>,
    opts?: { stream?: 'merged' | 'stdout' | 'stderr'; raw?: boolean }
  ): ReadCommandOutputResult {
    const stream = opts?.stream ?? 'merged';
    const raw = opts?.raw === true;

    const cmd = loaded.commands.find(
      (c) => c.ref.itemId === ref.itemId && c.ref.session === ref.session
    );

    const failure = (reason: string, streams: 'split' | 'merged' = 'merged') => ({
      ok: false,
      text: '',
      stream,
      streams,
      sourceComplete: false,
      raw,
      units: 0,
      reason,
    });

    if (!cmd) {
      return failure('command_not_found');
    }

    const handle =
      stream === 'stdout'
        ? cmd.output.stdoutHandle
        : stream === 'stderr'
          ? cmd.output.stderrHandle
          : cmd.output.handle;

    if (!handle) {
      const separated = stream !== 'merged' && cmd.output.streams === 'merged';

      return {
        ...failure(separated ? 'stream_not_separated' : 'no_output_handle', cmd.output.streams),
        sourceComplete: cmd.output.sourceComplete,
      };
    }

    const resolved = loaded.blobs.resolve(handle);

    if (!resolved.ok) {
      return failure(resolved.reason, cmd.output.streams);
    }

    const written = loaded.headered.has(handleKey(handle))
      ? stripExecOutputHeader(resolved.text)
      : resolved.text;
    const text = raw ? written : sanitizeDisplayText(written);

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
    const targets =
      opts?.paths && opts.paths.length > 0
        ? opts.paths.map((path) => ({
            path,
            threadId: threadIdOfFile(basename(path)),
            sizeBytes: statSync(path).size,
          }))
        : discoverRolloutFiles(opts?.roots ?? this.customRoots).slice(
            0,
            Math.max(1, opts?.recent ?? 25)
          );

    const aggregate = createEmptyDiagnostics();
    const files: DoctorFileReport[] = [];
    let conservationFailures = 0;

    for (const target of targets) {
      const { state } = foldFileIncremental(target.path, codexFold);
      const conservationOk = checkConservation(state.diag);

      if (!conservationOk) {
        conservationFailures += 1;
      }

      sumDiagnostics(aggregate, state.diag);

      files.push({
        path: target.path,
        nativeId: state.threadId ?? target.threadId,
        sizeBytes: target.sizeBytes,
        conservationOk,
        diagnostics: state.diag,
      });
    }

    return { filesScanned: files.length, conservationFailures, aggregate, files };
  }
}
