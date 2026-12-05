import type { GarmentInput, IkawnConnection, ViduConnection } from "./types";

// The media connection contract every stream connector implements. vidu.ts has the primary stream's connector,
// ikawn.ts the backup's, providers.ts picks one by the connection's provider.

/** A running media connection. */
export interface MediaConnection {
  /** Swap the garment on the running stream (no reconnect). */
  send(input: GarmentInput): void;
  close(): void;
}

export interface MediaConnectOptions {
  provider: string;
  model: string;
  /** Always null now; kept for connectors written against 0.4. */
  token: string | null;
  /** Vidu: the channel to join. */
  vidu?: ViduConnection;
  /** Vidu: where to load its video engine script from. */
  viduSdkUrl?: string;
  /** iKawn: the session TryItOn's backend created. */
  ikawn?: IkawnConnection;
  /** iKawn: where to load its SDK from. */
  ikawnSdkUrl?: string;
  camera: MediaStream;
  input: GarmentInput;
  onRemoteStream(stream: MediaStream): void;
  /** Once, when the provider session is up and an edited video track has arrived. Billing starts here. */
  onConnected(): void;
  /** Fail if that hasn't happened by then. Default: the connector's own. */
  connectTimeoutMs?: number;
  /** Fatal: the media session is over. `busy` = the provider's concurrent-session limit. */
  onFailure(error: Error, info: { busy: boolean }): void;
  /** Diagnostics (connection states, provider errors) when the caller enabled `debug`. */
  log?: (message: string, data?: unknown) => void;
}

export type MediaConnector = (opts: MediaConnectOptions) => MediaConnection;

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
