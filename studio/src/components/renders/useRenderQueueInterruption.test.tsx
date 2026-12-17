// @vitest-environment happy-dom

// A browser export encodes inside the mounted editor. When the host remounts
// the editor (it does so after a transient "sign-in could not be verified"
// 503), the export cannot continue. It used to be aborted silently: the Export
// panel vanished and the queue came back empty. These tests pin the
// replacement behaviour: the stopped export stays visible as a failed row with
// its settings and a retry action, and the Export panel is asked to reopen.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioHostContext } from "../../motion/StudioHost";
import { mountRenderQueue, stubRenderFetch, type MountedQueue } from "./renderQueueTestHarness";
import { setBrowserExportEnabled } from "./renderSettings";
import { usePreviewIframeStore } from "../../player/store/previewIframeStore";
import { usePlayerStore } from "../../player/store/playerStore";
import { RenderQueue, type StartRenderHandler } from "./RenderQueue";
import type { RenderJob } from "./useRenderQueue";
import {
  clearInterruptedBrowserExports,
  INTERRUPTED_BROWSER_EXPORT_MESSAGE,
} from "./interruptedBrowserExports";

type ExportOptions = { signal: AbortSignal; onProgress: (update: { progress: number; stage: string }) => void };
const running: ExportOptions[] = [];
const runIsolatedBrowserExportMock = vi.fn((options: ExportOptions) => {
  running.push(options);
  return new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  });
});

vi.mock("../../render/isolatedBrowserExport", () => ({
  runIsolatedBrowserExport: runIsolatedBrowserExportMock,
}));
vi.mock("../../telemetry/policy", () => ({ browserTelemetryAllowed: () => false }));
vi.mock("../../telemetry/config", () => ({ getAnonymousId: () => "unused" }));
vi.mock("../../telemetry/events", () => ({ trackStudioRenderStart: vi.fn() }));

const { useRenderQueue } = await import("./useRenderQueue");
const swr = await import("../../motion/swrCache");

const queues: MountedQueue[] = [];
let root: Root | null = null;

function mount(projectId = "demo") {
  const mounted = mountRenderQueue(useRenderQueue, projectId, "index.html");
  let unmounted = false;
  const queue: MountedQueue = {
    api: mounted.api,
    unmount: () => {
      if (unmounted) return;
      unmounted = true;
      mounted.unmount();
    },
  };
  queues.push(queue);
  return queue;
}

function preparePreview() {
  vi.stubGlobal("VideoEncoder", class {});
  vi.stubGlobal("VideoFrame", class {});
  setBrowserExportEnabled(true);
  const meta = document.createElement("meta");
  meta.name = "openmotion-preview-origin";
  meta.content = "https://preview.example.com";
  document.head.appendChild(meta);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("src", "https://preview.example.com/api/projects/demo/preview?pt=tok");
  iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
  Object.defineProperty(iframe, "contentDocument", {
    get: () => {
      throw new Error("Blocked a frame with origin");
    },
  });
  usePreviewIframeStore.getState().setIframe(iframe);
  usePlayerStore.setState({
    duration: 68,
    elements: [{ id: "t1", tag: "p", start: 0, duration: 68, track: 0, text: { value: "Hello" } }],
    timelineReady: true,
  });
}

async function startBrowserExport(queue: MountedQueue) {
  await act(async () => {
    await queue.api().startRender({ format: "mp4", fps: 30, quality: "standard", engine: "browser", origin: "export_panel" });
  });
  await vi.waitFor(() => expect(running).toHaveLength(1));
  act(() => running[0]!.onProgress({ progress: 51, stage: "Rendering" }));
  expect((queue.api().jobs as RenderJob[])[0]).toMatchObject({ status: "rendering", progress: 51 });
}

beforeEach(() => {
  stubRenderFetch();
  preparePreview();
});

afterEach(() => {
  for (const queue of queues.splice(0)) queue.unmount();
  if (root) act(() => root?.unmount());
  root = null;
  running.length = 0;
  runIsolatedBrowserExportMock.mockClear();
  clearInterruptedBrowserExports();
  setBrowserExportEnabled(false);
  usePreviewIframeStore.getState().setIframe(null);
  document.head.querySelectorAll('meta[name="openmotion-preview-origin"]').forEach((el) => el.remove());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("browser export stopped by an editor remount", () => {
  it("keeps the stopped export as a failed row with its settings after the editor remounts", async () => {
    const first = mount();
    await startBrowserExport(first);

    first.unmount();
    expect(running[0]!.signal.aborted).toBe(true);

    const second = mount();
    await vi.waitFor(() => expect(second.api().jobs).toHaveLength(1));
    const [job] = second.api().jobs as RenderJob[];
    expect(job).toMatchObject({
      browserLocal: true,
      status: "failed",
      progress: 51,
      interrupted: true,
      error: INTERRUPTED_BROWSER_EXPORT_MESSAGE,
      retry: { format: "mp4", quality: "standard", fps: 30 },
    });
    expect(second.api().isRendering).toBe(false);
    // The Export panel reopens once to show it, then stays as the user leaves it.
    expect(second.api().interruptedExport).toBe(job!.id);
    act(() => second.api().acknowledgeInterruptedExport(job!.id));
    expect(second.api().interruptedExport).toBeNull();
    second.unmount();
    const third = mount();
    await vi.waitFor(() => expect(third.api().jobs).toHaveLength(1));
    expect(third.api().interruptedExport).toBeNull();
  });

  it("does not report an export the user stopped", async () => {
    const first = mount();
    await startBrowserExport(first);
    const [job] = first.api().jobs as RenderJob[];
    await act(async () => {
      await first.api().cancelRender(job!.id);
    });
    first.unmount();

    const second = mount();
    await act(async () => {});
    expect(second.api().jobs).toHaveLength(0);
    expect(second.api().interruptedExport).toBeNull();
  });

  it("forgets the stopped export once the user removes it or starts a new one", async () => {
    const first = mount();
    await startBrowserExport(first);
    first.unmount();

    const second = mount();
    await vi.waitFor(() => expect(second.api().jobs).toHaveLength(1));
    const [job] = second.api().jobs as RenderJob[];
    await act(async () => {
      await second.api().deleteRender(job!.id);
    });
    second.unmount();

    const third = mount();
    await act(async () => {});
    expect(third.api().jobs).toHaveLength(0);
  });

  it("never shows another account's stopped export", async () => {
    vi.spyOn(swr, "getPrivateSwrIdentity").mockReturnValue("account-a:workspace");
    const first = mount();
    await startBrowserExport(first);
    first.unmount();

    vi.spyOn(swr, "getPrivateSwrIdentity").mockReturnValue("account-b:workspace");
    const second = mount();
    await act(async () => {});
    expect(second.api().jobs).toHaveLength(0);
    expect(second.api().interruptedExport).toBeNull();
  });
});

describe("retry action for an interrupted browser export", () => {
  const interrupted: RenderJob = {
    id: "stopped",
    browserLocal: true,
    status: "failed",
    progress: 51,
    filename: "Figma.mp4",
    createdAt: 1,
    interrupted: true,
    error: INTERRUPTED_BROWSER_EXPORT_MESSAGE,
    retry: { format: "mp4", quality: "standard", fps: 30, resolution: undefined },
  };

  function renderQueue(jobs: RenderJob[], onStartRender: StartRenderHandler, isRendering = false) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <StudioHostContext.Provider value={{ mvpEditor: false }}>
          <RenderQueue
            jobs={jobs}
            projectId="demo"
            onDelete={vi.fn()}
            onClearCompleted={vi.fn()}
            onStartRender={onStartRender}
            isRendering={isRendering}
            compositionDimensions={{ width: 1280, height: 720 }}
            ffmpeg={{ ok: true, mode: "remote-worker" }}
            ffmpegChecking={false}
            onRecheckFfmpeg={vi.fn()}
          />
        </StudioHostContext.Provider>,
      );
    });
    return host;
  }

  const retryButton = (host: HTMLElement) =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Export again");

  it("starts the same browser export again", () => {
    const onStartRender = vi.fn<StartRenderHandler>();
    const host = renderQueue([interrupted], onStartRender);
    expect(host.textContent).toContain(INTERRUPTED_BROWSER_EXPORT_MESSAGE);
    act(() => retryButton(host)!.click());
    expect(onStartRender).toHaveBeenCalledExactlyOnceWith("mp4", "standard", "auto", 30, undefined, undefined, "browser");
  });

  it("offers no retry for an ordinary failure", () => {
    const host = renderQueue([{ ...interrupted, interrupted: undefined, retry: undefined, error: "Browser export failed" }], vi.fn());
    expect(retryButton(host)).toBeUndefined();
  });
});
