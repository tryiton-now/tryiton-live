import { DEFAULT_API_BASE_URL } from "./api";
import { IKAWN_SDK_URL, loadIkawnSdk } from "./ikawn";
import { loadAliRtc, VIDU_SDK_PATH } from "./vidu";

// The primary stream's video engine is about 1 MB, and the server starts its stream before this device has even asked
// for the file. The vendor gives up on a stream that gets no camera video within roughly 15 s of being ready, so a slow
// download, or a camera permission prompt read slowly, loses that race. Loading the players early removes the download
// from it.

export interface PreloadOptions {
  /** Where the primary stream loads its video engine from. Same default as `connectLiveTryOn`'s `primarySdkUrl`. */
  primarySdkUrl?: string;
  /** Where the backup stream loads its player from. Same default as `connectLiveTryOn`'s `backupSdkUrl`. */
  backupSdkUrl?: string;
  /** Default `https://tryiton.now/api/v1`: the origin the primary stream's engine is served from. */
  apiBaseUrl?: string;
  /** @deprecated Use `primarySdkUrl`. */
  viduSdkUrl?: string;
  /** @deprecated Use `backupSdkUrl`. */
  ikawnSdkUrl?: string;
  /** Load the primary stream's engine. Default true. */
  primary?: boolean;
  /** Load the backup stream's player. Default true. */
  backup?: boolean;
}

// The Vidu engine script ships with TryItOn's site: the API's origin. A relative or bad base URL resolves against
// the page, and failing that leaves it unset (connectVidu then fails with a clear message).
export const defaultViduSdkUrl = (apiBaseUrl: string): string | undefined => {
  try {
    return new URL(VIDU_SDK_PATH, new URL(apiBaseUrl, typeof location !== "undefined" ? location.href : undefined)).href;
  } catch {
    return undefined;
  }
};

/**
 * Start downloading the live players so a session connects sooner. Call it when your page loads, before your server
 * starts a session; `connectLiveTryOn` also calls it for the streams its session may use. Creates no session and bills
 * nothing, loads each player once per page, and never throws (a blocked network is retried by the session itself).
 */
export function preloadLive(opts: PreloadOptions = {}): void {
  if (typeof window === "undefined" || typeof document === "undefined")
    return;

  if (opts.primary !== false) {
    const url = opts.primarySdkUrl || opts.viduSdkUrl || defaultViduSdkUrl(opts.apiBaseUrl || DEFAULT_API_BASE_URL);
    if (url)
      loadAliRtc(url).catch(() => {});
  }
  if (opts.backup !== false)
    loadIkawnSdk(opts.backupSdkUrl || opts.ikawnSdkUrl || IKAWN_SDK_URL).catch(() => {});
}
