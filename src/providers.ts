import type { MediaConnector } from "./media";
import { connectVidu } from "./vidu";
import { connectIkawn } from "./ikawn";

/**
 * The providers this SDK plays, in order of preference. Pass them as `providers` on your server's
 * `POST /api/v1/live/sessions` (the SDK also sends them on a failover).
 */
export const LIVE_PROVIDERS = ["vidu", "ikawn"] as const;

const CONNECTORS: Record<string, MediaConnector> = { vidu: connectVidu, ikawn: connectIkawn };

/** Default connector: the one for the connection's provider. */
export const connectProvider: MediaConnector = (opts) => {
  const connect = CONNECTORS[opts.provider];
  if (!connect)
    throw new Error(`Unsupported live provider "${opts.provider}". Update tryiton-live.`);

  return connect(opts);
};
