import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InfraProviderError } from './provider.js';

/**
 * Runs a provider binary so that nothing which happens to this process can corrupt what the
 * binary is doing:
 *
 * - its own session and process group, so a terminal Ctrl-C or a hangup aimed at our group
 *   never reaches it by accident;
 * - stdout and stderr go to files, not pipes. A child writing to a pipe dies of SIGPIPE when
 *   its reader is killed, which would turn "the writer died" into "the apply died halfway";
 * - it resolves only when the child has exited, whatever was asked of it meanwhile.
 */

export interface IsolatedRunOptions {
  readonly env: NodeJS.ProcessEnv;
  /**
   * For work that changes nothing: aborting interrupts the child's group and kills it if it
   * has not exited `killAfterMs` later.
   */
  readonly cancel?: AbortSignal;
  /**
   * For work that changes infrastructure: aborting sends one SIGINT and then waits, however
   * long it takes. Never escalates.
   */
  readonly interrupt?: AbortSignal;
  readonly killAfterMs?: number;
  readonly onChild?: (pid: number) => void;
}

export interface IsolatedRunResult {
  /** Exit code, or 128 plus the signal number when a signal ended the child. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** `cancel` or `interrupt` was aborted while the child ran. */
  readonly stopped: boolean;
}

const DEFAULT_KILL_AFTER_MS = 10_000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGKILL: 9,
  SIGTERM: 15,
};

function readBounded(path: string): string {
  if (statSync(path).size > MAX_OUTPUT_BYTES) {
    throw new InfraProviderError('the provider wrote more output than the authority will read');
  }

  return readFileSync(path, 'utf8');
}

/** Signals the child's whole group: providers fork plugins that hold the real connections. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

export function runIsolated(
  binary: string,
  argv: readonly string[],
  opts: IsolatedRunOptions
): Promise<IsolatedRunResult> {
  // mkdtemp creates the directory 0700; provider output can hold secrets in clear.
  const logDir = mkdtempSync(join(tmpdir(), 'agentic-run-'));
  const outPath = join(logDir, 'stdout');
  const errPath = join(logDir, 'stderr');
  const outFd = openSync(outPath, 'wx', 0o600);
  const errFd = openSync(errPath, 'wx', 0o600);

  return new Promise<IsolatedRunResult>((resolve, reject) => {
    const child = spawn(binary, [...argv], {
      env: opts.env,
      detached: true,
      stdio: ['ignore', outFd, errFd],
    });

    // The child holds its own copies now.
    closeSync(outFd);
    closeSync(errFd);

    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onCancel = (): void => {
      if (child.pid === undefined) {
        return;
      }

      stopped = true;
      signalGroup(child.pid, 'SIGINT');

      const pid = child.pid;

      killTimer = setTimeout(
        () => signalGroup(pid, 'SIGKILL'),
        opts.killAfterMs ?? DEFAULT_KILL_AFTER_MS
      );
    };

    const onInterrupt = (): void => {
      if (child.pid === undefined) {
        return;
      }

      stopped = true;
      signalGroup(child.pid, 'SIGINT');
    };

    const detach = (): void => {
      clearTimeout(killTimer);
      opts.cancel?.removeEventListener('abort', onCancel);
      opts.interrupt?.removeEventListener('abort', onInterrupt);
    };

    child.once('error', (err) => {
      detach();
      rmSync(logDir, { recursive: true, force: true });
      reject(new InfraProviderError(`${binary} could not run: ${err.message}`));
    });

    child.once('spawn', () => {
      if (child.pid !== undefined) {
        opts.onChild?.(child.pid);
      }

      opts.cancel?.addEventListener('abort', onCancel, { once: true });
      opts.interrupt?.addEventListener('abort', onInterrupt, { once: true });

      // Aborted before the child existed: the listener would never fire.
      if (opts.cancel?.aborted) {
        onCancel();
      } else if (opts.interrupt?.aborted) {
        onInterrupt();
      }
    });

    child.once('close', (code, signal) => {
      detach();

      try {
        const signalled = signal === null ? 1 : 128 + (SIGNAL_NUMBERS[signal] ?? 0);

        resolve({
          code: code ?? signalled,
          stdout: readBounded(outPath),
          stderr: readBounded(errPath),
          stopped,
        });
      } catch (err) {
        reject(err);
      } finally {
        rmSync(logDir, { recursive: true, force: true });
      }
    });
  });
}
