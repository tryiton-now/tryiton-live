import { describe, expect, it } from "vitest";
import { LIVE_PROVIDERS, normalizeConnection } from "../src/providers";

const RTC = { rtc: { token: "rtc", userId: "u1" }, renderUid: "r1" };
const SESSION = { session: { sessionId: "s1" } };

describe("LIVE_PROVIDERS", () => {
  it("names the primary and the backup stream", () => {
    expect([...LIVE_PROVIDERS]).toEqual(["primary", "backup"]);
  });
});

describe("normalizeConnection", () => {
  it("keeps the neutral shape as it is", () => {
    const connection = { provider: "primary", model: "stream-primary", token: null, stream: RTC, failover: "backup" } as const;

    expect(normalizeConnection(connection)).toEqual(connection);
  });

  it("reads the older start shape: engine-named provider, payload keys and backup hint", () => {
    expect(normalizeConnection({ provider: "vidu", model: "m", token: null, vidu: RTC, backup: "ikawn" })).toEqual({
      provider: "primary",
      model: "m",
      token: null,
      stream: RTC,
      failover: "backup",
    });
  });

  it("reads the older backup shape, and a null hint", () => {
    expect(normalizeConnection({ provider: "ikawn", model: "m", token: null, ikawn: SESSION, backup: null })).toEqual({
      provider: "backup",
      model: "m",
      token: null,
      stream: SESSION,
      failover: null,
    });
  });

  it("adds no failover to an answer that has none (a failover response)", () => {
    expect(normalizeConnection({ provider: "backup", model: "m", token: null, stream: SESSION })).not.toHaveProperty("failover");
  });

  it("passes a provider this version doesn't know", () => {
    expect(normalizeConnection({ provider: "future", model: "m", token: null }).provider).toBe("future");
  });

  it("does not change what it was given", () => {
    const connection = { provider: "vidu", model: "m", token: null, vidu: RTC } as const;
    normalizeConnection(connection);

    expect(connection.provider).toBe("vidu");
  });
});
