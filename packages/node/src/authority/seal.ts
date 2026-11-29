import type { ActionDescriptor, ActionRef } from '@nathanmauro/agentic-sdk-core';
import { canonicalJson, sha256Hex } from '../infra/planhash.js';

/**
 * The seal on a ref a surface issued: a digest of everything in the ref but the seal itself
 * and `confirmToken`, which is the one thing a caller adds.
 *
 * It is not a secret and it is not authority: a caller may write a ref of its own, with no
 * seal, and every ref goes through every gate either way. What it catches is a ref that
 * was issued and came back as something else. A client that decodes a ref into the fields
 * it knows and encodes it again drops what a newer server added, and what is left is a
 * well-formed request for something broader. With a seal that request does not match, and
 * the surface answers `bad_params` before anything runs.
 *
 * The digest is over the JSON value: key order and the spelling of a number do not count,
 * every property does, known to this build or not.
 */

const SCHEME = 'ae1';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sealFor(ref: Record<string, unknown>): string {
  const { seal: _seal, confirmToken: _token, ...sealed } = ref;

  return `${SCHEME}:${sha256Hex(canonicalJson(sealed))}`;
}

/** `ref` carrying the seal for what it says now. A seal it already had is replaced. */
export function sealRef<T extends object>(ref: T): T & { readonly seal: string } {
  const { seal: _seal, ...rest } = ref as Record<string, unknown>;

  return { ...rest, seal: sealFor(rest) } as T & { readonly seal: string };
}

/**
 * Why a ref that came back cannot be the one that was issued, or null when it has no seal
 * or the seal holds. `ref` is whatever arrived: it has not been validated yet.
 */
export function sealProblem(ref: unknown): string | null {
  if (!isObject(ref) || !Object.hasOwn(ref, 'seal')) {
    return null;
  }

  const { seal } = ref;

  if (typeof seal !== 'string' || !seal.startsWith(`${SCHEME}:`)) {
    return 'carries a seal this server could not have made';
  }

  return seal === sealFor(ref)
    ? null
    : 'is not the ref that was issued: send it back as it came, with only confirmToken added';
}

/** `actions` with every ref they carry sealed. */
export function sealActions(actions: readonly ActionDescriptor[]): ActionDescriptor[] {
  return actions.map((action) => {
    const { effect } = action;

    if (effect.kind !== 'invoke') {
      return action;
    }

    const ref: ActionRef = sealRef(effect.ref);

    return { ...action, effect: { ...effect, ref } };
  });
}
