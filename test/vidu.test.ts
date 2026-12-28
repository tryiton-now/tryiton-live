import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blockMicRequests, connectVidu, isSignalingFailure } from "../src/vidu";
import { connectProvider } from "../src/providers";

// Fake Alibaba Cloud RTC engine: the test fires its events.
let engine: any;
const makeEngine = () => {
  const handlers: Record<string, (...a: any[]) => unknown> = {};
  return {
    handlers,
    calls: [] as string[],
    on(name: string, fn: (...a: any[]) => unknown) {
      handlers[name] = fn;
    },
    off: vi.fn(),
    setChannelProfile: async () => {},
    setAudioOnlyMode: () => {},
    setDefaultSubscribeAllRemoteAudioStreams: () => {},
    setDefaultSubscribeAllRemoteVideoStreams: () => {},
    setCameraCapturerConfiguration: async () => {},
    joinChannel: vi.fn(async () => {}),
    publishLocalAudioStream: async () => {},
    switchCamera: vi.fn(async () => {}),
    publishLocalVideoStream: vi.fn(async () => {}),
    getVideoTrack: vi.fn(async () => remote),
    destroy: vi.fn(async () => {}),
  };
};

// The render user's video: `muted` until its first frame, like a browser's.
let remote: any;
const mutedTrack = () => {
  const listeners = new Set<() => void>();
  return {
    kind: "video",
    muted: true,
    addEventListener: (_t: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
    firstFrame() {
      this.muted = false;
      [...listeners].forEach((fn) => fn());
    },
  };
};

const sent = { stop: vi.fn() };
const camera = { getVideoTracks: () => [{ clone: () => sent }] } as unknown as MediaStream;
const VIDU = { rtc: { token: "rtc-token", userId: "device-1" }, renderUid: "render-1" };

const open = (extra = {}) => {
  const calls = { connected: 0, failures: [] as string[], streams: [] as MediaStream[] };
  const conn = (extra as any).connector?.(baseOpts(calls, extra)) ?? connectVidu(baseOpts(calls, extra));
  return { calls, conn };
};
const baseOpts = (calls: any, extra: object) => ({
  provider: "vidu",
  model: "vidu-s2-editing",
  token: null,
  vidu: VIDU,
  viduSdkUrl: "https://tryiton.test/vendor/aliyun-rtc-sdk-7.1.9.js",
  camera,
  input: { prompt: "p", enhancePrompt: true, referenceImage: "data:image/jpeg;base64,AA" },
  onRemoteStream: (s: MediaStream) => calls.streams.push(s),
  onConnected: () => calls.connected++,
  onFailure: (e: Error) => calls.failures.push(e.message),
  ...extra,
});

// Joined and publishing: the engine's async setup has run.
const joined = () => vi.waitFor(() => expect(engine.publishLocalVideoStream).toHaveBeenCalled());

beforeEach(() => {
  vi.useFakeTimers();
  engine = makeEngine();
  remote = mutedTrack();
  sent.stop.mockClear();
  vi.stubGlobal("window", { AliRtcEngine: { getInstance: () => engine } });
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

describe("connectVidu", () => {
  it("joins the channel and sends a clone of the camera track", async () => {
    open();
    await joined();

    expect(engine.joinChannel).toHaveBeenCalledWith("rtc-token", "device-1");
    expect(engine.switchCamera).toHaveBeenCalledWith(undefined, sent);
    expect(engine.publishLocalVideoStream).toHaveBeenCalledWith(true);
  });

  it("keeps the size the page opened its camera with: the engine may only change the frame rate", async () => {
    const own = { width: { ideal: 720 }, height: { ideal: 1280 } };
    const apply = vi.fn(async () => {});
    const clone = { stop: vi.fn(), applyConstraints: apply };
    const vertical = { getVideoTracks: () => [{ clone: () => clone, getConstraints: () => own }] };
    open({ camera: vertical });
    await joined();

    // What the engine does to the track it is handed.
    const handed = engine.switchCamera.mock.calls[0][1];
    await handed.applyConstraints({ width: 1280, height: 720, frameRate: 24 });

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({ ...own, frameRate: 24 });
  });

  it("reports connected (billing starts) only on the render user's first edited frame", async () => {
    const { calls } = open();
    await joined();

    await engine.handlers.videoSubscribeStateChanged("someone-else", 0, 3);
    await engine.handlers.videoSubscribeStateChanged("render-1", 0, 3);
    expect(calls.streams).toHaveLength(1);
    expect(calls.connected).toBe(0);

    remote.firstFrame();
    expect(calls.connected).toBe(1);
  });

  it("fails unbilled when no edited frame arrives in time, and lets the engine go", async () => {
    const { calls } = open({ connectTimeoutMs: 5000 });
    await joined();

    await vi.advanceTimersByTimeAsync(5000);

    expect(calls.failures).toEqual(["No video from the live service. Please try again."]);
    expect(engine.destroy).toHaveBeenCalled();
    expect(sent.stop).toHaveBeenCalled();
  });

  it("fails when the render user leaves", async () => {
    const { calls } = open();
    await joined();

    engine.handlers.remoteUserOffLineNotify("render-1");

    expect(calls.failures).toEqual(["Live connection closed"]);
  });

  it("fails clearly without the Vidu channel", async () => {
    const { calls } = open({ vidu: undefined });

    await vi.waitFor(() => expect(calls.failures).toEqual(["The live connection is missing its Vidu channel."]));
  });

  it("close() releases the engine and the cloned track; garments are the server's job", async () => {
    const { conn, calls } = open();
    await joined();

    conn.send(undefined as any);
    conn.close();

    expect(engine.destroy).toHaveBeenCalled();
    expect(sent.stop).toHaveBeenCalled();
    expect(calls.failures).toHaveLength(0);
  });
});

describe("connectProvider", () => {
  it("connects a Vidu connection with the Vidu connector", async () => {
    open({ connector: connectProvider });
    await joined();

    expect(engine.joinChannel).toHaveBeenCalledWith("rtc-token", "device-1");
  });
});

const SIGNALING = "signal error: code - -1; description - Signaling connect failed.";

// Each getInstance() hands out the next engine, like a destroyed singleton being created again.
const engineQueue = (...engines: any[]) => {
  const queue = [...engines];
  vi.stubGlobal("window", { AliRtcEngine: { getInstance: vi.fn(() => queue.shift()) } });
};
const failingJoin = (message = SIGNALING) => {
  const e = makeEngine();
  e.joinChannel = vi.fn(async () => {
    throw new Error(message);
  });
  return e;
};

describe("a join that can't reach the signaling server", () => {
  it("tries once more on a fresh engine, and the session never sees the first failure", async () => {
    const first = failingJoin();
    const second = makeEngine();
    engine = second;
    engineQueue(first, second);
    const steps: string[] = [];
    const { calls } = open({ onStage: (step: string) => steps.push(step) });

    await vi.advanceTimersByTimeAsync(1000);
    await joined();

    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(first.off).toHaveBeenCalled();
    expect(second.joinChannel).toHaveBeenCalledWith("rtc-token", "device-1");
    expect(calls.failures).toEqual([]);
    expect(steps).toEqual(["engine_loaded", "join_retry", "joined", "camera_sent"]);
  });

  it("fails, once, when the second try can't signal either", async () => {
    const first = failingJoin();
    const second = failingJoin();
    engineQueue(first, second);
    const { calls } = open();

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(calls.failures).toEqual([SIGNALING]));

    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(second.destroy).toHaveBeenCalledTimes(1);
    expect(sent.stop).toHaveBeenCalled();
  });

  it("does not retry any other failure", async () => {
    const only = failingJoin("token expired");
    engineQueue(only, makeEngine());
    const { calls } = open();

    await vi.waitFor(() => expect(calls.failures).toEqual(["token expired"]));

    expect((window as any).AliRtcEngine.getInstance).toHaveBeenCalledTimes(1);
  });

  it("does not join again when the session is closed during the wait", async () => {
    const first = failingJoin();
    const second = makeEngine();
    engineQueue(first, second);
    const { conn, calls } = open();
    await vi.advanceTimersByTimeAsync(10);
    expect(first.destroy).toHaveBeenCalledTimes(1);

    conn.close();
    await vi.advanceTimersByTimeAsync(2000);

    expect(second.joinChannel).not.toHaveBeenCalled();
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(calls.failures).toEqual([]);
  });

  it("recognizes the engine's signaling text and nothing else", () => {
    expect(isSignalingFailure(new Error(SIGNALING))).toBe(true);
    expect(isSignalingFailure(new Error("token expired"))).toBe(false);
    expect(isSignalingFailure(undefined)).toBe(false);
    expect(isSignalingFailure("Signaling connect failed")).toBe(false);
  });
});

describe("the connect steps", () => {
  it("reports the render user, the camera going out and the first frame", async () => {
    const steps: string[] = [];
    open({ onStage: (step: string) => steps.push(step) });
    await joined();

    engine.handlers.remoteUserOnLineNotify("someone-else");
    engine.handlers.remoteUserOnLineNotify("render-1");
    engine.handlers.videoPublishStateChanged(1, 2);
    engine.handlers.videoPublishStateChanged(2, 3);
    await engine.handlers.videoSubscribeStateChanged("render-1", 0, 3);
    remote.firstFrame();

    expect(steps).toEqual(["engine_loaded", "joined", "camera_sent", "render_joined", "camera_published", "video_subscribed", "first_frame"]);
  });
});

describe("the microphone", () => {
  let original: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    original = vi.fn(async () => ({}));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: original } });
  });

  it("is never requested while joining: the engine's default device call loses `audio`", async () => {
    const seen: string[] = [];
    engine.joinChannel = vi.fn(async () => {
      await navigator.mediaDevices.getUserMedia({ video: { width: 1280 }, audio: true });
      await navigator.mediaDevices.getUserMedia({ audio: true }).catch((err: Error) => seen.push(err.name));
    });
    const { conn } = open();
    await joined();

    expect(original).toHaveBeenCalledTimes(1);
    expect(original).toHaveBeenCalledWith({ video: { width: 1280 }, audio: false });
    expect(seen).toEqual(["NotFoundError"]);
    // Back to the browser's own function once the join is over.
    expect(navigator.mediaDevices.getUserMedia).toBe(original);
    conn.close();
  });

  it("is requested as the page asks once every guard is released", () => {
    const releaseA = blockMicRequests();
    const releaseB = blockMicRequests();
    releaseA();
    releaseA();
    expect(navigator.mediaDevices.getUserMedia).not.toBe(original);

    releaseB();
    expect(navigator.mediaDevices.getUserMedia).toBe(original);
  });
});
