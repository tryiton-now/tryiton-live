import { onVideoFlowing, type MediaConnector } from "./media";
import type { ViduConnection } from "./types";

// The Vidu S2 connector (TryItOn's primary live stream). Media goes over Alibaba Cloud RTC: the
// device publishes its own camera track into Vidu's channel and plays the render user's edited video. TryItOn's
// backend holds Vidu's control socket (garment switches, hangup), so this side only does media.
// Ported from the TryItOn web app's client (tryiton/frontend/lib/viduLiveClient.js).

/** TryItOn serves its tested copy of the engine; the npm build of it fails to signal when bundled. */
export const VIDU_SDK_PATH = "/vendor/aliyun-rtc-sdk-7.1.9.js";
// From sending the camera to Vidu's first edited frame (normally 3-5 s).
export const VIDU_CONNECT_TIMEOUT_MS = 30 * 1000;
// Remote subscribe state "subscribed" in the Aliyun SDK.
const SUBSCRIBED = 3;
// Publish state "published" in the Aliyun SDK.
const PUBLISHED = 3;
// A join that can't reach the engine's signaling server is often a blip. One more try on a fresh engine, soon enough
// to stay well inside the ~15 s Vidu waits for camera video.
const SIGNALING_RETRY_DELAY_MS = 1000;

/** The engine's own text for a join that never reached its signaling server ("... Signaling connect failed."). */
export const isSignalingFailure = (err: unknown): boolean => /signal/i.test((err as { message?: string } | null)?.message || "");

type AliRtcEngineClass = { getInstance(): any };

const loads = new Map<string, Promise<AliRtcEngineClass>>();

/** Load the RTC engine script once per page. Resolves with the AliRtcEngine class. */
export const loadAliRtc = (url: string): Promise<AliRtcEngineClass> => {
  const w = window as any;
  if (w.AliRtcEngine)
    return Promise.resolve(w.AliRtcEngine);
  let load = loads.get(url);
  if (!load) {
    load = new Promise<AliRtcEngineClass>((resolve, reject) => {
      const script = Object.assign(document.createElement("script"), { src: url, async: true });
      script.onload = () => (w.AliRtcEngine ? resolve(w.AliRtcEngine) : reject(new Error("Live video engine failed to load")));
      script.onerror = () => reject(new Error(`Live video engine failed to load from ${url}`));
      document.head.appendChild(script);
    }).catch((err) => {
      // A later session may retry (a blocked network, a page's CSP fixed meanwhile).
      loads.delete(url);
      throw err;
    });
    loads.set(url, load);
  }

  return load;
};

// The edited output as a MediaStreamTrack. getVideoTrack only works once the subscription is up; the hidden video
// sink is the SDK's other way out.
const remoteTrackOf = async (engine: any, uid: string): Promise<MediaStreamTrack | null> => {
  const track = await engine.getVideoTrack({ userId: uid, streamType: 0 }).catch(() => undefined);
  if (track)
    return track;
  const sink = Object.assign(document.createElement("video"), { muted: true });
  engine.setRemoteViewConfig(sink, uid, 1);
  await new Promise((r) => setTimeout(r, 300));

  return (sink.srcObject as MediaStream | null)?.getVideoTracks?.()[0] || null;
};

// getInstance() is a singleton: reused after leaveChannel it still holds the last call's stopped senders and fails
// the next setup on them. destroy() also leaves the channel and clears the singleton, so every session gets a fresh
// engine.
const releaseEngine = (engine: any) => Promise.resolve(engine.destroy()).catch(() => {});

// joinChannel opens the engine's own default devices in one getUserMedia({ video, audio }) call and waits for it. We send
// the page's camera track and never use a microphone, but the call still asks for one: Firefox puts up a mic permission
// prompt and the join hangs until the user answers (then the stream fails over after the connect timeout). Dropping
// `audio` from that call keeps the prompt away on every browser.
let micGuardCount = 0;
let nativeGetUserMedia: MediaDevices["getUserMedia"] | null = null;

/** Make getUserMedia ignore `audio` until the returned function is called (safe to call twice). */
export const blockMicRequests = (): (() => void) => {
  const devices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!devices?.getUserMedia)
    return () => {};

  if (micGuardCount++ === 0) {
    const native = devices.getUserMedia;
    nativeGetUserMedia = native;
    devices.getUserMedia = (constraints?: MediaStreamConstraints) => {
      if (!constraints)
        return native.call(devices, constraints as unknown as MediaStreamConstraints);
      // A request for the mic alone has nothing left to ask for: refuse it the way a missing mic does.
      if (!constraints.video)
        return Promise.reject(new DOMException("No microphone is used here.", "NotFoundError"));

      return native.call(devices, { ...constraints, audio: false });
    };
  }

  let released = false;

  return () => {
    if (released)
      return;
    released = true;
    if (--micGuardCount === 0 && nativeGetUserMedia) {
      devices.getUserMedia = nativeGetUserMedia;
      nativeGetUserMedia = null;
    }
  };
};

/**
 * Keep the picture size the page opened its camera with. The engine re-applies its own capture size (1280x720) to the
 * track it is given, which cuts a vertical camera down to a square. Only its frame rate passes. The size isn't read from
 * the track: browsers may swap width and height for a phone held upright, so asking for the measured size could crop there.
 */
const keepCameraSize = (sent: MediaStreamTrack, camera: MediaStreamTrack) => {
  if (!sent.applyConstraints)
    return;
  const apply = sent.applyConstraints.bind(sent);
  const own = camera.getConstraints?.() ?? {};
  sent.applyConstraints = (asked) => apply({ ...own, ...(asked?.frameRate != null && { frameRate: asked.frameRate }) });
};

/**
 * Vidu connector. The garment was set when TryItOn's backend opened the stream, and the backend shows switches too,
 * so `send` does nothing here.
 */
export const connectVidu: MediaConnector = (opts) => {
  const vidu = (opts.stream as ViduConnection | undefined) || opts.vidu;
  let engine: any = null;
  let closed = false;
  let attached = false;
  let reported = false;
  let cancelFlowWait = () => {};
  let releaseMicGuard = () => {};

  // A clone: leaving the channel may stop the track the SDK holds, and the page's own preview keeps its camera.
  const cameraTrack = opts.camera.getVideoTracks?.()[0];
  const sentTrack = cameraTrack?.clone() || null;
  if (cameraTrack && sentTrack)
    keepCameraSize(sentTrack, cameraTrack);

  const bind = (e: any) => {
    e.on("videoSubscribeStateChanged", onSubscribe);
    e.on("remoteUserOffLineNotify", onRemoteOffline);
    e.on("remoteUserOnLineNotify", onRemoteOnline);
    e.on("videoPublishStateChanged", onPublish);
    e.on("bye", onBye);
  };

  const unbind = (e: any) => {
    e.off?.("videoSubscribeStateChanged", onSubscribe);
    e.off?.("remoteUserOffLineNotify", onRemoteOffline);
    e.off?.("remoteUserOnLineNotify", onRemoteOnline);
    e.off?.("videoPublishStateChanged", onPublish);
    e.off?.("bye", onBye);
  };

  const teardown = () => {
    clearTimeout(noVideoTimer);
    cancelFlowWait();
    releaseMicGuard();
    if (engine) {
      unbind(engine);
      void releaseEngine(engine);
    }

    sentTrack?.stop();
  };

  const fail = (message: string) => {
    if (closed)
      return;
    closed = true;
    teardown();
    opts.onFailure(new Error(message), { busy: false });
  };

  // No edited frame in time: fail unbilled (the session ends as never streamed, so its hold is returned).
  const noVideoTimer = setTimeout(() => fail("No video from the live service. Please try again."), opts.connectTimeoutMs ?? VIDU_CONNECT_TIMEOUT_MS);

  // The render user joining the channel, and our camera actually going out: what tells a dead upload from a render
  // that never came.
  function onRemoteOnline(uid: string) {
    if (uid === vidu?.renderUid)
      opts.onStage?.("render_joined");
  }

  function onPublish(_oldState: number, newState: number) {
    if (newState === PUBLISHED)
      opts.onStage?.("camera_published");
  }

  async function onSubscribe(uid: string, _oldState: number, newState: number) {
    if (closed || attached || uid !== vidu?.renderUid || newState !== SUBSCRIBED)
      return;
    attached = true;
    opts.onStage?.("video_subscribed");
    const track = await remoteTrackOf(engine, uid);
    if (closed)
      return;
    if (!track)
      return fail("Live video could not be played.");
    opts.log?.("remote stream", ["video"]);
    opts.onRemoteStream(new MediaStream([track]));
    // Billing starts on the first edited frame, not when the track appears.
    cancelFlowWait = onVideoFlowing(track, () => {
      if (closed || reported)
        return;
      reported = true;
      clearTimeout(noVideoTimer);
      opts.onStage?.("first_frame");
      opts.onConnected();
    });
  }

  function onRemoteOffline(uid: string) {
    opts.log?.("remote offline", uid);
    if (uid === vidu?.renderUid)
      fail("Live connection closed");
  }

  function onBye(code: unknown) {
    opts.log?.("bye", code);
    fail("Live connection closed");
  }

  // A fresh engine, listening, joined to the channel.
  const joinWith = async (AliRtcEngine: AliRtcEngineClass, channel: ViduConnection) => {
    engine = AliRtcEngine.getInstance();
    bind(engine);
    await engine.setChannelProfile("communication");
    engine.setAudioOnlyMode(false);
    engine.setDefaultSubscribeAllRemoteAudioStreams(false);
    engine.setDefaultSubscribeAllRemoteVideoStreams(true);
    await engine.setCameraCapturerConfiguration({ width: 1280, height: 720, frameRate: 24 });
    releaseMicGuard = blockMicRequests();
    try {
      await engine.joinChannel(channel.rtc.token, channel.rtc.userId);
    } finally {
      releaseMicGuard();
    }
  };

  (async () => {
    if (!vidu?.rtc?.token || !vidu.renderUid)
      throw new Error("The live connection is missing its Vidu channel.");
    if (!opts.viduSdkUrl)
      throw new Error("No URL to load the live video engine from.");
    if (!sentTrack)
      throw new Error("No camera video to send.");
    const AliRtcEngine = await loadAliRtc(opts.viduSdkUrl);
    if (closed)
      return;
    opts.onStage?.("engine_loaded");
    try {
      await joinWith(AliRtcEngine, vidu);
    } catch (err) {
      if (closed || !isSignalingFailure(err))
        throw err;
      // Drop the engine that couldn't signal (getInstance is a singleton, so it must be destroyed first) and try once
      // more on a fresh one. `engine` is cleared so a close during the wait has nothing left to release.
      const failed = engine;
      engine = null;
      unbind(failed);
      await releaseEngine(failed);
      opts.log?.("join retry", (err as Error).message);
      opts.onStage?.("join_retry");
      await new Promise((resolve) => setTimeout(resolve, SIGNALING_RETRY_DELAY_MS));
      if (closed)
        return;
      await joinWith(AliRtcEngine, vidu);
    }
    opts.log?.("connection", "joined");
    // Closed while joining: teardown's release ran before the join landed.
    if (closed)
      return void releaseEngine(engine);
    opts.onStage?.("joined");
    await engine.publishLocalAudioStream(false).catch(() => {});
    // Our own track in, so the engine never opens the camera itself.
    await engine.switchCamera(undefined, sentTrack);
    await engine.publishLocalVideoStream(true);
    opts.onStage?.("camera_sent");
    opts.log?.("connection", "publishing");
  })().catch((err) => fail(err?.message || "Live connection failed"));

  return {
    send: () => {},
    close: () => {
      if (closed)
        return;
      closed = true;
      teardown();
    },
  };
};
