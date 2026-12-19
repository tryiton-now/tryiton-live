import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureAbortSignalHelpers } from "../src/abortSignal";

// A browser without the helpers: an AbortSignal class that has neither static method.
const oldBrowser = () => ({ AbortSignal: class {} as any, AbortController, DOMException });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ensureAbortSignalHelpers", () => {
  it("adds AbortSignal.timeout, which aborts with a TimeoutError after the delay", () => {
    const scope = oldBrowser();
    ensureAbortSignalHelpers(scope);

    const signal = scope.AbortSignal.timeout(100);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(99);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);

    expect(signal.aborted).toBe(true);
    expect(signal.reason.name).toBe("TimeoutError");
  });

  it("adds AbortSignal.any, which follows the first signal to abort", () => {
    const scope = oldBrowser();
    ensureAbortSignalHelpers(scope);
    const a = new AbortController();
    const b = new AbortController();

    const any = scope.AbortSignal.any([a.signal, b.signal]);
    expect(any.aborted).toBe(false);
    b.abort("because");

    expect(any.aborted).toBe(true);
    expect(any.reason).toBe("because");
  });

  it("AbortSignal.any is aborted at once when an input already is", () => {
    const scope = oldBrowser();
    ensureAbortSignalHelpers(scope);
    const done = new AbortController();
    done.abort("already");

    expect(scope.AbortSignal.any([new AbortController().signal, done.signal]).aborted).toBe(true);
  });

  it("leaves the browser's own implementations alone", () => {
    const timeout = vi.fn();
    const any = vi.fn();
    const scope = { AbortSignal: Object.assign(class {}, { timeout, any }) as any, AbortController, DOMException };

    ensureAbortSignalHelpers(scope);

    expect(scope.AbortSignal.timeout).toBe(timeout);
    expect(scope.AbortSignal.any).toBe(any);
  });

  it("does nothing where there is no AbortSignal, and is safe to run twice", () => {
    expect(() => ensureAbortSignalHelpers({})).not.toThrow();
    const scope = oldBrowser();
    ensureAbortSignalHelpers(scope);
    const installed = scope.AbortSignal.timeout;
    ensureAbortSignalHelpers(scope);

    expect(scope.AbortSignal.timeout).toBe(installed);
  });
});
