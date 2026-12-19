import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectLiveTryOn, LiveTryOnSession } from "../src/session";
import { createLiveApi } from "../src/api";
import type { LiveApi } from "../src/api";
import type { MediaConnectOptions } from "../src/media";
import type { LiveStartResponse } from "../src/types";

const INPUT = { prompt: "a blue shirt", enhancePrompt: true, referenceImage: "data:image/jpeg;base64,AA" };
const EDIT = { prompt: "turn the background into a beach", referenceImage: null, appliedBy: "server" as const };

// The response shape of integrations that sent no `providers` or the older codes (the SDK still reads it).
const VIDU_CONNECTION = {
  provider: "vidu",
  model: "vidu-s2-editing",
  token: null,
  backup: "ikawn",
  vidu: { rtc: { token: "rtc", userId: "u1" }, renderUid: "r1" },
} as const;
const IKAWN_CONNECTION = { provider: "ikawn", model: "ikawn-mirror", token: null, ikawn: { session: { sessionId: "ik1" } } } as const;

// What an integration that sends "primary" and "backup" gets back.
const PRIMARY_CONNECTION = {
  provider: "primary",
  model: "stream-primary",
  token: null,
  failover: "backup",
  stream: { rtc: { token: "rtc", userId: "u1" }, renderUid: "r1" },
} as const;
const BACKUP_CONNECTION = { provider: "backup", model: "stream-backup", token: null, stream: { session: { sessionId: "ik1" } } } as const;

const startResponse = (extra: Partial<LiveStartResponse> = {}): LiveStartResponse => ({
  session: { id: "s1", status: "active", endReason: null, seconds: 0, creditsCharged: 0, endUserId: null },
  clientSecret: "secret-1",
  connection: VIDU_CONNECTION,
  secondsPerCredit: 2,
  maxSeconds: 180,
  secondsLeft: 20,
  garment: { id: "g1", category: "clothing", subcategory: "tops", description: null, input: INPUT },
  ...extra,
});

// Fake media provider: the test decides when it connects or fails. `medias` keeps every connect (a failover connects
// twice); `media` is the latest.
type FakeMedia = { opts: MediaConnectOptions; sent: unknown[]; closed: boolean };
let media: FakeMedia | undefined;
let medias: FakeMedia[] = [];
const connectMedia = (opts: MediaConnectOptions) => {
  const m: FakeMedia = { opts, sent: [], closed: false };
  media = m;
  medias.push(m);
  return { send: (i: unknown) => m.sent.push(i), close: () => (m.closed = true) };
};

const fakeApi = (overrides: Partial<LiveApi> = {}) => {
  const calls = { heartbeat: 0, end: [] as unknown[], unload: [] as unknown[] };
  const api: LiveApi = {
    heartbeat: vi.fn(async () => {
      calls.heartbeat++;
      return { stop: false, secondsLeft: 18 };
    }),
    switchGarment: vi.fn(async (id: string) => ({ id, category: "clothing", subcategory: "tops", description: null, input: { ...INPUT, prompt: id } })),
    end: vi.fn(async (body) => {
      calls.end.push(body);
      return { id: "s1", status: "ended" as const, endReason: (body as any).reason, seconds: 4, creditsCharged: 2, endUserId: null };
    }),
    endOnUnload: vi.fn((body) => void calls.unload.push(body)),
    failover: vi.fn(async () => IKAWN_CONNECTION),
    failoverEdit: vi.fn(async () => ({ connection: IKAWN_CONNECTION, edit: { ...EDIT, appliedBy: "device" as const } })),
    setPrompt: vi.fn(async (prompt: string) => ({ prompt, referenceImage: null, appliedBy: "server" as const })),
    ...overrides,
  };
  return { api, calls };
};

const camera = () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream;

const connect = (api: LiveApi, opts = {}, start = startResponse(), pageEvents: any = null) =>
  connectLiveTryOn(start, opts, { api, connectMedia, getCamera: async () => camera(), pageEvents, now: () => Date.now() });

beforeEach(() => {
  media = undefined;
  medias = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("connectLiveTryOn", () => {
  it("resolves once media flows and starts heartbeats on the billing cadence", async () => {
    const { api, calls } = fakeApi();
    const statuses: string[] = [];
    const pending = connect(api, { onStatusChange: (s: string) => statuses.push(s) });
    await vi.waitFor(() => expect(media).toBeDefined());
    expect(media.opts.input).toEqual(INPUT);
    expect(media.opts.stream).toEqual(VIDU_CONNECTION.vidu);

    media.opts.onConnected();
    const live = await pending;
    expect(live.status).toBe("live");
    expect(statuses).toEqual(["live"]);

    await vi.advanceTimersByTimeAsync(1999);
    expect(calls.heartbeat).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.heartbeat).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.heartbeat).toBe(2);
    expect(live.secondsLeft).toBe(18);
  });

  it("names the next tick in each heartbeat, following the server's count after a retry", async () => {
    const seqs: number[] = [];
    let attempt = 0;
    const { api } = fakeApi({
      heartbeat: vi.fn(async (_ms: number | null, seq: number) => {
        seqs.push(seq);
        attempt++;
        // The 2nd request times out client-side although the server settled tick 2.
        if (attempt === 2)
          throw new Error("timeout");
        return { stop: false, secondsLeft: 18, ticks: attempt === 3 ? 2 : seq };
      }),
    });
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());
    media!.opts.onConnected();
    await pending;

    await vi.advanceTimersByTimeAsync(2000); // tick 1
    await vi.advanceTimersByTimeAsync(2000); // tick 2 fails
    await vi.advanceTimersByTimeAsync(2000); // retry of tick 2: server says already 2 settled
    await vi.advanceTimersByTimeAsync(2000); // tick 3

    expect(seqs.slice(0, 4)).toEqual([1, 2, 2, 3]);
  });

  it("ends without calling /end when a heartbeat says stop", async () => {
    const summary = { id: "s1", status: "ended" as const, endReason: "out_of_credits", seconds: 6, creditsCharged: 3, endUserId: null };
    const { api, calls } = fakeApi({ heartbeat: vi.fn(async () => ({ stop: true, reason: "out_of_credits", session: summary })) });
    const onEnd = vi.fn();
    const pending = connect(api, { onEnd });
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    const live = await pending;

    await vi.advanceTimersByTimeAsync(2000);

    expect(live.status).toBe("ended");
    expect(media.closed).toBe(true);
    expect(calls.end).toHaveLength(0);
    expect(onEnd).toHaveBeenCalledWith({ reason: "out_of_credits", session: summary, error: null });
  });

  it("never streams unbilled: two failed heartbeats end the session", async () => {
    const { api, calls } = fakeApi({ heartbeat: vi.fn(async () => Promise.reject(new Error("offline"))) });
    const onEnd = vi.fn();
    const pending = connect(api, { onEnd });
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    await pending;

    await vi.advanceTimersByTimeAsync(2000); // first failure → retry in 2 s
    expect(onEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000); // second failure → end

    expect(media.closed).toBe(true);
    expect((calls.end[0] as any).reason).toBe("error");
    expect(onEnd.mock.calls[0][0].error.code).toBe("heartbeat_failed");
  });

  it("switches garments on the running stream", async () => {
    const { api } = fakeApi();
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    const live = await pending;

    const garment = await live.switchGarment("g2");

    expect(api.switchGarment).toHaveBeenCalledWith("g2");
    expect(garment.id).toBe("g2");
    expect(media.sent).toEqual([{ ...INPUT, prompt: "g2" }]);
  });

  it("end() is idempotent and reports usage", async () => {
    const { api, calls } = fakeApi();
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    const live = await pending;

    const [a, b] = await Promise.all([live.end(), live.end()]);

    expect(a).toBe(b);
    expect(calls.end).toHaveLength(1);
    expect(calls.end[0]).toMatchObject({ reason: "user", connected: true });
    expect(a.session?.creditsCharged).toBe(2);
  });

  it("a connect failure with no backup rejects and ends the session as never streamed", async () => {
    const refused = Object.assign(new Error("No backup"), { apiName: "LiveFailoverRefused" });
    const { api, calls } = fakeApi({ failover: vi.fn(async () => Promise.reject(refused)) });
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());

    media.opts.onFailure(new Error("Session limit reached"), { busy: true });

    await expect(pending).rejects.toMatchObject({ code: "busy" });
    expect(calls.end[0]).toMatchObject({ reason: "error", connected: false });
  });

  it("fetches the first garment when the start response has none", async () => {
    const { api } = fakeApi();
    const pending = connect(api, { garmentId: "g9" }, startResponse({ garment: null }));
    await vi.waitFor(() => expect(media).toBeDefined());

    expect(api.switchGarment).toHaveBeenCalledWith("g9");
    expect(media.opts.input.prompt).toBe("g9");
    media.opts.onConnected();
    await pending;
  });

  it("without any garment it rejects before opening the camera and frees the session", async () => {
    const { api, calls } = fakeApi();

    await expect(connect(api, {}, startResponse({ garment: null }))).rejects.toMatchObject({ code: "garment_required" });
    expect(calls.end[0]).toMatchObject({ reason: "error", connected: false });
  });

  it("ends with a keepalive request when the page is hidden for good", async () => {
    const listeners: Record<string, () => void> = {};
    const pageEvents = { addEventListener: (t: string, fn: () => void) => (listeners[t] = fn), removeEventListener: vi.fn() };
    const { api, calls } = fakeApi();
    const onEnd = vi.fn();
    const pending = connect(api, { onEnd }, startResponse(), pageEvents);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    await pending;

    listeners.pagehide();

    expect(calls.unload[0]).toMatchObject({ reason: "unload", connected: true });
    expect(calls.end).toHaveLength(0);
    expect(media.closed).toBe(true);
    expect(onEnd).toHaveBeenCalledWith({ reason: "unload", session: null, error: null });
  });

  it("rejects a start response without session credentials", () => {
    const { api } = fakeApi();
    expect(() => connect(api, {}, { session: { id: "s1" } } as any)).toThrow(TypeError);
  });
});

describe("the backup stream", () => {
  const withBackup = (extra: Partial<LiveStartResponse> = {}) => startResponse(extra);
  const primaryFails = () => medias[0].opts.onFailure(new Error("Live connection closed"), { busy: false });

  it("asks for the other stream when this version can't play the one the server picked", async () => {
    const { api, calls } = fakeApi();
    let first = true;
    const picky = (opts: MediaConnectOptions) => {
      if (first) {
        first = false;
        throw new Error("Unsupported live provider: newstream");
      }
      return connectMedia(opts);
    };
    const pending = connectLiveTryOn(withBackup(), {}, { api, connectMedia: picky, getCamera: async () => camera(), pageEvents: null, now: () => Date.now() });
    await vi.waitFor(() => expect(media).toBeDefined());

    expect(api.failover).toHaveBeenCalledWith("g1", ["primary", "backup"], expect.any(Object));
    expect(media!.opts.provider).toBe("backup");
    expect(calls.end).toHaveLength(0);
    media!.opts.onConnected();
    expect((await pending).provider).toBe("backup");
  });

  it("switches the same session to the backup when the primary fails to connect, unbilled until its first frame", async () => {
    const { api, calls } = fakeApi();
    const onFailover = vi.fn();
    const statuses: string[] = [];
    const pending = connect(api, { onFailover, onStatusChange: (st: string) => statuses.push(st) }, withBackup());
    await vi.waitFor(() => expect(media).toBeDefined());

    primaryFails();
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    expect(api.failover).toHaveBeenCalledWith("g1", ["primary", "backup"], expect.any(Object));
    expect(medias[1].opts).toMatchObject({ provider: "backup", token: null, stream: IKAWN_CONNECTION.ikawn, input: INPUT });
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ from: "primary", to: "backup" }));
    expect(calls.end).toHaveLength(0);
    expect(statuses).toEqual([]);

    medias[1].opts.onConnected();
    const live = await pending;
    expect(live.provider).toBe("backup");
    expect(live.status).toBe("live");
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.heartbeat).toBe(1);
  });

  it("hands the backup the garment switched to while the primary was connecting", async () => {
    const { api } = fakeApi();
    const session = new LiveTryOnSession(withBackup(), {}, { api, connectMedia, getCamera: async () => camera(), pageEvents: null, now: () => Date.now() });
    const pending = session.open();
    await vi.waitFor(() => expect(media).toBeDefined());

    await session.switchGarment("g2");
    primaryFails();
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    expect(api.failover).toHaveBeenCalledWith("g2", ["primary", "backup"], expect.any(Object));
    expect(medias[1].opts.input.prompt).toBe("g2");
    medias[1].opts.onConnected();
    await pending;
  });

  it("sends a switch again that was on its way while the session failed over", async () => {
    let finishSwitch: (() => void) | undefined;
    const { api } = fakeApi();
    const slowSwitch = vi.fn(async (id: string) => {
      if (id === "g2")
        await new Promise<void>((r) => (finishSwitch = r));
      return { id, category: "clothing", subcategory: "tops", description: null, input: { ...INPUT, prompt: id } };
    });
    api.switchGarment = slowSwitch;
    const session = new LiveTryOnSession(withBackup(), {}, { api, connectMedia, getCamera: async () => camera(), pageEvents: null, now: () => Date.now() });
    const pending = session.open();
    await vi.waitFor(() => expect(media).toBeDefined());

    const switching = session.switchGarment("g2"); // the server answers after the failover
    primaryFails();
    await vi.waitFor(() => expect(medias).toHaveLength(2));
    expect(api.failover).toHaveBeenCalledWith("g1", ["primary", "backup"], expect.any(Object));
    finishSwitch!();
    await switching;

    expect(slowSwitch.mock.calls.map((c) => c[0])).toEqual(["g2", "g2"]);
    medias[1].opts.onConnected();
    await pending;
  });

  it("fails over only once: a failing backup ends the session as never streamed", async () => {
    const { api, calls } = fakeApi();
    const pending = connect(api, {}, withBackup());
    await vi.waitFor(() => expect(media).toBeDefined());
    primaryFails();
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    medias[1].opts.onFailure(new Error("No video from the live service. Please try again."), { busy: false });

    await expect(pending).rejects.toMatchObject({ code: "connect_failed" });
    expect(api.failover).toHaveBeenCalledTimes(1);
    expect(calls.end[0]).toMatchObject({ reason: "error", connected: false });
  });

  it("a refused failover reports the primary's failure", async () => {
    const refused = Object.assign(new Error("Too late"), { apiName: "LiveFailoverRefused" });
    const { api, calls } = fakeApi({ failover: vi.fn(async () => Promise.reject(refused)) });
    const pending = connect(api, {}, withBackup());
    await vi.waitFor(() => expect(media).toBeDefined());

    primaryFails();

    await expect(pending).rejects.toMatchObject({ code: "connect_failed", message: "Live connection closed" });
    expect(calls.end[0]).toMatchObject({ reason: "error", connected: false });
  });

  it("a full backup is reported as busy", async () => {
    const busy = Object.assign(new Error("busy"), { apiName: "LiveTryonBusy" });
    const { api } = fakeApi({ failover: vi.fn(async () => Promise.reject(busy)) });
    const pending = connect(api, {}, withBackup());
    await vi.waitFor(() => expect(media).toBeDefined());

    primaryFails();

    await expect(pending).rejects.toMatchObject({ code: "busy" });
  });

  it("an ended session doesn't fail over", async () => {
    const { api } = fakeApi();
    const session = new LiveTryOnSession(withBackup(), {}, { api, connectMedia, getCamera: async () => camera(), pageEvents: null, now: () => Date.now() });
    const pending = session.open().catch((err) => err);
    await vi.waitFor(() => expect(media).toBeDefined());

    await session.end();
    primaryFails();

    await pending;
    expect(api.failover).not.toHaveBeenCalled();
  });

  it("doesn't fail over a session that was already live", async () => {
    const { api } = fakeApi();
    const pending = connect(api, {}, withBackup());
    await vi.waitFor(() => expect(media).toBeDefined());
    medias[0].opts.onConnected();
    const live = await pending;

    primaryFails();

    expect(api.failover).not.toHaveBeenCalled();
    expect(live.status).toBe("ended");
  });

  it("streams a session the server started on Vidu, loading the engine from the API's origin", async () => {
    const { api } = fakeApi();
    const pending = connect(api, { apiBaseUrl: "https://api.test/api/v1" }, startResponse({ connection: VIDU_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());

    expect(media.opts).toMatchObject({ provider: "primary", stream: VIDU_CONNECTION.vidu });
    expect(media.opts.viduSdkUrl).toBe("https://api.test/vendor/aliyun-rtc-sdk-7.1.9.js");
    media.opts.onConnected();
    expect((await pending).provider).toBe("primary");
  });

  it("defaults the engine to tryiton.now and takes an override", async () => {
    const { api } = fakeApi();
    void connect(api, {}, startResponse({ connection: VIDU_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    expect(media.opts.viduSdkUrl).toBe("https://tryiton.now/vendor/aliyun-rtc-sdk-7.1.9.js");

    void connect(api, { viduSdkUrl: "https://cdn.shop.test/rtc.js" }, startResponse({ connection: VIDU_CONNECTION }));
    await vi.waitFor(() => expect(medias).toHaveLength(2));
    expect(medias[1].opts.viduSdkUrl).toBe("https://cdn.shop.test/rtc.js");
  });

  it("streams a session started with \"primary\" and \"backup\" (the neutral response shape)", async () => {
    const { api } = fakeApi();
    const pending = connect(api, { primarySdkUrl: "https://cdn.shop.test/rtc.js" }, startResponse({ connection: PRIMARY_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    expect(media.opts).toMatchObject({ provider: "primary", stream: PRIMARY_CONNECTION.stream, viduSdkUrl: "https://cdn.shop.test/rtc.js" });
    media.opts.onConnected();
    expect((await pending).provider).toBe("primary");
  });

  it("starts straight on the backup when the server picked it, and takes backupSdkUrl", async () => {
    const { api } = fakeApi();
    const pending = connect(api, { backupSdkUrl: "https://cdn.shop.test/player.js" }, startResponse({ connection: BACKUP_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    expect(media.opts).toMatchObject({ provider: "backup", stream: BACKUP_CONNECTION.stream, ikawnSdkUrl: "https://cdn.shop.test/player.js" });
    media.opts.onConnected();
    expect((await pending).provider).toBe("backup");
  });

  it("fails over on a neutral answer and keeps asking for the streams by their neutral names", async () => {
    const { api } = fakeApi({ failover: vi.fn(async () => BACKUP_CONNECTION) });
    const onFailover = vi.fn();
    const pending = connect(api, { onFailover }, startResponse({ connection: PRIMARY_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onFailure(new Error("no frame"), { busy: false });
    await vi.waitFor(() => expect(medias).toHaveLength(2));
    expect(api.failover).toHaveBeenCalledWith("g1", ["primary", "backup"], expect.any(Object));
    expect(medias[1].opts).toMatchObject({ provider: "backup", stream: BACKUP_CONNECTION.stream });
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ from: "primary", to: "backup" }));
    medias[1].opts.onConnected();
    await pending;
  });

  it("never hands a connector a vendor name, whichever shape the server answered", async () => {
    const { api } = fakeApi();
    void connect(api, {}, startResponse({ connection: VIDU_CONNECTION }));
    await vi.waitFor(() => expect(medias).toHaveLength(1));
    expect(medias[0].opts.provider).toBe("primary");
    expect(medias[0].opts).not.toHaveProperty("vidu");
    expect(medias[0].opts).not.toHaveProperty("ikawn");
  });

  it("rejects a Vidu connection without its channel", () => {
    const { api } = fakeApi();
    expect(() => connect(api, {}, startResponse({ connection: { provider: "vidu", model: "m", token: null } }))).toThrow(TypeError);
    expect(() => connect(api, {}, startResponse({ connection: { provider: "primary", model: "m", token: null } }))).toThrow(TypeError);
  });
});

describe("createLiveApi", () => {
  it("sends the client secret (never an API key) and maps backend errors", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { name: "NotFound", message: "Session not found." } }), { status: 404 }));
    const api = createLiveApi({ baseUrl: "https://api.test/api/v1/", sessionId: "s1", secret: "sec", fetchFn });

    await expect(api.heartbeat(900, 3)).rejects.toMatchObject({ code: "http_error", status: 404, apiName: "NotFound" });

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.test/api/v1/live/sessions/s1/heartbeat");
    expect(JSON.parse(init.body as string)).toEqual({ seq: 3, connect_ms: 900, secret: "sec" });
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("failover names the garment on screen and returns the new connection", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, connection: VIDU_CONNECTION })));
    const api = createLiveApi({ baseUrl: "https://api.test/api/v1", sessionId: "s1", secret: "sec", fetchFn });

    expect(await api.failover("g7")).toEqual(VIDU_CONNECTION);

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.test/api/v1/live/sessions/s1/failover");
    expect(JSON.parse(init.body as string)).toEqual({ garment_id: "g7", secret: "sec" });
  });

  it("unload end is a CORS-simple keepalive request with the secret in the URL", () => {
    const fetchFn = vi.fn(async () => new Response("{}"));
    const api = createLiveApi({ baseUrl: "https://api.test/api/v1", sessionId: "s1", secret: "s e c", fetchFn });

    api.endOnUnload({ reason: "unload", connected: true });

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.test/api/v1/live/sessions/s1/end?secret=s%20e%20c");
    expect(init.keepalive).toBe(true);
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("text/plain");
  });
});

describe("realtime editing", () => {
  const editStart = () => startResponse({ garment: null, edit: EDIT });

  it("streams the start prompt, with no garment", async () => {
    const { api } = fakeApi();
    const pending = connect(api, {}, editStart());
    await vi.waitFor(() => expect(media).toBeDefined());
    expect(media!.opts.input).toEqual(EDIT);
    media!.opts.onConnected();
    expect((await pending).status).toBe("live");
    expect(api.switchGarment).not.toHaveBeenCalled();
  });

  it("setPrompt leaves a primary-stream prompt to the server, and hands a backup-stream one to the stream", async () => {
    const device = { prompt: "pink hair", referenceImage: "data:image/jpeg;base64,RR", appliedBy: "device" as const };
    const { api } = fakeApi({ setPrompt: vi.fn().mockResolvedValueOnce({ ...EDIT, prompt: "pink hair" }).mockResolvedValueOnce(device) });
    const pending = connect(api, {}, editStart());
    await vi.waitFor(() => expect(media).toBeDefined());
    media!.opts.onConnected();
    const live = await pending;

    expect((await live.setPrompt("pink hair", ["r1"])).appliedBy).toBe("server");
    expect(api.setPrompt).toHaveBeenCalledWith("pink hair", ["r1"]);
    expect(media!.sent).toEqual([]);

    await live.setPrompt("pink hair");
    expect(media!.sent).toEqual([device]);
  });

  it("fails over without a garment and reopens on the prompt the server answers", async () => {
    const { api } = fakeApi();
    const pending = connect(api, {}, editStart());
    await vi.waitFor(() => expect(media).toBeDefined());
    medias[0].opts.onFailure(new Error("no frames"), { busy: false });
    await vi.waitFor(() => expect(medias.length).toBe(2));

    expect(api.failoverEdit).toHaveBeenCalledTimes(1);
    expect(api.failover).not.toHaveBeenCalled();
    expect(medias[1].opts.provider).toBe("backup");
    expect(medias[1].opts.input).toEqual({ ...EDIT, appliedBy: "device" });
    medias[1].opts.onConnected();
    await pending;
  });

  it("keeps a prompt changed while the failover was on its way", async () => {
    let answer!: (v: Awaited<ReturnType<LiveApi["failoverEdit"]>>) => void;
    const newer = { prompt: "newer", referenceImage: null, appliedBy: "device" as const };
    const { api } = fakeApi({
      failoverEdit: vi.fn(() => new Promise((resolve) => (answer = resolve))),
      setPrompt: vi.fn(async () => newer),
    });
    const live = new LiveTryOnSession(editStart(), {}, { api, connectMedia, getCamera: async () => camera(), pageEvents: null, now: () => Date.now() });
    const opened = live.open();
    await vi.waitFor(() => expect(media).toBeDefined());
    medias[0].opts.onFailure(new Error("no frames"), { busy: false });
    await vi.waitFor(() => expect(api.failoverEdit).toHaveBeenCalled());

    await live.setPrompt("newer");
    answer({ connection: IKAWN_CONNECTION, edit: { ...EDIT, appliedBy: "device" } });
    await vi.waitFor(() => expect(medias.length).toBe(2));
    expect(medias[1].opts.input).toEqual(newer);
    medias[1].opts.onConnected();
    await opened;
  });
});

describe("preloading the players", () => {
  const connectWith = (preload: (opts: any) => void, start = startResponse(), getCamera: () => Promise<MediaStream> = async () => camera()) => {
    const { api } = fakeApi();
    return connectLiveTryOn(start, { apiBaseUrl: "https://api.test/api/v1", backupSdkUrl: "https://cdn.test/backup.js" }, { api, connectMedia, getCamera, pageEvents: null, preload });
  };

  it("starts loading before the camera opens, so the download runs while the permission prompt is up", async () => {
    const preload = vi.fn();
    const getCamera = vi.fn(async () => {
      expect(preload).toHaveBeenCalledTimes(1);
      return camera();
    });
    const pending = connectWith(preload, startResponse({ connection: PRIMARY_CONNECTION }), getCamera);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    await pending;

    expect(getCamera).toHaveBeenCalled();
    expect(preload).toHaveBeenCalledWith({
      primary: true,
      backup: true,
      apiBaseUrl: "https://api.test/api/v1",
      primarySdkUrl: undefined,
      backupSdkUrl: "https://cdn.test/backup.js",
    });
  });

  it("skips the backup's player when the server says there is no backup", async () => {
    const preload = vi.fn();
    const pending = connectWith(preload, startResponse({ connection: { ...PRIMARY_CONNECTION, failover: null } }));
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    await pending;

    expect(preload).toHaveBeenCalledWith(expect.objectContaining({ primary: true, backup: false }));
  });

  it("loads only the backup's player for a session that starts on it", async () => {
    const preload = vi.fn();
    const pending = connectWith(preload, startResponse({ connection: BACKUP_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onConnected();
    await pending;

    expect(preload).toHaveBeenCalledWith(expect.objectContaining({ primary: false, backup: true }));
  });
});

describe("what a failed connect tells the server", () => {
  it("sends the failure and the steps it reached with the failover", async () => {
    const { api } = fakeApi();
    const pending = connect(api, {}, startResponse({ connection: PRIMARY_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    medias[0].opts.onStage?.("engine_loaded");
    medias[0].opts.onStage?.("joined");

    medias[0].opts.onFailure(new Error("No video from the live service. Please try again."), { busy: false });
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    expect(api.failover).toHaveBeenCalledWith("g1", ["primary", "backup"], {
      error: "No video from the live service. Please try again.",
      trail: expect.stringMatching(/^engine_loaded@\d+\.\d joined@\d+\.\d$/),
    });
    medias[1].opts.onConnected();
    await pending;
  });

  it("starts the backup's trail from scratch", async () => {
    const { api, calls } = fakeApi();
    const pending = connect(api, {}, startResponse({ connection: PRIMARY_CONNECTION }));
    await vi.waitFor(() => expect(media).toBeDefined());
    medias[0].opts.onStage?.("joined");
    medias[0].opts.onFailure(new Error("no frame"), { busy: false });
    await vi.waitFor(() => expect(medias).toHaveLength(2));

    medias[1].opts.onStage?.("sdk_loaded");
    medias[1].opts.onFailure(new Error("backup failed"), { busy: false });
    await expect(pending).rejects.toBeDefined();

    expect((calls.end[0] as any).trail).toMatch(/^sdk_loaded@\d+\.\d$/);
  });

  it("ends a session that never streamed with the steps it reached", async () => {
    const refused = Object.assign(new Error("No backup"), { apiName: "LiveFailoverRefused" });
    const { api, calls } = fakeApi({ failover: vi.fn(async () => Promise.reject(refused)) });
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onStage?.("engine_loaded");

    media.opts.onFailure(new Error("Signaling connect failed."), { busy: false });

    await expect(pending).rejects.toMatchObject({ code: "connect_failed" });
    expect(calls.end[0]).toMatchObject({ reason: "error", connected: false, trail: expect.stringMatching(/^engine_loaded@/) });
  });

  it("sends no trail when the session streamed, or when nothing was reported", async () => {
    const { api, calls } = fakeApi();
    const pending = connect(api);
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onStage?.("first_frame");
    media.opts.onConnected();
    const live = await pending;

    await live.end("user");

    expect(calls.end[0]).not.toHaveProperty("trail");
  });

  it("sends the steps with an unload end too", async () => {
    const listeners: Record<string, () => void> = {};
    const pageEvents = { addEventListener: (t: string, fn: () => void) => (listeners[t] = fn), removeEventListener: vi.fn() };
    const { api, calls } = fakeApi();
    void connect(api, {}, startResponse(), pageEvents).catch(() => {});
    await vi.waitFor(() => expect(media).toBeDefined());
    media.opts.onStage?.("joined");

    listeners.pagehide();

    expect(calls.unload[0]).toMatchObject({ reason: "unload", connected: false, trail: expect.stringMatching(/^joined@/) });
  });
});

describe("the failover and end requests", () => {
  const apiWith = () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, connection: VIDU_CONNECTION, edit: EDIT })));
    return { fetchFn, api: createLiveApi({ baseUrl: "https://api.test/api/v1", sessionId: "s1", secret: "sec", fetchFn }) };
  };
  const bodyOf = (fetchFn: ReturnType<typeof vi.fn>) => JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);

  it("failover carries why it failed and how far it got", async () => {
    const { api, fetchFn } = apiWith();

    await api.failover("g7", ["primary", "backup"], { error: "Signaling connect failed.", trail: "engine_loaded@0.2 join_retry@1.4" });

    expect(bodyOf(fetchFn)).toEqual({
      garment_id: "g7",
      providers: ["primary", "backup"],
      error: "Signaling connect failed.",
      trail: "engine_loaded@0.2 join_retry@1.4",
      secret: "sec",
    });
  });

  it("a realtime edit's failover carries the same, cut to the 300 characters the server keeps", async () => {
    const { api, fetchFn } = apiWith();

    await api.failoverEdit(["primary", "backup"], { error: "x".repeat(500), trail: "joined@0.8" });

    const body = bodyOf(fetchFn);
    expect(body.error).toHaveLength(300);
    expect(body.trail).toBe("joined@0.8");
  });

  it("leaves out an empty report", async () => {
    const { api, fetchFn } = apiWith();

    await api.failover("g7", ["primary", "backup"], { error: "", trail: "" });

    expect(bodyOf(fetchFn)).toEqual({ garment_id: "g7", providers: ["primary", "backup"], secret: "sec" });
  });
});
