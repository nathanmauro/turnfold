import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidStackId } from '@nathanmauro/agentic-sdk-core';

/**
 * A stack is registered once, server-side. The wire only ever names the stack: without the
 * registry, `execute()` would run provider and provisioner code in a directory a client chose.
 */
export interface StackRecord {
  readonly stack: string;
  readonly provider: string;
  /** Canonical (realpath) directory holding the declarative spec. */
  readonly specRoot: string;
  readonly createdAtMs: number;
}

const STACK_FILE = 'stack.json';
const KEY_FILE = 'hmac.key';

/** `AGENTIC_STATE_DIR` exists so tests and scratch runs never touch `~/.agentic`. */
export function resolveStateDir(override?: string): string {
  if (override) {
    return override;
  }

  const fromEnv = process.env['AGENTIC_STATE_DIR'];

  if (fromEnv) {
    return fromEnv;
  }

  return join(homedir(), '.agentic', 'state');
}

export function stackDir(stateDir: string, stack: string): string {
  if (!isValidStackId(stack)) {
    throw new Error(`Invalid stack id: ${stack}`);
  }

  return join(stateDir, 'infra', stack);
}

/** Writes via a temp file and rename so a reader never sees half a file. */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;

  writeFileSync(tmp, data, { mode });
  renameSync(tmp, path);
}

export function readStack(stateDir: string, stack: string): StackRecord | null {
  if (!isValidStackId(stack)) {
    return null;
  }

  const file = join(stackDir(stateDir, stack), STACK_FILE);

  if (!existsSync(file)) {
    return null;
  }

  const parsed = JSON.parse(readFileSync(file, 'utf8')) as StackRecord;

  if (parsed.stack !== stack || typeof parsed.specRoot !== 'string') {
    return null;
  }

  return parsed;
}

export interface RegisterStackInput {
  readonly stack: string;
  readonly provider: string;
  readonly specRoot: string;
  readonly nowMs: number;
}

/**
 * Registers a stack, or returns the existing record when it already points at the same
 * provider and spec root. Re-pointing a stack with history is refused: its ledger describes
 * the old spec root.
 */
export function registerStack(stateDir: string, input: RegisterStackInput): StackRecord {
  if (!isValidStackId(input.stack)) {
    throw new Error(`Invalid stack id: ${input.stack} (want ^[a-z0-9][a-z0-9-]{0,62}$)`);
  }

  const specRoot = realpathSync(input.specRoot);

  if (!statSync(specRoot).isDirectory()) {
    throw new Error(`Spec root is not a directory: ${specRoot}`);
  }

  const dir = stackDir(stateDir, input.stack);
  const existing = readStack(stateDir, input.stack);

  if (existing) {
    if (existing.provider !== input.provider || existing.specRoot !== specRoot) {
      throw new Error(
        `Stack ${input.stack} is already registered for ${existing.provider} at ${existing.specRoot}`
      );
    }

    return existing;
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const record: StackRecord = {
    stack: input.stack,
    provider: input.provider,
    specRoot,
    createdAtMs: input.nowMs,
  };

  if (!existsSync(join(dir, KEY_FILE))) {
    writeFileAtomic(join(dir, KEY_FILE), randomBytes(32));
  }

  writeFileAtomic(join(dir, STACK_FILE), `${JSON.stringify(record, null, 2)}\n`);

  return record;
}

/** Per-stack HMAC key for plan hashes. Created at registration, mode 0600. */
export function readStackKey(stateDir: string, stack: string): Uint8Array {
  return readFileSync(join(stackDir(stateDir, stack), KEY_FILE));
}
