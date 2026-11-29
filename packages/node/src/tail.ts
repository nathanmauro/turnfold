import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { FoldDiagnostics } from '@nathanmauro/agentic-sdk-core';
import type { Fold, FoldEvent } from '@nathanmauro/agentic-sdk-core/fold';

const HEAD_HASH_BYTES = 4096;
const TAIL_HASH_BYTES = 65_536;
const READ_CHUNK_BYTES = 65_536;

export interface ByteLine {
  readonly line: string;
  readonly offset: number;
  readonly length: number;
}

/**
 * Splits raw byte chunks strictly on 0x0A (\n) so UTF-8 multibyte characters and byte offsets
 * remain exact across arbitrary chunk boundaries.
 */
export class ByteLineSplitter {
  private pending: Buffer = Buffer.alloc(0);
  private nextOffset: number;

  constructor(startOffset = 0) {
    this.nextOffset = startOffset;
  }

  push(chunk: Buffer): ByteLine[] {
    if (chunk.length === 0) {
      return [];
    }

    const combined = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const out: ByteLine[] = [];
    let start = 0;

    while (start < combined.length) {
      const nl = combined.indexOf(0x0a, start);

      if (nl < 0) {
        break;
      }

      const byteLength = nl - start;
      const lineOffset = this.nextOffset;
      const trimEnd = byteLength > 0 && combined[nl - 1] === 0x0d ? nl - 1 : nl;
      const line = combined.subarray(start, trimEnd).toString('utf8');

      out.push({
        line,
        offset: lineOffset,
        length: byteLength,
      });

      this.nextOffset += byteLength + 1;
      start = nl + 1;
    }

    this.pending =
      start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);

    return out;
  }

  hasPendingPartial(): boolean {
    return this.pending.length > 0;
  }

  pendingBytes(): number {
    return this.pending.length;
  }

  committedOffset(): number {
    return this.nextOffset;
  }
}

export interface TailCursor {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly headHashBytes: number;
  readonly headHash: string;
  /**
   * sha256 of the bytes just before `offset` (up to 64 KiB). The head hash alone cannot see
   * a rewrite that keeps the first block, and a resident process holds cursors for hours.
   */
  readonly tailHash?: string;
  readonly offset: number;
  readonly foldVersion: number;
  readonly snapshot: string;
}

export type RefoldReason =
  | 'no_cursor'
  | 'dev_ino_changed'
  | 'file_shrank'
  | 'head_hash_changed'
  | 'tail_hash_changed'
  | 'version_changed'
  | 'corrupt_snapshot';

export interface FoldFileResult<S> {
  readonly state: S;
  readonly cursor: TailCursor;
  readonly events: readonly FoldEvent[];
  readonly refolded: boolean;
  readonly refoldReason?: RefoldReason;
  readonly pendingPartialBytes: number;
}

export function computeHeadHashFromFd(
  fd: number,
  size: number,
  maxBytes = HEAD_HASH_BYTES
): { readonly bytes: number; readonly hash: string } {
  const len = Math.min(maxBytes, size);

  if (len <= 0) {
    return { bytes: 0, hash: createHash('sha256').digest('hex') };
  }

  const buf = Buffer.allocUnsafe(len);
  let readTotal = 0;

  while (readTotal < len) {
    const n = readSync(fd, buf, readTotal, len - readTotal, readTotal);

    if (n <= 0) {
      break;
    }

    readTotal += n;
  }

  return {
    bytes: readTotal,
    hash: createHash('sha256').update(buf.subarray(0, readTotal)).digest('hex'),
  };
}

/** Hashes the (up to 64 KiB of) bytes that end at `offset`: the last thing a cursor consumed. */
function computeTailHashFromFd(fd: number, offset: number): string {
  const len = Math.min(TAIL_HASH_BYTES, offset);
  const hash = createHash('sha256');

  if (len <= 0) {
    return hash.digest('hex');
  }

  const buf = Buffer.allocUnsafe(len);
  const start = offset - len;
  let readTotal = 0;

  while (readTotal < len) {
    const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal);

    if (n <= 0) {
      break;
    }

    readTotal += n;
  }

  return hash.update(buf.subarray(0, readTotal)).digest('hex');
}

function getDiag(state: unknown): FoldDiagnostics | null {
  if (state && typeof state === 'object' && 'diag' in state) {
    const d = (state as { diag?: unknown }).diag;

    if (d && typeof d === 'object' && 'pendingPartial' in d && 'lines' in d) {
      return d as FoldDiagnostics;
    }
  }

  return null;
}

/**
 * Incrementally folds a transcript file from disk (strictly read-only).
 * Validates cursor `(dev, ino, size, headHash, foldVersion)` and cleanly refolds from 0 on drift.
 */
export function foldFileIncremental<S>(
  filePath: string,
  fold: Fold<S>,
  prevCursor?: TailCursor
): FoldFileResult<S> {
  const fd = openSync(filePath, 'r');

  try {
    const st = fstatSync(fd);
    const dev = Number(st.dev);
    const ino = Number(st.ino);
    const size = Number(st.size);
    const currentHead = computeHeadHashFromFd(fd, size, HEAD_HASH_BYTES);

    let state: S;
    let startOffset = 0;
    let refolded = false;
    let refoldReason: RefoldReason | undefined;

    if (!prevCursor) {
      state = fold.init();
      refolded = true;
      refoldReason = 'no_cursor';
    } else if (prevCursor.foldVersion !== fold.version) {
      state = fold.init();
      refolded = true;
      refoldReason = 'version_changed';
    } else if (prevCursor.dev !== dev || prevCursor.ino !== ino) {
      state = fold.init();
      refolded = true;
      refoldReason = 'dev_ino_changed';
    } else if (size < prevCursor.offset || size < prevCursor.headHashBytes) {
      state = fold.init();
      refolded = true;
      refoldReason = 'file_shrank';
    } else {
      const checkHead =
        prevCursor.headHashBytes === currentHead.bytes
          ? currentHead
          : computeHeadHashFromFd(fd, size, prevCursor.headHashBytes);

      const tailMoved =
        prevCursor.tailHash !== undefined &&
        prevCursor.tailHash !== computeTailHashFromFd(fd, prevCursor.offset);

      if (prevCursor.headHash !== checkHead.hash) {
        state = fold.init();
        refolded = true;
        refoldReason = 'head_hash_changed';
      } else if (tailMoved) {
        state = fold.init();
        refolded = true;
        refoldReason = 'tail_hash_changed';
      } else {
        try {
          state = fold.restore(prevCursor.snapshot);
          startOffset = prevCursor.offset;
        } catch {
          state = fold.init();
          refolded = true;
          refoldReason = 'corrupt_snapshot';
        }
      }
    }

    // Clear any prior pendingPartial marker before continuing from the uncommitted line start.
    const diagBefore = getDiag(state);

    if (diagBefore && diagBefore.pendingPartial > 0) {
      diagBefore.lines -= diagBefore.pendingPartial;
      diagBefore.pendingPartial = 0;
    }

    const splitter = new ByteLineSplitter(startOffset);
    const events: FoldEvent[] = [];
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, size - startOffset)));
    let pos = startOffset;

    while (pos < size) {
      const toRead = Math.min(buf.length, size - pos);
      const n = readSync(fd, buf, 0, toRead, pos);

      if (n <= 0) {
        break;
      }

      const lines = splitter.push(buf.subarray(0, n));

      for (const item of lines) {
        if (item.line.length === 0) {
          continue;
        }

        const emitted = fold.push(state, item.line, {
          offset: item.offset,
          length: item.length,
        });

        for (const ev of emitted) {
          events.push(ev);
        }
      }

      pos += n;
    }

    const pendingPartialBytes = splitter.pendingBytes();
    const diagAfter = getDiag(state);

    if (diagAfter && pendingPartialBytes > 0) {
      diagAfter.pendingPartial = 1;
      diagAfter.lines += 1;
    }

    const committedOffset = splitter.committedOffset();

    const cursor: TailCursor = {
      dev,
      ino,
      size,
      headHashBytes: currentHead.bytes,
      headHash: currentHead.hash,
      tailHash: computeTailHashFromFd(fd, committedOffset),
      offset: committedOffset,
      foldVersion: fold.version,
      snapshot: fold.snapshot(state),
    };

    return {
      state,
      cursor,
      events,
      refolded,
      ...(refoldReason ? { refoldReason } : {}),
      pendingPartialBytes,
    };
  } finally {
    closeSync(fd);
  }
}

/** Utility helper to fold an in-memory Buffer using custom chunk boundaries (for property testing). */
export function foldBufferWithChunks<S>(
  data: Buffer,
  fold: Fold<S>,
  chunkSizes: readonly number[]
): { state: S; events: FoldEvent[]; pendingPartialBytes: number } {
  const state = fold.init();
  const splitter = new ByteLineSplitter(0);
  const events: FoldEvent[] = [];

  let offset = 0;
  let chunkIdx = 0;

  while (offset < data.length) {
    const rawSize = chunkSizes[chunkIdx % chunkSizes.length] ?? data.length;
    const size = Math.max(1, rawSize);
    const slice = data.subarray(offset, Math.min(data.length, offset + size));
    const lines = splitter.push(slice);

    for (const item of lines) {
      if (item.line.length === 0) {
        continue;
      }

      const emitted = fold.push(state, item.line, {
        offset: item.offset,
        length: item.length,
      });

      for (const ev of emitted) {
        events.push(ev);
      }
    }

    offset += slice.length;
    chunkIdx += 1;
  }

  const pendingPartialBytes = splitter.pendingBytes();
  const diag = getDiag(state);

  if (diag && pendingPartialBytes > 0) {
    diag.pendingPartial = 1;
    diag.lines += 1;
  }

  return { state, events, pendingPartialBytes };
}

export interface TailCursorCacheOptions {
  readonly maxEntries?: number;
  /** Budget for all snapshots together, in UTF-16 code units. */
  readonly maxUnits?: number;
}

/**
 * In-memory cursors for a resident process, least recently used first out. It only changes
 * latency: every cursor is validated against the file before it is trusted, and a miss is a
 * full fold with the same answer (Invariant #2).
 */
export class TailCursorCache {
  private readonly cursors = new Map<string, TailCursor>();
  private readonly maxEntries: number;
  private readonly maxUnits: number;
  private units = 0;

  constructor(opts: TailCursorCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 64;
    this.maxUnits = opts.maxUnits ?? 32 * 1024 * 1024;
  }

  get size(): number {
    return this.cursors.size;
  }

  get(path: string): TailCursor | undefined {
    const cursor = this.cursors.get(path);

    if (cursor) {
      // Re-insert so the Map's insertion order is the recency order.
      this.cursors.delete(path);
      this.cursors.set(path, cursor);
    }

    return cursor;
  }

  set(path: string, cursor: TailCursor): void {
    this.delete(path);

    // One snapshot over the whole budget would evict everything and still not fit.
    if (cursor.snapshot.length > this.maxUnits) {
      return;
    }

    this.cursors.set(path, cursor);
    this.units += cursor.snapshot.length;

    for (const oldest of this.cursors.keys()) {
      if (this.cursors.size <= this.maxEntries && this.units <= this.maxUnits) {
        break;
      }

      this.delete(oldest);
    }
  }

  delete(path: string): void {
    const cursor = this.cursors.get(path);

    if (cursor) {
      this.units -= cursor.snapshot.length;
      this.cursors.delete(path);
    }
  }
}
