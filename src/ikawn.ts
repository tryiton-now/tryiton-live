import { ensureAbortSignalHelpers } from "./abortSignal";
import { isBusy, isEditInput, onVideoFlowing, type MediaConnector } from "./media";
import type { IkawnConnection, StreamInput } from "./types";

// The iKawn Mirror connector (TryItOn's live backup stream). TryItOn's backend creates the iKawn session with its own
// account key and hands it over in `connection.ikawn.session`; iKawn's hosted SDK takes it from there: media over its
// own WebRTC bridge, heartbeats and credential renewal with the scoped token in that session, and garment switches.
// A realtime editing session streams in its "video_edit" mode: a prompt and an optional reference image.
// TryItOn's backend also ends the iKawn session when ours closes.
// Ported from the TryItOn web app's client (tryiton/frontend/lib/ikawnLiveClient.js).

/** iKawn serves its stable SDK build here and updates it in place (they ask integrators not to pin or bundle it). */
export const IKAWN_SDK_URL = "https://api.ikawn.com/sdk/mirror.js";
// From connect to the first edited frame (~8 s measured; more on a busy account).
export const IKAWN_CONNECT_TIMEOUT_MS = 45 * 1000;
// Shows up in iKawn's integration tracking (hostname + this id; no user data).
const APP_ID = "now.tryiton.live-web";

/** What the SDK module offers (only what this connector uses). */
export interface IkawnSdk {
  prepareMirrorRuntime(): Promise<void>;
  createMirrorClient(opts: {
    appId: string;
    sessionProvider: () => Promise<unknown>;
    queue: boolean;
    onError?: (error: { message?: string } | undefined) => void;
    onStage?: (info: { stage: string }) => void;
  }): {
    connect(
      stream: MediaStream,
      opts: {
        capability: "tryon" | "video_edit";
        referenceImage?: File;
        prompt: string;
        signal: AbortSignal;
        onRemoteStream: (stream: MediaStream) => void;
      },
    ): Promise<{ set(input: { referenceImage?: File; prompt: string }): Promise<unknown>; disconnect(): unknown }>;
  };
}

const loads = new Map<string, Promise<IkawnSdk>>();

/** Load iKawn's SDK once per page and URL, and prepare its runtime. Creates no session and bills nothing. */
export const loadIkawnSdk = (url: string): Promise<IkawnSdk> => {
  let load = loads.get(url);
  if (!load) {
    // Its player calls AbortSignal.timeout, which older browsers (and old Android WebViews) lack.
    ensureAbortSignalHelpers();
    load = (import(/* @vite-ignore */ /* webpackIgnore: true */ url) as Promise<IkawnSdk>)
      .then(async (sdk) => {
        await sdk.prepareMirrorRuntime();
        return sdk;
      })
      .catch((err) => {
        // A later session may retry (a blocked network, a page's CSP fixed meanwhile).
        loads.delete(url);
        throw err;
      });
    loads.set(url, load);
  }

  return load;
};

/** A data URI as the File the SDK takes for a reference image. Decoded here: a page's CSP may not allow data: fetches. */
export const dataUriToFile = (dataUri: string, name = "garment"): File => {
  const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUri || "");
  if (!match)
    throw new Error("The garment image could not be read.");
  const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  const type = match[1];

  return new File([bytes], `${name}.${type.split("/")[1] || "jpg"}`, { type });
};

// What the SDK's connect and set take for a garment or a prompt. A prompt's reference image is optional.
const sdkInput = (input: StreamInput): { referenceImage?: File; prompt: string } => {
  if (!isEditInput(input))
    return { referenceImage: dataUriToFile(input.referenceImage), prompt: input.prompt || "" };

  return { prompt: input.prompt, ...(input.referenceImage && { referenceImage: dataUriToFile(input.referenceImage, "reference") }) };
};

/** An iKawn connector that loads the SDK with `loadSdk` (tests pass a fake). */
export const createIkawnConnector =
  (loadSdk: (url: string) => Promise<IkawnSdk> = loadIkawnSdk): MediaConnector =>
  (opts) => {
    let live: Awaited<ReturnType<ReturnType<IkawnSdk["createMirrorClient"]>["connect"]>> | null = null;
    let closed = false;
    let reported = false;
    let lastError: string | null = null;
    let cancelFlowWait = () => {};
    let unwatchEnd = () => {};
    const abort = new AbortController();
    // A clone: the SDK's teardown may stop the track it was given, and the page's own preview keeps its camera.
    const sentTrack = opts.camera.getVideoTracks?.()[0]?.clone() || null;

    const teardown = () => {
      clearTimeout(noVideoTimer);
      cancelFlowWait();
      unwatchEnd();
      abort.abort();
      // The SDK ends the iKawn session on disconnect; TryItOn's backend ends it again when our session closes.
      // Best-effort, and a throw here must not keep the failure from being reported.
      try {
        Promise.resolve(live?.disconnect()).catch(() => {});
      } catch {
        // Already disconnected.
      }
      sentTrack?.stop();
    };

    const fail = (message: string) => {
      if (closed)
        return;
      closed = true;
      teardown();
      opts.onFailure(new Error(message), { busy: isBusy(lastError || message) });
    };

    // No edited frame in time: fail unbilled (the session ends as never streamed, so its hold is returned).
    const noVideoTimer = setTimeout(() => fail("No video from the live service. Please try again."), opts.connectTimeoutMs ?? IKAWN_CONNECT_TIMEOUT_MS);

    const watchRemote = (stream: MediaStream) => {
      const track = stream.getVideoTracks()[0];
      if (!track)
        return;
      cancelFlowWait();
      // Billing starts on the first edited frame, not when the track appears.
      cancelFlowWait = onVideoFlowing(track, () => {
        if (closed || reported)
          return;
        reported = true;
        clearTimeout(noVideoTimer);
        opts.onConnected();
      });
      // iKawn ending the stream (its balance, its watchdog, an outage) ends the remote track.
      unwatchEnd();
      const onEnded = () => fail(lastError ? `Live connection lost: ${lastError}` : "Live connection closed");
      track.addEventListener?.("ended", onEnded);
      unwatchEnd = () => track.removeEventListener?.("ended", onEnded);
    };

    // One garment change at a time (each takes a few seconds), and only the newest one waiting: a look the shopper
    // moved past is never sent.
    let sending = false;
    let pending: StreamInput | null = null;
    const flushSends = async () => {
      if (sending || !live || !pending)
        return;
      sending = true;
      while (pending && !closed) {
        const next = pending;
        pending = null;
        try {
          await live.set(sdkInput(next));
        } catch (err) {
          // Best-effort: the stream keeps the previous look; a later switch sends again.
          opts.log?.("garment switch failed", err instanceof Error ? err.message : String(err));
        }
      }
      sending = false;
    };

    (async () => {
      const session = (opts.stream as IkawnConnection | undefined)?.session || opts.ikawn?.session;
      if (!session)
        throw new Error("The live connection is missing its backup session.");
      if (!sentTrack)
        throw new Error("No camera video to send.");
      const sdk = await loadSdk(opts.ikawnSdkUrl || IKAWN_SDK_URL);
      if (closed)
        return;
      opts.onStage?.("sdk_loaded");
      const mirror = sdk.createMirrorClient({
        appId: APP_ID,
        onStage: ({ stage }) => opts.onStage?.(stage),
        // The session TryItOn's backend already created. The SDK calls this once per connect.
        sessionProvider: async () => session,
        queue: false,
        onError: (error) => {
          lastError = error?.message || null;
          opts.log?.("provider error", lastError);
        },
      });
      const conn = await mirror.connect(new MediaStream([sentTrack]), {
        capability: isEditInput(opts.input) ? "video_edit" : "tryon",
        ...sdkInput(opts.input),
        signal: abort.signal,
        onRemoteStream: (stream) => {
          opts.log?.("remote stream", stream.getTracks().map((t) => t.kind));
          if (closed)
            return;
          opts.onRemoteStream(stream);
          watchRemote(stream);
        },
      });
      if (closed)
        return void Promise.resolve(conn.disconnect()).catch(() => {});
      live = conn;
      opts.log?.("connection", "connected");
      void flushSends();
    })().catch((err) => {
      if (err?.name !== "AbortError")
        fail(lastError || err?.message || "Live connection failed");
    });

    return {
      send: (input) => {
        pending = input;
        void flushSends();
      },
      close: () => {
        if (closed)
          return;
        closed = true;
        teardown();
      },
    };
  };

/** iKawn connector, loading iKawn's hosted SDK. */
export const connectIkawn: MediaConnector = createIkawnConnector();
