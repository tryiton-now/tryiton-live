import type { AiDisclosureOptions } from "./disclosure";
import type { LiveTryOnSession } from "./session";

/** What the stream needs for one garment (from the start response or a switch). */
export interface GarmentInput {
  prompt: string;
  enhancePrompt: boolean;
  /** JPEG data URI. */
  referenceImage: string;
}

/**
 * A realtime editing prompt as the stream gets it (from the start response, a prompt change or a failover).
 * `appliedBy: "server"`: the primary stream, which TryItOn's server already changed. `"device"`: the backup stream,
 * which this SDK hands `prompt` and `referenceImage` to.
 */
export interface EditInput {
  prompt: string;
  /** JPEG data URI of the first reference image, for the backup stream; null otherwise. */
  referenceImage: string | null;
  appliedBy: "server" | "device";
}

/** What a stream connector is given: a garment (live try-on) or a prompt (realtime editing). */
export type StreamInput = GarmentInput | EditInput;

export interface LiveGarment {
  id: string;
  category: string;
  subcategory: string | null;
  description: string | null;
  input?: GarmentInput;
}

export interface LiveSessionSummary {
  id: string;
  status: "active" | "ended";
  endReason: string | null;
  /** Streamed seconds once ended; billed ticks (rounded up) while running. */
  seconds: number;
  creditsCharged: number;
  endUserId: string | null;
  /** "garment" (live try-on) or "edit" (realtime editing). */
  kind?: "garment" | "edit";
}

/** What the device joins a Vidu stream with (Aliyun RTC). */
export interface ViduConnection {
  rtc: { token: string; userId: string };
  /** The channel user that sends the edited video. */
  renderUid: string;
}

/** What the device joins an iKawn stream with: the session TryItOn's backend created (scoped, no account key). */
export interface IkawnConnection {
  session: Record<string, unknown>;
}

/** Where the device streams: from the start response, or from a failover. */
export interface LiveConnection {
  /** "primary" or "backup": the stream the session uses. (The older response shape names it after its engine.) */
  provider: "primary" | "backup" | (string & {});
  model: string;
  /** Always null now. Kept for code written against 0.4. */
  token: string | null;
  /** What the device joins. Opaque: it comes from your server's start response, pass it on unchanged. */
  stream?: ViduConnection | IkawnConnection | Record<string, unknown>;
  /**
   * "backup" when the server already knows this session may switch to the backup if the primary stream fails to
   * connect. The SDK asks for the switch either way (sending the streams it plays); the server decides.
   */
  failover?: "backup" | null;
  /** @deprecated The response shape of integrations that sent no `providers` or older codes. Read as `stream`. */
  vidu?: ViduConnection;
  /** @deprecated The response shape of integrations that sent no `providers` or older codes. Read as `stream`. */
  ikawn?: IkawnConnection;
  /** @deprecated The response shape of integrations that sent no `providers` or older codes. Read as `failover`. */
  backup?: "ikawn" | "vidu" | null;
}

/**
 * The body your server got back from `POST /api/v1/live/sessions`. Pass it to the browser as-is:
 * it carries only session-scoped credentials, never your API key.
 */
export interface LiveStartResponse {
  session: LiveSessionSummary;
  clientSecret: string;
  connection: LiveConnection;
  secondsPerCredit: number;
  maxSeconds: number;
  secondsLeft: number;
  garment?: LiveGarment | null;
  /** A realtime editing session's first prompt (the session was started with `prompt` instead of a garment). */
  edit?: EditInput;
}

export type LiveStatus = "connecting" | "live" | "ended";

/**
 * Why a session ended. Server-decided: `time_limit`, `out_of_credits`, `budget`, `stale`, `superseded`.
 * Client-decided: `user`, `idle`, `hidden`, `error`, `unload`.
 */
export type LiveEndReason =
  | "user"
  | "idle"
  | "hidden"
  | "error"
  | "unload"
  | "time_limit"
  | "out_of_credits"
  | "budget"
  | "stale"
  | "superseded"
  | (string & {});

export interface LiveEndResult {
  reason: LiveEndReason;
  /** Final usage, when the server answered. */
  session: LiveSessionSummary | null;
  error: Error | null;
}

export interface ConnectOptions {
  /**
   * Camera to send, ideally from `openCamera()` called before your server started the session. Default: opens the
   * front camera at 1280×720, 30 fps here (and stops it when the session ends).
   */
  camera?: MediaStream;
  /** Give up (unbilled) if no try-on video arrives within this many ms. Default: 30000 on the primary stream, 45000 on the backup. */
  connectTimeoutMs?: number;
  /** Default `https://tryiton.now/api/v1`. */
  apiBaseUrl?: string;
  /**
   * Where the primary stream loads its video engine from. Default: `/vendor/aliyun-rtc-sdk-7.1.9.js` on the
   * `apiBaseUrl` origin. Only loaded when a session streams on it.
   */
  primarySdkUrl?: string;
  /**
   * Where the backup stream loads its player from (an ES module). Default: its provider's hosted build. Only loaded
   * when a session streams on the backup.
   */
  backupSdkUrl?: string;
  /** @deprecated Use `primarySdkUrl`. */
  viduSdkUrl?: string;
  /** @deprecated Use `backupSdkUrl`. */
  ikawnSdkUrl?: string;
  /** Garment to start with when the start response carries none. */
  garmentId?: string;
  /** The try-on video. Attach it to a `<video autoplay playsinline muted>`. */
  onStream?: (stream: MediaStream) => void;
  /**
   * Show an "AI-modified video" label over the try-on video while it's live (EU AI Act Art. 50 disclosure). Pass the
   * element that contains your `<video>`, or `{ container, label, position }`. Recommended: if you leave it out, show
   * your own disclosure (see `showAiDisclosure`).
   */
  disclosure?: HTMLElement | (AiDisclosureOptions & { container: HTMLElement });
  /**
   * End the session (reason `hidden`) when the page is hidden: another tab, another app, a locked phone. Default true.
   * A hidden page can't show the video, and iOS pauses the camera, so the stream would only run (and bill) unseen.
   */
  endWhenHidden?: boolean;
  onStatusChange?: (status: LiveStatus) => void;
  /** The stream failed to connect and the session switched to the other stream (still connecting). */
  onFailover?: (info: { from: string; to: string; error: Error }) => void;
  /** Seconds the stream may still run, updated every second while live and on every heartbeat. */
  onSecondsLeft?: (seconds: number) => void;
  /** Called once, whoever ended it. With `autoRestart`, once per session. */
  onEnd?: (result: LiveEndResult) => void;
  /** Log media connection states and provider errors to the console (`[tryiton-live]`). */
  debug?: boolean;
  /**
   * Start a new session when one ends with a failure, for screens nobody watches (kiosks, mirrors). Off by default.
   * Only your server can start a session, so `getStart` asks it for a new start response.
   */
  autoRestart?: AutoRestartOptions;
}

/** Auto-restart: why the last session ended and when the next one starts. */
export interface LiveRestartInfo {
  /** Restarts since the last session that streamed for 30 s or more, this one included. */
  attempt: number;
  /** Wait before asking `getStart`. */
  delayMs: number;
  reason: LiveEndReason;
  error: Error | null;
}

/** Auto-restart stopped after `maxAttempts` failures in a row. */
export interface LiveGiveUpInfo {
  attempts: number;
  reason: LiveEndReason;
  error: Error | null;
}

export interface AutoRestartOptions {
  /**
   * Start a new session: ask your server, which calls `POST /api/v1/live/sessions` with its API key, and resolve with
   * the start response, as you would pass it to `connectLiveTryOn`. A rejection counts as a failed attempt.
   */
  getStart: () => Promise<LiveStartResponse>;
  /** Failed attempts in a row before giving up. Default 5. A session that streams for 30 s or more resets the count. */
  maxAttempts?: number;
  /** Wait before the first attempt, doubled after each failed one. Default 2000. */
  initialDelayMs?: number;
  /** Longest wait between attempts. Default 60000. */
  maxDelayMs?: number;
  /** Abort to stop for good: ends the current session (reason `user`) and cancels a pending restart. */
  signal?: AbortSignal;
  /** A session ended with a failure. A new one starts after `delayMs`. */
  onRestarting?: (info: LiveRestartInfo) => void;
  /** The new session is live. Use it from now on (`switchGarment`, `end`): the old one has ended. */
  onRestarted?: (live: LiveTryOnSession, info: { attempt: number }) => void;
  /** No more restarts: `maxAttempts` failed in a row. Show a fallback, or try again later with `connectLiveTryOn`. */
  onGiveUp?: (info: LiveGiveUpInfo) => void;
}
