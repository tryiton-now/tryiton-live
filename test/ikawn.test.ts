import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIkawnConnector, dataUriToFile, IKAWN_SDK_URL, loadIkawnSdk, type IkawnSdk } from "../src/ikawn";
import type { MediaConnectOptions } from "../src/media";

// A remote video track that is `muted` until its first frame arrives, like a browser's.
const remoteTrack = () => {
  const listeners: Record<string, Set<() => void>> = { unmute: new Set(), ended: new Set() };
  return {
    kind: "video",
    muted: true,
    addEventListener: (t: string, fn: () => void) => listeners[t]?.add(fn),
    removeEventListener: (t: string, fn: () => void) => listeners[t]?.delete(fn),
    firstFrame() {
      this.muted = false;
      [...listeners.unmute].forEach((fn) => fn());
    },
    end: () => [...listeners.ended].forEach((fn) => fn()),
  };
};

// Fake iKawn SDK: the test drives the remote stream and sees what the connector asked for.
const fakeSdk = ({ disconnectThrows = false } = {}) => {
  const state = {
    loadedFrom: [] as string[],
    clientOpts: undefined as any,
    connectOpts: undefined as any,
    sent: [] as unknown[],
    disconnected: 0,
    track: remoteTrack(),
  };
  const sdk: IkawnSdk = {
    prepareMirrorRuntime: async () => {},
    createMirrorClient: (opts) => {
      state.clientOpts = opts;
      return {
        connect: async (_stream, connectOpts) => {
          state.connectOpts = connectOpts;
          return {
            set: async (input) => void state.sent.push(input),
            disconnect: () => {
              state.disconnected++;
              if (disconnectThrows)
                throw new Error("already disconnected");
            },
          };
        },
      };
    },
  };
  const load = vi.fn(async (url: string) => {
    state.loadedFrom.push(url);
    return sdk;
  });
  return { state, load };
};

const cameraTrack = { kind: "video", clone: () => ({ kind: "video", stop: vi.fn() }) };
const camera = { getVideoTracks: () => [cameraTrack] } as unknown as MediaStream;
const IMAGE = "data:image/png;base64,iVBORw==";

const open = (load: (url: string) => Promise<IkawnSdk>, extra: Partial<MediaConnectOptions> = {}) => {
  const calls = { connected: 0, failures: [] as { message: string; busy: boolean }[], streams: 0 };
  const conn = createIkawnConnector(load)({
    provider: "ikawn",
    model: "ikawn-mirror",
    token: null,
    ikawn: { session: { sessionId: "ik1" } },
    camera,
    input: { prompt: "a coat", enhancePrompt: true, referenceImage: IMAGE },
    onRemoteStream: () => calls.streams++,
    onConnected: () => calls.connected++,
    onFailure: (e, { busy }) => calls.failures.push({ message: e.message, busy }),
    ...extra,
  });
  return { calls, conn };
};

const remoteStream = (track: unknown) => ({ getTracks: () => [track], getVideoTracks: () => [track] }) as unknown as MediaStream;

// Node 18 has no global File (browsers and Node 20+ do). Set once: afterEach unstubs vi.stubGlobal's.
if (typeof File === "undefined")
  (globalThis as { File?: unknown }).File = class extends Blob {
    constructor(
      bits: BlobPart[],
      public name: string,
      opts?: BlobPropertyBag,
    ) {
      super(bits, opts);
    }
  };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "MediaStream",
    class {
      constructor(public tracks: unknown[]) {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the iKawn connector", () => {
  it("connects with the session TryItOn's backend created, and the garment as a file", async () => {
    const { state, load } = fakeSdk();
    open(load);
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    expect(state.loadedFrom).toEqual([IKAWN_SDK_URL]);
    expect(await state.clientOpts.sessionProvider()).toEqual({ sessionId: "ik1" });
    expect(state.connectOpts.capability).toBe("tryon");
    expect(state.connectOpts.prompt).toBe("a coat");
    expect(state.connectOpts.referenceImage).toBeInstanceOf(File);
    expect(state.connectOpts.referenceImage.type).toBe("image/png");
  });

  it("streams a realtime editing prompt in edit mode, with its reference image only when there is one", async () => {
    const { state, load } = fakeSdk();
    const { conn } = open(load, { input: { prompt: "pink hair", referenceImage: null, appliedBy: "device" } });
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    expect(state.connectOpts.capability).toBe("video_edit");
    expect(state.connectOpts.prompt).toBe("pink hair");
    expect(state.connectOpts.referenceImage).toBeUndefined();

    conn.send({ prompt: "wear the cap from <Image1>", referenceImage: IMAGE, appliedBy: "device" });
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    const sent = state.sent[0] as { prompt: string; referenceImage: File };
    expect(sent.prompt).toBe("wear the cap from <Image1>");
    expect(sent.referenceImage).toBeInstanceOf(File);
  });

  it("loads the SDK from an override", async () => {
    const { state, load } = fakeSdk();
    open(load, { ikawnSdkUrl: "https://cdn.shop.test/mirror.js" });
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    expect(state.loadedFrom).toEqual(["https://cdn.shop.test/mirror.js"]);
  });

  it("reports connected (starts billing) on the first edited frame, not when the track appears", async () => {
    const { state, load } = fakeSdk();
    const { calls } = open(load);
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    state.connectOpts.onRemoteStream(remoteStream(state.track));
    expect(calls.streams).toBe(1);
    expect(calls.connected).toBe(0);

    state.track.firstFrame();
    expect(calls.connected).toBe(1);
  });

  it("fails unbilled when no edited frame arrives in time", async () => {
    const { state, load } = fakeSdk();
    const { calls } = open(load, { connectTimeoutMs: 5000 });
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    await vi.advanceTimersByTimeAsync(5000);

    expect(calls.connected).toBe(0);
    expect(calls.failures).toEqual([{ message: "No video from the live service. Please try again.", busy: false }]);
    expect(state.disconnected).toBe(1);
  });

  it("still reports the failure when the provider's disconnect throws", async () => {
    const { state, load } = fakeSdk({ disconnectThrows: true });
    const { calls } = open(load, { connectTimeoutMs: 5000 });
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    await vi.advanceTimersByTimeAsync(5000);

    expect(state.disconnected).toBe(1);
    expect(calls.failures).toHaveLength(1);
  });

  it("an ended remote track is a failure, busy when the provider said so", async () => {
    const { state, load } = fakeSdk();
    const { calls } = open(load);
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());
    state.connectOpts.onRemoteStream(remoteStream(state.track));
    state.track.firstFrame();

    state.clientOpts.onError({ message: "Too many sessions" });
    state.track.end();

    expect(calls.failures).toEqual([{ message: "Live connection lost: Too many sessions", busy: true }]);
  });

  it("a session missing from the connection fails at once", async () => {
    const { load } = fakeSdk();
    const { calls } = open(load, { ikawn: undefined });

    await vi.waitFor(() => expect(calls.failures).toHaveLength(1));
    expect(calls.failures[0].message).toMatch(/backup session/);
    expect(load).not.toHaveBeenCalled();
  });

  it("sends only the newest garment switch, after connecting", async () => {
    const { state, load } = fakeSdk();
    const { conn } = open(load);
    conn.send({ prompt: "older", enhancePrompt: true, referenceImage: IMAGE });
    conn.send({ prompt: "newer", enhancePrompt: true, referenceImage: IMAGE });

    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    expect((state.sent[0] as { prompt: string }).prompt).toBe("newer");
  });

  it("close disconnects without a failure", async () => {
    const { state, load } = fakeSdk();
    const { calls, conn } = open(load);
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());
    await Promise.resolve();

    conn.close();
    await vi.advanceTimersByTimeAsync(60000);

    expect(state.disconnected).toBe(1);
    expect(calls.failures).toEqual([]);
  });
});

describe("dataUriToFile", () => {
  it("decodes a data URI without fetching it", () => {
    const file = dataUriToFile("data:image/jpeg;base64,AAE=");
    expect(file.type).toBe("image/jpeg");
    expect(file.name).toBe("garment.jpeg");
    expect(file.size).toBe(2);
  });

  it("rejects anything else", () => {
    expect(() => dataUriToFile("https://example.test/a.jpg")).toThrow(/could not be read/);
  });
});

describe("the iKawn connector's diagnostics", () => {
  it("reports its own steps and the player's", async () => {
    const { state, load } = fakeSdk();
    const steps: string[] = [];
    open(load, { onStage: (step: string) => steps.push(step) });
    await vi.waitFor(() => expect(state.connectOpts).toBeDefined());

    state.clientOpts.onStage({ stage: "session_ready" });

    expect(steps).toEqual(["sdk_loaded", "session_ready"]);
  });
});

describe("loadIkawnSdk", () => {
  const PLAYER = "data:text/javascript,export const prepareMirrorRuntime = async () => { globalThis.__timeoutSeen = typeof AbortSignal.timeout; };";

  it("gives an older browser AbortSignal.timeout before the player runs, which calls it", async () => {
    const original = AbortSignal.timeout;
    delete (AbortSignal as any).timeout;
    try {
      await loadIkawnSdk(PLAYER);

      expect((globalThis as any).__timeoutSeen).toBe("function");
    } finally {
      (AbortSignal as any).timeout = original;
      delete (globalThis as any).__timeoutSeen;
    }
  });
});
