import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectVidu } from "../src/vidu";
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
