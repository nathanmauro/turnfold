import type { Harness, SessionUri, SlotUri, StackUri } from './model.js';

const HARNESS_SET = new Set<string>(['claude', 'codex', 'antigravity']);

/** Strict identifier pattern: prevents path traversal, control bytes, and query/fragment injection. */
export const NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const SUBAGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FRAGMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,160}$/;
const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EPOCH_RE = /^[0-9]{1,20}$/;
const ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type SessionFragment =
  { readonly kind: 'item'; readonly id: string } | { readonly kind: 'turn'; readonly id: string };

export interface ParsedSessionUri {
  readonly harness: Harness;
  readonly nativeId: string;
  readonly subagentId?: string;
  readonly fragment?: SessionFragment;
}

export interface ParsedSlotUri {
  readonly machine: string;
  readonly addr: string;
  readonly bootEpoch?: string;
}

export type SurfaceId =
  'herdr_desktop' | 'herdr_phone' | 'blackbox_web' | 'codex_desktop' | 'claude_remote' | 'cli';

export interface SurfaceLinkContext {
  readonly origin?: string;
  readonly slotAddr?: string;
  readonly bridgeSessionId?: string;
}

export function isValidNativeId(id: string): boolean {
  if (!NATIVE_ID_RE.test(id)) {
    return false;
  }

  return id !== '.' && id !== '..' && !id.includes('..');
}

export function makeSessionUri(
  harness: Harness,
  nativeId: string,
  subagentId?: string,
  fragment?: SessionFragment
): SessionUri {
  if (!HARNESS_SET.has(harness)) {
    throw new Error(`Invalid harness: ${String(harness)}`);
  }

  if (!isValidNativeId(nativeId)) {
    throw new Error(`Invalid nativeId: ${nativeId}`);
  }

  let base = `agent://${harness}/${nativeId}`;

  if (subagentId !== undefined) {
    if (!SUBAGENT_ID_RE.test(subagentId) || subagentId.includes('..')) {
      throw new Error(`Invalid subagentId: ${subagentId}`);
    }

    base += `/sub/${subagentId}`;
  }

  if (fragment !== undefined) {
    if (!FRAGMENT_ID_RE.test(fragment.id)) {
      throw new Error(`Invalid fragment id: ${fragment.id}`);
    }

    base += `#${fragment.kind}=${fragment.id}`;
  }

  return base as SessionUri;
}

export function makeSlotUri(machine: string, addr: string, bootEpoch?: string): SlotUri {
  if (!MACHINE_RE.test(machine) || machine.includes('..')) {
    throw new Error(`Invalid machine: ${machine}`);
  }

  if (!ADDR_RE.test(addr) || addr.includes('..')) {
    throw new Error(`Invalid slot addr: ${addr}`);
  }

  if (bootEpoch !== undefined) {
    if (!EPOCH_RE.test(bootEpoch)) {
      throw new Error(`Invalid bootEpoch: ${bootEpoch}`);
    }

    return `herdr://${machine}@${bootEpoch}/${addr}` as SlotUri;
  }

  return `herdr://${machine}/${addr}` as SlotUri;
}

/** Pure language-only parser for agent://<harness>/<nativeId>[/sub/<agentId>][#item=<id>|#turn=<id>]. */
export function parseSessionUri(raw: string): ParsedSessionUri | null {
  if (typeof raw !== 'string' || !raw.startsWith('agent://')) {
    return null;
  }

  const withoutScheme = raw.slice('agent://'.length);

  if (withoutScheme.includes('?')) {
    return null;
  }

  const hashIdx = withoutScheme.indexOf('#');
  const pathPart = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const fragPart = hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1) : null;

  const segments = pathPart.split('/');

  if (segments.length !== 2 && segments.length !== 4) {
    return null;
  }

  const harness = segments[0];
  const nativeId = segments[1];

  if (!HARNESS_SET.has(harness) || !isValidNativeId(nativeId)) {
    return null;
  }

  let subagentId: string | undefined;

  if (segments.length === 4) {
    if (segments[2] !== 'sub') {
      return null;
    }

    const candidate = segments[3];

    if (!SUBAGENT_ID_RE.test(candidate) || candidate.includes('..')) {
      return null;
    }

    subagentId = candidate;
  }

  let fragment: SessionFragment | undefined;

  if (fragPart !== null) {
    // Reject combined fragments like #turn=...&item=...; only one fragment key is legal.
    if (fragPart.includes('&') || fragPart.includes('#')) {
      return null;
    }

    if (fragPart.startsWith('item=')) {
      const id = fragPart.slice('item='.length);

      if (!FRAGMENT_ID_RE.test(id)) {
        return null;
      }

      fragment = { kind: 'item', id };
    } else if (fragPart.startsWith('turn=')) {
      const id = fragPart.slice('turn='.length);

      if (!FRAGMENT_ID_RE.test(id)) {
        return null;
      }

      fragment = { kind: 'turn', id };
    } else {
      return null;
    }
  }

  const result: ParsedSessionUri = {
    harness: harness as Harness,
    nativeId,
  };

  if (subagentId !== undefined) {
    return fragment !== undefined ? { ...result, subagentId, fragment } : { ...result, subagentId };
  }

  return fragment !== undefined ? { ...result, fragment } : result;
}

export function formatSessionUri(parsed: ParsedSessionUri): SessionUri {
  return makeSessionUri(parsed.harness, parsed.nativeId, parsed.subagentId, parsed.fragment);
}

/** Pure language-only parser for herdr://<machine>[@<bootEpoch>]/<addr>. */
export function parseSlotUri(raw: string): ParsedSlotUri | null {
  if (typeof raw !== 'string' || !raw.startsWith('herdr://')) {
    return null;
  }

  const rest = raw.slice('herdr://'.length);

  if (rest.includes('?') || rest.includes('#')) {
    return null;
  }

  const slashIdx = rest.indexOf('/');

  if (slashIdx <= 0 || rest.indexOf('/', slashIdx + 1) >= 0) {
    return null;
  }

  const hostPart = rest.slice(0, slashIdx);
  const addr = rest.slice(slashIdx + 1);

  if (!ADDR_RE.test(addr) || addr.includes('..')) {
    return null;
  }

  const atIdx = hostPart.indexOf('@');

  if (atIdx >= 0) {
    const machine = hostPart.slice(0, atIdx);
    const bootEpoch = hostPart.slice(atIdx + 1);

    if (!MACHINE_RE.test(machine) || machine.includes('..') || !EPOCH_RE.test(bootEpoch)) {
      return null;
    }

    return { machine, addr, bootEpoch };
  }

  if (!MACHINE_RE.test(hostPart) || hostPart.includes('..')) {
    return null;
  }

  return { machine: hostPart, addr };
}

export function formatSlotUri(parsed: ParsedSlotUri): SlotUri {
  return makeSlotUri(parsed.machine, parsed.addr, parsed.bootEpoch);
}

/** Stack ids are path segments under the authority's state dir, so the shape is strict. */
export const STACK_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const STACK_URI_PREFIX = 'infra://stack/';

export function isValidStackId(id: string): boolean {
  return typeof id === 'string' && STACK_ID_RE.test(id);
}

export function makeStackUri(stack: string): StackUri {
  if (!isValidStackId(stack)) {
    throw new Error(`Invalid stack id: ${stack}`);
  }

  return `${STACK_URI_PREFIX}${stack}` as StackUri;
}

/** Returns the stack id, or null when `raw` is not a well-formed stack URI. */
export function parseStackUri(raw: string): string | null {
  if (typeof raw !== 'string' || !raw.startsWith(STACK_URI_PREFIX)) {
    return null;
  }

  const stack = raw.slice(STACK_URI_PREFIX.length);

  return isValidStackId(stack) ? stack : null;
}

/** Allowlist check for navigation targets before any surface opens them. */
export function isSafeNavigateUri(uri: string): boolean {
  if (typeof uri !== 'string' || uri.length === 0) {
    return false;
  }

  for (let i = 0; i < uri.length; i++) {
    const code = uri.charCodeAt(i);

    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }

  if (uri.startsWith('agent://')) {
    return parseSessionUri(uri) !== null;
  }

  if (uri.startsWith('herdr://')) {
    return parseSlotUri(uri) !== null;
  }

  return (
    uri.startsWith('https://') ||
    uri.startsWith('http://') ||
    uri.startsWith('codex://threads/') ||
    uri.startsWith('/#/')
  );
}

function stripTrailingSlash(origin: string): string {
  let end = origin.length;

  while (end > 0 && origin.charCodeAt(end - 1) === 47) {
    end -= 1;
  }

  return origin.slice(0, end);
}

/** Pure surface link formatter mapping canonical URIs to surface-specific routes or commands. */
export function formatSurfaceLink(
  uri: SessionUri | SlotUri,
  surface: SurfaceId,
  ctx: SurfaceLinkContext = {}
): string | null {
  const slot = parseSlotUri(uri);
  const session = slot ? null : parseSessionUri(uri);

  if (!slot && !session) {
    return null;
  }

  const origin = ctx.origin ? stripTrailingSlash(ctx.origin) : '';

  if (surface === 'cli') {
    return uri;
  }

  if (surface === 'herdr_desktop') {
    const addr = slot?.addr ?? ctx.slotAddr;

    if (!addr || !ADDR_RE.test(addr)) {
      return null;
    }

    return `herdr://local/${addr}`;
  }

  if (surface === 'herdr_phone') {
    const addr = slot?.addr ?? ctx.slotAddr;

    if (addr && ADDR_RE.test(addr)) {
      return `${origin}/#/t/${encodeURIComponent(addr)}`;
    }

    if (session) {
      const key = session.subagentId
        ? `${session.harness}:${session.nativeId}:sub:${session.subagentId}`
        : `${session.harness}:${session.nativeId}`;

      return `${origin}/#/session/${encodeURIComponent(key)}`;
    }

    return null;
  }

  if (surface === 'blackbox_web') {
    if (!session) {
      return null;
    }

    const base = `${origin}/?view=browse&session=${encodeURIComponent(session.nativeId)}`;

    if (session.fragment) {
      return `${base}#${session.fragment.kind}=${encodeURIComponent(session.fragment.id)}`;
    }

    return base;
  }

  if (surface === 'codex_desktop') {
    if (!session || session.harness !== 'codex') {
      return null;
    }

    return `codex://threads/${encodeURIComponent(session.nativeId)}`;
  }

  if (surface === 'claude_remote') {
    if (!session || session.harness !== 'claude' || !ctx.bridgeSessionId) {
      return null;
    }

    if (!isValidNativeId(ctx.bridgeSessionId)) {
      return null;
    }

    return `https://claude.ai/code/${encodeURIComponent(ctx.bridgeSessionId)}`;
  }

  return null;
}
