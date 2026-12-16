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

  // A clone: leaving the channel may stop the track the SDK holds, and the page's own preview keeps its camera.
  const sentTrack = opts.camera.getVideoTracks?.()[0]?.clone() || null;

  const teardown = () => {
    clearTimeout(noVideoTimer);
    cancelFlowWait();
    if (engine) {
      engine.off?.("videoSubscribeStateChanged", onSubscribe);
      engine.off?.("remoteUserOffLineNotify", onRemoteOffline);
      engine.off?.("bye", onBye);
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

  async function onSubscribe(uid: string, _oldState: number, newState: number) {
    if (closed || attached || uid !== vidu?.renderUid || newState !== SUBSCRIBED)
      return;
    attached = true;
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
    engine = AliRtcEngine.getInstance();
    engine.on("videoSubscribeStateChanged", onSubscribe);
    engine.on("remoteUserOffLineNotify", onRemoteOffline);
    engine.on("bye", onBye);

    await engine.setChannelProfile("communication");
    engine.setAudioOnlyMode(false);
    engine.setDefaultSubscribeAllRemoteAudioStreams(false);
    engine.setDefaultSubscribeAllRemoteVideoStreams(true);
    await engine.setCameraCapturerConfiguration({ width: 1280, height: 720, frameRate: 24 });
    await engine.joinChannel(vidu.rtc.token, vidu.rtc.userId);
    opts.log?.("connection", "joined");
    // Closed while joining: teardown's release ran before the join landed.
    if (closed)
      return void releaseEngine(engine);
    await engine.publishLocalAudioStream(false).catch(() => {});
    // Our own track in, so the engine never opens the camera itself.
    await engine.switchCamera(undefined, sentTrack);
    await engine.publishLocalVideoStream(true);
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
