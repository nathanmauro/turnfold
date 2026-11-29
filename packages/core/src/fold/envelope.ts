// Depth-aware offset-0 type prefilter and oversized-line envelope scanner.
// Never uses substring matching so quoted transcript text inside tool_result never triggers skips.

export const OVERSIZED_LINE_UNITS = 262_144;

export const KNOWN_BLOAT_TYPES = new Set<string>([
  'data-flow-records',
  'api-request',
  'api-request-blob',
  'api-request-shape',
]);

const MAX_SCALAR_UNITS = 8192;

function skipWhitespace(src: string, idx: number): number {
  const len = src.length;
  let i = idx;

  while (i < len) {
    const c = src.charCodeAt(i);

    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      i += 1;
    } else {
      break;
    }
  }

  return i;
}

/** Finds closing quote index of a JSON string starting at `openQuote`, or -1 if malformed. */
function findJsonStringEnd(src: string, openQuote: number): number {
  const len = src.length;
  let i = openQuote + 1;

  while (i < len) {
    const c = src.charCodeAt(i);

    if (c === 0x5c) {
      i += 2;
      continue;
    }

    if (c === 0x22) {
      return i;
    }

    i += 1;
  }

  return -1;
}

function decodeJsonStringSlice(src: string, openQuote: number, closeQuote: number): string | null {
  try {
    const parsed: unknown = JSON.parse(src.slice(openQuote, closeQuote + 1));

    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** Skips any JSON value starting at `start` (already trimmed of leading whitespace). Returns next index or -1. */
function skipJsonValue(src: string, start: number): number {
  const len = src.length;

  if (start >= len) {
    return -1;
  }

  const first = src.charCodeAt(start);

  if (first === 0x22) {
    const end = findJsonStringEnd(src, start);

    return end < 0 ? -1 : end + 1;
  }

  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = start;

    while (i < len) {
      const c = src.charCodeAt(i);

      if (c === 0x22) {
        const end = findJsonStringEnd(src, i);

        if (end < 0) {
          return -1;
        }

        i = end + 1;
        continue;
      }

      if (c === 0x7b || c === 0x5b) {
        depth += 1;
      } else if (c === 0x7d || c === 0x5d) {
        depth -= 1;

        if (depth === 0) {
          return i + 1;
        }
      }

      i += 1;
    }

    return -1;
  }

  // Primitive (number, true, false, null)
  let i = start;

  while (i < len) {
    const c = src.charCodeAt(i);

    if (
      c === 0x2c ||
      c === 0x7d ||
      c === 0x5d ||
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d
    ) {
      break;
    }

    i += 1;
  }

  return i > start ? i : -1;
}

/**
 * Depth-aware scanner reading ONLY a top-level `"type"` string property at JSON depth 1.
 * Returns `null` when malformed or uncertain so the caller falls through to full parse.
 */
export function scanTopLevelType(line: string): string | null {
  const len = line.length;
  let i = skipWhitespace(line, 0);

  if (i >= len || line.charCodeAt(i) !== 0x7b) {
    return null;
  }

  i = skipWhitespace(line, i + 1);

  if (i >= len || line.charCodeAt(i) === 0x7d) {
    return null;
  }

  while (i < len) {
    if (line.charCodeAt(i) !== 0x22) {
      return null;
    }

    const keyEnd = findJsonStringEnd(line, i);

    if (keyEnd < 0) {
      return null;
    }

    const isTypeKey = keyEnd - i === 5 && line.slice(i + 1, keyEnd) === 'type';

    i = skipWhitespace(line, keyEnd + 1);

    if (i >= len || line.charCodeAt(i) !== 0x3a) {
      return null;
    }

    i = skipWhitespace(line, i + 1);

    if (i >= len) {
      return null;
    }

    if (isTypeKey) {
      if (line.charCodeAt(i) !== 0x22) {
        return null;
      }

      const valEnd = findJsonStringEnd(line, i);

      if (valEnd < 0 || valEnd - i > 256) {
        return null;
      }

      return decodeJsonStringSlice(line, i, valEnd);
    }

    const afterVal = skipJsonValue(line, i);

    if (afterVal < 0) {
      return null;
    }

    i = skipWhitespace(line, afterVal);

    if (i >= len) {
      return null;
    }

    const sep = line.charCodeAt(i);

    if (sep === 0x7d) {
      return null;
    }

    if (sep !== 0x2c) {
      return null;
    }

    i = skipWhitespace(line, i + 1);
  }

  return null;
}

export interface OversizedToolUseRef {
  readonly id: string;
  readonly name: string;
  readonly command?: string;
  readonly description?: string;
}

export interface OversizedToolResultRef {
  readonly toolUseId: string;
  readonly isError: boolean;
  readonly contentUnits: number;
}

export interface OversizedEnvelope {
  readonly type: string;
  readonly uuid?: string;
  readonly parentUuid?: string | null;
  readonly logicalParentUuid?: string | null;
  readonly isSidechain?: boolean;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly timestamp?: string;
  readonly cwd?: string;
  readonly gitBranch?: string;
  readonly version?: string;
  readonly subtype?: string;
  readonly isMeta?: boolean;
  readonly isCompactSummary?: boolean;
  readonly isVisibleInTranscriptOnly?: boolean;
  readonly promptSource?: string;
  readonly originKind?: string;
  readonly apiBlockIndex?: number;
  readonly messageId?: string;
  readonly toolUses: readonly OversizedToolUseRef[];
  readonly toolResults: readonly OversizedToolResultRef[];
  readonly persistedOutputPath?: string;
  readonly persistedOutputSize?: number;
  readonly interrupted?: boolean;
  readonly backgroundTaskId?: string;
  readonly stdoutUnits?: number;
  readonly stderrUnits?: number;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly cache_read_input_tokens?: number;
    readonly cache_creation_input_tokens?: number;
  };
}

function parseSmallValue(src: string, start: number, end: number): unknown {
  if (end - start > MAX_SCALAR_UNITS) {
    return undefined;
  }

  try {
    return JSON.parse(src.slice(start, end));
  } catch {
    return undefined;
  }
}

function iterateJsonObject(
  src: string,
  objStart: number,
  objEnd: number,
  onProp: (key: string, valStart: number, valEnd: number) => void
): boolean {
  let i = skipWhitespace(src, objStart);

  if (i >= objEnd || src.charCodeAt(i) !== 0x7b) {
    return false;
  }

  i = skipWhitespace(src, i + 1);

  if (i < objEnd && src.charCodeAt(i) === 0x7d) {
    return true;
  }

  while (i < objEnd) {
    if (src.charCodeAt(i) !== 0x22) {
      return false;
    }

    const keyEnd = findJsonStringEnd(src, i);

    if (keyEnd < 0 || keyEnd >= objEnd) {
      return false;
    }

    const key = decodeJsonStringSlice(src, i, keyEnd);

    if (key === null) {
      return false;
    }

    i = skipWhitespace(src, keyEnd + 1);

    if (i >= objEnd || src.charCodeAt(i) !== 0x3a) {
      return false;
    }

    const valStart = skipWhitespace(src, i + 1);
    const valEnd = skipJsonValue(src, valStart);

    if (valEnd < 0 || valEnd > objEnd) {
      return false;
    }

    onProp(key, valStart, valEnd);

    i = skipWhitespace(src, valEnd);

    if (i >= objEnd) {
      return false;
    }

    const sep = src.charCodeAt(i);

    if (sep === 0x7d) {
      return true;
    }

    if (sep !== 0x2c) {
      return false;
    }

    i = skipWhitespace(src, i + 1);
  }

  return false;
}

function iterateJsonArray(
  src: string,
  arrStart: number,
  arrEnd: number,
  onElem: (elemStart: number, elemEnd: number) => void
): boolean {
  let i = skipWhitespace(src, arrStart);

  if (i >= arrEnd || src.charCodeAt(i) !== 0x5b) {
    return false;
  }

  i = skipWhitespace(src, i + 1);

  if (i < arrEnd && src.charCodeAt(i) === 0x5d) {
    return true;
  }

  while (i < arrEnd) {
    const elemStart = i;
    const elemEnd = skipJsonValue(src, elemStart);

    if (elemEnd < 0 || elemEnd > arrEnd) {
      return false;
    }

    onElem(elemStart, elemEnd);

    i = skipWhitespace(src, elemEnd);

    if (i >= arrEnd) {
      return false;
    }

    const sep = src.charCodeAt(i);

    if (sep === 0x5d) {
      return true;
    }

    if (sep !== 0x2c) {
      return false;
    }

    i = skipWhitespace(src, i + 1);
  }

  return false;
}

/**
 * Extracts DAG + message/tool envelope fields from an oversized (>256 KiB) JSONL line without
 * materializing huge base64 strings or multi-MB outputs in RAM. Returns null if malformed JSON.
 */
export function extractOversizedEnvelope(line: string): OversizedEnvelope | null {
  let type: string | undefined;
  let uuid: string | undefined;
  let parentUuid: string | null | undefined;
  let logicalParentUuid: string | null | undefined;
  let isSidechain: boolean | undefined;
  let agentId: string | undefined;
  let sessionId: string | undefined;
  let timestamp: string | undefined;
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let version: string | undefined;
  let subtype: string | undefined;
  let isMeta: boolean | undefined;
  let isCompactSummary: boolean | undefined;
  let isVisibleInTranscriptOnly: boolean | undefined;
  let promptSource: string | undefined;
  let originKind: string | undefined;
  let apiBlockIndex: number | undefined;
  let messageId: string | undefined;
  let persistedOutputPath: string | undefined;
  let persistedOutputSize: number | undefined;
  let interrupted: boolean | undefined;
  let backgroundTaskId: string | undefined;
  let stdoutUnits: number | undefined;
  let stderrUnits: number | undefined;
  let usage: OversizedEnvelope['usage'];

  const toolUses: OversizedToolUseRef[] = [];
  const toolResults: OversizedToolResultRef[] = [];

  const ok = iterateJsonObject(line, 0, line.length, (key, vs, ve) => {
    switch (key) {
      case 'type': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          type = v;
        }

        break;
      }

      case 'uuid': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          uuid = v;
        }

        break;
      }

      case 'parentUuid': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string' || v === null) {
          parentUuid = v;
        }

        break;
      }

      case 'logicalParentUuid': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string' || v === null) {
          logicalParentUuid = v;
        }

        break;
      }

      case 'isSidechain': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'boolean') {
          isSidechain = v;
        }

        break;
      }

      case 'agentId': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          agentId = v;
        }

        break;
      }

      case 'sessionId': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          sessionId = v;
        }

        break;
      }

      case 'timestamp': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          timestamp = v;
        }

        break;
      }

      case 'cwd': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          cwd = v;
        }

        break;
      }

      case 'gitBranch': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          gitBranch = v;
        }

        break;
      }

      case 'version': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          version = v;
        }

        break;
      }

      case 'subtype': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          subtype = v;
        }

        break;
      }

      case 'isMeta': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'boolean') {
          isMeta = v;
        }

        break;
      }

      case 'isCompactSummary': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'boolean') {
          isCompactSummary = v;
        }

        break;
      }

      case 'isVisibleInTranscriptOnly': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'boolean') {
          isVisibleInTranscriptOnly = v;
        }

        break;
      }

      case 'promptSource': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'string') {
          promptSource = v;
        }

        break;
      }

      case 'apiBlockIndex': {
        const v = parseSmallValue(line, vs, ve);

        if (typeof v === 'number') {
          apiBlockIndex = v;
        }

        break;
      }

      case 'origin': {
        const v = parseSmallValue(line, vs, ve);

        if (v && typeof v === 'object' && typeof (v as { kind?: unknown }).kind === 'string') {
          originKind = (v as { kind: string }).kind;
        }

        break;
      }

      case 'message': {
        if (line.charCodeAt(vs) !== 0x7b) {
          break;
        }

        iterateJsonObject(line, vs, ve, (mKey, mvs, mve) => {
          if (mKey === 'id') {
            const v = parseSmallValue(line, mvs, mve);

            if (typeof v === 'string') {
              messageId = v;
            }
          } else if (mKey === 'usage') {
            const v = parseSmallValue(line, mvs, mve);

            if (v && typeof v === 'object') {
              usage = v as OversizedEnvelope['usage'];
            }
          } else if (mKey === 'content' && line.charCodeAt(mvs) === 0x5b) {
            iterateJsonArray(line, mvs, mve, (es, ee) => {
              if (line.charCodeAt(es) !== 0x7b) {
                return;
              }

              let bType: string | undefined;
              let bId: string | undefined;
              let bName: string | undefined;
              let bToolUseId: string | undefined;
              let bIsError = false;
              let bContentUnits = 0;
              let bCommand: string | undefined;
              let bDesc: string | undefined;

              iterateJsonObject(line, es, ee, (bk, bvs, bve) => {
                if (bk === 'type') {
                  const v = parseSmallValue(line, bvs, bve);

                  if (typeof v === 'string') {
                    bType = v;
                  }
                } else if (bk === 'id') {
                  const v = parseSmallValue(line, bvs, bve);

                  if (typeof v === 'string') {
                    bId = v;
                  }
                } else if (bk === 'name') {
                  const v = parseSmallValue(line, bvs, bve);

                  if (typeof v === 'string') {
                    bName = v;
                  }
                } else if (bk === 'tool_use_id') {
                  const v = parseSmallValue(line, bvs, bve);

                  if (typeof v === 'string') {
                    bToolUseId = v;
                  }
                } else if (bk === 'is_error') {
                  const v = parseSmallValue(line, bvs, bve);

                  if (typeof v === 'boolean') {
                    bIsError = v;
                  }
                } else if (bk === 'content') {
                  bContentUnits = Math.max(0, bve - bvs - 2);
                } else if (bk === 'input' && line.charCodeAt(bvs) === 0x7b) {
                  iterateJsonObject(line, bvs, bve, (ik, ivs, ive) => {
                    if (ik === 'command') {
                      const v = parseSmallValue(line, ivs, ive);

                      if (typeof v === 'string') {
                        bCommand = v;
                      }
                    } else if (ik === 'description') {
                      const v = parseSmallValue(line, ivs, ive);

                      if (typeof v === 'string') {
                        bDesc = v;
                      }
                    }
                  });
                }
              });

              if (bType === 'tool_use' && bId && bName) {
                toolUses.push({
                  id: bId,
                  name: bName,
                  ...(bCommand !== undefined ? { command: bCommand } : {}),
                  ...(bDesc !== undefined ? { description: bDesc } : {}),
                });
              } else if (bType === 'tool_result' && bToolUseId) {
                toolResults.push({
                  toolUseId: bToolUseId,
                  isError: bIsError,
                  contentUnits: bContentUnits,
                });
              }
            });
          }
        });

        break;
      }

      case 'toolUseResult': {
        if (line.charCodeAt(vs) !== 0x7b) {
          break;
        }

        iterateJsonObject(line, vs, ve, (tk, tvs, tve) => {
          if (tk === 'persistedOutputPath') {
            const v = parseSmallValue(line, tvs, tve);

            if (typeof v === 'string') {
              persistedOutputPath = v;
            }
          } else if (tk === 'persistedOutputSize') {
            const v = parseSmallValue(line, tvs, tve);

            if (typeof v === 'number') {
              persistedOutputSize = v;
            }
          } else if (tk === 'interrupted') {
            const v = parseSmallValue(line, tvs, tve);

            if (typeof v === 'boolean') {
              interrupted = v;
            }
          } else if (tk === 'backgroundTaskId') {
            const v = parseSmallValue(line, tvs, tve);

            if (typeof v === 'string') {
              backgroundTaskId = v;
            }
          } else if (tk === 'stdout' && line.charCodeAt(tvs) === 0x22) {
            stdoutUnits = Math.max(0, tve - tvs - 2);
          } else if (tk === 'stderr' && line.charCodeAt(tvs) === 0x22) {
            stderrUnits = Math.max(0, tve - tvs - 2);
          }
        });

        break;
      }

      default:
        break;
    }
  });

  if (!ok || !type) {
    return null;
  }

  return {
    type,
    ...(uuid !== undefined ? { uuid } : {}),
    ...(parentUuid !== undefined ? { parentUuid } : {}),
    ...(logicalParentUuid !== undefined ? { logicalParentUuid } : {}),
    ...(isSidechain !== undefined ? { isSidechain } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(subtype !== undefined ? { subtype } : {}),
    ...(isMeta !== undefined ? { isMeta } : {}),
    ...(isCompactSummary !== undefined ? { isCompactSummary } : {}),
    ...(isVisibleInTranscriptOnly !== undefined ? { isVisibleInTranscriptOnly } : {}),
    ...(promptSource !== undefined ? { promptSource } : {}),
    ...(originKind !== undefined ? { originKind } : {}),
    ...(apiBlockIndex !== undefined ? { apiBlockIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    toolUses,
    toolResults,
    ...(persistedOutputPath !== undefined ? { persistedOutputPath } : {}),
    ...(persistedOutputSize !== undefined ? { persistedOutputSize } : {}),
    ...(interrupted !== undefined ? { interrupted } : {}),
    ...(backgroundTaskId !== undefined ? { backgroundTaskId } : {}),
    ...(stdoutUnits !== undefined ? { stdoutUnits } : {}),
    ...(stderrUnits !== undefined ? { stderrUnits } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** Strings longer than this are left out of a slim parse. */
export const SLIM_STRING_UNITS = 16_384;

const SLIM_HEAD_UNITS = 1024;
const SLIM_MAX_DEPTH = 256;

/**
 * A string an oversized line's slim parse left out: how long it is, in UTF-16 code units of
 * the decoded string, and how it starts.
 */
export class LargeString {
  constructor(
    readonly units: number,
    readonly head: string
  ) {}
}

const INVALID = Symbol('invalid');

/** The length of a string literal once decoded, counted without decoding it. */
function decodedUnits(src: string, openQuote: number, closeQuote: number): number {
  let units = 0;
  let i = openQuote + 1;

  while (i < closeQuote) {
    // `\uXXXX` is six characters for one unit; every other escape is two for one.
    if (src.charCodeAt(i) === 0x5c) {
      i += src.charCodeAt(i + 1) === 0x75 ? 6 : 2;
    } else {
      i += 1;
    }

    units += 1;
  }

  return units;
}

/** Decodes the start of a long string literal, backing off an escape the cut went through. */
function largeStringOf(src: string, openQuote: number, closeQuote: number): LargeString {
  const units = decodedUnits(src, openQuote, closeQuote);
  const cut = src.slice(openQuote + 1, openQuote + 1 + SLIM_HEAD_UNITS);

  for (let drop = 0; drop <= 6; drop++) {
    const decoded = decodeJsonStringSlice(
      `"${cut.slice(0, cut.length - drop)}"`,
      0,
      cut.length - drop + 1
    );

    if (decoded !== null) {
      return new LargeString(units, decoded);
    }
  }

  return new LargeString(units, '');
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // A plain assignment to `__proto__` would set the prototype, not a property.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function slimValue(src: string, start: number, end: number, depth: number): unknown {
  if (depth > SLIM_MAX_DEPTH) {
    return INVALID;
  }

  const first = src.charCodeAt(start);

  if (first === 0x22) {
    if (end - start - 2 > SLIM_STRING_UNITS) {
      return largeStringOf(src, start, end - 1);
    }

    return decodeJsonStringSlice(src, start, end - 1) ?? INVALID;
  }

  if (first === 0x7b) {
    const out: Record<string, unknown> = {};
    let valid = true;

    const closed = iterateJsonObject(src, start, end, (key, valStart, valEnd) => {
      const value = slimValue(src, valStart, valEnd, depth + 1);

      if (value === INVALID) {
        valid = false;
      } else {
        defineOwn(out, key, value);
      }
    });

    return closed && valid ? out : INVALID;
  }

  if (first === 0x5b) {
    const out: unknown[] = [];
    let valid = true;

    const closed = iterateJsonArray(src, start, end, (elemStart, elemEnd) => {
      const value = slimValue(src, elemStart, elemEnd, depth + 1);

      if (value === INVALID) {
        valid = false;
      } else {
        out.push(value);
      }
    });

    return closed && valid ? out : INVALID;
  }

  return parseSmallValue(src, start, end) ?? (src.slice(start, end) === 'null' ? null : INVALID);
}

/**
 * Parses an oversized line with every string over `SLIM_STRING_UNITS` replaced by a
 * `LargeString`, so a fold can read its shape without holding a multi-MB payload. The text
 * is checked as it is read: a line that is not one JSON object is null.
 */
export function slimOversizedLine(line: string): Record<string, unknown> | null {
  const start = skipWhitespace(line, 0);

  if (start >= line.length || line.charCodeAt(start) !== 0x7b) {
    return null;
  }

  const end = skipJsonValue(line, start);

  if (end < 0 || skipWhitespace(line, end) !== line.length) {
    return null;
  }

  const value = slimValue(line, start, end, 0);

  if (value === INVALID || !value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}
