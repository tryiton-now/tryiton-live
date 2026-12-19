import type { EditInput, IkawnConnection, StreamInput, ViduConnection } from "./types";

// The media connection contract every stream connector implements. vidu.ts has the primary stream's connector,
// ikawn.ts the backup's, providers.ts picks one by the connection's provider.

/** A running media connection. */
export interface MediaConnection {
  /** Swap the garment, or the realtime editing prompt, on the running stream (no reconnect). */
  send(input: StreamInput): void;
  close(): void;
}

export interface MediaConnectOptions {
  provider: string;
  model: string;
  /** Always null now; kept for connectors written against 0.4. */
  token: string | null;
  /** What to join: the primary stream's channel, or the backup stream's session (`connection.stream`). */
  stream?: ViduConnection | IkawnConnection | Record<string, unknown>;
  /** Vidu: the channel to join. Set with `stream` on the primary stream; connectors read either. */
  vidu?: ViduConnection;
  /** Vidu: where to load its video engine script from. */
  viduSdkUrl?: string;
  /** iKawn: the session TryItOn's backend created. Set with `stream` on the backup stream. */
  ikawn?: IkawnConnection;
  /** iKawn: where to load its SDK from. */
  ikawnSdkUrl?: string;
  camera: MediaStream;
  /** The garment, or for a realtime editing session the prompt, the stream starts with. */
  input: StreamInput;
  onRemoteStream(stream: MediaStream): void;
  /** Once, when the provider session is up and an edited video track has arrived. Billing starts here. */
  onConnected(): void;
  /** Fail if that hasn't happened by then. Default: the connector's own. */
  connectTimeoutMs?: number;
  /** Fatal: the media session is over. `busy` = the provider's concurrent-session limit. */
  onFailure(error: Error, info: { busy: boolean }): void;
  /** Diagnostics (connection states, provider errors) when the caller enabled `debug`. */
  log?: (message: string, data?: unknown) => void;
  /** Each step of the connect as it is reached ("joined", "camera_sent"...). Kept as the session's connect trail. */
  onStage?: (step: string) => void;
}

export type MediaConnector = (opts: MediaConnectOptions) => MediaConnection;

/** True for a realtime editing prompt, false for a garment. */
export const isEditInput = (input: StreamInput): input is EditInput => "appliedBy" in input;

/** A provider error that means its concurrent-session cap is full (same text as the TryItOn apps' liveMedia.js). */
export const isBusy = (text: string | undefined | null) => /session.?limit|too many (live )?sessions|at capacity|\b429\b/i.test(text || "");

/**
 * Call `onFlowing` once `track` carries media. WebRTC hands the remote track over before any frame arrives;
 * browsers keep it `muted` until media flows, then fire "unmute". Returns a cancel function.
 * (Same logic as the TryItOn apps' shared/liveMedia.js.)
 */
export function onVideoFlowing(track: MediaStreamTrack | undefined, onFlowing: () => void): () => void {
  if (!track)
    return () => {};
  if (track.muted !== true) {
    onFlowing();
    return () => {};
  }

  let done = false;
  const handler = () => {
    if (done)
      return;
    stop();
    onFlowing();
  };
  const stop = () => {
    done = true;
    track.removeEventListener?.("unmute", handler);
  };
  track.addEventListener?.("unmute", handler);

  return stop;
}
