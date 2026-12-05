import { describe, expect, it, vi } from "vitest";
import { isBusy, onVideoFlowing } from "../src/media";

// A remote video track that is `muted` until its first frame arrives, like a browser's.
const mutedTrack = () => {
  const listeners = new Set<() => void>();
  return {
    kind: "video",
    muted: true,
    listeners,
    addEventListener: (_t: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
    firstFrame() {
      this.muted = false;
      [...listeners].forEach((fn) => fn());
    },
  };
};

describe("onVideoFlowing", () => {
  it("calls back at once for a track that already carries media", () => {
    const onFlowing = vi.fn();
    onVideoFlowing({ kind: "video", muted: false } as unknown as MediaStreamTrack, onFlowing);

    expect(onFlowing).toHaveBeenCalledTimes(1);
  });

  it("waits for the first frame of a track that arrives empty, and calls back once", () => {
    const track = mutedTrack();
    const onFlowing = vi.fn();
    onVideoFlowing(track as unknown as MediaStreamTrack, onFlowing);
    expect(onFlowing).not.toHaveBeenCalled();

    track.firstFrame();
    track.firstFrame();

    expect(onFlowing).toHaveBeenCalledTimes(1);
    expect(track.listeners.size).toBe(0);
  });

  it("a cancelled wait never calls back", () => {
    const track = mutedTrack();
    const onFlowing = vi.fn();
    const cancel = onVideoFlowing(track as unknown as MediaStreamTrack, onFlowing);

    cancel();
    track.firstFrame();

    expect(onFlowing).not.toHaveBeenCalled();
  });

  it("ignores a missing track", () => {
    const onFlowing = vi.fn();
    onVideoFlowing(undefined, onFlowing);

    expect(onFlowing).not.toHaveBeenCalled();
  });
});

describe("isBusy", () => {
  it("spots a provider's concurrent-session limit", () => {
    expect(isBusy("Session limit reached")).toBe(true);
    expect(isBusy("Too many live sessions")).toBe(true);
    expect(isBusy("HTTP 429")).toBe(true);
    expect(isBusy("Live connection closed")).toBe(false);
    expect(isBusy(null)).toBe(false);
  });
});
