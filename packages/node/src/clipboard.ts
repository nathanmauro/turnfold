import { spawnSync } from 'node:child_process';

export interface ClipboardResult {
  readonly ok: boolean;
  readonly error?: string;
}

export type ClipboardRunner = (text: string) => ClipboardResult;

/** Copies text via macOS `pbcopy` using direct argv + stdin (zero shell interpolation). */
export function copyToClipboard(text: string, runner?: ClipboardRunner): ClipboardResult {
  if (runner) {
    return runner(text);
  }

  const res = spawnSync('pbcopy', [], {
    input: text,
    encoding: 'utf8',
  });

  if (res.error) {
    return { ok: false, error: res.error.message };
  }

  if (res.status !== 0) {
    return { ok: false, error: `pbcopy exited with code ${String(res.status)}` };
  }

  return { ok: true };
}
