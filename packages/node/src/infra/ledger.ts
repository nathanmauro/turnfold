import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { InfraPlanChange } from '@nathanmauro/agentic-sdk-core';
import { sha256Hex } from './planhash.js';
import type { SpecFile } from './provider.js';
import { writeFileAtomic } from './stack.js';

/**
 * Append-only per-stack ledger. Sequence `n` is two files: `n.intent.json`, created
 * exclusively before the provider runs, and `n.outcome.json`, created after. The exclusive
 * create of the intent is the lock, the write-ahead record and the version bump in one.
 * An intent with no outcome and a dead writer means the apply's result is unknown.
 */

export interface SpecManifestEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface LedgerIntent {
  readonly seq: number;
  readonly kind: 'apply' | 'revert';
  readonly stack: string;
  readonly planHash: string;
  readonly specDigest: string;
  /** The spec this revision applies, held in the blob store. Snapshotted before the apply. */
  readonly manifest: readonly SpecManifestEntry[];
  readonly pid: number;
  /** Start time of the writing process, so a reused pid is not mistaken for the writer. */
  readonly processStart: string | null;
  readonly startedAtMs: number;
  readonly targetRevision?: number;
  readonly summary: { readonly add: number; readonly change: number; readonly destroy: number };
  readonly changes: readonly InfraPlanChange[];
  /** Which surface asked, and the process that spawned it. Audit only; no gate reads it. */
  readonly origin?: IntentOrigin;
  /**
   * When the confirm token was minted and when it was consumed. A confirmation that took a
   * millisecond was not read by a person, and this is where that shows.
   */
  readonly confirm?: { readonly mintedAtMs: number; readonly consumedAtMs: number };
}

export interface IntentOrigin {
  /** `cli`, `serve-stdio`, or whatever an embedder names itself. */
  readonly surface: string;
  readonly ppid: number;
}

/**
 * The provider process that changes infrastructure for one sequence. It can outlive its
 * writer (the writer is killed, the provider finishes the apply), so the stack is owned
 * while either of them is alive.
 */
export interface LedgerChild {
  readonly seq: number;
  readonly pid: number;
  readonly processStart: string | null;
}

export interface LedgerOutcome {
  readonly seq: number;
  /** `unknown`: the writer died between the apply and the outcome; live state is the truth. */
  readonly status: 'applied' | 'failed' | 'unknown';
  readonly finishedAtMs: number;
  readonly detail?: string;
  /** The provider was asked to stop before it finished. Some resources may have changed. */
  readonly interrupted?: true;
}

export interface LedgerEntry {
  readonly intent: LedgerIntent;
  readonly outcome?: LedgerOutcome;
  readonly child?: LedgerChild;
}

const INTENT_RE = /^(\d{6})\.intent\.json$/;

function seqName(seq: number, suffix: 'intent' | 'outcome' | 'child'): string {
  return `${String(seq).padStart(6, '0')}.${suffix}.json`;
}

/** Throws unless `path` is a plain relative path that stays inside its root. */
export function assertSafeSpecPath(path: string): void {
  const segments = path.split('/');

  const unsafe =
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..');

  if (unsafe) {
    throw new Error(`Unsafe spec path: ${JSON.stringify(path)}`);
  }
}

/**
 * Creates `path` only if it does not exist, with its full content or not at all. A hard link
 * from a finished temp file is both exclusive and atomic; `open(wx)` alone can leave a
 * half-written record after a crash.
 */
function createExclusive(path: string, data: string): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);

  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  try {
    linkSync(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }

    throw err;
  } finally {
    unlinkSync(tmp);
  }

  // The record is the lock and the write-ahead log, so the name has to survive a power cut
  // too: sync the directory that now holds it.
  syncDir(dirname(path));

  return true;
}

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');

  try {
    fsyncSync(fd);
  } catch {
    // Some filesystems refuse fsync on a directory; the record itself is already synced.
  } finally {
    closeSync(fd);
  }
}

export class StackLedger {
  private readonly ledgerDir: string;
  private readonly blobDir: string;

  constructor(dir: string) {
    this.ledgerDir = join(dir, 'ledger');
    this.blobDir = join(dir, 'blobs');
  }

  entries(): LedgerEntry[] {
    if (!existsSync(this.ledgerDir)) {
      return [];
    }

    const seqs: number[] = [];

    for (const name of readdirSync(this.ledgerDir)) {
      const match = INTENT_RE.exec(name);

      if (match) {
        seqs.push(Number.parseInt(match[1], 10));
      }
    }

    seqs.sort((a, b) => a - b);

    return seqs.map((seq) => this.read(seq)).filter((entry) => entry !== undefined);
  }

  read(seq: number): LedgerEntry | undefined {
    const intentPath = join(this.ledgerDir, seqName(seq, 'intent'));

    if (!Number.isInteger(seq) || seq < 1 || !existsSync(intentPath)) {
      return undefined;
    }

    const intent = JSON.parse(readFileSync(intentPath, 'utf8')) as LedgerIntent;
    const outcome = this.readRecord<LedgerOutcome>(seq, 'outcome');
    const child = this.readRecord<LedgerChild>(seq, 'child');

    return {
      intent,
      ...(outcome === undefined ? {} : { outcome }),
      ...(child === undefined ? {} : { child }),
    };
  }

  private readRecord<T>(seq: number, suffix: 'outcome' | 'child'): T | undefined {
    const path = join(this.ledgerDir, seqName(seq, suffix));

    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined;
  }

  head(): LedgerEntry | undefined {
    const all = this.entries();

    return all[all.length - 1];
  }

  /** Claims `intent.seq`. False means another writer claimed it first. */
  claim(intent: LedgerIntent): boolean {
    mkdirSync(this.ledgerDir, { recursive: true, mode: 0o700 });

    const path = join(this.ledgerDir, seqName(intent.seq, 'intent'));

    return createExclusive(path, `${JSON.stringify(intent, null, 2)}\n`);
  }

  /** Records the provider process of `child.seq`. Written once, while the intent is open. */
  recordChild(child: LedgerChild): boolean {
    const path = join(this.ledgerDir, seqName(child.seq, 'child'));

    return createExclusive(path, `${JSON.stringify(child, null, 2)}\n`);
  }

  /** Records the outcome of `outcome.seq`. False means one was already recorded. */
  conclude(outcome: LedgerOutcome): boolean {
    const path = join(this.ledgerDir, seqName(outcome.seq, 'outcome'));

    return createExclusive(path, `${JSON.stringify(outcome, null, 2)}\n`);
  }

  /** Stores spec files content-addressed and returns the manifest naming them. */
  putSpec(files: readonly SpecFile[]): SpecManifestEntry[] {
    mkdirSync(this.blobDir, { recursive: true, mode: 0o700 });

    const manifest: SpecManifestEntry[] = [];

    for (const file of files) {
      assertSafeSpecPath(file.path);

      const digest = sha256Hex(file.bytes);
      const blobPath = join(this.blobDir, digest);

      if (!existsSync(blobPath)) {
        writeFileAtomic(blobPath, file.bytes);
      }

      manifest.push({ path: file.path, sha256: digest });
    }

    manifest.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    return manifest;
  }

  readSpec(manifest: readonly SpecManifestEntry[]): SpecFile[] {
    return manifest.map((entry) => {
      const bytes = readFileSync(join(this.blobDir, entry.sha256));

      if (sha256Hex(bytes) !== entry.sha256) {
        throw new Error(`Ledger blob ${entry.sha256} is corrupt`);
      }

      return { path: entry.path, bytes };
    });
  }

  /** True when some revision holds exactly this spec, so overwriting it loses nothing. */
  holdsSpec(digest: string): boolean {
    return this.entries().some((entry) => entry.intent.specDigest === digest);
  }
}

/**
 * Makes the spec files under `specRoot` equal `target`: writes each target file and removes
 * current spec files the target does not have. Only files the provider itself lists as spec
 * are ever removed, and nothing is written through a symlink that leaves the spec root.
 */
export function restoreSpec(
  specRoot: string,
  target: readonly SpecFile[],
  current: readonly SpecFile[]
): void {
  const root = realpathSync(specRoot);
  const wanted = new Set(target.map((file) => file.path));

  for (const file of target) {
    assertSafeSpecPath(file.path);

    const dest = join(root, ...file.path.split('/'));
    const parent = dirname(dest);

    mkdirSync(parent, { recursive: true });

    const realParent = realpathSync(parent);

    if (realParent !== root && !realParent.startsWith(root + sep)) {
      throw new Error(`Spec path escapes the spec root: ${file.path}`);
    }

    writeFileAtomic(dest, file.bytes, 0o644);
  }

  for (const file of current) {
    assertSafeSpecPath(file.path);

    if (!wanted.has(file.path)) {
      unlinkSync(join(root, ...file.path.split('/')));
    }
  }
}
