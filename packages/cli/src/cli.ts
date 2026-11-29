#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  type AssistantMessageFact,
  type CommandFact,
  type CommandView,
  SCHEMA_VERSION,
  type SurfaceCap,
  checkConservation,
  describeCommand,
  projectOutput,
  resolveCommandActions,
  safetyOf,
  sanitizeDisplayText,
} from '@agentic-sdk/core';
import {
  ClaudeTranscriptAdapter,
  type ClipboardRunner,
  type LoadedClaudeSession,
  copyToClipboard,
} from '@agentic-sdk/node';
import { INFRA_USAGE, runInfraCli } from './infra.js';

export { runInfraCli } from './infra.js';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  clipboard?: ClipboardRunner;
  roots?: readonly string[];
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

function parseFlags(args: readonly string[]): {
  positional: string[];
  flags: Map<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--') {
      for (let j = i + 1; j < args.length; j++) {
        positional.push(args[j]);
      }

      break;
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');

      if (eqIdx > 2) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];

        if (
          (key === 'limit' ||
            key === 'project' ||
            key === 'stream' ||
            key === 'recent' ||
            key === 'root') &&
          next !== undefined &&
          !next.startsWith('--')
        ) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function intFlag(flags: Map<string, string | boolean>, name: string): number | undefined {
  const val = flags.get(name);

  if (typeof val !== 'string') {
    return undefined;
  }

  const parsed = Number.parseInt(val, 10);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function strFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);

  return typeof val === 'string' ? val : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function formatDateShort(ms: number | null): string {
  if (!ms || ms <= 0) {
    return 'unknown';
  }

  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function commentaryTextFor(loaded: LoadedClaudeSession, cmd: CommandFact): string | undefined {
  if (!cmd.commentaryItemId) {
    return undefined;
  }

  const findIn = (items: readonly { ref: { itemId: string }; kind: string }[]) =>
    items.find(
      (it): it is AssistantMessageFact =>
        it.kind === 'assistant_message' && it.ref.itemId === cmd.commentaryItemId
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

function resolveCommandByIndexOrId(
  commands: readonly CommandFact[],
  indexOrId: string
): { index: number; command: CommandFact } | null {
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

function printUsage(io: CliIo): void {
  const lines = [
    'Usage: ae <command> [options]',
    '',
    'Commands:',
    '  ae sessions [--limit N] [--project <substr>] [--json]',
    '  ae commands <session-id-or-path> [--limit N] [--subagents] [--failed] [--all-branches] [--json]',
    '  ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]',
    '  ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]',
    '  ae explain <session-id-or-path> <index-or-id> [--json]',
    '  ae doctor [<path> | --recent N] [--json]',
    '',
    'Infrastructure (plan, apply, revert, drift; never imperative):',
    ...INFRA_USAGE,
  ];

  io.stdout(`${lines.join('\n')}\n`);
}

function buildActiveCommands(
  loaded: LoadedClaudeSession,
  opts: { allBranches: boolean; failedOnly: boolean }
): Array<{ index: number; fact: CommandFact; view: CommandView }> {
  const filtered: Array<{ index: number; fact: CommandFact; view: CommandView }> = [];
  let activeIdx = 0;

  for (const fact of loaded.commands) {
    if (!opts.allBranches && fact.liveness !== 'active') {
      continue;
    }

    activeIdx += 1;
    const view = describeCommand(fact, commentaryTextFor(loaded, fact));

    if (
      opts.failedOnly &&
      view.stateLabel !== 'failed' &&
      view.stateLabel !== 'denied' &&
      view.stateLabel !== 'interrupted'
    ) {
      continue;
    }

    filtered.push({ index: activeIdx, fact, view });
  }

  return filtered;
}

export function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): number {
  const [subcommand, ...rest] = argv;

  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    printUsage(io);

    return 0;
  }

  const { positional, flags } = parseFlags(rest);
  const rootFlag = strFlag(flags, 'root');
  const roots = rootFlag ? [rootFlag] : io.roots;
  const adapter = new ClaudeTranscriptAdapter(roots ? { roots } : undefined);
  const asJson = boolFlag(flags, 'json');

  try {
    if (subcommand === 'sessions') {
      const limit = intFlag(flags, 'limit') ?? 20;
      const project = strFlag(flags, 'project');
      const sessions = adapter.listSessions({ limit, project, roots });

      if (asJson) {
        io.stdout(`${JSON.stringify({ schema: SCHEMA_VERSION, sessions }, null, 2)}\n`);

        return 0;
      }

      if (sessions.length === 0) {
        io.stdout('No sessions found.\n');

        return 0;
      }

      for (const s of sessions) {
        const shortId = sanitizeDisplayText(s.sessionId).slice(0, 12);
        const when = formatDateShort(s.lastActivityAtMs);
        const title = sanitizeDisplayText(s.title.text).replace(/\s+/g, ' ').slice(0, 64);
        const branch = s.gitBranch ? ` [${sanitizeDisplayText(s.gitBranch)}]` : '';
        const cwd = s.cwd ? ` (${sanitizeDisplayText(s.cwd)})` : '';

        io.stdout(`${shortId}  ${when}  ${title}${branch}${cwd}\n`);
      }

      return 0;
    }

    if (subcommand === 'commands') {
      const target = positional[0];

      if (!target) {
        io.stderr('Missing <session-id-or-path>.\n');

        return 2;
      }

      const includeSubagents = boolFlag(flags, 'subagents');
      const failedOnly = boolFlag(flags, 'failed');
      const allBranches = boolFlag(flags, 'all-branches');
      const limit = intFlag(flags, 'limit');
      const loaded = adapter.loadSession(target, { includeSubagents, roots });
      const entries = buildActiveCommands(loaded, { allBranches, failedOnly });
      const shown = limit ? entries.slice(-limit) : entries;

      if (asJson) {
        io.stdout(
          `${JSON.stringify(
            {
              schema: SCHEMA_VERSION,
              session: loaded.session,
              commands: shown.map((e) => ({ index: e.index, ...e.view })),
              diagnostics: loaded.diagnostics,
            },
            null,
            2
          )}\n`
        );

        return 0;
      }

      if (shown.length === 0) {
        io.stdout('No matching commands.\n');

        return 0;
      }

      for (const entry of shown) {
        const { index, view } = entry;
        const status =
          view.exitCode !== null ? `${view.stateLabel}:${view.exitCode}` : view.stateLabel;
        const branchTag = view.liveness === 'abandoned' ? ' [abandoned]' : '';
        const summary =
          view.whatItIs.source !== 'none' ? ` — ${sanitizeDisplayText(view.whatItIs.text)}` : '';
        const cwdNote =
          view.effectiveCwd && view.effectiveCwd !== view.cwd
            ? ` [cwd:${sanitizeDisplayText(view.effectiveCwd)}]`
            : '';

        io.stdout(
          `#${index}  [${status}] [${view.risk}]${branchTag}  ${sanitizeDisplayText(view.label)}${cwdNote}${summary}\n`
        );
      }

      return 0;
    }

    if (subcommand === 'copy-cmd') {
      const [target, indexOrId] = positional;

      if (!target || !indexOrId) {
        io.stderr('Usage: ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]\n');

        return 2;
      }

      const raw = boolFlag(flags, 'raw');
      const toStdout = boolFlag(flags, 'stdout');
      const loaded = adapter.loadSession(target, { includeSubagents: true, roots });
      const activeOnly = loaded.commands.filter((c) => c.liveness === 'active');
      const resolved =
        resolveCommandByIndexOrId(activeOnly, indexOrId) ??
        resolveCommandByIndexOrId(loaded.commands, indexOrId);

      if (!resolved) {
        io.stderr(`Command not found: ${indexOrId}\n`);

        return 1;
      }

      // Always copy RAW command string (never `label`), sanitized unless `--raw`.
      const text = raw ? resolved.command.command : sanitizeDisplayText(resolved.command.command);

      if (toStdout) {
        io.stdout(text.endsWith('\n') ? text : `${text}\n`);

        return 0;
      }

      const clip = copyToClipboard(text, io.clipboard);

      if (!clip.ok) {
        io.stderr(`Clipboard copy failed: ${clip.error ?? 'unknown error'}\n`);

        return 1;
      }

      io.stdout(
        `Copied command #${resolved.index} (${resolved.command.ref.itemId}, ${text.length} units${raw ? ', raw' : ''}).\n`
      );

      return 0;
    }

    if (subcommand === 'copy-out') {
      const [target, indexOrId] = positional;

      if (!target || !indexOrId) {
        io.stderr(
          'Usage: ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]\n'
        );

        return 2;
      }

      const streamRaw = strFlag(flags, 'stream') ?? 'merged';

      if (streamRaw !== 'merged' && streamRaw !== 'stdout' && streamRaw !== 'stderr') {
        io.stderr(`Invalid --stream value: ${streamRaw} (expected merged|stdout|stderr)\n`);

        return 2;
      }

      const raw = boolFlag(flags, 'raw');
      const toStdout = boolFlag(flags, 'stdout');
      const loaded = adapter.loadSession(target, { includeSubagents: true, roots });
      const activeOnly = loaded.commands.filter((c) => c.liveness === 'active');
      const resolved =
        resolveCommandByIndexOrId(activeOnly, indexOrId) ??
        resolveCommandByIndexOrId(loaded.commands, indexOrId);

      if (!resolved) {
        io.stderr(`Command not found: ${indexOrId}\n`);

        return 1;
      }

      const out = adapter.readCommandOutput(loaded, resolved.command.ref.itemId, {
        stream: streamRaw,
        raw,
      });

      if (!out.ok) {
        io.stderr(`Unable to read command output: ${out.reason ?? 'unknown error'}\n`);

        return 1;
      }

      if (!out.sourceComplete) {
        io.stderr('Warning: transcript output is partial (sourceComplete=false).\n');
      }

      if (toStdout) {
        io.stdout(out.text);

        if (out.text.length > 0 && !out.text.endsWith('\n')) {
          io.stdout('\n');
        }

        return 0;
      }

      const clip = copyToClipboard(out.text, io.clipboard);

      if (!clip.ok) {
        io.stderr(`Clipboard copy failed: ${clip.error ?? 'unknown error'}\n`);

        return 1;
      }

      const completeness = out.sourceComplete ? 'complete' : 'partial';

      io.stdout(
        `Copied ${out.stream} output for #${resolved.index} (${out.units} units, ${completeness}${raw ? ', raw' : ''}).\n`
      );

      return 0;
    }

    if (subcommand === 'explain') {
      const [target, indexOrId] = positional;

      if (!target || !indexOrId) {
        io.stderr('Usage: ae explain <session-id-or-path> <index-or-id> [--json]\n');

        return 2;
      }

      const loaded = adapter.loadSession(target, { includeSubagents: true, roots });
      const activeOnly = loaded.commands.filter((c) => c.liveness === 'active');
      const resolved =
        resolveCommandByIndexOrId(activeOnly, indexOrId) ??
        resolveCommandByIndexOrId(loaded.commands, indexOrId);

      if (!resolved) {
        io.stderr(`Command not found: ${indexOrId}\n`);

        return 1;
      }

      const fact = resolved.command;
      const view = describeCommand(fact, commentaryTextFor(loaded, fact));
      const readOut = adapter.readCommandOutput(loaded, fact.ref.itemId, { stream: 'merged' });
      const outputView = projectOutput(fact.output, readOut.ok ? { merged: readOut.text } : {}, {
        preset: 'detail',
      });
      const surfaceCaps = new Set<SurfaceCap>(['clipboard', 'blob_fetch']);
      const actions = resolveCommandActions(loaded.session, view, outputView, {
        surface: surfaceCaps,
      });

      if (asJson) {
        io.stdout(
          `${JSON.stringify(
            {
              schema: SCHEMA_VERSION,
              index: resolved.index,
              command: view,
              output: outputView,
              actions: actions.map((a) => ({ ...a, safety: safetyOf(a.effect) })),
            },
            null,
            2
          )}\n`
        );

        return 0;
      }

      const lines = [
        `Command #${resolved.index} (${view.id})`,
        `  Raw:             ${sanitizeDisplayText(view.command)}`,
        `  Label:           ${sanitizeDisplayText(view.label)}`,
        `  Program:         ${view.subcommand ? `${view.program} ${view.subcommand}` : view.program}`,
        `  What it is:      ${view.whatItIs.text || '(none)'} [${view.whatItIs.source}]`,
        `  CWD:             ${view.cwd ? sanitizeDisplayText(view.cwd) : '(unknown)'}`,
        `  Effective CWD:   ${view.effectiveCwd ? sanitizeDisplayText(view.effectiveCwd) : '(unknown)'}`,
        `  Risk:            ${view.risk}${view.riskReasons.length > 0 ? ` (${view.riskReasons.join(', ')})` : ''}`,
        `  Chained:         ${view.chainedSegments}${view.hasSubstitution ? ' (contains substitution)' : ''}`,
        `  State:           ${view.stateLabel}${view.exitCode !== null ? ` (exit ${view.exitCode})` : ''}`,
        `  Output:          streams=${fact.output.streams}, sourceComplete=${String(fact.output.sourceComplete)}, shown=${outputView.shownUnits}/${outputView.totalUnits ?? '?'}`,
        '  Actions:',
        ...actions.map((a) => {
          const status = a.availability.ok ? 'ok' : `unavailable:${a.availability.reason}`;
          const safety = safetyOf(a.effect);

          return `    - ${a.id} (${status}, readOnly=${String(safety.readOnly)}): ${a.label}`;
        }),
      ];

      io.stdout(`${lines.join('\n')}\n`);

      return 0;
    }

    if (subcommand === 'doctor') {
      const recent = intFlag(flags, 'recent') ?? 25;
      const report =
        positional.length > 0
          ? adapter.doctor({ paths: positional, roots })
          : adapter.doctor({ recent, roots });
      const agg = report.aggregate;
      const conservationOk = report.conservationFailures === 0 && checkConservation(agg);

      if (asJson) {
        io.stdout(
          `${JSON.stringify(
            {
              schema: SCHEMA_VERSION,
              conservationOk,
              ...report,
            },
            null,
            2
          )}\n`
        );

        return conservationOk ? 0 : 1;
      }

      const lines = [
        `Doctor scanned ${report.filesScanned} file(s): conservation=${conservationOk ? 'OK' : `FAILED (${report.conservationFailures})`}`,
        `  Lines:        ${agg.lines}`,
        `  Consumed:     ${agg.consumed}`,
        `  IgnoredKnown: ${agg.ignoredKnown}`,
        `  Unknown:      ${agg.unknown}`,
        `  Malformed:    ${agg.malformed}`,
        `  PendingPart:  ${agg.pendingPartial}`,
        `  AdoptedPrnts: ${agg.adoptedParents}`,
        `  OversizedEnv: ${agg.oversizedEnvelopeOnly}`,
        `  Rewinds:      ${agg.rewinds}`,
      ];

      const unknownTypes = Object.entries(agg.unknownByType);

      if (unknownTypes.length > 0) {
        lines.push(`  UnknownTypes: ${unknownTypes.map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }

      io.stdout(`${lines.join('\n')}\n`);

      return conservationOk ? 0 : 1;
    }

    io.stderr(`Unknown command: ${subcommand}\n`);
    printUsage(io);

    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    io.stderr(`Error: ${sanitizeDisplayText(message)}\n`);

    return 1;
  }
}

/** Entry point for every `ae` verb. The infra verbs are async; the read verbs are not. */
export async function main(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  if (argv[0] === 'infra') {
    return runInfraCli(argv.slice(1), io);
  }

  return runCli(argv, io);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2));

  process.exit(code);
}
