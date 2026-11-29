import { createHash, createHmac } from 'node:crypto';
import type { InfraChange, SpecFile } from './provider.js';

/** JSON with object keys sorted at every depth, so equal values always hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];

  for (const key of keys) {
    if (record[key] === undefined) {
      continue;
    }

    parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }

  return `{${parts.join(',')}}`;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Providers call this on the unredacted change to fill `InfraChange.fingerprint`. */
export function fingerprintChange(change: unknown): string {
  return sha256Hex(canonicalJson(change));
}

/**
 * Digest of the spec files. Path and content are length-prefixed so that moving bytes between
 * a file name and its content, or between two files, can never produce the same digest.
 */
export function specDigest(files: readonly SpecFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');

  for (const file of sorted) {
    const pathBytes = Buffer.from(file.path, 'utf8');

    hash.update(`${pathBytes.length}:`);
    hash.update(pathBytes);
    hash.update(`${file.bytes.length}:`);
    hash.update(file.bytes);
  }

  return hash.digest('hex');
}

export interface PlanHashInput {
  readonly provider: string;
  readonly stack: string;
  readonly specDigest: string;
  readonly changes: readonly InfraChange[];
}

/**
 * The value an apply is bound to. Two halves, because each catches what the other misses:
 * the spec digest sees edits that produce no resource diff yet (provisioners, lifecycle,
 * provider config), and the change set sees live state and variables moving under the spec.
 * It is an HMAC under a per-stack key so the hash cannot be used to guess secret values.
 */
export function planHash(key: Uint8Array, input: PlanHashInput): string {
  const changes = [...input.changes]
    .map((change) => ({ address: change.address, fingerprint: change.fingerprint }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

  const body = canonicalJson({
    provider: input.provider,
    stack: input.stack,
    specDigest: input.specDigest,
    changes,
  });

  return `hmac-sha256:${createHmac('sha256', key).update(body).digest('hex')}`;
}
