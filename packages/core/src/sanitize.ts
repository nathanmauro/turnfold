// Mandatory display sanitizer and egress redactor.
// Local clipboard preserves secrets verbatim but always strips terminal escape attacks.

const BIDI_CONTROLS_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;

/**
 * Strips terminal escape sequences (CSI including ESC[201~ bracketed-paste breakouts,
 * OSC including OSC 52 and OSC 8, DCS/SOS/PM/APC, 2-byte ESC), C0 controls except \n and \t,
 * C1 controls (0x80-0x9f), and Unicode bidi override/isolate controls.
 */
export function sanitizeDisplayText(input: string): string {
  if (!input) {
    return '';
  }

  let out = '';
  const len = input.length;
  let i = 0;

  while (i < len) {
    const code = input.charCodeAt(i);

    // 7-bit ESC sequence (0x1b)
    if (code === 0x1b) {
      const next = i + 1 < len ? input.charCodeAt(i + 1) : -1;

      // CSI: ESC [ params(0x30-0x3f)* intermediates(0x20-0x2f)* final(0x40-0x7e)
      if (next === 0x5b) {
        i += 2;

        while (i < len && input.charCodeAt(i) >= 0x30 && input.charCodeAt(i) <= 0x3f) {
          i += 1;
        }

        while (i < len && input.charCodeAt(i) >= 0x20 && input.charCodeAt(i) <= 0x2f) {
          i += 1;
        }

        if (i < len && input.charCodeAt(i) >= 0x40 && input.charCodeAt(i) <= 0x7e) {
          i += 1;
        }

        continue;
      }

      // OSC: ESC ] ... terminated by BEL (0x07), ST (ESC \), or C1 ST (0x9c)
      if (next === 0x5d) {
        i = skipOscBody(input, i + 2);
        continue;
      }

      // DCS (P), SOS (X), PM (^), APC (_): terminated by ST (ESC \) or C1 ST (0x9c)
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        i = skipStTerminated(input, i + 2);
        continue;
      }

      // Other 2-byte ESC sequences (ESC + 0x20..0x7e)
      if (next >= 0x20 && next <= 0x7e) {
        i += 2;
        continue;
      }

      // Lone ESC
      i += 1;
      continue;
    }

    // 8-bit CSI (0x9b)
    if (code === 0x9b) {
      i += 1;

      while (i < len && input.charCodeAt(i) >= 0x30 && input.charCodeAt(i) <= 0x3f) {
        i += 1;
      }

      while (i < len && input.charCodeAt(i) >= 0x20 && input.charCodeAt(i) <= 0x2f) {
        i += 1;
      }

      if (i < len && input.charCodeAt(i) >= 0x40 && input.charCodeAt(i) <= 0x7e) {
        i += 1;
      }

      continue;
    }

    // 8-bit OSC (0x9d)
    if (code === 0x9d) {
      i = skipOscBody(input, i + 1);
      continue;
    }

    // 8-bit DCS/SOS/PM/APC (0x90, 0x98, 0x9e, 0x9f)
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      i = skipStTerminated(input, i + 1);
      continue;
    }

    // Normalize CRLF -> LF and drop lone CR to prevent terminal line-overwrite spoofing
    if (code === 0x0d) {
      if (i + 1 < len && input.charCodeAt(i + 1) === 0x0a) {
        out += '\n';
        i += 2;
      } else {
        i += 1;
      }

      continue;
    }

    // Allow \t (0x09) and \n (0x0a); strip remaining C0 (0x00-0x1f), DEL (0x7f), C1 (0x80-0x9f)
    if (code === 0x09 || code === 0x0a) {
      out += input[i];
      i += 1;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }

    // Unicode bidi controls
    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c
    ) {
      i += 1;
      continue;
    }

    out += input[i];
    i += 1;
  }

  return out;
}

/**
 * `sanitizeDisplayText` for text that is shown on one line: a resource address, a summary, a
 * label. A line feed or a tab there could start a fake line of its own, so each becomes a
 * space.
 */
export function sanitizeDisplayLine(input: string): string {
  return sanitizeDisplayText(input).replace(/[\n\t]/g, ' ');
}

function skipOscBody(input: string, start: number): number {
  const len = input.length;
  let i = start;

  while (i < len) {
    const code = input.charCodeAt(i);

    if (code === 0x07 || code === 0x9c) {
      return i + 1;
    }

    if (code === 0x1b && i + 1 < len && input.charCodeAt(i + 1) === 0x5c) {
      return i + 2;
    }

    i += 1;
  }

  return len;
}

function skipStTerminated(input: string, start: number): number {
  const len = input.length;
  let i = start;

  while (i < len) {
    const code = input.charCodeAt(i);

    if (code === 0x9c) {
      return i + 1;
    }

    if (code === 0x1b && i + 1 < len && input.charCodeAt(i + 1) === 0x5c) {
      return i + 2;
    }

    i += 1;
  }

  return len;
}

export function hasEscapeSequences(input: string): boolean {
  if (!input) {
    return false;
  }

  if (BIDI_CONTROLS_RE.test(input)) {
    return true;
  }

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);

    if (code === 0x1b || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }

  return false;
}

export interface RedactionResult {
  readonly text: string;
  readonly redaction: 'applied' | 'none';
  readonly count: number;
}

const EGRESS_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly replace: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  {
    re: /(Authorization:\s*(?:Bearer|Basic|Token)\s+)[^\s'"]+/gi,
    replace: '$1[REDACTED]',
  },
  {
    re: /\b(sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    re: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
    replace: '[REDACTED_GH_TOKEN]',
  },
  {
    re: /\b(github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: '[REDACTED_GH_TOKEN]',
  },
  {
    re: /\b(AKIA[0-9A-Z]{16})\b/g,
    replace: '[REDACTED_AWS_KEY]',
  },
  {
    re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replace: '[REDACTED_SLACK_TOKEN]',
  },
  {
    re: /\b(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi,
    replace: '$1[REDACTED]$2',
  },
  {
    re: /\b([A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;'"]+)/gi,
    replace: '$1[REDACTED]',
  },
];

/**
 * Redacts high-confidence secrets and strips terminal escape sequences for external egress
 * (share links, exports, push notifications, spoken TTS). Local clipboard must NOT call this.
 */
export function redactForEgress(input: string): RedactionResult {
  let text = sanitizeDisplayText(input);
  let count = 0;

  for (const rule of EGRESS_PATTERNS) {
    const next = text.replace(rule.re, (...args) => {
      count += 1;

      if (rule.replace.includes('$1') || rule.replace.includes('$2')) {
        return rule.replace.replace(/\$(\d)/g, (_, idxStr: string) => {
          const group = args[Number(idxStr)];

          return typeof group === 'string' ? group : '';
        });
      }

      return rule.replace;
    });

    text = next;
  }

  return {
    text,
    redaction: count > 0 ? 'applied' : 'none',
    count,
  };
}
