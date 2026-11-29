// Linear-time shell lexer and conservative risk classifier capped at 8 KiB.
// Hardened from sheaf/commands-parse.mjs with substitution, heredoc, redirect, and risk analysis.

export const MAX_SHELL_LEX_UNITS = 8192;

const MAX_SEGMENTS = 64;

const WRAPPERS = new Map<string, readonly string[]>([
  ['sudo', ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U']],
  ['env', ['-u', '-C']],
  ['nice', ['-n']],
  ['exec', ['-a']],
  ['caffeinate', ['-t', '-w']],
  ['timeout', ['-s', '--signal', '-k', '--kill-after']],
  ['gtimeout', ['-s', '--signal', '-k', '--kill-after']],
  ['xargs', ['-n', '-I', '-J', '-L', '-P', '-s', '-E', '-d', '-a']],
  ['time', []],
  ['command', []],
  ['nohup', []],
  ['builtin', []],
  ['noglob', []],
]);

const OWN_WORDS = new Map<string, number>([
  ['timeout', 1],
  ['gtimeout', 1],
]);

const PREAMBLE = new Set<string>([
  'cd',
  'pushd',
  'export',
  'set',
  'unset',
  'source',
  '.',
  'for',
  'ulimit',
  'umask',
  'exit',
  'return',
]);

const GUARDS = new Set<string>(['[', '[[', 'test', 'true', ':']);
const SHELLS = new Set<string>(['sh', 'bash', 'zsh', 'dash', 'fish']);
const NOISE = new Set<string>([
  '!',
  '{',
  '}',
  'then',
  'do',
  'else',
  'if',
  'elif',
  'while',
  'until',
]);

const PLAIN_VERB_CLIS: readonly string[] = [
  'agy',
  'antigravity',
  'brew',
  'claude',
  'codex',
  'pip',
  'pip3',
  'pipx',
  'poetry',
  'herdr',
  'herdr-app',
  'hc',
  'todo',
  'launchctl',
  'systemctl',
  'gradle',
  'gradlew',
  'mvn',
  'just',
  'deno',
  'rustup',
  'mise',
  'tmux',
  'jj',
  'terraform',
  'tofu',
  'bq',
  'aws',
  'gcloud',
  'fly',
  'vercel',
  'wrangler',
  'supabase',
  'ollama',
  'lms',
  'salvo',
  'defaults',
  'xcrun',
  'swift',
  'dotnet',
  'bundle',
  'gem',
  'apt',
  'apt-get',
  'nix',
  'ae',
];

const VERBS = new Map<string, readonly string[]>([
  ['git', ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']],
  ['gh', ['-R', '--repo']],
  ['npm', ['--prefix', '-w', '--workspace']],
  ['pnpm', ['-C', '--dir', '-F', '--filter']],
  ['yarn', ['--cwd']],
  ['bun', ['--cwd']],
  ['npx', ['-p', '--package']],
  ['bunx', []],
  ['uvx', ['--from', '--with']],
  ['cargo', ['-C', '-Z', '--color', '--config', '--manifest-path']],
  ['docker', ['--context', '-c', '-H', '--host', '--config', '-l', '--log-level']],
  [
    'kubectl',
    ['-n', '--namespace', '--context', '--kubeconfig', '-s', '--server', '--cluster', '--user'],
  ],
  ['helm', ['-n', '--namespace', '--kube-context']],
  ['make', ['-C', '-f', '-I', '-o', '-W']],
  ['go', ['-C']],
  ['uv', ['--directory', '--project']],
  ...PLAIN_VERB_CLIS.map((name): [string, readonly string[]] => [name, []]),
]);

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=.*$/;
const REDIRECT_RE = /^(\d*[<>]|&>)/;
const REDIRECT_ALONE_RE = /^(\d*[<>]+&?|&>>?)$/;
const WRITE_REDIRECT_RE = /^(\d*>>?|\d*>\|?|&>>?)(.*)$/;
const NAME_RE = /^[\w.+@:-]{1,40}$/;
const VERB_RE = /^[@:A-Za-z][\w:.@/+-]*$/;

export interface ShellRedirect {
  readonly op: string;
  readonly target: string;
}

export interface LexSegment {
  readonly words: readonly string[];
  readonly sep: string;
  readonly startIdx: number;
  readonly endIdx: number;
}

export interface LexResult {
  readonly segments: readonly LexSegment[];
  readonly hasSubstitution: boolean;
  readonly hasHeredoc: boolean;
  readonly unparsedConstruct: boolean;
  readonly truncatedInput: boolean;
}

export interface ParsedSegmentSummary {
  readonly program: string;
  readonly subcommand: string | null;
  readonly isPreamble: boolean;
  readonly wrappers: readonly string[];
  readonly words: readonly string[];
  readonly sep: string;
  readonly redirects: readonly ShellRedirect[];
  readonly shellPayload?: string;
}

export interface ParsedShellCommand {
  readonly program: string;
  readonly subcommand: string | null;
  readonly leadingCd: string | null;
  readonly label: string;
  readonly chainedSegments: number;
  readonly hasSubstitution: boolean;
  readonly hasHeredoc: boolean;
  readonly hasPipeToShell: boolean;
  readonly unparsedConstruct: boolean;
  readonly truncatedInput: boolean;
  readonly segments: readonly ParsedSegmentSummary[];
}

export type CommandRisk = 'read' | 'mutating' | 'destructive' | 'unknown';

export type RiskReason =
  | 'pipe_to_shell'
  | 'shell_substitution'
  | 'heredoc'
  | 'truncated_input'
  | 'unparsed_construct'
  | 'sensitive_redirect'
  | 'destructive_command'
  | 'git_config_exec'
  | 'sudo_wrapper'
  | 'imperative_infra_mutation'
  | 'gated_infra_mutation';

export interface CommandRiskAssessment {
  readonly risk: CommandRisk;
  readonly reasons: readonly RiskReason[];
}

function substitutionEnd(src: string, start: number): { end: number; closed: boolean } {
  if (src[start] === '`') {
    for (let j = start + 1; j < src.length; j++) {
      if (src[j] === '\\' && j + 1 < src.length) {
        j += 1;
        continue;
      }

      if (src[j] === '`') {
        return { end: j, closed: true };
      }
    }

    return { end: src.length - 1, closed: false };
  }

  let depth = 0;

  for (let j = start + 1; j < src.length; j++) {
    const ch = src[j];

    if (ch === '\\' && j + 1 < src.length) {
      j += 1;
      continue;
    }

    if (ch === "'") {
      const close = src.indexOf("'", j + 1);

      if (close < 0) {
        return { end: src.length - 1, closed: false };
      }

      j = close;
      continue;
    }

    if (ch === '"') {
      j += 1;

      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          j += 1;
        }

        j += 1;
      }

      continue;
    }

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;

      if (depth === 0) {
        return { end: j, closed: true };
      }
    }
  }

  return { end: src.length - 1, closed: false };
}

/** Linear-time shell lexer capped at 8 KiB. Never backtracks or loops superlinearly. */
export function lexShell(command: string): LexResult {
  const truncatedInput = command.length > MAX_SHELL_LEX_UNITS;
  const src = truncatedInput ? command.slice(0, MAX_SHELL_LEX_UNITS) : command;

  const segments: LexSegment[] = [];
  let words: string[] = [];
  let cur = '';
  let has = false;
  let segStart = 0;
  let hasSubstitution = false;
  let hasHeredoc = false;
  let unparsedConstruct = truncatedInput;

  const flushWord = () => {
    if (has) {
      words.push(cur);
    }

    cur = '';
    has = false;
  };

  const endSegment = (sep: string, endIdx: number, nextStart: number) => {
    flushWord();

    if (words.length > 0) {
      segments.push({ words, sep, startIdx: segStart, endIdx });
    }

    words = [];
    segStart = nextStart;
  };

  for (let i = 0; i < src.length && segments.length < MAX_SEGMENTS; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '\\') {
      if (next !== '\n') {
        cur += next ?? '';
        has = true;
      }

      i += 1;
    } else if (ch === "'") {
      const close = src.indexOf("'", i + 1);

      if (close < 0) {
        cur += src.slice(i + 1);
        has = true;
        unparsedConstruct = true;
        i = src.length;
      } else {
        cur += src.slice(i + 1, close);
        has = true;
        i = close;
      }
    } else if (ch === '"') {
      let j = i + 1;
      let closed = false;

      for (; j < src.length; j++) {
        const dc = src[j];

        if (dc === '"') {
          closed = true;
          break;
        }

        if (dc === '\\' && j + 1 < src.length) {
          j += 1;
          cur += src[j];
          continue;
        }

        if (dc === '`' || (dc === '$' && src[j + 1] === '(')) {
          hasSubstitution = true;
          const sub = substitutionEnd(src, j);

          cur += src.slice(j, sub.end + 1);

          if (!sub.closed) {
            unparsedConstruct = true;
          }

          j = sub.end;
          continue;
        }

        cur += dc;
      }

      if (!closed) {
        unparsedConstruct = true;
      }

      has = true;
      i = j;
    } else if (ch === '`' || (ch === '$' && next === '(')) {
      hasSubstitution = true;
      const sub = substitutionEnd(src, i);

      cur += src.slice(i, sub.end + 1);
      has = true;

      if (!sub.closed) {
        unparsedConstruct = true;
      }

      i = sub.end;
    } else if (ch === '<' && next === '<') {
      hasHeredoc = true;
      cur += '<<';
      has = true;
      i += 1;

      if (src[i + 1] === '<' || src[i + 1] === '-') {
        cur += src[i + 1];
        i += 1;
      }
    } else if (ch === '#' && !has) {
      const nl = src.indexOf('\n', i);

      i = nl < 0 ? src.length : nl - 1;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushWord();
    } else if (ch === '\n' || ch === ';') {
      endSegment(ch, i, i + 1);
    } else if (ch === '&' && next === '&') {
      endSegment('&&', i, i + 2);
      i += 1;
    } else if (ch === '&' && (src[i - 1] === '>' || src[i - 1] === '<' || next === '>')) {
      cur += ch;
      has = true;
    } else if (ch === '&') {
      endSegment('&', i, i + 1);
    } else if (ch === '|') {
      const sep = next === '|' ? '||' : next === '&' ? '|&' : '|';
      const step = sep.length;

      endSegment(sep, i, i + step);

      if (step === 2) {
        i += 1;
      }
    } else if (ch === '(' && !has) {
      unparsedConstruct = true;
      flushWord();
    } else if (ch === ')') {
      endSegment(')', i, i + 1);
    } else {
      cur += ch;
      has = true;
    }
  }

  endSegment('', src.length, src.length);

  if (segments.length >= MAX_SEGMENTS) {
    unparsedConstruct = true;
  }

  return {
    segments,
    hasSubstitution,
    hasHeredoc,
    unparsedConstruct,
    truncatedInput,
  };
}

function baseName(word: string): string {
  const trimmed = word.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');

  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function pythonVerb(words: readonly string[], from: number): string {
  for (let j = from; j < words.length && words[j].startsWith('-'); j++) {
    const w = words[j];

    if (w === '-m') {
      return (words[j + 1] ?? '').slice(0, 24);
    }

    if (w === '-c' || w === '-') {
      return '';
    }

    if (w === '-W' || w === '-X') {
      j += 1;
    }
  }

  return '';
}

function verbOf(name: string, words: readonly string[], from: number): string {
  if (/^python[\d.]*$/.test(name)) {
    return pythonVerb(words, from);
  }

  const valued = VERBS.get(name);

  if (!valued) {
    return '';
  }

  for (let j = from; j < words.length; j++) {
    const w = words[j];

    if (w.startsWith('-')) {
      if (valued.length === 0) {
        return '';
      }

      if (valued.includes(w)) {
        j += 1;
      }
    } else if (!w.startsWith('+') && !ASSIGN_RE.test(w) && !/^\d+$/.test(w)) {
      return VERB_RE.test(w) ? w.slice(0, 24) : '';
    }
  }

  return '';
}

function extractRedirects(words: readonly string[]): ShellRedirect[] {
  const out: ShellRedirect[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const match = WRITE_REDIRECT_RE.exec(w);

    if (!match) {
      continue;
    }

    const op = match[1];
    const inlineTarget = match[2];

    if (inlineTarget) {
      out.push({ op, target: inlineTarget });
    } else if (i + 1 < words.length) {
      out.push({ op, target: words[i + 1] });
      i += 1;
    }
  }

  return out;
}

function analyzeSegment(seg: LexSegment, depth: number): ParsedSegmentSummary | null {
  const { words, sep } = seg;
  const redirects = extractRedirects(words);
  let i = 0;

  const skipLeading = () => {
    while (i < words.length) {
      const w = words[i];

      if (ASSIGN_RE.test(w) || NOISE.has(w)) {
        i += 1;
      } else if (REDIRECT_RE.test(w)) {
        i += REDIRECT_ALONE_RE.test(w) ? 2 : 1;
      } else {
        break;
      }
    }
  };

  skipLeading();

  const wrappers: string[] = [];

  while (i < words.length) {
    const candidate = baseName(words[i]);
    const valued = WRAPPERS.get(candidate);

    if (!valued) {
      break;
    }

    wrappers.push(candidate);
    i += 1;

    for (let own = OWN_WORDS.get(candidate) ?? 0; i < words.length; i++) {
      const w = words[i];

      if (w.startsWith('-') || ASSIGN_RE.test(w)) {
        if (valued.includes(w)) {
          i += 1;
        }
      } else if (own > 0) {
        own -= 1;
      } else {
        break;
      }
    }

    skipLeading();
  }

  const first = words[i];

  if (first === undefined) {
    const lastWrapper = wrappers[wrappers.length - 1];

    if (!lastWrapper) {
      return null;
    }

    return {
      program: lastWrapper,
      subcommand: null,
      isPreamble: false,
      wrappers: wrappers.slice(0, -1),
      words,
      sep,
      redirects,
    };
  }

  const name = baseName(first);

  if (SHELLS.has(name) && depth < 2) {
    const cIdx = words.findIndex((w, j) => j > i && /^-[a-z]*c$/.test(w));

    if (cIdx > 0 && words[cIdx + 1]) {
      const payload = words[cIdx + 1];
      const inner = parseShellCommand(payload, depth + 1);

      return {
        program: inner.program,
        subcommand: inner.subcommand,
        isPreamble: false,
        wrappers: [...wrappers, name],
        words,
        sep,
        redirects,
        shellPayload: payload,
      };
    }
  }

  const program = name === '[' || name === '[[' ? 'test' : NAME_RE.test(name) ? name : '(shell)';
  const verb = verbOf(name, words, i + 1);
  const isPreamble = PREAMBLE.has(name) || GUARDS.has(first);

  return {
    program,
    subcommand: verb || null,
    isPreamble,
    wrappers,
    words,
    sep,
    redirects,
  };
}

function extractLeadingCd(
  command: string,
  lexed: LexResult,
  summaries: readonly ParsedSegmentSummary[]
): { leadingCd: string | null; strippedLabel: string } {
  const flat = command.replace(/\s+/g, ' ').trim();

  if (summaries.length < 2) {
    return { leadingCd: null, strippedLabel: flat };
  }

  let cdTarget: string | null = null;
  let cutOffset = 0;

  for (let idx = 0; idx < summaries.length - 1; idx++) {
    const seg = summaries[idx];
    const lexSeg = lexed.segments[idx];

    if (
      seg.program === 'cd' &&
      seg.wrappers.length === 0 &&
      seg.words.length >= 2 &&
      (seg.sep === '&&' || seg.sep === ';')
    ) {
      const target = seg.words[1];

      if (target && !target.startsWith('-')) {
        cdTarget = cdTarget ? resolveEffectiveCwd(cdTarget, target) : target;
        cutOffset = lexSeg.endIdx + seg.sep.length;
        continue;
      }
    }

    break;
  }

  if (cdTarget === null || cutOffset <= 0) {
    return { leadingCd: null, strippedLabel: flat };
  }

  const remainder = command.slice(cutOffset).replace(/\s+/g, ' ').trim();

  return {
    leadingCd: cdTarget,
    strippedLabel: remainder || flat,
  };
}

const PIPE_SHELL_TARGETS = new Set<string>([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'eval',
  'source',
  'node',
  'python',
  'python3',
  'perl',
  'ruby',
]);

/** Pure POSIX path normalization for resolving a stripped leading `cd <dir>` against CommandFact.cwd. */
export function resolveEffectiveCwd(
  baseCwd: string | null,
  leadingCd: string | null
): string | null {
  if (!leadingCd) {
    return baseCwd;
  }

  if (leadingCd.startsWith('~/') || leadingCd === '~') {
    return leadingCd;
  }

  const combined = leadingCd.startsWith('/')
    ? leadingCd
    : baseCwd
      ? `${baseCwd}/${leadingCd}`
      : leadingCd;

  const isAbs = combined.startsWith('/');
  const parts = combined.split('/');
  const stack: string[] = [];

  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }

    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }

  const joined = stack.join('/');

  return isAbs ? `/${joined}` : joined || '.';
}

export function parseShellCommand(command: string, depth = 0): ParsedShellCommand {
  const lexed = lexShell(command);
  const summaries: ParsedSegmentSummary[] = [];

  for (const seg of lexed.segments) {
    const analyzed = analyzeSegment(seg, depth);

    if (analyzed) {
      summaries.push(analyzed);
    }
  }

  let primary: ParsedSegmentSummary | null = null;
  let fallback: ParsedSegmentSummary | null = null;
  let chainedSegments = 0;
  let hasPipeToShell = false;

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];

    if (!s.isPreamble) {
      chainedSegments += 1;

      if (!primary) {
        primary = s;
      }
    } else if (!fallback) {
      fallback = s;
    }

    if (i > 0) {
      const prevSep = summaries[i - 1].sep;

      if ((prevSep === '|' || prevSep === '|&') && PIPE_SHELL_TARGETS.has(s.program)) {
        hasPipeToShell = true;
      }
    }
  }

  const chosen = primary ?? fallback;
  const { leadingCd, strippedLabel } = extractLeadingCd(command, lexed, summaries);

  return {
    program: chosen ? chosen.program : command.trim() ? '(shell)' : '(empty)',
    subcommand: chosen ? chosen.subcommand : null,
    leadingCd,
    label: strippedLabel,
    chainedSegments,
    hasSubstitution: lexed.hasSubstitution,
    hasHeredoc: lexed.hasHeredoc,
    hasPipeToShell,
    unparsedConstruct: lexed.unparsedConstruct,
    truncatedInput: lexed.truncatedInput,
    segments: summaries,
  };
}

// ---------- Conservative riskOf(command) ----------
// Separate from whatItIs. Any unparsed construct, heredoc, or unknown command defaults to
// 'unknown' (which callers must treat conservatively as potentially destructive).

const DESTRUCTIVE_COMMANDS = new Set<string>([
  'rm',
  'rmdir',
  'shred',
  'unlink',
  'dd',
  'mkfs',
  'fdisk',
  'diskutil',
  'kill',
  'killall',
  'pkill',
  'shutdown',
  'reboot',
  'halt',
  'chmod',
  'chown',
  'chgrp',
  'eval',
  'dropdb',
  'launchctl',
]);

const READ_ONLY_COMMANDS = new Set<string>([
  'ls',
  'll',
  'cat',
  'head',
  'tail',
  'wc',
  'pwd',
  'echo',
  'printf',
  'which',
  'type',
  'file',
  'stat',
  'du',
  'df',
  'uname',
  'whoami',
  'id',
  'date',
  'env',
  'printenv',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'fd',
  'tree',
  'jq',
  'diff',
  'cmp',
  'shasum',
  'sha256sum',
  'md5',
  'sort',
  'uniq',
  'cut',
  'tr',
  'ps',
  'lsof',
  'pgrep',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'test',
  'true',
  'false',
  ':',
  'cd',
  'pushd',
  'export',
  'set',
  'unset',
  'ulimit',
  'sleep',
  'wait',
]);

const GIT_READ_SUBCOMMANDS = new Set<string>([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'describe',
  'ls-files',
  'ls-tree',
  'blame',
  'shortlog',
  'cat-file',
  'merge-base',
  'remote',
  'branch',
  'tag',
  'stash',
  'config',
]);

const GIT_MUTATING_SUBCOMMANDS = new Set<string>([
  'add',
  'commit',
  'fetch',
  'pull',
  'merge',
  'rebase',
  'cherry-pick',
  'switch',
  'restore',
  'checkout',
  'push',
  'init',
  'clone',
  'worktree',
]);

const MUTATING_COMMANDS = new Set<string>([
  'mkdir',
  'touch',
  'cp',
  'mv',
  'ln',
  'tee',
  'sed',
  'patch',
  'tar',
  'unzip',
  'zip',
  'gzip',
  'gunzip',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'make',
  'tsc',
  'pytest',
  'vitest',
  'jest',
  'eslint',
  'prettier',
  'codestyle',
  'pip',
  'pip3',
  'uv',
  'brew',
]);

const RISK_ORDER: Record<CommandRisk, number> = {
  read: 0,
  mutating: 1,
  unknown: 2,
  destructive: 3,
};

function maxRisk(a: CommandRisk, b: CommandRisk): CommandRisk {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

function isSensitiveRedirectTarget(target: string): boolean {
  if (target === '/dev/null' || target === '/dev/stdout' || target === '/dev/stderr') {
    return false;
  }

  if (target.startsWith('&')) {
    return false;
  }

  if (target.startsWith('~/') || target.startsWith('$HOME/')) {
    return true;
  }

  if (target.startsWith('/') && !target.startsWith('/tmp/') && !target.startsWith('/var/tmp/')) {
    return true;
  }

  const parts = target.split('/');

  return parts.some((p) => p.startsWith('.') && p !== '.' && p !== '..');
}

function riskOfRedirect(redir: ShellRedirect): CommandRisk {
  if (
    redir.target === '/dev/null' ||
    redir.target === '/dev/stdout' ||
    redir.target === '/dev/stderr' ||
    redir.target.startsWith('&')
  ) {
    return 'read';
  }

  if (isSensitiveRedirectTarget(redir.target)) {
    return 'destructive';
  }

  return 'mutating';
}

function riskOfGit(words: readonly string[], sub: string | null): CommandRisk {
  for (let i = 0; i < words.length; i++) {
    const w = words[i];

    // git -c alias.*=... or core.sshCommand / fsmonitor executes arbitrary shell commands!
    if (w === '-c' && i + 1 < words.length) {
      const val = words[i + 1].toLowerCase();

      if (
        val.startsWith('alias.') ||
        val.includes('sshcommand') ||
        val.includes('fsmonitor') ||
        val.includes('credential.helper') ||
        val.includes('core.editor') ||
        val.includes('core.pager') ||
        val.includes('!')
      ) {
        return 'destructive';
      }
    }
  }

  if (!sub) {
    return 'read';
  }

  if (sub === 'push') {
    const isForce = words.some(
      (w) => w === '-f' || w === '--force' || w === '--force-with-lease' || w.startsWith('+')
    );

    return isForce ? 'destructive' : 'mutating';
  }

  if (sub === 'reset') {
    return words.includes('--hard') ? 'destructive' : 'mutating';
  }

  if (sub === 'clean') {
    return words.some((w) => /^-[a-z]*f/.test(w) || w === '--force') ? 'destructive' : 'mutating';
  }

  if (sub === 'branch') {
    if (words.includes('-D') || words.includes('-d') || words.includes('--delete')) {
      return 'destructive';
    }

    if (words.includes('-m') || words.includes('-M')) {
      return 'mutating';
    }

    return 'read';
  }

  if (sub === 'checkout' && words.includes('--')) {
    return 'destructive';
  }

  if (sub === 'config') {
    return words.some((w) => w === '--get' || w === '--list' || w === '-l') ? 'read' : 'mutating';
  }

  if (sub === 'stash') {
    if (words.includes('drop') || words.includes('clear')) {
      return 'destructive';
    }

    if (words.includes('list') || words.includes('show')) {
      return 'read';
    }

    return 'mutating';
  }

  if (GIT_READ_SUBCOMMANDS.has(sub)) {
    return 'read';
  }

  if (GIT_MUTATING_SUBCOMMANDS.has(sub)) {
    return 'mutating';
  }

  return 'unknown';
}

function riskOfFind(words: readonly string[]): CommandRisk {
  for (const w of words) {
    if (w === '-delete' || w === '-exec' || w === '-execdir' || w === '-ok' || w === '-okdir') {
      return 'destructive';
    }

    if (w === '-fprint' || w === '-fprint0' || w === '-fprintf' || w === '-fls') {
      return 'mutating';
    }
  }

  return 'read';
}

const GCLOUD_MUTATING_ACTIONS = new Set<string>([
  'enable',
  'disable',
  'create',
  'delete',
  'update',
  'deploy',
  'link',
  'unlink',
  'set',
  'add-iam-policy-binding',
  'remove-iam-policy-binding',
  'set-iam-policy',
  'patch',
]);

const LAUNCHCTL_MUTATING_SUBS = new Set<string>([
  'bootstrap',
  'bootout',
  'load',
  'unload',
  'kickstart',
  'remove',
  'enable',
  'disable',
  'kill',
  'start',
  'stop',
]);

const BQ_MUTATING_SUBS = new Set<string>(['mk', 'rm', 'update', 'load', 'cp', 'insert', 'mkdef']);

function checkImperativeInfraMutation(seg: ParsedSegmentSummary): CommandRisk | null {
  const { program, subcommand, words } = seg;

  if (program === 'gcloud') {
    if (subcommand === 'billing') {
      const isRead = words.some((w) => w === 'list' || w === 'describe');

      return isRead ? null : 'destructive';
    }

    if (subcommand === 'services') {
      if (words.includes('enable') || words.includes('disable')) {
        return 'destructive';
      }

      return null;
    }

    if (words.some((w) => GCLOUD_MUTATING_ACTIONS.has(w))) {
      return 'destructive';
    }

    return null;
  }

  if (program === 'launchctl') {
    if (subcommand && LAUNCHCTL_MUTATING_SUBS.has(subcommand)) {
      return 'destructive';
    }

    return null;
  }

  if (program === 'bq') {
    if (subcommand && BQ_MUTATING_SUBS.has(subcommand)) {
      return 'destructive';
    }

    return null;
  }

  if (program === 'terraform' || program === 'tofu') {
    if (subcommand === 'destroy') {
      return 'destructive';
    }

    if (
      subcommand === 'apply' &&
      words.some((w) => w === '-auto-approve' || w === '--auto-approve')
    ) {
      return 'destructive';
    }

    if (subcommand === 'import' || (subcommand === 'state' && words.includes('rm'))) {
      return 'destructive';
    }

    return null;
  }

  if (program === 'aws') {
    const hasMutating = words.some((w) =>
      /^(?:create|delete|put|update|modify|terminate|attach|detach|associate|disassociate)-/.test(w)
    );

    return hasMutating ? 'destructive' : null;
  }

  return null;
}

const AE_READ_VERBS = new Set<string>(['sessions', 'commands', 'explain', 'doctor', 'schema']);
const AE_CLIPBOARD_VERBS = new Set<string>(['copy-cmd', 'copy-out']);
const AE_INFRA_READ_VERBS = new Set<string>(['plan', 'drift', 'log']);
const AE_INFRA_GATED_VERBS = new Set<string>(['apply', 'revert']);

function isHelpWord(word: string | undefined): boolean {
  return word === undefined || word === 'help' || word === '--help' || word === '-h';
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * `ae infra`, the gated path of Invariant #13. Each verb is rated by the most the gate lets
 * it do, and the rows agree with OP_TABLE in actions.ts (a test compares them): a plan, a
 * drift check and the log change no infrastructure; an apply or a revert changes it only
 * when it presents a confirm token, and without one it can do no more than ask for one.
 */
function riskOfAeInfra(args: readonly string[], reasons: Set<RiskReason>): CommandRisk {
  const [verb, ...rest] = args;

  if (isHelpWord(verb) || AE_INFRA_READ_VERBS.has(verb)) {
    return 'read';
  }

  // Registers a stack and lets the provider fetch its plugins.
  if (verb === 'init') {
    return 'mutating';
  }

  if (!AE_INFRA_GATED_VERBS.has(verb)) {
    return 'unknown';
  }

  // Unconfirmed, either one plans and mints a token: it arms the next command, no more.
  if (!hasFlag(rest, '--confirm')) {
    return 'mutating';
  }

  reasons.add('gated_infra_mutation');

  return 'destructive';
}

/** The SDK's own CLI. A verb this table does not know stays unknown. */
function riskOfAe(args: readonly string[], reasons: Set<RiskReason>): CommandRisk {
  const [verb, ...rest] = args;

  if (isHelpWord(verb) || AE_READ_VERBS.has(verb)) {
    return 'read';
  }

  if (AE_CLIPBOARD_VERBS.has(verb)) {
    return rest.includes('--stdout') ? 'read' : 'mutating';
  }

  if (verb === 'infra') {
    return riskOfAeInfra(rest, reasons);
  }

  // A server runs what its parent sends. Without --allow that is reads only; with it, what
  // happens depends on lines this text does not show.
  if (verb === 'serve') {
    return hasFlag(rest, '--allow') ? 'unknown' : 'read';
  }

  return 'unknown';
}

/** The words after the program, with any wrappers and assignments before it dropped. */
function argsOf(seg: ParsedSegmentSummary): readonly string[] {
  const at = seg.words.findIndex((word) => baseName(word) === seg.program);

  return at < 0 ? [] : seg.words.slice(at + 1);
}

function riskOfSegment(
  seg: ParsedSegmentSummary,
  depth: number,
  reasons: Set<RiskReason>
): CommandRisk {
  let risk: CommandRisk = 'read';

  for (const redir of seg.redirects) {
    const r = riskOfRedirect(redir);

    if (r === 'destructive') {
      reasons.add('sensitive_redirect');
    }

    risk = maxRisk(risk, r);
  }

  if (seg.wrappers.includes('sudo')) {
    reasons.add('sudo_wrapper');
    risk = maxRisk(risk, 'destructive');
  }

  if (seg.wrappers.includes('xargs')) {
    risk = maxRisk(risk, 'unknown');
  }

  const infraRisk = checkImperativeInfraMutation(seg);

  if (infraRisk !== null) {
    reasons.add('imperative_infra_mutation');
    risk = maxRisk(risk, infraRisk);
  }

  if (seg.shellPayload !== undefined) {
    if (depth >= 2) {
      reasons.add('unparsed_construct');

      return maxRisk(risk, 'unknown');
    }

    const inner = assessCommandRisk(seg.shellPayload, depth + 1);

    for (const r of inner.reasons) {
      reasons.add(r);
    }

    return maxRisk(risk, inner.risk);
  }

  if (SHELLS.has(seg.program)) {
    reasons.add('unparsed_construct');

    return maxRisk(risk, 'unknown');
  }

  if (DESTRUCTIVE_COMMANDS.has(seg.program)) {
    if (
      seg.program === 'launchctl' &&
      seg.subcommand &&
      !LAUNCHCTL_MUTATING_SUBS.has(seg.subcommand)
    ) {
      return maxRisk(risk, 'read');
    }

    reasons.add('destructive_command');

    return 'destructive';
  }

  if (seg.program === 'git') {
    const gr = riskOfGit(seg.words, seg.subcommand);

    if (gr === 'destructive') {
      const hasConfigFlag = seg.words.includes('-c');

      reasons.add(hasConfigFlag ? 'git_config_exec' : 'destructive_command');
    }

    return maxRisk(risk, gr);
  }

  if (seg.program === 'find') {
    const fr = riskOfFind(seg.words);

    if (fr === 'destructive') {
      reasons.add('destructive_command');
    }

    return maxRisk(risk, fr);
  }

  if (seg.program === 'curl' || seg.program === 'wget') {
    const writes = seg.words.some(
      (w) =>
        w === '-X' ||
        w === '--request' ||
        w === '-d' ||
        w === '--data' ||
        w === '-F' ||
        w === '-o' ||
        w === '-O'
    );

    return maxRisk(risk, writes ? 'mutating' : 'read');
  }

  if (
    seg.program === 'docker' ||
    seg.program === 'kubectl' ||
    seg.program === 'terraform' ||
    seg.program === 'tofu'
  ) {
    if (
      seg.subcommand === 'rm' ||
      seg.subcommand === 'rmi' ||
      seg.subcommand === 'delete' ||
      seg.subcommand === 'destroy' ||
      seg.subcommand === 'prune'
    ) {
      reasons.add('destructive_command');

      return 'destructive';
    }

    if (
      seg.subcommand === 'ps' ||
      seg.subcommand === 'images' ||
      seg.subcommand === 'logs' ||
      seg.subcommand === 'get' ||
      seg.subcommand === 'describe' ||
      seg.subcommand === 'plan' ||
      seg.subcommand === 'show' ||
      seg.subcommand === 'validate' ||
      seg.subcommand === 'output'
    ) {
      return maxRisk(risk, 'read');
    }

    return maxRisk(risk, 'mutating');
  }

  if (seg.program === 'gcloud' || seg.program === 'bq' || seg.program === 'aws') {
    const isReadVerb = seg.words.some(
      (w) => w === 'list' || w === 'describe' || w === 'ls' || w === 'show' || w === 'get-value'
    );

    return maxRisk(risk, isReadVerb ? 'read' : 'unknown');
  }

  if (seg.program === 'ae') {
    return maxRisk(risk, riskOfAe(argsOf(seg), reasons));
  }

  if (READ_ONLY_COMMANDS.has(seg.program)) {
    return risk;
  }

  if (MUTATING_COMMANDS.has(seg.program)) {
    return maxRisk(risk, 'mutating');
  }

  return maxRisk(risk, 'unknown');
}

export function assessCommandRisk(command: string, depth = 0): CommandRiskAssessment {
  const parsed = parseShellCommand(command, depth);
  const reasons = new Set<RiskReason>();

  if (parsed.hasPipeToShell) {
    reasons.add('pipe_to_shell');
  }

  if (parsed.hasSubstitution) {
    reasons.add('shell_substitution');
  }

  if (parsed.truncatedInput) {
    reasons.add('truncated_input');
  }

  if (parsed.hasHeredoc) {
    reasons.add('heredoc');
  }

  if (parsed.unparsedConstruct) {
    reasons.add('unparsed_construct');
  }

  let risk: CommandRisk = 'read';

  if (parsed.hasPipeToShell || parsed.hasSubstitution) {
    risk = 'destructive';
  } else if (parsed.truncatedInput || parsed.hasHeredoc || parsed.unparsedConstruct) {
    risk = maxRisk(risk, 'unknown');
  }

  for (const seg of parsed.segments) {
    risk = maxRisk(risk, riskOfSegment(seg, depth, reasons));
  }

  return {
    risk,
    reasons: [...reasons],
  };
}

export function riskOf(command: string, depth = 0): CommandRisk {
  return assessCommandRisk(command, depth).risk;
}
