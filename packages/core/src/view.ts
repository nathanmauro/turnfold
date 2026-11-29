import type {
  BlobHandle,
  CommandFact,
  CommandPhase,
  Liveness,
  OutputFact,
  SessionUri,
} from './model.js';
import { sanitizeDisplayText } from './sanitize.js';
import {
  type CommandRisk,
  type ParsedShellCommand,
  type RiskReason,
  assessCommandRisk,
  parseShellCommand,
  resolveEffectiveCwd,
} from './shell.js';
import { makeSessionUri } from './uri.js';

export type WhatItIsSource = 'agent_claim' | 'commentary' | 'grammar' | 'none';

export interface WhatItIs {
  readonly text: string;
  readonly source: WhatItIsSource;
}

export type CommandStateLabel =
  | 'awaiting_approval'
  | 'running'
  | 'ok'
  | 'failed'
  | 'denied'
  | 'interrupted'
  | 'background'
  | 'unresolved';

/** Flat ergonomic derived view for UI rows and detail cards. Never stored in Facts. */
export interface CommandView {
  readonly id: string;
  readonly turnId: string;
  readonly sessionUri: SessionUri;
  readonly liveness: Liveness;
  /** When the command was issued. null when the harness does not say. */
  readonly atMs: number | null;
  readonly durationMs: number | null;
  /** Raw runnable command (never mutated into label). */
  readonly command: string;
  readonly label: string;
  readonly program: string;
  readonly subcommand: string | null;
  readonly cwd: string | null;
  readonly effectiveCwd: string | null;
  readonly chainedSegments: number;
  readonly hasSubstitution: boolean;
  /** Display-only explanation; never feed into safety decisions. */
  readonly whatItIs: WhatItIs;
  readonly risk: CommandRisk;
  readonly riskReasons: readonly RiskReason[];
  readonly state: CommandPhase;
  readonly stateLabel: CommandStateLabel;
  readonly exitCode: number | null;
  readonly note: string;
  readonly output: OutputFact;
}

export interface OutputText {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly merged?: string;
}

export interface ProjectOutputOptions {
  readonly preset?: 'row' | 'detail';
  readonly budgetUnits?: number;
  readonly stripEscapes?: boolean;
}

export interface OutputView {
  readonly preview: string;
  readonly stdoutPreview?: string;
  readonly stderrPreview?: string;
  readonly shownUnits: number;
  readonly totalUnits: number | null;
  readonly complete: boolean;
  readonly truncatedByPreview: boolean;
  readonly sourceComplete: boolean;
  readonly fullHandle?: BlobHandle;
}

const ROW_DEFAULT_BUDGET_UNITS = 240;
const DETAIL_DEFAULT_BUDGET_UNITS = 65536;
const LABEL_MAX_UNITS = 240;
const DESCRIPTION_MAX_UNITS = 200;

/** Cuts from the start without ever splitting a UTF-16 surrogate pair. */
export function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) {
    return '';
  }

  if (text.length <= maxUnits) {
    return text;
  }

  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);

  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }

  return text.slice(0, end);
}

/** Cuts from the tail without ever splitting a UTF-16 surrogate pair. */
export function tailUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) {
    return '';
  }

  if (text.length <= maxUnits) {
    return text;
  }

  let start = text.length - maxUnits;
  const firstCode = text.charCodeAt(start);

  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }

  return text.slice(start);
}

function clipInline(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }

  return `${sliceUtf16Safe(text, Math.max(1, maxUnits - 1))}…`;
}

function normalizeInline(text: string): string {
  return sanitizeDisplayText(text).replace(/\s+/g, ' ').trim();
}

function firstSentence(text: string): string {
  const clean = normalizeInline(text);

  if (!clean) {
    return '';
  }

  const end = clean.search(/[.!?](?:\s|$)/);

  if (end > 0 && end < DESCRIPTION_MAX_UNITS) {
    return clean.slice(0, end + 1);
  }

  return clipInline(clean, DESCRIPTION_MAX_UNITS);
}

const GRAMMAR_MAP: Record<string, string> = {
  'git:status': 'Inspect git working tree status',
  'git:diff': 'Inspect git diff',
  'git:log': 'Inspect git commit history',
  'git:add': 'Stage changes in git',
  'git:commit': 'Create git commit',
  'git:push': 'Push git commits to remote',
  'git:pull': 'Pull git commits from remote',
  'git:fetch': 'Fetch git refs from remote',
  'git:checkout': 'Switch git branch or restore files',
  'git:switch': 'Switch git branch',
  'git:branch': 'List or manage git branches',
  'git:merge': 'Merge git branch',
  'git:rebase': 'Rebase git commits',
  'git:reset': 'Reset git index or working tree',
  'git:clean': 'Remove untracked git files',
  'git:worktree': 'Manage git worktrees',
  'pnpm:build': 'Build workspace with pnpm',
  'pnpm:test': 'Run tests with pnpm',
  'pnpm:install': 'Install dependencies with pnpm',
  'npm:test': 'Run tests with npm',
  'npm:install': 'Install dependencies with npm',
  'cargo:test': 'Run Rust tests with cargo',
  'cargo:build': 'Build Rust crate with cargo',
  'cargo:check': 'Type-check Rust crate with cargo',
  'cargo:clippy': 'Lint Rust crate with clippy',
  'go:test': 'Run Go tests',
  'go:build': 'Build Go package',
  'gh:pr': 'Inspect or manage GitHub pull request',
  'gh:issue': 'Inspect or manage GitHub issue',
  'docker:ps': 'List Docker containers',
  'docker:build': 'Build Docker image',
  'kubectl:get': 'Inspect Kubernetes resources',
};

const PROGRAM_GRAMMAR: Record<string, string> = {
  rg: 'Search files with ripgrep',
  grep: 'Search text with grep',
  ls: 'List directory entries',
  cat: 'Print file contents',
  head: 'Print start of file',
  tail: 'Print end of file',
  wc: 'Count lines or words',
  find: 'Find files in directory tree',
  rm: 'Remove files or directories',
  mkdir: 'Create directory',
  cp: 'Copy files',
  mv: 'Move or rename files',
  curl: 'Make HTTP request with curl',
  jq: 'Query or transform JSON with jq',
  pytest: 'Run Python tests with pytest',
  vitest: 'Run tests with vitest',
  node: 'Run Node.js script',
  python3: 'Run Python script',
  python: 'Run Python script',
  tsc: 'Type-check or compile TypeScript',
  make: 'Run Make target',
  sqlite3: 'Query SQLite database',
  lsof: 'List open file descriptors',
  ps: 'List running processes',
  sed: 'Transform text stream with sed',
  diff: 'Compare files with diff',
};

function grammarDescription(parsed: ParsedShellCommand): string {
  if (parsed.subcommand) {
    const key = `${parsed.program}:${parsed.subcommand}`;

    if (GRAMMAR_MAP[key]) {
      return GRAMMAR_MAP[key];
    }
  }

  if (PROGRAM_GRAMMAR[parsed.program]) {
    return PROGRAM_GRAMMAR[parsed.program];
  }

  if (parsed.subcommand) {
    return `Run ${parsed.program} ${parsed.subcommand}`;
  }

  return '';
}

export function stateLabelOf(phase: CommandPhase): CommandStateLabel {
  if (phase.phase === 'settled') {
    // A badge must never hide a failure: background is said only of an outcome that is not one.
    return phase.background && phase.outcome === 'ok' ? 'background' : phase.outcome;
  }

  return phase.phase;
}

export function describeCommand(fact: CommandFact, commentary?: string): CommandView {
  const parsed = parseShellCommand(fact.command);
  const assessment = assessCommandRisk(fact.command);
  const effectiveCwd = resolveEffectiveCwd(fact.cwd, parsed.leadingCd);

  const hasChained = parsed.chainedSegments > 1 || parsed.hasSubstitution;
  const extraCount = parsed.chainedSegments > 1 ? parsed.chainedSegments - 1 : 1;
  const chainSuffix = hasChained ? ` (+${extraCount} chained)` : '';

  const baseLabel = clipInline(sanitizeDisplayText(parsed.label), LABEL_MAX_UNITS);
  const label = chainSuffix ? `${baseLabel}${chainSuffix}` : baseLabel;

  let whatText = '';
  let whatSource: WhatItIsSource = 'none';

  const explicit = fact.explicitDescription ? normalizeInline(fact.explicitDescription) : '';

  if (explicit) {
    whatText = clipInline(explicit, DESCRIPTION_MAX_UNITS);
    whatSource = 'agent_claim';
  } else if (commentary) {
    const sentence = firstSentence(commentary);

    if (sentence) {
      whatText = sentence;
      whatSource = 'commentary';
    }
  }

  if (whatSource === 'none') {
    const gram = grammarDescription(parsed);

    if (gram) {
      whatText = gram;
      whatSource = 'grammar';
    }
  }

  if (whatSource !== 'none' && chainSuffix && !whatText.includes('chained)')) {
    whatText = `${whatText}${chainSuffix}`;
  }

  const exitCode = fact.state.phase === 'settled' ? fact.state.exitCode : null;
  const note =
    fact.state.phase === 'settled' && fact.state.note
      ? sanitizeDisplayText(fact.state.note)
      : fact.state.phase === 'settled' &&
          fact.state.exitCode !== null &&
          fact.state.outcome === 'failed'
        ? `exit ${fact.state.exitCode}`
        : '';

  return {
    id: fact.ref.itemId,
    turnId: fact.ref.turnId,
    sessionUri: fact.ref.session,
    liveness: fact.liveness,
    // A fact with no timestamp says 0. A view says it does not know.
    atMs: fact.atMs > 0 ? fact.atMs : null,
    durationMs: fact.durationMs,
    command: fact.command,
    label,
    program: parsed.program,
    subcommand: parsed.subcommand,
    cwd: fact.cwd,
    effectiveCwd,
    chainedSegments: parsed.chainedSegments,
    hasSubstitution: parsed.hasSubstitution,
    whatItIs: { text: whatText, source: whatSource },
    risk: assessment.risk,
    riskReasons: assessment.reasons,
    state: fact.state,
    stateLabel: stateLabelOf(fact.state),
    exitCode,
    note,
    output: fact.output,
  };
}

function cleanOutput(text: string, stripEscapes: boolean): string {
  return stripEscapes ? sanitizeDisplayText(text) : text;
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n');

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();

    if (trimmed) {
      return trimmed;
    }
  }

  return '';
}

/** How long the output text was as given, before it was cleaned for display. */
function givenUnitsOf(text: OutputText, hasSplit: boolean): number {
  if (typeof text.merged === 'string') {
    return text.merged.length;
  }

  if (!hasSplit) {
    return 0;
  }

  return (text.stdout?.length ?? 0) + (text.stderr?.length ?? 0);
}

/**
 * Pure edge projection of command output into either a compact `row` tail or bounded `detail`
 * view. Cuts on UTF-16 surrogate-pair boundaries and distinguishes preview vs source truncation.
 */
export function projectOutput(
  fact: OutputFact,
  text: OutputText,
  opts: ProjectOutputOptions = {}
): OutputView {
  const preset = opts.preset ?? 'detail';
  const stripEscapes = opts.stripEscapes ?? true;
  const budget =
    opts.budgetUnits ?? (preset === 'row' ? ROW_DEFAULT_BUDGET_UNITS : DETAIL_DEFAULT_BUDGET_UNITS);

  const hasSplit = fact.streams === 'split';
  const rawStdout =
    hasSplit && typeof text.stdout === 'string'
      ? cleanOutput(text.stdout, stripEscapes)
      : undefined;
  const rawStderr =
    hasSplit && typeof text.stderr === 'string'
      ? cleanOutput(text.stderr, stripEscapes)
      : undefined;

  let combined: string;

  if (typeof text.merged === 'string') {
    combined = cleanOutput(text.merged, stripEscapes);
  } else if (hasSplit) {
    const parts: string[] = [];

    if (rawStdout) {
      parts.push(rawStdout);
    }

    if (rawStderr) {
      parts.push(rawStderr);
    }

    combined = parts.join(parts.length === 2 && !parts[0].endsWith('\n') ? '\n' : '');
  } else {
    combined = '';
  }

  const factUnits =
    fact.mergedUnits ??
    (fact.stdoutUnits !== undefined || fact.stderrUnits !== undefined
      ? (fact.stdoutUnits ?? 0) + (fact.stderrUnits ?? 0)
      : undefined);

  const totalUnits = fact.sourceComplete ? (factUnits ?? combined.length) : null;

  if (preset === 'row') {
    const tailLine = lastNonEmptyLine(combined);
    const preview = tailUtf16Safe(tailLine, budget);
    const truncatedByPreview = preview.length < combined.trim().length;

    const result: OutputView = {
      preview,
      shownUnits: preview.length,
      totalUnits,
      complete: fact.sourceComplete && !truncatedByPreview && !fact.hasSpillover,
      truncatedByPreview,
      sourceComplete: fact.sourceComplete,
      ...(fact.handle ? { fullHandle: fact.handle } : {}),
    };

    return result;
  }

  const preview = sliceUtf16Safe(combined, budget);
  const truncatedByPreview = preview.length < combined.length;

  let stdoutPreview: string | undefined;
  let stderrPreview: string | undefined;

  if (hasSplit) {
    if (rawStdout !== undefined) {
      stdoutPreview = sliceUtf16Safe(rawStdout, budget);
    }

    if (rawStderr !== undefined) {
      stderrPreview = sliceUtf16Safe(rawStderr, budget);
    }
  }

  // The fact counts the output as the harness wrote it, before escapes were taken out, so the
  // text it is held against is the text as given.
  const complete =
    fact.sourceComplete &&
    !truncatedByPreview &&
    (factUnits === undefined || givenUnitsOf(text, hasSplit) >= factUnits);

  return {
    preview,
    ...(stdoutPreview !== undefined ? { stdoutPreview } : {}),
    ...(stderrPreview !== undefined ? { stderrPreview } : {}),
    shownUnits: preview.length,
    totalUnits,
    complete,
    truncatedByPreview,
    sourceComplete: fact.sourceComplete,
    ...(fact.handle ? { fullHandle: fact.handle } : {}),
  };
}

export interface HookCommandInput {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly itemId: string;
  readonly command: string;
  readonly description?: string;
  readonly cwd?: string | null;
  readonly atMs?: number;
  readonly durationMs?: number | null;
  readonly output?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly isError?: boolean;
}

export interface NormalizedHookCommand {
  readonly fact: CommandFact;
  readonly view: CommandView;
  readonly outputView: OutputView;
}

/**
 * Honest Day-1 Black Box helper for hook-clipped Bash rows. Always tags
 * `{ source: 'hook_clipped', sourceComplete: false }` so clipped hook payloads never
 * impersonate full transcript facts.
 */
export function normalizeHookCommand(input: HookCommandInput): NormalizedHookCommand {
  const sessionUri = makeSessionUri('claude', input.sessionId);
  const hasSplit = typeof input.stdout === 'string' || typeof input.stderr === 'string';
  const streams: 'split' | 'merged' = hasSplit ? 'split' : 'merged';

  const outputFact: OutputFact = {
    streams,
    source: 'hook_clipped',
    sourceComplete: false,
    ...(typeof input.stdout === 'string' ? { stdoutUnits: input.stdout.length } : {}),
    ...(typeof input.stderr === 'string' ? { stderrUnits: input.stderr.length } : {}),
    ...(typeof input.output === 'string' ? { mergedUnits: input.output.length } : {}),
  };

  const failed =
    input.isError === true || (typeof input.exitCode === 'number' && input.exitCode !== 0);
  const state: CommandPhase = {
    phase: 'settled',
    outcome: failed ? 'failed' : 'ok',
    exitCode: typeof input.exitCode === 'number' ? input.exitCode : null,
    exitEvidence: typeof input.exitCode === 'number' ? 'parsed' : 'none',
    background: false,
  };

  const fact: CommandFact = {
    kind: 'command',
    ref: {
      session: sessionUri,
      turnId: input.turnId ?? 'hook',
      itemId: input.itemId,
    },
    liveness: 'active',
    atMs: input.atMs ?? 0,
    durationMs: input.durationMs ?? null,
    raw: {},
    command: input.command,
    cwd: input.cwd ?? null,
    ...(input.description ? { explicitDescription: input.description } : {}),
    state,
    output: outputFact,
  };

  const view = describeCommand(fact);
  const outputView = projectOutput(outputFact, {
    stdout: input.stdout,
    stderr: input.stderr,
    merged: input.output,
  });

  return { fact, view, outputView };
}
