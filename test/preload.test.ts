import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IKAWN_SDK_URL, loadIkawnSdk } from "../src/ikawn";
import { defaultViduSdkUrl, preloadLive } from "../src/preload";
import { loadAliRtc } from "../src/vidu";

vi.mock("../src/vidu", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/vidu")>()), loadAliRtc: vi.fn(async () => ({})) }));
vi.mock("../src/ikawn", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ikawn")>()), loadIkawnSdk: vi.fn(async () => ({})) }));

beforeEach(() => {
  vi.mocked(loadAliRtc).mockClear();
  vi.mocked(loadIkawnSdk).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

const inBrowser = () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", {});
};

describe("preloadLive", () => {
  it("loads both players from their defaults", () => {
    inBrowser();

    preloadLive();

    expect(loadAliRtc).toHaveBeenCalledWith("https://tryiton.now/vendor/aliyun-rtc-sdk-7.1.9.js");
    expect(loadIkawnSdk).toHaveBeenCalledWith(IKAWN_SDK_URL);
  });

  it("follows the API's origin and the URL overrides, including the deprecated names", () => {
    inBrowser();

    preloadLive({ apiBaseUrl: "https://eu.tryiton.test/api/v1", backupSdkUrl: "https://cdn.shop.test/backup.js" });
    preloadLive({ viduSdkUrl: "https://cdn.shop.test/engine.js", ikawnSdkUrl: "https://cdn.shop.test/old.js" });

    expect(vi.mocked(loadAliRtc).mock.calls.map(([url]) => url)).toEqual(["https://eu.tryiton.test/vendor/aliyun-rtc-sdk-7.1.9.js", "https://cdn.shop.test/engine.js"]);
    expect(vi.mocked(loadIkawnSdk).mock.calls.map(([url]) => url)).toEqual(["https://cdn.shop.test/backup.js", "https://cdn.shop.test/old.js"]);
  });

  it("loads only the player asked for", () => {
    inBrowser();

    preloadLive({ backup: false });
    expect(loadAliRtc).toHaveBeenCalledTimes(1);
    expect(loadIkawnSdk).not.toHaveBeenCalled();

    preloadLive({ primary: false });
    expect(loadAliRtc).toHaveBeenCalledTimes(1);
    expect(loadIkawnSdk).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside a browser", () => {
    preloadLive();

    expect(loadAliRtc).not.toHaveBeenCalled();
    expect(loadIkawnSdk).not.toHaveBeenCalled();
  });

  it("never throws or leaves an unhandled rejection when a player can't load", async () => {
    inBrowser();
    vi.mocked(loadAliRtc).mockRejectedValueOnce(new Error("blocked"));
    vi.mocked(loadIkawnSdk).mockRejectedValueOnce(new Error("blocked"));

    expect(() => preloadLive()).not.toThrow();
    await Promise.resolve();
  });
});

describe("defaultViduSdkUrl", () => {
  it("resolves the engine script against the API's origin", () => {
    expect(defaultViduSdkUrl("https://tryiton.now/api/v1")).toBe("https://tryiton.now/vendor/aliyun-rtc-sdk-7.1.9.js");
  });

  it("leaves it unset for a base URL that can't resolve", () => {
    expect(defaultViduSdkUrl("not a url")).toBeUndefined();
  });
});
