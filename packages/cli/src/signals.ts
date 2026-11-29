/**
 * The signals that mean "stop": a terminal's Ctrl-C, a supervisor's SIGTERM, a closed
 * terminal's SIGHUP. Anything that can be mid-apply handles them the same way: the first
 * stops whatever has not claimed anything, a repeat asks the provider to stop at a safe
 * point, and none of them abandons a claimed apply.
 */

const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

export type StopSignal = keyof typeof STOP_SIGNALS;

export interface StopHandlers {
  /** The first stop signal. `number` is the signal number, for a `128 + n` exit code. */
  first(name: StopSignal, number: number): void;
  /** Every stop signal after the first. */
  again(name: StopSignal): void;
}

/** Installs the handlers and returns the function that removes them. */
export function onStopSignals(handlers: StopHandlers): () => void {
  let seen = false;

  const installed = (Object.keys(STOP_SIGNALS) as StopSignal[]).map((name) => {
    const listener = (): void => {
      if (seen) {
        handlers.again(name);

        return;
      }

      seen = true;
      handlers.first(name, STOP_SIGNALS[name]);
    };

    process.on(name, listener);

    return { name, listener };
  });

  return () => {
    for (const { name, listener } of installed) {
      process.removeListener(name, listener);
    }
  };
}
