import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import {
  type ActionRef,
  type ExecuteResult,
  MUTATING_OPS,
  type MutatingOpKind,
  OP_TABLE,
  type RuntimeCap,
  SCHEMA_VERSION,
  WIRE_METHODS,
  type WireErrorCode,
  type WireErrorPhase,
  type WireHello,
  type WireId,
  type WireLimits,
  encodeWireJson,
  isOpKind,
} from '@nathanmauro/agentic-sdk-core';
import {
  CONTRACT_DIGEST,
  CONTRACT_ID,
  CONTRACT_METHODS,
  CONTRACT_REVISION,
  checkContract,
  contractGrease,
  formatIssues,
  stripGrease,
} from '@nathanmauro/agentic-sdk-core/contract';
import {
  type Authority,
  INFRA_RUNTIME,
  createAuthority,
  processStartTime,
  sealProblem,
  sealRef,
  stackStatusResult,
  withNextActions,
} from '@nathanmauro/agentic-sdk-node';
import type { CliIo } from './cli.js';
import {
  type QueryContext,
  QueryError,
  queryCommands,
  queryDoctor,
  queryExplain,
  queryOutput,
  querySessions,
  readSources,
} from './queries.js';
import { onStopSignals } from './signals.js';

/**
 * `ae serve --stdio`: the read verbs and `execute()` for a parent that holds one child open
 * instead of spawning `ae` per call. One JSON object per line each way (see `wire.ts` in
 * core). No port, no auth surface, no daemon: whoever owns the pipes owns the server.
 *
 * Requests are checked against the published schema, strictly, before anything runs. There
 * is no second description of what a request may say for the schema to drift from.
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
  /**
   * A seed turns grease on: every response object gains a property the contract does not
   * have (`contract/grease.ts`), so a client that is not tolerant fails now, not next year.
   */
  readonly grease?: number;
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

interface Method {
  /**
   * Checks that need the params and come before anything starts. What this throws is
   * `rejected`; what `run` throws is `failed`.
   */
  admit?(params: Params): void;
  run(params: Params): unknown | Promise<unknown>;
  /**
   * Smaller forms of a result too large to send, each smaller than the one before, for a
   * method that must always answer. The first that fits is sent.
   */
  slim?(result: unknown): readonly unknown[];
}

type QueueItem =
  { readonly line: Buffer } | { readonly fault: WireErrorCode; readonly message: string };

const DEFAULT_OUTPUT_HIGH_WATER_BYTES = 8 * 1024 * 1024;
const MAX_CRASH_REPORTS = 3;
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['id', 'method', 'params']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWireId(value: unknown): value is WireId {
  return checkContract('WireId', value, { strict: true }).length === 0;
}

// A surrogate with no partner. Without the u flag a pattern sees UTF-16 code units.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * The first member name that occurs twice in one object of `text`, at any depth, or
 * undefined. `text` has already parsed as JSON, which keeps the last of two such members:
 * another parser keeps the first or refuses the line, so the line means nothing for certain.
 *
 * One pass over the text. A name is compared as the string it decodes to ("a" and "\u0061"
 * are one name), and only a name with an escape in it is decoded.
 */
export function repeatedMemberName(text: string): string | undefined {
  // One entry per open container: the names seen so far in an object, null for an array.
  const open: Array<Set<string> | null> = [];
  let expectName = false;
  let at = 0;

  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code === 0x22) {
      const start = at;
      let escaped = false;

      at += 1;

      while (text.charCodeAt(at) !== 0x22) {
        escaped ||= text.charCodeAt(at) === 0x5c;
        at += text.charCodeAt(at) === 0x5c ? 2 : 1;
      }

      at += 1;

      const names = open.at(-1);

      if (expectName && names) {
        const name = escaped
          ? (JSON.parse(text.slice(start, at)) as string)
          : text.slice(start + 1, at - 1);

        if (names.has(name)) {
          return name;
        }

        names.add(name);
        expectName = false;
      }

      continue;
    }

    if (code === 0x7b) {
      open.push(new Set());
      expectName = true;
    } else if (code === 0x5b) {
      open.push(null);
      expectName = false;
    } else if (code === 0x7d || code === 0x5d) {
      open.pop();
      expectName = false;
    } else if (code === 0x2c) {
      expectName = Boolean(open.at(-1));
    }

    at += 1;
  }

  return undefined;
}

/** The params of `method`, held to the published schema with every object closed. */
function checkParams(method: string, raw: unknown): Params {
  const params = raw === undefined ? {} : raw;
  const issues = checkContract(CONTRACT_METHODS[method].params, params, {
    strict: true,
    maxIssues: 3,
  });

  if (issues.length > 0) {
    // Each issue is a JSON Pointer into the request line, not into its params.
    const inRequest = issues.map((issue) => ({ ...issue, path: `/params${issue.path}` }));

    throw new WireProblem('bad_params', formatIssues(inRequest).slice(0, 2000));
  }

  return params as Params;
}

/** Said in place of the question when the plan it asked about could not be sent. */
const UNSHOWN_PLAN =
  'The plan is over the response limit of this connection and was left out, so there is ' +
  'nothing to confirm here: run the op where the whole plan can be read.';

/**
 * An execute result must always arrive. When it is too large its `data` stays behind, and
 * if that is not enough its `actions` do too: a plan and what a stack offers can be read
 * again, a receipt cannot.
 *
 * A confirm token stays behind with the plan it asks about. A token says "you have seen
 * this, go ahead", and the plans too large to send are the ones most worth reading: a
 * question nobody could read is not asked.
 */
function slimExecuteResult(result: unknown): readonly unknown[] {
  if (!isPlainObject(result)) {
    return [];
  }

  const { data, ...withoutData } = result;

  if (data === undefined) {
    const { actions: _actions, ...bare } = withoutData;

    return [bare];
  }

  const { confirmToken, ...unasked } = withoutData;
  const detail = [unasked['detail'], UNSHOWN_PLAN].filter((part) => typeof part === 'string');
  const told = confirmToken === undefined ? {} : { detail: detail.join(' ') };
  const slim: Record<string, unknown> = { ...unasked, ...told, dataOmitted: true };
  const { actions: _actions, ...bare } = slim;

  return [slim, bare];
}

/** The param that makes a method's result smaller, for the advice in `result_too_large`. */
const NARROWED_BY: Readonly<Record<string, string>> = {
  sessions: 'limit',
  commands: 'limit',
  doctor: 'recent',
};

/** How many issued refs a greased server remembers, to tell one that lost its seal. */
const MAX_ISSUED_REFS = 4096;

/** How many of the latest revisions a status keeps, tried in turn until it fits. */
const STATUS_KEEPS = [256, 64, 16, 4, 1];

/**
 * A stack's status must always arrive too: it is where every recovery path starts, and a
 * ledger only grows. When it is too large the changes of every sequence but the latest stay
 * behind, then the older sequences, and last the changes of the latest. What it offers was
 * resolved from the whole ledger and is kept as it is.
 */
function slimStatusResult(result: unknown): readonly unknown[] {
  if (!isPlainObject(result) || !isPlainObject(result['status'])) {
    return [];
  }

  const status = result['status'];
  const revisions: readonly unknown[] = Array.isArray(status['revisions'])
    ? status['revisions']
    : [];

  const bare = (revision: unknown): unknown => {
    if (!isPlainObject(revision)) {
      return revision;
    }

    const { changes: _changes, ...rest } = revision;

    return rest;
  };

  const cut = (keep: number, bareLatest: boolean): unknown => {
    const kept = revisions.slice(-keep);
    const last = kept.length - 1;

    const slimmed = kept.map((revision, index) =>
      index === last && !bareLatest ? revision : bare(revision)
    );

    return { ...result, status: { ...status, revisions: slimmed } };
  };

  return [
    cut(revisions.length, false),
    ...STATUS_KEEPS.filter((keep) => keep < revisions.length).map((keep) => cut(keep, false)),
    cut(1, true),
  ];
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
  // What a greased server issued, each ref as the seal it would carry with no grease in it.
  // Oldest first, and bounded: a server can run for a long time.
  const issued = new Set<string>();

  /** What `ref` says, apart from its seal, its grease and a token: one digest. */
  const saysOf = (ref: object): string => sealRef(stripGrease(ref) as object).seal;

  // A greased ref is sealed again over its grease: taking the grease off is changing the ref.
  const reseal = <T extends object>(ref: T): T & { readonly seal: string } => {
    issued.add(saysOf(ref));

    if (issued.size > MAX_ISSUED_REFS) {
      issued.delete(issued.values().next().value as string);
    }

    return sealRef(ref);
  };

  const grease = opts.grease === undefined ? undefined : contractGrease(opts.grease, { reseal });

  // What this server can be asked to run, for the actions it offers: every read-only op, and
  // the mutating ones its parent allowed. An action for anything else is shown as unavailable.
  const offers: ReadonlySet<RuntimeCap> = new Set(
    [...INFRA_RUNTIME].filter(
      (cap) => isOpKind(cap) && (OP_TABLE[cap].safety.readOnly || allow.has(cap))
    )
  );

  // Every harness `ae` reads; the wire has no way to pick one, and needs none.
  const sources = readSources({ roots: opts.roots, cursors: opts.readCache !== false });
  const queries: QueryContext = { sources, roots: opts.roots, idsOnly: true };

  // Aborted when the server stops for any reason but end of input: nothing new may claim.
  const cancel = new AbortController();
  const interrupt = new AbortController();

  const framer = new LineFramer(limits.maxLineBytes);
  // A byte order mark is not white space to JSON: left in, it fails the parse like any
  // other stray character, which is what the contract says of it.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const queue: QueueItem[] = [];
  const running = new Set<string>();

  let reason: DrainReason | null = null;
  let exitCode: number = SERVE_EXIT.ok;
  let inputEnded = false;
  let pumping = false;
  let answered = 0;
  let finish: (summary: ServeSummary) => void = () => undefined;
  let finished = false;
  let fault: { readonly code: WireErrorCode; readonly message: string } | undefined;

  const done = new Promise<ServeSummary>((resolve) => {
    finish = resolve;
  });

  const writer = new LineWriter(output, () => drain('output_closed', SERVE_EXIT.parentGone));

  const fail = (
    id: WireId | null,
    code: WireErrorCode,
    phase: WireErrorPhase,
    message: string
  ): void => {
    const response = { schema: SCHEMA_VERSION, id, ok: false, error: { code, phase, message } };

    answered += id === null ? 0 : 1;
    writer.write(`${encodeWireJson(grease ? grease('Response', response) : response)}\n`);
  };

  const respond = (id: WireId, name: string, result: unknown, slim?: Method['slim']): void => {
    const encode = (body: unknown): string => {
      const response = { schema: SCHEMA_VERSION, id, ok: true, result: body };

      if (!grease) {
        return `${encodeWireJson(response)}\n`;
      }

      // The envelope does not describe a result, so the result is greased as what it is.
      response.result = grease(CONTRACT_METHODS[name].result, body);

      return `${encodeWireJson(grease('Response', response))}\n`;
    };

    // The limit is of the line, as it is for a request: the line feed that ends it is not
    // counted on either side.
    const fits = (line: string): boolean => Buffer.byteLength(line) - 1 <= limits.maxResponseBytes;

    let line = encode(result);

    for (const smaller of slim && !fits(line) ? slim(result) : []) {
      line = encode(smaller);

      if (fits(line)) {
        break;
      }
    }

    if (!fits(line)) {
      fail(
        id,
        'result_too_large',
        'failed',
        `the result is over ${limits.maxResponseBytes} bytes` +
          (Object.hasOwn(NARROWED_BY, name) ? `; narrow it with "${NARROWED_BY[name]}"` : '')
      );

      return;
    }

    answered += 1;
    writer.write(line);
  };

  const failFrom = (id: WireId, err: unknown, phase: WireErrorPhase): void => {
    if (err instanceof WireProblem) {
      fail(id, err.code, phase, err.message);
    } else if (err instanceof QueryError) {
      fail(id, err.code, phase, err.message);
    } else {
      const message = err instanceof Error ? err.message : String(err);

      fail(id, 'internal_error', phase, message.slice(0, 2000));
    }
  };

  /**
   * Mutation authority is set at spawn. An op that is not read-only runs only when the
   * parent named it in `--allow`. The schema check has already turned away any op this
   * build does not know.
   */
  const checkPermitted = (ref: ActionRef): void => {
    const kind = ref.op.op;

    if (!OP_TABLE[kind].safety.readOnly && !allow.has(kind)) {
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
      contract: { id: CONTRACT_ID, revision: CONTRACT_REVISION, digest: CONTRACT_DIGEST },
      pid: process.pid,
      pidStart: processStartTime(process.pid),
      methods: WIRE_METHODS,
      allow: MUTATING_OPS.filter((kind) => allow.has(kind)),
      limits,
    };

    return helloOnce;
  };

  const methods = new Map<string, Method>([
    [
      'hello',
      {
        admit: (params) => {
          if (params['schema'] !== undefined && params['schema'] !== SCHEMA_VERSION) {
            throw new WireProblem('unsupported_schema', `this server speaks ${SCHEMA_VERSION}`);
          }
        },
        run: hello,
      },
    ],
    ['sessions', { run: (params) => querySessions(queries, params) }],
    ['commands', { run: (params) => queryCommands(queries, params as { session: string }) }],
    [
      'explain',
      { run: (params) => queryExplain(queries, params as { session: string; command: string }) },
    ],
    [
      'output',
      { run: (params) => queryOutput(queries, params as { session: string; command: string }) },
    ],
    // No paths over the wire: the sessions the server already knows, newest first.
    ['doctor', { run: (params) => queryDoctor(queries, params) }],
    [
      'infra.status',
      {
        run: async (params) => {
          const stack = String(params['stack']);
          const status = await authority.inspect(stack);

          if (!status) {
            throw new WireProblem('not_found', `Unknown stack: ${stack}`);
          }

          return stackStatusResult(status, offers);
        },

        slim: slimStatusResult,
      },
    ],
    [
      'execute',
      {
        admit: (params) => checkPermitted(params['ref'] as ActionRef),

        // The authority checks the ref again itself; it trusts none of it. What it answers
        // goes out with the refs this server would take next.
        run: async (params): Promise<ExecuteResult> => {
          const ref = params['ref'] as ActionRef;

          const result = await authority.execute(ref, {
            cancel: cancel.signal,
            interrupt: interrupt.signal,
          });

          return withNextActions(authority, ref, result, offers);
        },

        slim: slimExecuteResult,
      },
    ],
  ]);

  /**
   * A ref round-trips verbatim. One that carries a seal is held to it first, as it arrived:
   * a ref that was issued and came back changed is `bad_params`, whatever the change was.
   * A greased server then takes its own grease off the ref before the strict check; nothing
   * else about a request is relaxed. It also turns away a ref it issued that came back with
   * neither seal nor grease: one a client rebuilt from the fields it knew.
   */
  const returnedRef = (params: unknown): unknown => {
    if (!isPlainObject(params) || !('ref' in params)) {
      return params;
    }

    const ref = params['ref'];
    const problem = sealProblem(ref);

    if (problem !== null) {
      throw new WireProblem('bad_params', `/params/ref ${problem}`);
    }

    if (!grease) {
      return params;
    }

    // The client the seal cannot catch is the one that dropped the seal with everything else
    // it did not know. What is left says exactly what an issued ref said, so that is the tell.
    if (isPlainObject(ref) && !Object.hasOwn(ref, 'seal') && issued.has(saysOf(ref))) {
      throw new WireProblem(
        'bad_params',
        '/params/ref was issued with a seal and came back without it: send it back as it came'
      );
    }

    return { ...params, ref: stripGrease(ref) };
  };

  /** Parses one line into a request, or says why it cannot be one. */
  const readEnvelope = (
    line: Buffer
  ):
    | {
        readonly id: WireId;
        readonly method: unknown;
        readonly params: unknown;
        readonly extra: string | undefined;
      }
    | { readonly fault: WireErrorCode; readonly message: string } => {
    let text: string;
    let parsed: unknown;

    try {
      text = decoder.decode(line);
      parsed = JSON.parse(text);
    } catch {
      return { fault: 'parse_error', message: 'the line is not UTF-8 JSON' };
    }

    const repeated = repeatedMemberName(text);

    if (repeated !== undefined) {
      return {
        fault: 'invalid_request',
        message: `the member name ${JSON.stringify(repeated.slice(0, 64))} occurs twice in one object`,
      };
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

    // Echoed, such an id would come back as another string: every line is well-formed.
    if (typeof id === 'string' && LONE_SURROGATE.test(id)) {
      return { fault: 'invalid_request', message: 'a string id must be well-formed Unicode' };
    }

    const extra = Object.keys(parsed).find((key) => !ENVELOPE_KEYS.has(key));

    return { id, method: parsed['method'], params: parsed['params'], extra };
  };

  /**
   * A fault the server cannot pin on one request ends the connection. Its `id: null` line
   * is held back until everything already started has answered, so it is always the last
   * line and a client can read it as "nothing else is coming".
   */
  const endOnFault = (code: WireErrorCode, message: string): void => {
    fault ??= { code, message };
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

    const name = typeof envelope.method === 'string' ? envelope.method : '';
    const method = methods.get(name);

    if (!method) {
      // A method that is not a string names nothing this server has, like any other.
      const said =
        typeof envelope.method === 'string'
          ? `unknown method: ${envelope.method.slice(0, 64)}`
          : 'method must be a string';

      fail(id, 'unknown_method', 'rejected', said);

      return;
    }

    if (envelope.extra !== undefined) {
      fail(
        id,
        'invalid_request',
        'rejected',
        `a request has id, method and params, not "${envelope.extra.slice(0, 64)}"`
      );

      return;
    }

    let params: Params;

    try {
      params = checkParams(name, returnedRef(envelope.params));
      method.admit?.(params);
    } catch (err) {
      failFrom(id, err, 'rejected');

      return;
    }

    let outcome: unknown;

    try {
      outcome = method.run(params);
    } catch (err) {
      failFrom(id, err, 'failed');

      return;
    }

    if (!(outcome instanceof Promise)) {
      respond(id, name, outcome, method.slim);

      return;
    }

    running.add(key);

    outcome
      .then(
        (result) => respond(id, name, result, method.slim),
        (err) => failFrom(id, err, 'failed')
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
      queue.length + running.size >= limits.maxInFlight || writer.queuedBytes > outputHighWater;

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

    if (fault) {
      fail(null, fault.code, 'rejected', fault.message);
    }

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
          fail(
            envelope.id,
            'shutting_down',
            'rejected',
            'the server is stopping; this request never ran'
          );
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
  '  ae serve --stdio [--allow <op>[,<op>...]] [--root <dir>] [--no-read-cache] [--grease[=N]]',
  `      --allow: mutating ops this server may run (${MUTATING_OPS.join(', ')}).`,
  '      Without it the server is read-only: reads, infra plan and infra drift.',
  '      --grease: add a property the contract does not have to every response object, to',
  '      find a client that is not tolerant before a newer server does. N seeds what is added.',
];

const MAX_SEED = 0xffffffff;

function randomSeed(): number {
  return Math.floor(Math.random() * (MAX_SEED + 1));
}

interface ServeArgs {
  readonly stdio: boolean;
  readonly allow: MutatingOpKind[];
  readonly roots?: string[];
  readonly readCache: boolean;
  readonly grease?: number;
  readonly help: boolean;
}

function parseServeArgs(argv: readonly string[]): ServeArgs | string {
  const allow = new Set<MutatingOpKind>();
  let stdio = false;
  let root: string | undefined;
  let readCache = true;
  let grease: number | undefined;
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
    } else if (key === '--grease') {
      // The seed is attached or absent: `--grease 7` would read a stray argument as one.
      const text = eq > 2 ? arg.slice(eq + 1) : undefined;

      grease = text === undefined ? randomSeed() : Number(text);

      if (!Number.isSafeInteger(grease) || grease < 0 || grease > MAX_SEED || text === '') {
        return '--grease takes a seed from 0 to 4294967295, as --grease=N';
      }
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

  return { stdio, allow: [...allow], roots: root ? [root] : undefined, readCache, grease, help };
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

  // Diagnostics are for a person who may be gone. Once the parent has died, stderr can be a
  // pipe with no reader, and every write to it fails. That failure must never become an
  // uncaught exception: reporting it would write again, fail again, and spin for ever.
  const ignoreStderrFailure = (): void => undefined;

  process.stderr.on('error', ignoreStderrFailure);

  const say = (text: string): void => {
    try {
      io.stderr(text);
    } catch {
      // Nobody is listening. The ledger is the record that matters, and it is not here.
    }
  };

  const server = serve({
    input: process.stdin,
    output: process.stdout,
    authority: overrides.authority,
    roots: args.roots ?? io.roots,
    allow: args.allow,
    readCache: args.readCache,
    grease: args.grease,
    log: say,
  });

  if (args.grease !== undefined) {
    say(`ae serve: grease is on (--grease=${args.grease}); responses carry unknown properties\n`);
  }

  const releaseSignals = onStopSignals({
    first: (name, number) => {
      say(`ae serve: ${name}; finishing what is claimed, starting nothing new\n`);
      server.drain('signal', 128 + number);
    },
    again: (name) => {
      say(`ae serve: ${name} again; asking the provider to stop at a safe point\n`);
      server.interrupt();
    },
  });

  // End of input is the usual way to learn the parent is gone, but a grandchild holding the
  // write end of stdin hides it. The parent pid changing does not hide.
  const parentPid = process.ppid;

  const watchdog = setInterval(() => {
    if (process.ppid !== parentPid) {
      // Stop first, report second: nothing about the report can delay the stop.
      clearInterval(watchdog);
      server.drain('parent_gone', SERVE_EXIT.parentGone);
      say('ae serve: the parent process is gone\n');
    }
  }, 1000);

  watchdog.unref();

  let crashes = 0;

  const onCrash = (err: unknown): void => {
    crashes += 1;
    server.drain('internal', SERVE_EXIT.internal);

    // A fault that repeats is reported a few times, not once per turn of the event loop.
    if (crashes > MAX_CRASH_REPORTS) {
      return;
    }

    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);

    say(`ae serve: internal error; draining\n${message}\n`);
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
    process.stderr.removeListener('error', ignoreStderrFailure);
    releaseSignals();
  }
}
