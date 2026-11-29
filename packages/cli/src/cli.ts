#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, encodeWireJson, sanitizeDisplayText } from '@nathanmauro/agentic-sdk-core';
import { type ClipboardRunner, copyToClipboard } from '@nathanmauro/agentic-sdk-node';
import { INFRA_USAGE, runInfraCli } from './infra.js';
import { SCHEMA_USAGE, runSchemaCli } from './schema.js';
import {
  type QueryContext,
  loadCommand,
  queryCommands,
  queryDoctor,
  queryExplain,
  queryOutput,
  querySessions,
  readSources,
} from './queries.js';
import { SERVE_USAGE, runServeCli } from './serve.js';
import { onStopSignals } from './signals.js';

export { runInfraCli } from './infra.js';
export * from './queries.js';
export * from './serve.js';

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
            key === 'root' ||
            key === 'harness') &&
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

function emitJson(io: CliIo, body: object): void {
  io.stdout(`${encodeWireJson({ schema: SCHEMA_VERSION, ...body }, 2)}\n`);
}

function printUsage(io: CliIo): void {
  const lines = [
    'Usage: ae <command> [options]',
    '',
    'Commands (each reads Codex and Claude; --harness claude|codex reads one):',
    '  ae sessions [--limit N] [--project <substr>] [--harness claude|codex] [--json]',
    '  ae commands <session-id-or-path> [--limit N] [--subagents] [--failed] [--all-branches] [--json]',
    '  ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]',
    '  ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]',
    '  ae explain <session-id-or-path> <index-or-id> [--json]',
    '  ae doctor [<path> | --recent N] [--json]',
    '',
    'Server (one child held open by a parent; NDJSON on stdin/stdout):',
    ...SERVE_USAGE,
    '',
    'Infrastructure (plan, apply, revert, drift; never imperative):',
    ...INFRA_USAGE,
    '',
    'Contract (what --json and serve speak, for a caller in any language):',
    ...SCHEMA_USAGE,
  ];

  io.stdout(`${lines.join('\n')}\n`);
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
  const harness = strFlag(flags, 'harness');

  if (harness !== undefined && harness !== 'claude' && harness !== 'codex') {
    io.stderr(`Invalid --harness value: ${harness} (expected claude|codex)\n`);

    return 2;
  }

  const ctx: QueryContext = { sources: readSources({ roots, harness }), roots };
  const asJson = boolFlag(flags, 'json');

  try {
    if (subcommand === 'sessions') {
      const body = querySessions(ctx, {
        limit: intFlag(flags, 'limit'),
        project: strFlag(flags, 'project'),
      });

      if (asJson) {
        emitJson(io, body);

        return 0;
      }

      if (body.sessions.length === 0) {
        io.stdout('No sessions found.\n');

        return 0;
      }

      for (const s of body.sessions) {
        const shortId = sanitizeDisplayText(s.nativeId).slice(0, 12);
        const when = formatDateShort(s.lastActivityAtMs);
        const harnessTag = s.harness.padEnd(6);
        const title = sanitizeDisplayText(s.title.text).replace(/\s+/g, ' ').slice(0, 64);
        const branch = s.gitBranch ? ` [${sanitizeDisplayText(s.gitBranch)}]` : '';
        const cwd = s.cwd ? ` (${sanitizeDisplayText(s.cwd)})` : '';

        io.stdout(`${shortId}  ${when}  ${harnessTag}  ${title}${branch}${cwd}\n`);
      }

      return 0;
    }

    if (subcommand === 'commands') {
      const session = positional[0];

      if (!session) {
        io.stderr('Missing <session-id-or-path>.\n');

        return 2;
      }

      const body = queryCommands(ctx, {
        session,
        limit: intFlag(flags, 'limit'),
        subagents: boolFlag(flags, 'subagents'),
        failed: boolFlag(flags, 'failed'),
        allBranches: boolFlag(flags, 'all-branches'),
      });

      if (asJson) {
        emitJson(io, body);

        return 0;
      }

      if (body.commands.length === 0) {
        io.stdout('No matching commands.\n');

        return 0;
      }

      for (const { index, command: view } of body.commands) {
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
      const [session, command] = positional;

      if (!session || !command) {
        io.stderr('Usage: ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]\n');

        return 2;
      }

      const raw = boolFlag(flags, 'raw');
      const { resolved } = loadCommand(ctx, { session, command });

      // Always copy RAW command string (never `label`), sanitized unless `--raw`.
      const text = raw ? resolved.command.command : sanitizeDisplayText(resolved.command.command);

      if (boolFlag(flags, 'stdout')) {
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
      const [session, command] = positional;

      if (!session || !command) {
        io.stderr(
          'Usage: ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]\n'
        );

        return 2;
      }

      const stream = strFlag(flags, 'stream') ?? 'merged';

      if (stream !== 'merged' && stream !== 'stdout' && stream !== 'stderr') {
        io.stderr(`Invalid --stream value: ${stream} (expected merged|stdout|stderr)\n`);

        return 2;
      }

      const raw = boolFlag(flags, 'raw');
      const out = queryOutput(ctx, { session, command, stream, raw });

      if (!out.sourceComplete) {
        io.stderr('Warning: transcript output is partial (sourceComplete=false).\n');
      }

      if (boolFlag(flags, 'stdout')) {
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
        `Copied ${out.stream} output for #${out.index} (${out.units} units, ${completeness}${raw ? ', raw' : ''}).\n`
      );

      return 0;
    }

    if (subcommand === 'explain') {
      const [session, command] = positional;

      if (!session || !command) {
        io.stderr('Usage: ae explain <session-id-or-path> <index-or-id> [--json]\n');

        return 2;
      }

      const body = queryExplain(ctx, { session, command });

      if (asJson) {
        emitJson(io, body);

        return 0;
      }

      const view = body.command;
      const output = body.output;

      const lines = [
        `Command #${body.index} (${view.id})`,
        `  Raw:             ${sanitizeDisplayText(view.command)}`,
        `  Label:           ${sanitizeDisplayText(view.label)}`,
        `  Program:         ${view.subcommand ? `${view.program} ${view.subcommand}` : view.program}`,
        `  What it is:      ${view.whatItIs.text || '(none)'} [${view.whatItIs.source}]`,
        `  CWD:             ${view.cwd ? sanitizeDisplayText(view.cwd) : '(unknown)'}`,
        `  Effective CWD:   ${view.effectiveCwd ? sanitizeDisplayText(view.effectiveCwd) : '(unknown)'}`,
        `  Risk:            ${view.risk}${view.riskReasons.length > 0 ? ` (${view.riskReasons.join(', ')})` : ''}`,
        `  Chained:         ${view.chainedSegments}${view.hasSubstitution ? ' (contains substitution)' : ''}`,
        `  State:           ${view.stateLabel}${view.exitCode !== null ? ` (exit ${view.exitCode})` : ''}`,
        `  Output:          streams=${view.output.streams}, sourceComplete=${String(view.output.sourceComplete)}, shown=${output.shownUnits}/${output.totalUnits ?? '?'}`,
        '  Actions:',
        ...body.actions.map((a) => {
          const status = a.availability.ok ? 'ok' : `unavailable:${a.availability.reason}`;

          return `    - ${a.id} (${status}, readOnly=${String(a.safety.readOnly)}): ${a.label}`;
        }),
      ];

      io.stdout(`${lines.join('\n')}\n`);

      return 0;
    }

    if (subcommand === 'doctor') {
      const body = queryDoctor(ctx, { paths: positional, recent: intFlag(flags, 'recent') });
      const agg = body.aggregate;

      if (asJson) {
        emitJson(io, body);

        return body.conservationOk ? 0 : 1;
      }

      const lines = [
        `Doctor scanned ${body.filesScanned} file(s): conservation=${body.conservationOk ? 'OK' : `FAILED (${body.conservationFailures})`}`,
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

      return body.conservationOk ? 0 : 1;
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

/** Entry point for every `ae` verb. The infra and serve verbs are async; the read verbs are not. */
export async function main(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  if (argv[0] === 'infra') {
    const cancel = new AbortController();
    const interrupt = new AbortController();

    // Ctrl-C before an apply has claimed anything stops it cold. After the claim the apply
    // owes the ledger an outcome, so the first Ctrl-C waits and a second asks the provider
    // to stop where it safely can.
    const release = onStopSignals({
      first: (name) => {
        io.stderr(`ae infra: ${name}; stopping. A claimed apply runs to its outcome first.\n`);
        cancel.abort();
      },
      again: (name) => {
        io.stderr(`ae infra: ${name} again; asking the provider to stop at a safe point\n`);
        interrupt.abort();
      },
    });

    try {
      return await runInfraCli(argv.slice(1), io, {
        cancel: cancel.signal,
        interrupt: interrupt.signal,
      });
    } finally {
      release();
    }
  }

  if (argv[0] === 'serve') {
    return runServeCli(argv.slice(1), io);
  }

  if (argv[0] === 'schema') {
    return runSchemaCli(argv.slice(1), io);
  }

  return runCli(argv, io);
}

/**
 * Whether this module is the program node was started with. An installed `ae` is a symlink
 * (`node_modules/.bin/ae`, a global bin), so the path node was given is not this file's.
 */
function isEntryPoint(argvPath: string | undefined): boolean {
  if (!argvPath) {
    return false;
  }

  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1])) {
  // A reader that stops early (`ae schema | head`) is not an error worth a stack trace, and
  // must not kill a verb that is still recording an outcome. The same goes for stderr: a
  // closed terminal must not end an apply between its claim and its outcome.
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);

  const code = await main(process.argv.slice(2));

  // exit() does not wait for a pipe to drain: without this, output past the pipe's buffer
  // (64 KiB) is cut off. The empty write calls back once everything before it is out.
  process.stdout.write('', () => process.exit(code));
}
