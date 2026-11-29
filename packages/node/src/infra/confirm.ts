import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, sha256Hex } from './planhash.js';
import { writeFileAtomic } from './stack.js';

/**
 * One outstanding confirm token per stack. The token proves that what was confirmed is what
 * runs: it is bound to the stack, the op kind, the plan hash, the ledger sequence and (for a
 * revert) the target revision. It does not prove a human was present; that is the surface's
 * job.
 */

const CONFIRM_FILE = 'confirm.json';

export interface ConfirmBinding {
  readonly stack: string;
  readonly kind: 'apply' | 'revert';
  readonly planHash: string;
  readonly stateVersion: number;
  readonly targetRevision?: number;
}

interface StoredToken {
  readonly tokenHash: string;
  readonly bind: string;
  readonly mintedAtMs?: number;
  readonly expiresAtMs: number;
}

/** What a consumed token proves, for the ledger: when it was asked for and when it was used. */
export interface ConfirmProof {
  readonly mintedAtMs: number;
  readonly consumedAtMs: number;
}

function bindingDigest(binding: ConfirmBinding): string {
  return sha256Hex(canonicalJson(binding));
}

/** Mints a token for `binding`, replacing any token already outstanding for the stack. */
export function mintConfirmToken(
  dir: string,
  binding: ConfirmBinding,
  nowMs: number,
  ttlMs: number
): string {
  const token = randomBytes(18).toString('base64url');

  const stored: StoredToken = {
    tokenHash: sha256Hex(token),
    bind: bindingDigest(binding),
    mintedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };

  writeFileAtomic(join(dir, CONFIRM_FILE), `${JSON.stringify(stored)}\n`);

  return token;
}

/**
 * Consumes the outstanding token and returns a proof when `token` was it, unexpired, for
 * exactly `binding`; null otherwise. The successful unlink is the consume: presenting any
 * token burns the outstanding one whatever happens next, and of two racing callers only one
 * can win the unlink.
 */
export function consumeConfirmToken(
  dir: string,
  token: string,
  binding: ConfirmBinding,
  nowMs: number
): ConfirmProof | null {
  const file = join(dir, CONFIRM_FILE);

  if (!existsSync(file)) {
    return null;
  }

  let stored: StoredToken;

  try {
    stored = JSON.parse(readFileSync(file, 'utf8')) as StoredToken;
    unlinkSync(file);
  } catch {
    return null;
  }

  const presented = Buffer.from(sha256Hex(token), 'hex');
  const expected = Buffer.from(String(stored.tokenHash), 'hex');

  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return null;
  }

  if (stored.bind !== bindingDigest(binding) || nowMs >= stored.expiresAtMs) {
    return null;
  }

  return { mintedAtMs: stored.mintedAtMs ?? nowMs, consumedAtMs: nowMs };
}
