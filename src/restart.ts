import { shareCamera } from "./camera";
import type { LiveErrorCode } from "./errors";
import type { LiveTryOnSession } from "./session";
import type { AutoRestartOptions, ConnectOptions, LiveEndReason, LiveEndResult, LiveStartResponse, LiveStatus } from "./types";

// Auto-restart for unattended screens: when a session ends with a failure, ask the integrator's server for a new start
// response (only it holds the API key) and connect that, with backoff and a cap on failures in a row. Each restart is
// a new session: its own id, secret, heartbeats and onEnd. The camera stays open across them.

export interface RestartPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RESTART_POLICY: RestartPolicy = { maxAttempts: 5, initialDelayMs: 2000, maxDelayMs: 60_000 };

/** A session that streamed this long was healthy: the failure count starts again after it. */
export const HEALTHY_STREAM_MS = 30_000;

// Restart only ends a new session can fix:
// - "error": the stream broke or never connected (the backup stream included), or billing heartbeats failed.
// - "stale": the server closed it after missed heartbeats (the device lost its network for a while).
// Never after:
// - "user", "idle": the app ended it. "unload", "hidden": the page is going away or can't show video.
// - "time_limit": the session ran its full length. Each shopper gets their own session from the app.
// - "out_of_credits", "budget": the server would refuse a new start for the same reason.
// - "superseded": a newer session for the same end user replaced it (another tab or screen). Taking it back would
//   make the two fight.
// - Unknown reasons a newer server may send: doing nothing is the safe default.
const RESTART_REASONS: ReadonlySet<LiveEndReason> = new Set(["error", "stale"]);

// Setup errors: the same camera and start would fail the same way again.
const SETUP_ERRORS: ReadonlySet<LiveErrorCode> = new Set(["camera_denied", "camera_unavailable", "garment_required"]);

/** Whether a session that ended like this gets a new one. */
export const isRestartableEnd = ({ reason, error }: Pick<LiveEndResult, "reason" | "error">): boolean => {
  const code = (error as { code?: LiveErrorCode } | null)?.code;

  return RESTART_REASONS.has(reason) && !(code && SETUP_ERRORS.has(code));
};

/** Exponential backoff: `initialDelayMs` for attempt 1, doubled per attempt, capped at `maxDelayMs`. */
export const restartDelayMs = (attempt: number, { initialDelayMs, maxDelayMs }: Pick<RestartPolicy, "initialDelayMs" | "maxDelayMs">): number =>
  Math.min(maxDelayMs, initialDelayMs * 2 ** Math.max(0, attempt - 1));

/**
 * The next restart after a failed session, or null to give up. `attempts`: restarts so far since the last healthy
 * session. A session that streamed for `HEALTHY_STREAM_MS` resets the count, so a kiosk that runs for hours isn't
 * one bad minute away from giving up; one that keeps dropping right after connecting still backs off.
 */
export const planRestart = (attempts: number, streamedMs: number, policy: RestartPolicy): { attempt: number; delayMs: number } | null => {
  const attempt = streamedMs >= HEALTHY_STREAM_MS ? 1 : attempts + 1;
  if (attempt > policy.maxAttempts)
    return null;

  return { attempt, delayMs: restartDelayMs(attempt, policy) };
};

export const restartPolicy = (o: AutoRestartOptions): RestartPolicy => ({
  maxAttempts: o.maxAttempts ?? DEFAULT_RESTART_POLICY.maxAttempts,
  initialDelayMs: o.initialDelayMs ?? DEFAULT_RESTART_POLICY.initialDelayMs,
  maxDelayMs: o.maxDelayMs ?? DEFAULT_RESTART_POLICY.maxDelayMs,
});

export interface RestartDeps {
  /** A session for this start response, not opened yet. Throws on an incomplete start response. */
  createSession: (start: LiveStartResponse, opts: ConnectOptions, getCamera: () => Promise<MediaStream>) => LiveTryOnSession;
  getCamera: () => Promise<MediaStream>;
  now: () => number;
}

const asError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));

/**
 * connectLiveTryOn with `autoRestart`: resolves with the first session once it's live, or rejects like
 * connectLiveTryOn. Every failed end after that (the first connect's included) starts a new session, handed over
 * through `onRestarted`, until a session ends for another reason, `maxAttempts` fail in a row, or `signal` aborts.
 */
export function connectWithAutoRestart(start: LiveStartResponse, opts: ConnectOptions, deps: RestartDeps): Promise<LiveTryOnSession> {
  const restart = opts.autoRestart as AutoRestartOptions;
  if (typeof restart.getStart !== "function")
    throw new TypeError("autoRestart needs getStart: a function that asks your server for a new start response.");

  const policy = restartPolicy(restart);
  // Used only when the app passed no camera, or its camera stopped: then the SDK owns this one until the chain ends.
  const camera = shareCamera(deps.getCamera);
  const { signal } = restart;
  let attempts = 0;
  let current: LiveTryOnSession | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = !!signal?.aborted;

  const stop = () => {
    stopped = true;
    if (timer)
      clearTimeout(timer);
    timer = null;
    signal?.removeEventListener("abort", onAbort);
    camera.release();
  };

  const onAbort = () => {
    const session = current;
    stop();
    void session?.end("user");
  };

  const schedule = (reason: LiveEndReason, error: Error | null, streamedMs: number) => {
    current = null;
    const next = planRestart(attempts, streamedMs, policy);
    if (!next) {
      stop();
      restart.onGiveUp?.({ attempts, reason, error });
      return;
    }
    attempts = next.attempt;
    restart.onRestarting?.({ attempt: next.attempt, delayMs: next.delayMs, reason, error });
    // The callback may have aborted.
    if (!stopped)
      timer = setTimeout(() => void restartNow(), next.delayMs);
  };

  const onSessionEnd = (session: LiveTryOnSession, result: LiveEndResult, liveAt: number | null) => {
    if (session !== current)
      return;
    if (stopped || !isRestartableEnd(result)) {
      stop();
      return;
    }
    schedule(result.reason, result.error, liveAt == null ? 0 : deps.now() - liveAt);
  };

  // The app's callbacks, plus the two the chain needs: when the session went live, and how it ended.
  const create = (next: LiveStartResponse): LiveTryOnSession => {
    let liveAt: number | null = null;
    const session = deps.createSession(
      next,
      {
        ...opts,
        onStatusChange: (status: LiveStatus) => {
          if (status === "live")
            liveAt = deps.now();
          opts.onStatusChange?.(status);
        },
        onEnd: (result) => {
          try {
            opts.onEnd?.(result);
          } finally {
            onSessionEnd(session, result, liveAt);
          }
        },
      },
      camera.get,
    );
    current = session;

    return session;
  };

  const restartNow = async () => {
    timer = null;
    const attempt = attempts;
    let next: LiveStartResponse;
    try {
      next = await restart.getStart();
    } catch (err) {
      if (!stopped)
        schedule("error", asError(err), 0);
      return;
    }

    if (stopped) {
      // Aborted while the app's server started it: end it, so it doesn't hold a credit until the server sweeps it.
      try {
        void deps.createSession(next, { apiBaseUrl: opts.apiBaseUrl }, camera.get).end("user");
      } catch {
        // Best-effort: an incomplete start response has nothing to end.
      }
      return;
    }

    let session: LiveTryOnSession;
    try {
      session = create(next);
    } catch (err) {
      // An incomplete start response (the app's server answered with an error body, say).
      schedule("error", asError(err), 0);
      return;
    }
    // A failed open is handled by its onEnd, which every ended session gets.
    session.open().then(
      () => {
        if (current === session && !stopped)
          restart.onRestarted?.(session, { attempt });
      },
      () => {},
    );
  };

  if (!stopped)
    signal?.addEventListener("abort", onAbort, { once: true });
  const first = create(start);

  return first.open().then(() => first);
}
