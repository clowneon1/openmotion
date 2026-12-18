// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureBrowserException } from "@openmotion/observability/browser";
import {
  getMediaProbeDiagnostics,
  probeMediaUrl,
  probeMissingSourceDurations,
  resetMediaProbeRegistry,
} from "./mediaProbe";

vi.mock("@openmotion/observability/browser", () => ({ captureBrowserException: vi.fn() }));

const fetcher = vi.fn<typeof fetch>();

beforeEach(async () => {
  await import("mediabunny");
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  resetMediaProbeRegistry();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fetcher.mockReset();
});

describe("probe failures through Mediabunny", () => {
  it("waits for project identity to read isolated assets and reports a real refusal", async () => {
    const meta = document.createElement("meta");
    meta.name = "openmotion-preview-origin";
    meta.content = "https://preview.example.test";
    document.head.append(meta);
    try {
      const src = meta.content + "/api/projects/p/preview/~assets/lease/assets/a.mp4?pt=preview&original=1";
      const clips = [{ id: "clip", tag: "video", src }];
      fetcher.mockResolvedValue(new Response(null, { status: 403 }));
      await probeMissingSourceDurations(clips, null, vi.fn());
      expect(fetcher).not.toHaveBeenCalled();
      await probeMissingSourceDurations(clips, "p", vi.fn());
      expect(fetcher).toHaveBeenCalledOnce();
      const [url, init] = fetcher.mock.calls[0];
      expect(String(url)).toBe(window.location.origin + "/api/projects/p/preview/assets/a.mp4?original=1");
      expect(new Headers(init?.headers).get("Range")).toBe("bytes=0-");
      expect(captureBrowserException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 403, retries: 0 }),
        { area: "media_read", tags: { media_reader: "probe" } },
      );
    } finally {
      meta.remove();
    }
  });

  it("retires queued and active reads on pagehide even if fetch rejects with TypeError", async () => {
    fetcher.mockImplementation((_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new TypeError("Failed to fetch")));
    }));
    const reads = Array.from({ length: 5 }, (_, i) => probeMediaUrl("/clip-" + i));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
    window.dispatchEvent(new Event("pagehide"));
    await vi.runAllTimersAsync();
    expect(await Promise.all(reads)).toEqual([null, null, null, null, null]);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(captureBrowserException).not.toHaveBeenCalled();
    expect(getMediaProbeDiagnostics()).toEqual({ cached: 0, failed: 0, inflight: 0 });
  });

  it("does not let a late rejection erase or report over a replacement read of the same URL", async () => {
    const old = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const retired = probeMediaUrl("/clip");
    await vi.advanceTimersByTimeAsync(0);
    resetMediaProbeRegistry();
    const replacement = probeMediaUrl("/clip");
    await vi.advanceTimersByTimeAsync(0);
    old.reject(new TypeError("Failed to fetch"));
    await vi.runAllTimersAsync();
    expect(await retired).toBeNull();
    expect(getMediaProbeDiagnostics()).toEqual({ cached: 0, failed: 0, inflight: 1 });
    expect(captureBrowserException).not.toHaveBeenCalled();
    next.resolve(new Response(null, { status: 403 }));
    await replacement;
    expect(captureBrowserException).toHaveBeenCalledOnce();
    expect(getMediaProbeDiagnostics()).toEqual({ cached: 0, failed: 1, inflight: 0 });
  });

  it("allows an immediate fresh read after a stale consumer's network failure", async () => {
    let current = true;
    fetcher.mockRejectedValue(new TypeError("Failed to fetch"));
    const stale = probeMediaUrl("/clip", () => current);
    await vi.advanceTimersByTimeAsync(0);
    current = false;
    await vi.runAllTimersAsync();
    expect(await stale).toBeNull();
    expect(captureBrowserException).not.toHaveBeenCalled();
    expect(getMediaProbeDiagnostics().failed).toBe(0);
    fetcher.mockResolvedValue(new Response(null, { status: 404 }));
    await probeMediaUrl("/clip");
    expect(captureBrowserException).toHaveBeenCalledOnce();
  });

  it("reports an exhausted shared read once while a consumer remains, even in a background tab", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fetcher.mockRejectedValue(new TypeError("Failed to fetch"));
    const first = probeMediaUrl("/clip", () => false);
    const second = probeMediaUrl("/clip");
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(captureBrowserException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "probe range fetch failed: network TypeError after 2 retries",
        code: "TypeError",
        retries: 2,
      }),
      { area: "media_read", tags: { media_reader: "probe" } },
    );
    expect(getMediaProbeDiagnostics().failed).toBe(1);
  });
});
