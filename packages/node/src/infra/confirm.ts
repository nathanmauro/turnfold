import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJson, sha256Hex } from './planhash.js';
import { writeFileAtomic } from './stack.js';

/**
 * Confirm tokens. A token proves that what was confirmed is what runs: it is bound to the
 * stack, the op kind, the plan hash, the ledger sequence and (for a revert) the target
 * revision. It does not prove a human was present; that is the surface's job.
 *
 * Each outstanding token is its own file, named by the hash of the token, so two clients
 * confirming on one stack do not cancel each other, and a string that is not a token spends
 * nothing. Removing the file is the spend: of two racing callers only one can win it.
 */

const CONFIRM_DIR = 'confirm';

/** Past this many outstanding tokens on a stack, the oldest go first. */
const MAX_OUTSTANDING = 32;

export interface ConfirmBinding {
  readonly stack: string;
  readonly kind: 'apply' | 'revert';
  readonly planHash: string;
  readonly stateVersion: number;
  readonly targetRevision?: number;
}

interface StoredToken {
  readonly bind: string;
  readonly mintedAtMs: number;
  readonly expiresAtMs: number;
}

/** What a consumed token proves, for the ledger: when it was asked for and when it was used. */
export interface ConfirmProof {
  readonly mintedAtMs: number;
  readonly consumedAtMs: number;
}

const TOKEN_FILE_RE = /^[0-9a-f]{64}\.json$/;

function bindingDigest(binding: ConfirmBinding): string {
  return sha256Hex(canonicalJson(binding));
}

function tokenPath(dir: string, token: string): string {
  return join(dir, CONFIRM_DIR, `${sha256Hex(token)}.json`);
}

function readStored(path: string): StoredToken | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as StoredToken;
  } catch {
    return null;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Spent or pruned by someone else.
  }
}

/** Drops expired tokens, then the oldest while more than `keep` remain. */
function prune(confirmDir: string, nowMs: number, keep: number): void {
  const live: { path: string; mintedAtMs: number }[] = [];

  for (const name of readdirSync(confirmDir)) {
    if (!TOKEN_FILE_RE.test(name)) {
      continue;
    }

    const path = join(confirmDir, name);
    const stored = readStored(path);

    if (!stored || nowMs >= stored.expiresAtMs) {
      removeQuietly(path);

      continue;
    }

    live.push({ path, mintedAtMs: stored.mintedAtMs });
  }

  live.sort((a, b) => a.mintedAtMs - b.mintedAtMs);

  for (const entry of live.slice(0, Math.max(0, live.length - keep))) {
    removeQuietly(entry.path);
  }
}

/** Mints a token for `binding`. Tokens already outstanding on the stack stay valid. */
export function mintConfirmToken(
  dir: string,
  binding: ConfirmBinding,
  nowMs: number,
  ttlMs: number
): string {
  const confirmDir = join(dir, CONFIRM_DIR);

  mkdirSync(confirmDir, { recursive: true, mode: 0o700 });
  prune(confirmDir, nowMs, MAX_OUTSTANDING - 1);

  const token = randomBytes(18).toString('base64url');

  const stored: StoredToken = {
    bind: bindingDigest(binding),
    mintedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };

  writeFileAtomic(tokenPath(dir, token), `${JSON.stringify(stored)}\n`);

  return token;
}

/** True while `token` is outstanding: minted, not yet presented, not pruned. */
export function isConfirmTokenOutstanding(dir: string, token: string): boolean {
  return existsSync(tokenPath(dir, token));
}

/** A token that was outstanding, presented and so spent. What it was minted for is still to check. */
export interface PresentedToken {
  readonly bind: string;
  readonly mintedAtMs: number;
  readonly presentedAtMs: number;
}

/**
 * Spends `token` and returns it when it was outstanding and unexpired; null otherwise. The
 * successful unlink is the spend: a presented token is gone whatever happens next.
 *
 * Presenting is apart from proving so that a token can be spent before the plan it has to
 * match exists: see `confirmProof`.
 */
export function presentConfirmToken(
  dir: string,
  token: string,
  nowMs: number
): PresentedToken | null {
  const path = tokenPath(dir, token);
  const stored = readStored(path);

  if (!stored) {
    return null;
  }

  try {
    unlinkSync(path);
  } catch {
    // Another caller presented it first.
    return null;
  }

  if (nowMs >= stored.expiresAtMs) {
    return null;
  }

  return { bind: stored.bind, mintedAtMs: stored.mintedAtMs, presentedAtMs: nowMs };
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

/** Spends `token` and returns a proof when it was outstanding for exactly `binding`. */
export function consumeConfirmToken(
  dir: string,
  token: string,
  binding: ConfirmBinding,
  nowMs: number
): ConfirmProof | null {
  const presented = presentConfirmToken(dir, token, nowMs);

  return presented ? confirmProof(presented, binding) : null;
}
