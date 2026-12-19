// The backup stream's hosted player calls AbortSignal.timeout and AbortSignal.any, which older browsers lack (Chrome
// before 103/116, Safari before 16/17.4, and old Android WebViews, which are still common). On those the player fails at
// once with "AbortSignal.timeout is not a function" and the session has no backup. Installed only when missing.

const timeoutReason = (scope: any) =>
  typeof scope.DOMException === "function" ? new scope.DOMException("The operation timed out.", "TimeoutError") : undefined;

/**
 * Install `AbortSignal.timeout(ms)` and `AbortSignal.any(signals)` where the browser has none. Idempotent, and a no-op
 * without `AbortSignal`. `scope` is for tests.
 */
export function ensureAbortSignalHelpers(scope: any = globalThis): void {
  const Signal = scope.AbortSignal;
  if (!Signal)
    return;

  if (typeof Signal.timeout !== "function")
    Signal.timeout = (ms: number) => {
      const controller = new scope.AbortController();
      setTimeout(() => controller.abort(timeoutReason(scope)), ms);

      return controller.signal;
    };

  if (typeof Signal.any !== "function")
    Signal.any = (signals: Iterable<AbortSignal>) => {
      const controller = new scope.AbortController();
      const stops: Array<() => void> = [];
      const abort = (reason: unknown) => {
        stops.forEach((stop) => stop());
        controller.abort(reason);
      };

      for (const signal of signals) {
        if (signal.aborted) {
          abort((signal as any).reason);
          break;
        }
        const onAbort = () => abort((signal as any).reason);
        signal.addEventListener("abort", onAbort, { once: true });
        stops.push(() => signal.removeEventListener("abort", onAbort));
      }

      return controller.signal;
    };
}
