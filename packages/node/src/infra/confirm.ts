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

/** The outstanding token, presented and so spent. What it was minted for is still to check. */
export interface PresentedToken {
  readonly bind: string;
  readonly mintedAtMs: number;
  readonly presentedAtMs: number;
}

/**
 * Spends the outstanding token and returns it when `token` was it and unexpired; null
 * otherwise. The successful unlink is the spend: presenting any token burns the outstanding
 * one whatever happens next, and of two racing callers only one can win the unlink.
 *
 * Presenting is apart from proving so that a token can be spent before the plan it has to
 * match exists: see `confirmProof`.
 */
export function presentConfirmToken(
  dir: string,
  token: string,
  nowMs: number
): PresentedToken | null {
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

  if (nowMs >= stored.expiresAtMs) {
    return null;
  }

  return { bind: stored.bind, mintedAtMs: stored.mintedAtMs ?? nowMs, presentedAtMs: nowMs };
}

/** The proof a presented token gives for `binding`, or null when it was minted for another. */
export function confirmProof(
  presented: PresentedToken,
  binding: ConfirmBinding
): ConfirmProof | null {
  if (presented.bind !== bindingDigest(binding)) {
    return null;
  }

  return { mintedAtMs: presented.mintedAtMs, consumedAtMs: presented.presentedAtMs };
}

/** Spends the outstanding token and returns a proof when it was `token`, for exactly `binding`. */
export function consumeConfirmToken(
  dir: string,
  token: string,
  binding: ConfirmBinding,
  nowMs: number
): ConfirmProof | null {
  const presented = presentConfirmToken(dir, token, nowMs);

  return presented ? confirmProof(presented, binding) : null;
}
