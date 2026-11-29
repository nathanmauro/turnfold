import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import {
  MUTATING_OPS,
  type MutatingOpKind,
  READ_ONLY_OPS,
  SCHEMA_VERSION,
  WIRE_METHODS,
  type WireErrorCode,
  type WireHello,
  type WireId,
  type WireLimits,
  isValidStackId,
} from '@agentic-sdk/core';
import {
  type Authority,
  ClaudeTranscriptAdapter,
  TailCursorCache,
  createAuthority,
  processStartTime,
} from '@agentic-sdk/node';
import type { CliIo } from './cli.js';
import {
  type QueryContext,
  QueryError,
  queryCommands,
  queryDoctor,
  queryExplain,
  queryOutput,
  querySessions,
} from './queries.js';
import { onStopSignals } from './signals.js';

/**
 * `ae serve --stdio`: the read verbs and `execute()` for a parent that holds one child open
 * instead of spawning `ae` per call. One JSON object per line each way (see `wire.ts` in
 * core). No port, no auth surface, no daemon: whoever owns the pipes owns the server.
 *
 * What it promises about stopping is the reason it exists as its own module. It "dies with
 * its parent" in this sense: it accepts nothing more, and exits once every apply it claimed
 * has an outcome in the ledger. It never abandons a claimed apply to exit sooner.
 */

/** Why the server stopped taking requests. Only `eof` lets work that had not started run. */
export type DrainReason = 'eof' | 'signal' | 'output_closed' | 'parent_gone' | 'fault' | 'internal';

export const SERVE_EXIT = {
  ok: 0,
  usage: 2,
  /** The input was not the protocol: a line the server could not attribute to a request. */
  fault: 65,
  internal: 70,
  /** The parent went away: stdout failed or the parent process changed. */
  parentGone: 74,
} as const;

export const DEFAULT_WIRE_LIMITS: WireLimits = {
  maxLineBytes: 1024 * 1024,
  maxInFlight: 64,
  maxResponseBytes: 8 * 1024 * 1024,
};

export interface ServeOptions {
  readonly input: Readable;
  readonly output: Writable;
  /** Tests inject an authority with a fake provider and a scratch state dir. */
  readonly authority?: Authority;
  readonly roots?: readonly string[];
  /** Mutating ops this server carries. Decided by whoever spawns it; no message changes it. */
  readonly allow?: readonly MutatingOpKind[];
  /** Keep fold cursors between reads of the same session. Default true. */
  readonly readCache?: boolean;
  readonly limits?: Partial<WireLimits>;
  /** Bytes of unwritten responses at which the server stops reading requests. */
  readonly outputHighWaterBytes?: number;
  /** Diagnostics for a human. Never the protocol stream. */
  readonly log?: (text: string) => void;
}

export interface ServeSummary {
  readonly reason: DrainReason;
  readonly exitCode: number;
  /** Requests that were given an id-carrying response. */
  readonly answered: number;
}

export interface ServeHandle {
  readonly done: Promise<ServeSummary>;
  /**
   * Stops intake. Any reason but `eof` also cancels work that has not claimed anything yet
   * and answers what never started with `shutting_down`.
   */
  drain(reason: DrainReason, exitCode: number): void;
  /** Asks applies in flight to stop at the provider's next safe point. */
  interrupt(): void;
}

/** A request the server understood well enough to answer with an error. */
class WireProblem extends Error {
  override readonly name = 'WireProblem';

  constructor(
    readonly code: WireErrorCode,
    message: string
  ) {
    super(message);
  }
}

type Params = Readonly<Record<string, unknown>>;

type ParamRule =
  | { readonly type: 'string'; readonly pattern?: RegExp; readonly oneOf?: readonly string[] }
  | { readonly type: 'boolean' }
  | { readonly type: 'int'; readonly min: number; readonly max: number }
  | { readonly type: 'object' };

type ParamSpec = Readonly<Record<string, ParamRule & { readonly required?: boolean }>>;

interface Method {
  readonly params: ParamSpec;
  run(params: Params): unknown | Promise<unknown>;
}

type QueueItem =
  { readonly line: Buffer } | { readonly fault: WireErrorCode; readonly message: string };

const MAX_STRING_PARAM = 1024;
const DEFAULT_OUTPUT_HIGH_WATER_BYTES = 8 * 1024 * 1024;

// An id, or a prefix of one. No separators, so it can never be read as a path.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const KNOWN_READ_ONLY: ReadonlySet<string> = new Set(READ_ONLY_OPS);
const KNOWN_MUTATING: ReadonlySet<string> = new Set(MUTATING_OPS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWireId(value: unknown): value is WireId {
  if (typeof value === 'string') {
    return value.length >= 1 && value.length <= 128;
  }

  return typeof value === 'number' && Number.isSafeInteger(value);
}

/** Checks `raw` against `spec`: required keys present, no unknown keys, each of its type. */
function checkParams(raw: unknown, spec: ParamSpec): Params {
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new WireProblem('bad_params', 'params must be an object');
  }

  const params = raw ?? {};

  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(spec, key)) {
      throw new WireProblem('bad_params', `unknown param: ${key}`);
    }
  }

  for (const [key, rule] of Object.entries(spec)) {
    const value = params[key];

    if (value === undefined) {
      if (rule.required) {
        throw new WireProblem('bad_params', `missing param: ${key}`);
      }

      continue;
    }

    const problem = ruleProblem(rule, value);

    if (problem) {
      throw new WireProblem('bad_params', `${key} ${problem}`);
    }
  }

  return params;
}

function ruleProblem(rule: ParamRule, value: unknown): string | null {
  switch (rule.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be a boolean';

    case 'object':
      return isPlainObject(value) ? null : 'must be an object';

    case 'int': {
      const ok =
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= rule.min &&
        value <= rule.max;

      return ok ? null : `must be an integer from ${rule.min} to ${rule.max}`;
    }

    case 'string': {
      if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING_PARAM) {
        return `must be a string of 1 to ${MAX_STRING_PARAM} characters`;
      }

      if (rule.oneOf && !rule.oneOf.includes(value)) {
        return `must be one of ${rule.oneOf.join(', ')}`;
      }

      return rule.pattern && !rule.pattern.test(value) ? 'is not a valid id' : null;
    }
  }
}

/** Splits a byte stream on 0x0A. Bytes are decoded per line, never across a chunk edge. */
class LineFramer {
  private parts: Buffer[] = [];
  private pending = 0;

  constructor(private readonly maxLineBytes: number) {}

  /** The complete lines in `chunk`, and whether a line then outgrew the limit. */
  push(chunk: Buffer): { lines: Buffer[]; overflow: boolean } {
    const lines: Buffer[] = [];
    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;

      this.pending += end - start;

      if (this.pending > this.maxLineBytes) {
        return { lines, overflow: true };
      }

      this.parts.push(chunk.subarray(start, end));

      if (newline < 0) {
        break;
      }

      lines.push(Buffer.concat(this.parts));
      this.parts = [];
      this.pending = 0;
      start = newline + 1;
    }

    return { lines, overflow: false };
  }

  hasPartialLine(): boolean {
    return this.pending > 0;
  }
}

/**
 * The only thing that writes to the protocol stream: one `write()` per line, so two
 * responses can never interleave. A failed stream is remembered, not thrown: an unhandled
 * EPIPE would crash the process between an apply's claim and its outcome.
 */
class LineWriter {
  queuedBytes = 0;
  failed = false;

  private waiters: Array<() => void> = [];

  constructor(
    private readonly out: Writable,
    private readonly onFail: () => void
  ) {
    out.on('error', () => this.fail());
    out.on('close', () => this.fail());
  }

  write(line: string): void {
    if (this.failed) {
      return;
    }

    const bytes = Buffer.byteLength(line);

    this.queuedBytes += bytes;

    this.out.write(line, (err) => {
      this.queuedBytes -= bytes;

      if (err) {
        this.fail();
      }

      this.wake();
    });
  }

  /** Resolves once at most `bytes` are still waiting to be written, or the stream failed. */
  below(bytes: number): Promise<void> {
    if (this.failed || this.queuedBytes <= bytes) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.waiters.push(() => {
        void this.below(bytes).then(resolve);
      });
    });
  }

  private fail(): void {
    if (this.failed) {
      return;
    }

    this.failed = true;
    this.wake();
    this.onFail();
  }

  private wake(): void {
    const waiters = this.waiters;

    this.waiters = [];

    for (const waiter of waiters) {
      waiter();
    }
  }
}

function packageVersion(): string {
  try {
    const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');

    return String((JSON.parse(manifest) as { version?: unknown }).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

export function serve(opts: ServeOptions): ServeHandle {
  const { input, output } = opts;
  const limits: WireLimits = { ...DEFAULT_WIRE_LIMITS, ...opts.limits };
  const log = opts.log ?? (() => undefined);
  const outputHighWater = opts.outputHighWaterBytes ?? DEFAULT_OUTPUT_HIGH_WATER_BYTES;
  const allow = new Set<string>(opts.allow ?? []);
  const authority = opts.authority ?? createAuthority({ surface: 'serve-stdio' });

  const adapter = new ClaudeTranscriptAdapter({
    roots: opts.roots,
    cursors: opts.readCache === false ? undefined : new TailCursorCache(),
  });

  const queries: QueryContext = { adapter, roots: opts.roots, idsOnly: true };

  // Aborted when the server stops for any reason but end of input: nothing new may claim.
  const cancel = new AbortController();
  const interrupt = new AbortController();

  const framer = new LineFramer(limits.maxLineBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const queue: QueueItem[] = [];
  const running = new Set<string>();

  let reason: DrainReason | null = null;
  let exitCode: number = SERVE_EXIT.ok;
  let inputEnded = false;
  let pumping = false;
  let answered = 0;
  let finish: (summary: ServeSummary) => void = () => undefined;
  let finished = false;

  const done = new Promise<ServeSummary>((resolve) => {
    finish = resolve;
  });

  const writer = new LineWriter(output, () => drain('output_closed', SERVE_EXIT.parentGone));

  const fail = (id: WireId | null, code: WireErrorCode, message: string): void => {
    answered += id === null ? 0 : 1;
    writer.write(
      `${JSON.stringify({ schema: SCHEMA_VERSION, id, ok: false, error: { code, message } })}\n`
    );
  };

  const respond = (id: WireId, result: unknown): void => {
    const line = `${JSON.stringify({ schema: SCHEMA_VERSION, id, ok: true, result })}\n`;

    if (Buffer.byteLength(line) > limits.maxResponseBytes) {
      fail(
        id,
        'result_too_large',
        `the result is over ${limits.maxResponseBytes} bytes; narrow it with "limit"`
      );

      return;
    }

    answered += 1;
    writer.write(line);
  };

  const failFrom = (id: WireId, err: unknown): void => {
    if (err instanceof WireProblem) {
      fail(id, err.code, err.message);
    } else if (err instanceof QueryError) {
      fail(id, err.code, err.message);
    } else {
      const message = err instanceof Error ? err.message : String(err);

      fail(id, 'internal_error', message.slice(0, 2000));
    }
  };

  /**
   * Mutation authority is set at spawn. An op that is not provably read-only runs only when
   * the parent named it in `--allow`; an op this build does not know never reaches the
   * authority at all.
   */
  const checkPermitted = (ref: Record<string, unknown>): void => {
    const op = ref['op'];
    const kind = isPlainObject(op) ? op['op'] : undefined;

    if (typeof kind !== 'string' || !(KNOWN_READ_ONLY.has(kind) || KNOWN_MUTATING.has(kind))) {
      throw new WireProblem('bad_params', 'ref.op.op is not an op this server knows');
    }

    if (KNOWN_MUTATING.has(kind) && !allow.has(kind)) {
      throw new WireProblem(
        'not_permitted',
        `this server was started without --allow ${kind}; it cannot run that op`
      );
    }
  };

  // Fixed for the life of the process, and asking `ps` costs a spawn: ask once.
  let helloOnce: WireHello | undefined;

  const hello = (): WireHello => {
    helloOnce ??= {
      server: 'ae',
      version: packageVersion(),
      pid: process.pid,
      pidStart: processStartTime(process.pid),
      methods: WIRE_METHODS,
      allow: MUTATING_OPS.filter((kind) => allow.has(kind)),
      limits,
    };

    return helloOnce;
  };

  const session = { type: 'string', pattern: SESSION_ID, required: true } as const;
  const command = { type: 'string', required: true } as const;

  const methods = new Map<string, Method>([
    [
      'hello',
      {
        params: { schema: { type: 'string' } },
        run: (params) => {
          if (params['schema'] !== undefined && params['schema'] !== SCHEMA_VERSION) {
            throw new WireProblem('unsupported_schema', `this server speaks ${SCHEMA_VERSION}`);
          }

          return hello();
        },
      },
    ],
    [
      'sessions',
      {
        params: { limit: { type: 'int', min: 1, max: 1000 }, project: { type: 'string' } },
        run: (params) => querySessions(queries, params),
      },
    ],
    [
      'commands',
      {
        params: {
          session,
          limit: { type: 'int', min: 1, max: 100_000 },
          subagents: { type: 'boolean' },
          failed: { type: 'boolean' },
          allBranches: { type: 'boolean' },
        },
        run: (params) => queryCommands(queries, params as { session: string }),
      },
    ],
    [
      'explain',
      {
        params: { session, command },
        run: (params) => queryExplain(queries, params as { session: string; command: string }),
      },
    ],
    [
      'output',
      {
        params: {
          session,
          command,
          stream: { type: 'string', oneOf: ['merged', 'stdout', 'stderr'] },
          raw: { type: 'boolean' },
        },
        run: (params) => queryOutput(queries, params as { session: string; command: string }),
      },
    ],
    [
      'doctor',
      {
        // No paths over the wire: the sessions the server already knows, newest first.
        params: { recent: { type: 'int', min: 1, max: 1000 } },
        run: (params) => queryDoctor(queries, params),
      },
    ],
    [
      'infra.status',
      {
        params: { stack: { type: 'string', required: true } },
        run: (params) => {
          const stack = String(params['stack']);
          const status = isValidStackId(stack) ? authority.status(stack) : null;

          if (!status) {
            throw new WireProblem('not_found', `Unknown stack: ${stack}`);
          }

          return { status };
        },
      },
    ],
    [
      'execute',
      {
        params: { ref: { type: 'object', required: true } },
        run: async (params) => {
          const ref = params['ref'] as Record<string, unknown>;

          checkPermitted(ref);

          // The authority validates the rest of the ref itself; it trusts none of it.
          const result = await authority.execute(ref as never, {
            cancel: cancel.signal,
            interrupt: interrupt.signal,
          });

          return { result };
        },
      },
    ],
  ]);

  /** Parses one line into a request, or says why it cannot be one. */
  const readEnvelope = (
    line: Buffer
  ):
    | { readonly id: WireId; readonly method: unknown; readonly params: unknown }
    | { readonly fault: WireErrorCode; readonly message: string } => {
    let parsed: unknown;

    try {
      parsed = JSON.parse(decoder.decode(line));
    } catch {
      return { fault: 'parse_error', message: 'the line is not UTF-8 JSON' };
    }

    if (!isPlainObject(parsed)) {
      return { fault: 'invalid_request', message: 'a request is a JSON object' };
    }

    if (Object.hasOwn(parsed, 'jsonrpc')) {
      return { fault: 'invalid_request', message: 'this is not a JSON-RPC endpoint' };
    }

    const id = parsed['id'];

    if (!isWireId(id)) {
      return {
        fault: 'invalid_request',
        message: 'id must be a string of 1 to 128 characters or a safe integer',
      };
    }

    return { id, method: parsed['method'], params: parsed['params'] };
  };

  /** A fault the server cannot pin on one request ends the connection. */
  const endOnFault = (code: WireErrorCode, message: string): void => {
    fail(null, code, message);
    drain('fault', SERVE_EXIT.fault);
  };

  const dispatch = (item: QueueItem): void => {
    if ('fault' in item) {
      endOnFault(item.fault, item.message);

      return;
    }

    // Blank lines are a client's keep-alive or a trailing newline, not a request.
    if (item.line.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0d)) {
      return;
    }

    const envelope = readEnvelope(item.line);

    if ('fault' in envelope) {
      endOnFault(envelope.fault, envelope.message);

      return;
    }

    const { id } = envelope;
    const key = `${typeof id}:${id}`;

    // Two requests in flight under one id would make the replies ambiguous.
    if (running.has(key)) {
      endOnFault('duplicate_id', `id ${JSON.stringify(id)} is already in flight`);

      return;
    }

    const method = typeof envelope.method === 'string' ? methods.get(envelope.method) : undefined;

    if (!method) {
      fail(id, 'unknown_method', `unknown method: ${String(envelope.method).slice(0, 64)}`);

      return;
    }

    let outcome: unknown;

    try {
      outcome = method.run(checkParams(envelope.params, method.params));
    } catch (err) {
      failFrom(id, err);

      return;
    }

    if (!(outcome instanceof Promise)) {
      respond(id, outcome);

      return;
    }

    running.add(key);

    outcome
      .then(
        (result) => respond(id, result),
        (err) => failFrom(id, err)
      )
      .finally(() => {
        running.delete(key);
        regulate();
        settle();
      });
  };

  /** Pauses intake while the server is behind; never drops a request or a response. */
  const regulate = (): void => {
    if (reason !== null || inputEnded) {
      return;
    }

    const behind =
      queue.length + running.size >= limits.maxInFlight ||
      writer.queuedBytes > outputHighWater;

    if (behind) {
      input.pause();
    } else {
      input.resume();
    }
  };

  const settle = (): void => {
    if (inputEnded && reason === null && queue.length === 0 && !pumping) {
      reason = 'eof';
    }

    if (reason === null || finished || pumping || queue.length > 0 || running.size > 0) {
      return;
    }

    finished = true;

    const summary: ServeSummary = { reason, exitCode, answered };

    void writer.below(0).then(() => finish(summary));
  };

  const pump = async (): Promise<void> => {
    if (pumping) {
      return;
    }

    pumping = true;

    try {
      while (queue.length > 0) {
        dispatch(queue.shift() as QueueItem);
        regulate();

        // Yield between requests so signals, end of input and provider exits are seen
        // while a batch of reads is being worked through.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await writer.below(outputHighWater);
      }
    } finally {
      pumping = false;
    }

    regulate();
    settle();
  };

  function drain(why: DrainReason, code: number): void {
    // The first abnormal reason wins. End of input is not abnormal, so a signal that
    // arrives while the last requests finish still cancels what has not started.
    if (reason !== null && reason !== 'eof') {
      return;
    }

    if (why === 'eof' && reason === 'eof') {
      return;
    }

    reason = why;
    exitCode = code;

    input.pause();
    input.removeAllListeners('data');

    if (why !== 'eof') {
      cancel.abort();

      // What never started is told so, while there is still someone to tell.
      const canAnswer = why === 'signal' || why === 'internal';

      for (const item of queue.splice(0)) {
        const envelope = canAnswer && 'line' in item ? readEnvelope(item.line) : null;

        if (envelope && 'id' in envelope) {
          fail(envelope.id, 'shutting_down', 'the server is stopping; this request never ran');
        }
      }
    }

    settle();
  }

  input.on('data', (chunk: Buffer | string) => {
    const { lines, overflow } = framer.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);

    for (const line of lines) {
      queue.push({ line });
    }

    // Requests that arrived whole before the oversized line still run, in order.
    if (overflow) {
      input.pause();
      input.removeAllListeners('data');

      queue.push({
        fault: 'line_too_long',
        message: `a request line is over ${limits.maxLineBytes} bytes`,
      });
    }

    regulate();
    void pump();
  });

  input.on('end', () => {
    inputEnded = true;

    // A line with no newline was cut off mid-write. It is never run as a request.
    if (reason === null && framer.hasPartialLine()) {
      queue.push({ fault: 'truncated_line', message: 'input ended in the middle of a line' });
    }

    void pump();
  });

  input.on('error', (err) => {
    log(`ae serve: input failed: ${err.message}\n`);
    drain('parent_gone', SERVE_EXIT.parentGone);
  });

  return {
    done,
    drain,
    interrupt: () => interrupt.abort(),
  };
}

export const SERVE_USAGE = [
  '  ae serve --stdio [--allow <op>[,<op>...]] [--root <dir>] [--no-read-cache]',
  `      --allow: mutating ops this server may run (${MUTATING_OPS.join(', ')}).`,
  '      Without it the server is read-only: reads, infra plan and infra drift.',
];

interface ServeArgs {
  readonly stdio: boolean;
  readonly allow: MutatingOpKind[];
  readonly roots?: string[];
  readonly readCache: boolean;
  readonly help: boolean;
}

function parseServeArgs(argv: readonly string[]): ServeArgs | string {
  const allow = new Set<MutatingOpKind>();
  let stdio = false;
  let root: string | undefined;
  let readCache = true;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(0, eq) : arg;
    const takeValue = (): string | undefined => (eq > 2 ? arg.slice(eq + 1) : argv[++i]);

    if (key === '--stdio') {
      stdio = true;
    } else if (key === '--no-read-cache') {
      readCache = false;
    } else if (key === '--help' || key === '-h') {
      help = true;
    } else if (key === '--root') {
      root = takeValue();

      if (!root) {
        return '--root needs a directory';
      }
    } else if (key === '--allow') {
      const value = takeValue();

      if (!value) {
        return '--allow needs at least one op';
      }

      // No wildcard: every op a server may run is spelled out where `ps` can show it.
      for (const kind of value.split(',')) {
        if (!(MUTATING_OPS as readonly string[]).includes(kind)) {
          return `--allow does not know "${kind}" (want: ${MUTATING_OPS.join(', ')})`;
        }

        allow.add(kind as MutatingOpKind);
      }
    } else {
      return `Unknown option: ${arg}`;
    }
  }

  return { stdio, allow: [...allow], roots: root ? [root] : undefined, readCache, help };
}

/**
 * Runs the server on this process's stdin and stdout until its parent is done with it.
 *
 * A first SIGTERM, SIGINT or SIGHUP stops intake and cancels whatever has not claimed a
 * ledger sequence. A second asks applies in flight to stop at the provider's next safe
 * point. Neither kills an apply.
 */
export async function runServeCli(
  argv: readonly string[],
  io: CliIo,
  overrides: Pick<ServeOptions, 'authority'> = {}
): Promise<number> {
  const args = parseServeArgs(argv);

  if (typeof args === 'string' || (!args.help && !args.stdio)) {
    const message = typeof args === 'string' ? args : 'serve needs --stdio';

    io.stderr(`${message}\nUsage:\n${SERVE_USAGE.join('\n')}\n`);

    return SERVE_EXIT.usage;
  }

  if (args.help) {
    io.stdout(`Usage:\n${SERVE_USAGE.join('\n')}\n`);

    return SERVE_EXIT.ok;
  }

  const server = serve({
    input: process.stdin,
    output: process.stdout,
    authority: overrides.authority,
    roots: args.roots ?? io.roots,
    allow: args.allow,
    readCache: args.readCache,
    log: io.stderr,
  });

  const releaseSignals = onStopSignals({
    first: (name, number) => {
      io.stderr(`ae serve: ${name}; finishing what is claimed, starting nothing new\n`);
      server.drain('signal', 128 + number);
    },
    again: (name) => {
      io.stderr(`ae serve: ${name} again; asking the provider to stop at a safe point\n`);
      server.interrupt();
    },
  });

  // End of input is the usual way to learn the parent is gone, but a grandchild holding the
  // write end of stdin hides it. The parent pid changing does not hide.
  const parentPid = process.ppid;

  const watchdog = setInterval(() => {
    if (process.ppid !== parentPid) {
      io.stderr('ae serve: the parent process is gone\n');
      server.drain('parent_gone', SERVE_EXIT.parentGone);
    }
  }, 1000);

  watchdog.unref();

  const onCrash = (err: unknown): void => {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);

    io.stderr(`ae serve: internal error; draining\n${message}\n`);
    server.drain('internal', SERVE_EXIT.internal);
  };

  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);

  try {
    const summary = await server.done;

    return summary.exitCode;
  } finally {
    clearInterval(watchdog);
    process.removeListener('uncaughtException', onCrash);
    process.removeListener('unhandledRejection', onCrash);
    releaseSignals();
  }
}
