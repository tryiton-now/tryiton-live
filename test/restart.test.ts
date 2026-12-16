import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectLiveTryOn } from "../src/session";
import { DEFAULT_RESTART_POLICY, HEALTHY_STREAM_MS, isRestartableEnd, planRestart, restartDelayMs } from "../src/restart";
import { shareCamera } from "../src/camera";
import { TryItOnLiveError } from "../src/errors";
import type { LiveApi } from "../src/api";
import type { MediaConnectOptions } from "../src/media";
import type { LiveStartResponse } from "../src/types";

const INPUT = { prompt: "a blue shirt", enhancePrompt: true, referenceImage: "data:image/jpeg;base64,AA" };
const VIDU_CONNECTION = {
  provider: "vidu",
  model: "vidu-s2-editing",
  token: null,
  vidu: { rtc: { token: "rtc", userId: "u1" }, renderUid: "r1" },
} as const;

const startResponse = (id = "s1"): LiveStartResponse => ({
  session: { id, status: "active", endReason: null, seconds: 0, creditsCharged: 0, endUserId: null },
  clientSecret: `secret-${id}`,
  connection: VIDU_CONNECTION,
  secondsPerCredit: 5,
  maxSeconds: 900,
  secondsLeft: 900,
  garment: { id: "g1", category: "clothing", subcategory: "tops", description: null, input: INPUT },
});

type FakeMedia = { opts: MediaConnectOptions; closed: boolean };
let medias: FakeMedia[] = [];
const connectMedia = (opts: MediaConnectOptions) => {
  const m: FakeMedia = { opts, closed: false };
  medias.push(m);
  return { send: () => {}, close: () => (m.closed = true) };
};
const latest = () => medias[medias.length - 1];

// A camera whose tracks end when stopped; clones are separate streams over the same device.
type FakeCamera = MediaStream & { stopped: () => boolean; clones: FakeCamera[] };
const fakeCamera = (): FakeCamera => {
  const track = { readyState: "live", stop: vi.fn(() => (track.readyState = "ended")) };
  const clones: FakeCamera[] = [];
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
    clone: () => {
      const c = fakeCamera();
      clones.push(c);
      return c;
    },
    stopped: () => track.readyState === "ended",
    clones,
  };
  return stream as unknown as FakeCamera;
};

const fakeApi = (overrides: Partial<LiveApi> = {}) => {
  const ends: any[] = [];
  const api: LiveApi = {
    heartbeat: vi.fn(async () => ({ stop: false, secondsLeft: 100 })),
    switchGarment: vi.fn(async (id: string) => ({ id, category: "clothing", subcategory: "tops", description: null, input: INPUT })),
    end: vi.fn(async (body) => {
      ends.push(body);
      return { id: "s", status: "ended" as const, endReason: (body as any).reason, seconds: 0, creditsCharged: 0, endUserId: null };
    }),
    endOnUnload: vi.fn(),
    failover: vi.fn(async () => Promise.reject(Object.assign(new Error("No backup"), { apiName: "LiveFailoverRefused" }))),
    failoverEdit: vi.fn(async () => Promise.reject(new Error("No backup"))),
    setPrompt: vi.fn(),
    ...overrides,
  };
  return { api, ends };
};

const setup = (autoRestart: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  const { api, ends } = fakeApi();
  let n = 1;
  const getStart = vi.fn(async () => startResponse(`s${++n}`));
  const cameras: FakeCamera[] = [];
  const getCamera = vi.fn(async () => {
    const c = fakeCamera();
    cameras.push(c);
    return c;
  });
  const events: string[] = [];
  const restarted: any[] = [];
  const onEnd = vi.fn();
  const pending = connectLiveTryOn(
    startResponse("s1"),
    {
      onEnd,
      autoRestart: {
        getStart,
        onRestarting: (i: any) => events.push(`restarting ${i.attempt} ${i.delayMs} ${i.reason}`),
        onRestarted: (live: any, i: any) => {
          events.push(`restarted ${i.attempt}`);
          restarted.push(live);
        },
        onGiveUp: (i: any) => events.push(`gave up ${i.attempts}`),
        ...autoRestart,
      },
      ...extra,
    },
    { api, connectMedia, getCamera, pageEvents: null, now: () => Date.now() },
  );
  return { api, ends, getStart, getCamera, cameras, events, restarted, onEnd, pending };
};

// The latest stream fails: before its first frame it's a connect failure (the backup is refused in these tests).
const streamFails = () => latest().opts.onFailure(new Error("Live connection closed"), { busy: false });

beforeEach(() => {
  medias = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("isRestartableEnd", () => {
  it("restarts errors and stale sessions only", () => {
    for (const reason of ["error", "stale"])
      expect(isRestartableEnd({ reason, error: null })).toBe(true);
    for (const reason of ["user", "idle", "hidden", "unload", "time_limit", "out_of_credits", "budget", "superseded", "something_new"])
      expect(isRestartableEnd({ reason, error: null })).toBe(false);
  });

  it("doesn't restart setup errors that a new session would hit again", () => {
    expect(isRestartableEnd({ reason: "error", error: new TryItOnLiveError("connect_failed", "x") })).toBe(true);
    expect(isRestartableEnd({ reason: "error", error: new TryItOnLiveError("busy", "x") })).toBe(true);
    expect(isRestartableEnd({ reason: "error", error: new TryItOnLiveError("heartbeat_failed", "x") })).toBe(true);
    for (const code of ["camera_denied", "camera_unavailable", "garment_required"] as const)
      expect(isRestartableEnd({ reason: "error", error: new TryItOnLiveError(code, "x") })).toBe(false);
  });
});

describe("backoff", () => {
  it("doubles from the first delay up to the cap", () => {
    const policy = { initialDelayMs: 1000, maxDelayMs: 5000 };
    expect([1, 2, 3, 4, 5].map((a) => restartDelayMs(a, policy))).toEqual([1000, 2000, 4000, 5000, 5000]);
  });

  it("gives up after maxAttempts failures in a row", () => {
    const policy = { ...DEFAULT_RESTART_POLICY, maxAttempts: 2 };
    expect(planRestart(0, 0, policy)).toEqual({ attempt: 1, delayMs: 2000 });
    expect(planRestart(1, 0, policy)).toEqual({ attempt: 2, delayMs: 4000 });
    expect(planRestart(2, 0, policy)).toBeNull();
  });

  it("starts the count again after a session that streamed for a while", () => {
    expect(planRestart(4, HEALTHY_STREAM_MS, DEFAULT_RESTART_POLICY)).toEqual({ attempt: 1, delayMs: 2000 });
    expect(planRestart(4, HEALTHY_STREAM_MS - 1, DEFAULT_RESTART_POLICY)).toEqual({ attempt: 5, delayMs: 32_000 });
  });

  it("never gives up with maxAttempts Infinity", () => {
    expect(planRestart(1000, 0, { ...DEFAULT_RESTART_POLICY, maxAttempts: Infinity })).toEqual({ attempt: 1001, delayMs: 60_000 });
  });
});

describe("shareCamera", () => {
  it("opens the camera once and hands out clones", async () => {
    const cam = fakeCamera();
    const open = vi.fn(async () => cam);
    const shared = shareCamera(open);

    const a = await shared.get();
    a.getTracks().forEach((t) => t.stop());
    await shared.get();

    expect(open).toHaveBeenCalledTimes(1);
    expect(cam.stopped()).toBe(false);
    shared.release();
    expect(cam.stopped()).toBe(true);
  });

  it("stops a camera that opens after release", async () => {
    const cam = fakeCamera();
    let resolve!: (c: MediaStream) => void;
    const shared = shareCamera(() => new Promise((r) => (resolve = r)));
    const getting = shared.get();

    shared.release();
    resolve(cam);

    await expect(getting).rejects.toThrow();
    expect(cam.stopped()).toBe(true);
  });
});

describe("connectLiveTryOn with autoRestart", () => {
  it("starts a new session after a failure, keeping the camera open", async () => {
    const t = setup();
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    const first = await t.pending;
    await vi.advanceTimersByTimeAsync(60_000);

    streamFails();
    await vi.waitFor(() => expect(t.events).toEqual(["restarting 1 2000 error"]));
    expect(medias[0].closed).toBe(true);
    expect(first.status).toBe("ended");
    expect(t.onEnd).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(t.getStart).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(medias).toHaveLength(2));
    latest().opts.onConnected();
    await vi.waitFor(() => expect(t.events).toContain("restarted 1"));

    expect(t.restarted[0].sessionId).toBe("s2");
    expect(t.getCamera).toHaveBeenCalledTimes(1);
    expect(t.cameras[0].stopped()).toBe(false);
    // Each session streamed its own clone and stopped it at its end.
    expect(medias[1].opts.camera).toBe(t.cameras[0].clones[1]);
    expect(t.cameras[0].clones[0].stopped()).toBe(true);
  });

  it("doesn't restart a session the app ended, and stops the camera", async () => {
    const t = setup();
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    const live = await t.pending;

    await live.end();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(t.getStart).not.toHaveBeenCalled();
    expect(t.events).toEqual([]);
    expect(t.cameras[0].stopped()).toBe(true);
  });

  it("doesn't restart when the server stops the session for its time limit", async () => {
    const t = setup();
    (t.api.heartbeat as any).mockResolvedValue({ stop: true, reason: "time_limit", session: null });
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    await t.pending;

    await vi.advanceTimersByTimeAsync(5000);
    expect(t.onEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: "time_limit" }));
    await vi.advanceTimersByTimeAsync(120_000);

    expect(t.getStart).not.toHaveBeenCalled();
  });

  it("retries a failed first connect, backs off and gives up after maxAttempts", async () => {
    const t = setup({ maxAttempts: 2 });
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    streamFails();
    await expect(t.pending).rejects.toMatchObject({ code: "connect_failed" });
    await vi.waitFor(() => expect(t.events).toEqual(["restarting 1 2000 error"]));

    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(medias).toHaveLength(2));
    streamFails();
    await vi.waitFor(() => expect(t.events).toContain("restarting 2 4000 error"));

    // (vi.waitFor moves fake timers too, so exact waits are checked in the backoff tests above.)
    await vi.advanceTimersByTimeAsync(4000);
    await vi.waitFor(() => expect(medias).toHaveLength(3));
    streamFails();
    await vi.waitFor(() => expect(t.events).toContain("gave up 2"));

    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.getStart).toHaveBeenCalledTimes(2);
    expect(t.cameras.every((c) => c.stopped())).toBe(true);
  });

  it("counts a failing getStart as a failed attempt", async () => {
    const t = setup();
    t.getStart.mockRejectedValueOnce(new Error("server down"));
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    streamFails();
    await t.pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);

    await vi.waitFor(() => expect(t.events).toEqual(["restarting 1 2000 error", "restarting 2 4000 error"]));
    await vi.advanceTimersByTimeAsync(4000);
    await vi.waitFor(() => expect(medias).toHaveLength(2));
  });

  it("an incomplete start response counts as a failed attempt", async () => {
    const t = setup();
    t.getStart.mockResolvedValueOnce({ ok: false } as any);
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    streamFails();
    await t.pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);

    await vi.waitFor(() => expect(t.events).toEqual(["restarting 1 2000 error", "restarting 2 4000 error"]));
  });

  it("abort cancels a pending restart and releases the camera", async () => {
    const controller = new AbortController();
    const t = setup({ signal: controller.signal });
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    await t.pending;
    streamFails();
    await vi.waitFor(() => expect(t.events).toHaveLength(1));

    controller.abort();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(t.getStart).not.toHaveBeenCalled();
    expect(t.cameras[0].stopped()).toBe(true);
  });

  it("abort ends the live session as the user's", async () => {
    const controller = new AbortController();
    const t = setup({ signal: controller.signal });
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    const live = await t.pending;

    controller.abort();
    await vi.waitFor(() => expect(t.ends).toHaveLength(1));

    expect(t.ends[0]).toMatchObject({ reason: "user" });
    expect(live.status).toBe("ended");
    expect(t.cameras[0].stopped()).toBe(true);
  });

  it("ends a session that the server started while the app aborted", async () => {
    const controller = new AbortController();
    const t = setup({ signal: controller.signal });
    let answer!: (s: LiveStartResponse) => void;
    t.getStart.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    streamFails();
    await t.pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.getStart).toHaveBeenCalled();

    controller.abort();
    answer(startResponse("late"));
    await vi.waitFor(() => expect(t.ends).toHaveLength(2));

    expect(t.ends[1]).toMatchObject({ reason: "user", connected: false });
    expect(medias).toHaveLength(1);
  });

  it("uses the app's camera as is and leaves it running", async () => {
    const own = fakeCamera();
    const t = setup({}, { camera: own });
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    medias[0].opts.onConnected();
    await t.pending;
    streamFails();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    expect(medias[1].opts.camera).toBe(own);
    expect(t.getCamera).not.toHaveBeenCalled();
    expect(own.stopped()).toBe(false);
  });
});
