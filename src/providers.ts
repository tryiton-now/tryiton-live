import type { MediaConnector } from "./media";
import type { LiveConnection } from "./types";
import { connectVidu } from "./vidu";
import { connectIkawn } from "./ikawn";

/**
 * The streams this SDK plays, in order of preference: the primary and the backup. Pass them as `providers` on your
 * server's `POST /api/v1/live/sessions` (the SDK also sends them on a failover).
 */
export const LIVE_PROVIDERS = ["primary", "backup"] as const;

// The older names stay so code that calls `connectProvider` directly keeps working.
const CONNECTORS: Record<string, MediaConnector> = { primary: connectVidu, backup: connectIkawn, vidu: connectVidu, ikawn: connectIkawn };

// The names an integration written before "primary" and "backup" gets back from the API (its `providers` held the
// older codes, or none). The SDK reads that shape and speaks the new names from here on.
const OLDER_NAMES: Record<string, string> = { vidu: "primary", ikawn: "backup" };

/**
 * A connection in the one shape the SDK works with: `provider` is "primary" or "backup" and `stream` holds what to
 * join. The response of an integration that sent no `providers` or older codes (`vidu`, `ikawn` keys) is converted;
 * an unknown provider passes through (its connector then fails and the session ends unbilled).
 */
export const normalizeConnection = (connection: LiveConnection): LiveConnection => {
  const provider = OLDER_NAMES[connection.provider] || connection.provider;
  const stream = connection.stream || (provider === "primary" ? connection.vidu : provider === "backup" ? connection.ikawn : undefined);
  const { vidu, ikawn, backup, ...rest } = connection;
  const failover = connection.failover !== undefined ? connection.failover : backup ? OLDER_NAMES[backup] || backup : backup;

  return { ...rest, provider, ...(stream && { stream }), ...(failover !== undefined && { failover: failover as LiveConnection["failover"] }) };
};

/** Default connector: the one for the connection's provider. */
export const connectProvider: MediaConnector = (opts) => {
  const connect = CONNECTORS[opts.provider];
  if (!connect)
    throw new Error(`Unsupported live provider "${opts.provider}". Update tryiton-live.`);

  return connect(opts);
};
