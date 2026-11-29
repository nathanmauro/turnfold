import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { sep } from 'node:path';
import type { BlobHandle } from '@nathanmauro/agentic-sdk-core';
import { ByteLineSplitter } from './tail.js';

/** Server-internal blob locator. Never exposed on wire payloads. */
export type BlobRef =
  | {
      readonly kind: 'file';
      readonly path: string;
    }
  | {
      readonly kind: 'jsonl_slice';
      readonly path: string;
      readonly lineOffset: number;
      readonly lineLength: number;
      readonly rowUuid: string | null;
      readonly jsonPointer: string;
    };

export type BlobFailureReason =
  'not_found' | 'outside_root' | 'not_regular_file' | 'gone' | 'invalid_pointer';

export type BlobResolveResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: BlobFailureReason };

export type PathConfinementResult =
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: 'not_found' | 'outside_root' | 'not_regular_file' };

function handleKey(handle: BlobHandle): string {
  return `${handle.sessionUri}\0${handle.itemId}\0${handle.part}`;
}

/** Evaluates an RFC 6901 JSON Pointer (e.g. `/toolUseResult/stdout`). */
export function evaluateJsonPointer(doc: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') {
    return doc;
  }

  if (!pointer.startsWith('/')) {
    return undefined;
  }

  const parts = pointer
    .slice(1)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = doc;

  for (const part of parts) {
    if (current === null || current === undefined) {
      return undefined;
    }

    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);

      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }

      current = current[idx];
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }

  return current;
}

function stringifyExtractedContent(val: unknown): string | null {
  if (typeof val === 'string') {
    return val;
  }

  if (Array.isArray(val)) {
    const parts: string[] = [];

    for (const elem of val) {
      if (elem && typeof elem === 'object' && (elem as { type?: unknown }).type === 'text') {
        const text = (elem as { text?: unknown }).text;

        if (typeof text === 'string') {
          parts.push(text);
        }
      }
    }

    return parts.join('\n');
  }

  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const stdout = typeof rec.stdout === 'string' ? rec.stdout : '';
    const stderr = typeof rec.stderr === 'string' ? rec.stderr : '';

    if (stdout || stderr) {
      if (stdout && stderr) {
        return stdout.endsWith('\n') ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
      }

      return stdout || stderr;
    }
  }

  return null;
}

function readJsonlLineAtOffset(
  realPath: string,
  offset: number,
  length: number
): Record<string, unknown> | null {
  if (offset < 0 || length <= 0) {
    return null;
  }

  const fd = openSync(realPath, 'r');

  try {
    const st = statSync(realPath);

    if (offset + length > st.size) {
      return null;
    }

    const buf = Buffer.allocUnsafe(length);
    let readTotal = 0;

    while (readTotal < length) {
      const n = readSync(fd, buf, readTotal, length - readTotal, offset + readTotal);

      if (n <= 0) {
        break;
      }

      readTotal += n;
    }

    if (readTotal !== length) {
      return null;
    }

    const parsed: unknown = JSON.parse(buf.toString('utf8'));

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function rescanJsonlForUuid(realPath: string, rowUuid: string): Record<string, unknown> | null {
  const fd = openSync(realPath, 'r');

  try {
    const splitter = new ByteLineSplitter(0);
    const buf = Buffer.allocUnsafe(65_536);

    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);

      if (n <= 0) {
        break;
      }

      const lines = splitter.push(buf.subarray(0, n));

      for (const item of lines) {
        if (!item.line.includes(rowUuid)) {
          continue;
        }

        try {
          const parsed: unknown = JSON.parse(item.line);

          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (parsed as { uuid?: unknown }).uuid === rowUuid
          ) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed rows while rescanning.
        }
      }
    }

    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolves opaque wire `BlobHandle`s to server-internal `BlobRef`s strictly inside
 * canonicalized (`realpathSync`) registered roots. Blocks path traversal and symlink escapes.
 */
export class BlobStore {
  private readonly roots: string[] = [];
  private readonly refs = new Map<string, BlobRef>();

  constructor(registeredRoots: readonly string[]) {
    for (const root of registeredRoots) {
      try {
        const real = realpathSync(root);

        if (!this.roots.includes(real)) {
          this.roots.push(real);
        }
      } catch {
        // Ignore roots that do not exist yet on this host.
      }
    }
  }

  register(handle: BlobHandle, ref: BlobRef): void {
    this.refs.set(handleKey(handle), ref);
  }

  has(handle: BlobHandle): boolean {
    return this.refs.has(handleKey(handle));
  }

  checkConfinedFile(rawPath: string): PathConfinementResult {
    let realPath: string;

    try {
      realPath = realpathSync(rawPath);
    } catch {
      return { ok: false, reason: 'not_found' };
    }

    const confined = this.roots.some(
      (root) => realPath === root || realPath.startsWith(`${root}${sep}`)
    );

    if (!confined) {
      return { ok: false, reason: 'outside_root' };
    }

    try {
      const st = statSync(realPath);

      if (!st.isFile()) {
        return { ok: false, reason: 'not_regular_file' };
      }
    } catch {
      return { ok: false, reason: 'not_found' };
    }

    return { ok: true, realPath };
  }

  resolve(handle: BlobHandle): BlobResolveResult {
    const ref = this.refs.get(handleKey(handle));

    if (!ref) {
      return { ok: false, reason: 'not_found' };
    }

    const checked = this.checkConfinedFile(ref.path);

    if (!checked.ok) {
      return checked;
    }

    if (ref.kind === 'file') {
      try {
        return { ok: true, text: readFileSync(checked.realPath, 'utf8') };
      } catch {
        return { ok: false, reason: 'gone' };
      }
    }

    let row = readJsonlLineAtOffset(checked.realPath, ref.lineOffset, ref.lineLength);

    if (ref.rowUuid !== null && (!row || row.uuid !== ref.rowUuid)) {
      row = rescanJsonlForUuid(checked.realPath, ref.rowUuid);
    }

    if (!row) {
      return { ok: false, reason: 'gone' };
    }

    const extracted = evaluateJsonPointer(row, ref.jsonPointer);
    const text = stringifyExtractedContent(extracted);

    if (text === null) {
      return { ok: false, reason: 'invalid_pointer' };
    }

    return { ok: true, text };
  }
}
