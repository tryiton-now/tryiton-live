import { createLiveApi, DEFAULT_API_BASE_URL, type LiveApi } from "./api";
import { hasLiveVideo } from "./camera";
import { TryItOnLiveError } from "./errors";
import { showAiDisclosure } from "./disclosure";
import type { MediaConnection, MediaConnector } from "./media";
import { defaultViduSdkUrl, preloadLive, type PreloadOptions } from "./preload";
import { connectProvider, LIVE_PROVIDERS, normalizeConnection } from "./providers";
import { connectWithAutoRestart } from "./restart";
import { createConnectTrail, type ConnectTrail } from "./trail";
import type {
  ConnectOptions,
  EditInput,
  GarmentInput,
  IkawnConnection,
  LiveConnection,
  LiveEndReason,
  LiveEndResult,
  LiveGarment,
  LiveSessionSummary,
  LiveStartResponse,
  LiveStatus,
  StreamInput,
  ViduConnection,
} from "./types";

// Session engine: camera → WebRTC to the media provider → prepaid billing heartbeats every `secondsPerCredit`
// seconds while media flows → end. The server is the source of truth for the balance: a heartbeat answering
// { stop } ends the stream at once, and the stream never runs unbilled (two failed heartbeats end it).
// Mirrors the TryItOn web app's engine (tryiton/frontend/hooks/useLiveSessionCore.js).
// Backup stream: if the stream fails before its first frame, the same session switches to the other provider
// (POST .../failover with the providers this SDK plays; the server decides) and connects again, unbilled until the
// new stream's first frame. Once per session.
// Realtime editing: a session started with a prompt streams that prompt instead of a garment. setPrompt replaces it;
// the primary stream is changed by TryItOn's server, the backup by this SDK (`appliedBy`).

const MAX_HEARTBEAT_FAILURES = 2;
const HEARTBEAT_RETRY_MS = 2000;

/** Front camera at the model's native 16:9 (never portrait: browsers crop the sensor to match). */
const DEFAULT_CAMERA: MediaStreamConstraints = {
  audio: false,
  video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
};

export interface SessionDeps {
  api: LiveApi;
  connectMedia: MediaConnector;
  getCamera: () => Promise<MediaStream>;
  /** Where to listen for `pagehide`; null outside a browser. */
  pageEvents: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  /** The document, for `visibilitychange` (ends the stream when the page is hidden); null outside a browser. */
  visibility?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState"> | null;
  now: () => number;
  /** Start loading the streams' players (default: `preloadLive`). Tests pass a fake. */
  preload?: (opts: PreloadOptions) => void;
}

/**
 * Open the front camera the way live try-on wants it (1280×720, 30 fps). Call it **before** your server starts the
 * session: a permission prompt can take a while, and a started session holds a credit until it streams.
 * Pass the result as `{ camera }`; you own it then (stop its tracks when done).
 * @throws TryItOnLiveError `camera_denied` | `camera_unavailable`
 */
export const openCamera = async (): Promise<MediaStream> => {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia)
    throw new TryItOnLiveError("camera_unavailable", "This browser can't open a camera (it needs HTTPS and camera support).");
  try {
    return await navigator.mediaDevices.getUserMedia(DEFAULT_CAMERA);
  } catch (err: any) {
    const denied = err?.name === "NotAllowedError" || err?.name === "SecurityError";
    throw new TryItOnLiveError(denied ? "camera_denied" : "camera_unavailable", err?.message || "Couldn't open the camera.");
  }
};

// The primary stream joins with its RTC channel, the backup with the session our backend created. A provider this
// version doesn't know passes: its connector then fails and the session ends unbilled. Takes either response shape.
const hasMediaCredentials = (connection: LiveConnection | undefined) => {
  if (!connection)
    return false;
  const c = normalizeConnection(connection);
  if (c.provider === "primary")
    return !!(c.stream as ViduConnection | undefined)?.rtc?.token;
  if (c.provider === "backup")
    return !!(c.stream as IkawnConnection | undefined)?.session;

  return !!c.provider;
};

const assertStart = (start: LiveStartResponse) => {
  if (!start?.session?.id || !start.clientSecret || !hasMediaCredentials(start.connection))
    throw new TypeError("connectLiveTryOn needs the full response of POST /api/v1/live/sessions (session, clientSecret, connection).");
};

export class LiveTryOnSession {
  readonly sessionId: string;
  status: LiveStatus = "connecting";
  secondsLeft: number;

  private readonly start: LiveStartResponse;
  private readonly opts: ConnectOptions;
  private readonly deps: SessionDeps;
  private readonly startedAt: number;
  private readonly secondsPerCredit: number;
  // The steps of the current connect attempt (a failover starts a new one), sent when a stream fails to connect.
  private trail: ConnectTrail;
  private connection: LiveConnection;
  // The garment on screen, which a failover hands to the other provider.
  private garmentId: string | null;
  private input: StreamInput | null = null;
  // Bumped on every prompt change, so a failover in flight doesn't put back the prompt it reopened on.
  private editVersion = 0;
  private failedOver = false;
  // Bumped when the session switches provider, so a garment switch in flight across it can be sent again.
  private connectionVersion = 0;
  private camera: MediaStream | null = null;
  private ownsCamera = false;
  private media: MediaConnection | null = null;
  private hideDisclosure: (() => void) | null = null;
  private connected = false;
  private connectMs: number | null = null;
  private nextTickAt = 0;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatFailures = 0;
  // Ticks the server has settled; each heartbeat names the next one (seq), so a retry can't be charged twice.
  private settledTicks = 0;
  private ended: Promise<LiveEndResult> | null = null;
  private readonly onPageHide = () => this.unload();
  // A hidden page (another app, a locked phone) can't show the stream, and iOS pauses the camera: end it, unbilled
  // from here, instead of leaving it open until the server notices. `pagehide` alone misses an app switch on iOS.
  private readonly onVisibility = () => {
    if (this.deps.visibility?.visibilityState === "hidden" && !this.isEnded)
      void this.finish("hidden");
  };

  /** Use connectLiveTryOn(); the constructor is public for tests and advanced wiring only. */
  // A getter on purpose: callbacks flip `status` between awaits, so it must be re-read, not narrowed.
  private get isEnded(): boolean {
    return this.status === "ended";
  }

  // Started with a prompt (realtime editing) instead of a garment.
  private get isEdit(): boolean {
    return !!this.start.edit;
  }

  constructor(start: LiveStartResponse, opts: ConnectOptions, deps: SessionDeps) {
    assertStart(start);
    this.start = start;
    this.opts = opts;
    this.deps = deps;
    this.sessionId = start.session.id;
    this.secondsLeft = start.secondsLeft;
    this.secondsPerCredit = start.secondsPerCredit;
    this.startedAt = deps.now();
    this.trail = createConnectTrail(deps.now);
    this.connection = normalizeConnection(start.connection);
    this.garmentId = start.garment?.id || null;
  }

  /** Who streams it: "primary", or "backup" (started on it, or switched to it). */
  get provider(): string {
    return this.connection.provider;
  }

  /**
   * Open the camera and the stream. Resolves once edited frames flow (billing starts then); rejects with a
   * TryItOnLiveError if it never gets there, after ending the session server-side (an unstreamed session
   * gives its held credit back).
   */
  async open(): Promise<this> {
    this.deps.pageEvents?.addEventListener("pagehide", this.onPageHide);
    if (this.opts.endWhenHidden !== false)
      this.deps.visibility?.addEventListener("visibilitychange", this.onVisibility);
    // Not awaited: the download runs while the garment loads and the camera opens, which is the time the primary
    // stream's clock is already running.
    this.preloadPlayers();

    try {
      this.input = this.start.edit || (await this.firstGarmentInput());
      // A camera whose video track already ended (iOS stops it while the page is hidden) would stream black: open a
      // fresh one instead, which this session then owns and stops.
      if (this.opts.camera && hasLiveVideo(this.opts.camera))
        this.camera = this.opts.camera;
      else {
        this.camera = await this.deps.getCamera();
        this.ownsCamera = true;
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await this.finish("error", { error });
      throw error;
    }

    if (this.isEnded)
      throw new TryItOnLiveError("connect_failed", "The session ended before it connected.");

    return new Promise((resolve, reject) => this.connectMedia(resolve, reject));
  }

  // Start loading the players this session may stream on: its own, and the backup when the server says it may switch.
  private preloadPlayers() {
    const { provider, failover } = this.connection;
    this.deps.preload?.({
      primary: provider === "primary",
      backup: provider === "backup" || failover === "backup",
      apiBaseUrl: this.opts.apiBaseUrl,
      primarySdkUrl: this.opts.primarySdkUrl || this.opts.viduSdkUrl,
      backupSdkUrl: this.opts.backupSdkUrl || this.opts.ikawnSdkUrl,
    });
  }

  // Connect this.connection's media; settles open()'s promise.
  private connectMedia(resolve: (s: this) => void, reject: (e: Error) => void) {
    const { provider, model, token, stream } = this.connection;
    const backupSdkUrl = this.opts.backupSdkUrl || this.opts.ikawnSdkUrl;
    // A new attempt, a new trail: the failed one went to the server with its failover.
    const trail = (this.trail = createConnectTrail(this.deps.now));
    try {
      this.media = this.deps.connectMedia({
        provider,
        model,
        token,
        ...(stream && { stream }),
        viduSdkUrl: this.opts.primarySdkUrl || this.opts.viduSdkUrl || defaultViduSdkUrl(this.opts.apiBaseUrl || DEFAULT_API_BASE_URL),
        ...(backupSdkUrl && { ikawnSdkUrl: backupSdkUrl }),
        camera: this.camera as MediaStream,
        input: this.input as StreamInput,
        ...(this.opts.connectTimeoutMs != null && { connectTimeoutMs: this.opts.connectTimeoutMs }),
        onStage: (step) => trail.add(step),
        onRemoteStream: (stream) => this.opts.onStream?.(stream),
        // Serialized so the details survive log collectors that don't expand objects.
        ...(this.opts.debug && {
          log: (message: string, data?: unknown) =>
            console.debug("[tryiton-live]", message, typeof data === "string" || data === undefined ? (data ?? "") : JSON.stringify(data)),
        }),
        onConnected: () => {
          this.onConnected();
          resolve(this);
        },
        onFailure: (error, { busy }) => {
          const wrapped = new TryItOnLiveError(busy ? "busy" : "connect_failed", busy ? "The live service is at capacity. Try again in a moment." : error.message);
          if (!this.connected && this.canFailOver()) {
            void this.failOver(wrapped, resolve, reject);
            return;
          }
          const wasConnected = this.connected;
          void this.finish("error", { error: wrapped });
          if (!wasConnected)
            reject(wrapped);
        },
      });
    } catch (err) {
      // A connector that can't even start (an unknown provider): ask for the other stream, else end the session
      // unbilled.
      const error = new TryItOnLiveError("connect_failed", err instanceof Error ? err.message : String(err));
      if (!this.connected && this.canFailOver()) {
        void this.failOver(error, resolve, reject);
        return;
      }
      void this.finish("error", { error });
      reject(error);
    }
  }

  // Vidu's garment is set by the server: asking for the switch again is how it gets there. Best-effort.
  private resendGarment(garmentId: string) {
    if (!this.isEnded)
      this.deps.api.switchGarment(garmentId).catch(() => {});
  }

  // Asked even without `connection.failover`: a server that started the session for an older client still switches it
  // when this device says it plays the backup.
  private canFailOver(): boolean {
    return !this.failedOver && (!!this.garmentId || this.isEdit) && !this.isEnded;
  }

  // The stream failed before its first frame: switch this session to the other provider and connect again. Still
  // "connecting".
  private async failOver(streamError: TryItOnLiveError, resolve: (s: this) => void, reject: (e: Error) => void) {
    this.failedOver = true;
    this.media = null;
    const garmentId = this.garmentId as string;
    const editVersion = this.editVersion;
    // Why and how far the failed stream got: the server logs it (it only sees that no frame came).
    const report = { error: streamError.message, trail: this.trail.text() };
    let connection: LiveConnection;
    try {
      if (this.isEdit) {
        const moved = await this.deps.api.failoverEdit(LIVE_PROVIDERS, report);
        connection = normalizeConnection(moved.connection);
        // A prompt that changed meanwhile is newer than the one the server reopened on.
        if (this.editVersion === editVersion)
          this.input = moved.edit;
      } else
        connection = normalizeConnection(await this.deps.api.failover(garmentId, LIVE_PROVIDERS, report));
    } catch (err: any) {
      // No backup after all: report the stream's failure, or the backup being full.
      const error = err?.apiName === "LiveTryonBusy" ? new TryItOnLiveError("busy", "The live service is at capacity. Try again in a moment.") : streamError;
      void this.finish("error", { error });
      reject(error);
      return;
    }
    if (this.isEnded) {
      reject(new TryItOnLiveError("connect_failed", "The session ended before it connected."));
      return;
    }

    const from = this.connection.provider;
    this.connection = connection;
    this.connectionVersion += 1;
    // Switched to another garment while the failover was on its way: the new stream opened with the old one.
    if (!this.isEdit && this.garmentId !== garmentId)
      this.resendGarment(this.garmentId as string);
    this.opts.onFailover?.({ from, to: connection.provider, error: streamError });
    this.connectMedia(resolve, reject);
  }

  /**
   * Swap the garment on the running stream (same session, no reconnect). The garment must be prepared on your
   * account (POST /api/v1/live/garments).
   */
  async switchGarment(garmentId: string): Promise<LiveGarment> {
    if (this.isEnded)
      throw new TryItOnLiveError("connect_failed", "The session has ended.");
    const version = this.connectionVersion;
    const garment = await this.deps.api.switchGarment(garmentId);
    this.garmentId = garmentId;
    // The session failed over while this was on its way: the server may have taken it for the old provider.
    if (version !== this.connectionVersion)
      this.resendGarment(garmentId);
    if (garment.input)
      this.input = garment.input;
    // Vidu shows it from the server; iKawn takes it through its SDK.
    if (garment.input && !this.isEnded)
      this.media?.send(garment.input);

    return garment;
  }

  /**
   * Replace a realtime editing session's prompt on the running stream (no reconnect). Each prompt replaces the last
   * one: to combine edits, send them as one prompt. `images`: up to 2 reference ids from your server's
   * `uploadLiveReference`, named in the prompt as `<Image1>` and `<Image2>`. At most one prompt every 2 seconds.
   * Free. A prompt that isn't allowed rejects with `apiName` "PromptBlocked", and the stream keeps its last prompt.
   * @throws TryItOnLiveError `http_error` (apiName: PromptBlocked, PromptTooSoon, NotAnEditSession, ...)
   */
  async setPrompt(prompt: string, images?: string[]): Promise<EditInput> {
    if (this.isEnded)
      throw new TryItOnLiveError("connect_failed", "The session has ended.");
    const edit = await this.deps.api.setPrompt(prompt, images);
    this.editVersion += 1;
    this.input = edit;
    // The primary stream changed on the server; the backup takes the prompt from here.
    if (edit.appliedBy === "device" && !this.isEnded)
      this.media?.send(edit);

    return edit;
  }

  /** End the session (idempotent). Resolves with the final usage. */
  end(reason: LiveEndReason = "user"): Promise<LiveEndResult> {
    return this.finish(reason);
  }

  private async firstGarmentInput(): Promise<GarmentInput> {
    if (this.start.garment?.input)
      return this.start.garment.input;
    if (this.opts.garmentId) {
      const garment = await this.deps.api.switchGarment(this.opts.garmentId);
      this.garmentId = this.opts.garmentId;
      if (garment.input)
        return garment.input;
    }

    throw new TryItOnLiveError("garment_required", "Start the session with a garment_id, or pass { garmentId } to connectLiveTryOn.");
  }

  private setStatus(status: LiveStatus) {
    if (this.status === status)
      return;
    this.status = status;
    this.opts.onStatusChange?.(status);
  }

  private setSecondsLeft(seconds: number) {
    this.secondsLeft = Math.max(0, seconds);
    this.opts.onSecondsLeft?.(this.secondsLeft);
  }

  // The AI-disclosure label is up exactly while edited video is live.
  private showDisclosure() {
    const d = this.opts.disclosure;
    if (!d || this.hideDisclosure)
      return;
    const { container, ...opts } = "container" in d ? d : { container: d };
    this.hideDisclosure = showAiDisclosure(container, opts);
  }

  private onConnected() {
    if (this.connected || this.isEnded)
      return;
    this.connected = true;
    this.connectMs = this.deps.now() - this.startedAt;
    this.setStatus("live");
    this.showDisclosure();
    // Billing clock starts when media actually flows.
    this.nextTickAt = this.deps.now() + this.secondsPerCredit * 1000;
    this.heartbeatTimer = setTimeout(() => void this.heartbeat(), this.secondsPerCredit * 1000);
    this.countdownTimer = setInterval(() => this.setSecondsLeft(this.secondsLeft - 1), 1000);
  }

  private async heartbeat() {
    if (this.isEnded)
      return;
    try {
      const result = await this.deps.api.heartbeat(this.connectMs, this.settledTicks + 1);
      if (this.isEnded)
        return;
      this.heartbeatFailures = 0;
      if (result.stop) {
        await this.finish(result.reason || "error", { serverStopped: true, session: result.session || null });
        return;
      }
      if (typeof result.secondsLeft === "number")
        this.setSecondsLeft(result.secondsLeft);
      // The server's count wins: after a retry whose first attempt did land, the next heartbeat names the next tick.
      if (typeof result.ticks === "number")
        this.settledTicks = result.ticks;
      else
        this.settledTicks += 1; // a server that doesn't report ticks ignores seq anyway
      // Fixed cadence from connect (not from this response), so request time doesn't stretch each tick. Half a
      // tick minimum clears the server's burst guard when catching up after a retry.
      this.nextTickAt += this.secondsPerCredit * 1000;
      this.heartbeatTimer = setTimeout(() => void this.heartbeat(), Math.max(this.secondsPerCredit * 500, this.nextTickAt - this.deps.now()));
    } catch (err) {
      if (this.isEnded)
        return;
      this.heartbeatFailures += 1;
      if (this.heartbeatFailures >= MAX_HEARTBEAT_FAILURES) {
        const message = err instanceof Error ? err.message : String(err);
        await this.finish("error", { error: new TryItOnLiveError("heartbeat_failed", `Billing heartbeat failed: ${message}`) });
        return;
      }
      // A retry of a tick the server already counted is answered without a charge (same seq).
      this.heartbeatTimer = setTimeout(() => void this.heartbeat(), HEARTBEAT_RETRY_MS);
    }
  }

  private teardown() {
    if (this.heartbeatTimer)
      clearTimeout(this.heartbeatTimer);
    if (this.countdownTimer)
      clearInterval(this.countdownTimer);
    this.heartbeatTimer = null;
    this.countdownTimer = null;
    this.media?.close();
    this.media = null;
    this.hideDisclosure?.();
    this.hideDisclosure = null;
    if (this.ownsCamera)
      this.camera?.getTracks().forEach((t) => t.stop());
    this.deps.pageEvents?.removeEventListener("pagehide", this.onPageHide);
    this.deps.visibility?.removeEventListener("visibilitychange", this.onVisibility);
  }

  // Idempotent: tears down locally, then tells the server unless the server ended it.
  private finish(
    reason: LiveEndReason,
    { serverStopped = false, session = null, error = null }: { serverStopped?: boolean; session?: LiveSessionSummary | null; error?: Error | null } = {},
  ): Promise<LiveEndResult> {
    if (this.ended)
      return this.ended;
    this.teardown();
    this.setStatus("ended");

    this.ended = (async () => {
      let summary = session;
      if (!serverStopped)
        try {
          summary = await this.deps.api.end({
            reason,
            connected: this.connected,
            ...(this.connectMs != null && { connect_ms: this.connectMs }),
            ...(error && { error: error.message.slice(0, 300) }),
            ...this.trailBody(),
          });
        } catch {
          // Best-effort: the server's stale-session sweeper settles it.
        }
      const result: LiveEndResult = { reason, session: summary, error };
      this.opts.onEnd?.(result);

      return result;
    })();

    return this.ended;
  }

  // The connect steps, for a session that never streamed (the server keeps them to tell where it got stuck).
  private trailBody(): { trail?: string } {
    const trail = this.connected ? "" : this.trail.text();

    return trail ? { trail } : {};
  }

  // The page is going away: no awaiting, a keepalive request instead.
  private unload() {
    if (this.ended)
      return;
    this.teardown();
    this.setStatus("ended");
    this.deps.api.endOnUnload({
      reason: "unload",
      connected: this.connected,
      ...(this.connectMs != null && { connect_ms: this.connectMs }),
      ...this.trailBody(),
    });
    const result: LiveEndResult = { reason: "unload", session: null, error: null };
    this.ended = Promise.resolve(result);
    this.opts.onEnd?.(result);
  }
}

/**
 * Start streaming a live session your server created with `POST /api/v1/live/sessions`: live try-on (a garment) or
 * realtime editing (a prompt). Resolves once the edited video is live; rejects with a TryItOnLiveError otherwise.
 *
 * @example
 *   const start = await fetch("/my-server/live-session", { method: "POST" }).then((r) => r.json());
 *   const live = await connectLiveTryOn(start, { onStream: (s) => (video.srcObject = s), onEnd: console.log });
 *   await live.switchGarment(otherGarmentId);
 *   await live.end();
 *
 * With `autoRestart`, a session that ends with a failure is followed by a new one from `autoRestart.getStart`
 * (see `AutoRestartOptions`). The first connect still resolves or rejects as above.
 */
export function connectLiveTryOn(
  start: LiveStartResponse,
  opts: ConnectOptions = {},
  deps: Partial<SessionDeps> = {},
): Promise<LiveTryOnSession> {
  assertStart(start);
  if (opts.autoRestart)
    return connectWithAutoRestart(start, opts, {
      // Each session talks to the API with its own id and secret.
      createSession: (next, nextOpts, getCamera) => new LiveTryOnSession(next, nextOpts, resolveDeps(next, nextOpts, { ...deps, getCamera })),
      getCamera: deps.getCamera || openCamera,
      now: deps.now || (() => Date.now()),
    });

  const session = new LiveTryOnSession(start, opts, resolveDeps(start, opts, deps));

  return session.open();
}

const resolveDeps = (start: LiveStartResponse, opts: ConnectOptions, deps: Partial<SessionDeps>): SessionDeps => ({
  api:
    deps.api ||
    createLiveApi({ baseUrl: opts.apiBaseUrl || DEFAULT_API_BASE_URL, sessionId: start.session.id, secret: start.clientSecret }),
  connectMedia: deps.connectMedia || connectProvider,
  getCamera: deps.getCamera || openCamera,
  pageEvents: deps.pageEvents !== undefined ? deps.pageEvents : typeof window !== "undefined" ? window : null,
  visibility: deps.visibility !== undefined ? deps.visibility : typeof document !== "undefined" ? document : null,
  now: deps.now || (() => Date.now()),
  preload: deps.preload || preloadLive,
});
