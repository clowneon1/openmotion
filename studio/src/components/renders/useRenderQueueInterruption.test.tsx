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
import { StudioShellProvider, type StudioShellValue } from "../../contexts/StudioContext";
import { RenderQueuePanel } from "./RenderQueuePanel";
import { StudioHostContext } from "../../motion/StudioHost";
import { mountRenderQueue, renderPosts, stubRenderFetch, type MountedQueue } from "./renderQueueTestHarness";
import { setBrowserExportEnabled } from "./renderSettings";
import { usePreviewIframeStore } from "../../player/store/previewIframeStore";
import { usePlayerStore } from "../../player/store/playerStore";
import { RenderQueue, type StartRenderHandler } from "./RenderQueue";
import type { RenderJob } from "./useRenderQueue";
import {
  clearInterruptedBrowserExports,
  forgetInterruptedBrowserExports,
  interruptedBrowserExports,
  recordInterruptedBrowserExport,
  unannouncedBrowserExport,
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

const account = { userId: "account-a", workspaceId: "workspace" };
const options = { format: "webm", quality: "high", resolution: "landscape", fps: 60, engine: "browser", origin: "export_panel" } as const;
let disconnect: () => void;

async function startBrowserExport(queue: MountedQueue) {
  await act(async () => {
    await queue.api().startRender(options);
  });
  await vi.waitFor(() => expect(running).toHaveLength(1));
  act(() => running[0]!.onProgress({ progress: 51, stage: "Rendering" }));
  expect((queue.api().jobs as RenderJob[])[0]).toMatchObject({ status: "rendering", progress: 51 });
}

beforeEach(() => {
  disconnect = swr.connectSwrCache(false);
  swr.setPrivateSwrIdentity(account);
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
  disconnect();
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
      retry: { format: "webm", quality: "high", fps: 60, resolution: "landscape", composition: "index.html" },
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

  it("forgets the stopped export once the user removes it", async () => {
    const first = mount();
    await startBrowserExport(first);
    first.unmount();

    const second = mount();
    await vi.waitFor(() => expect(second.api().jobs).toHaveLength(1));
    const [job] = second.api().jobs as RenderJob[];
    await act(async () => {
      await second.api().deleteRender(job!.id);
    });
    expect(second.api().interruptedExport).toBeNull();
    second.unmount();

    const third = mount();
    await act(async () => {});
    expect(third.api().jobs).toHaveLength(0);
  });

  async function remountBeforeAccount() {
    const first = mount();
    await startBrowserExport(first);
    first.unmount();
    disconnect();
    disconnect = swr.connectSwrCache(false);
    return mount();
  }

  it("waits for the same verified account on a fresh mounted cache", async () => {
    const second = await remountBeforeAccount();
    expect(second.api().jobs).toEqual([]);
    expect(second.api().interruptedExport).toBeNull();
    act(() => { swr.setPrivateSwrIdentity(account); });
    expect(second.api().jobs).toHaveLength(1);
    expect(second.api().interruptedExport).toBe(second.api().jobs[0]!.id);
  });

  it.each(["logout", "unauthorized", "switch", "anonymous"] as const)(
    "retires stopped jobs on %s even between editor mounts", async reason => {
      const second = await remountBeforeAccount();
      second.unmount();
      if (reason === "anonymous") swr.setPrivateSwrIdentity(null);
      else if (reason === "switch") swr.setPrivateSwrIdentity({ ...account, workspaceId: "other" });
      else swr.clearPrivateSwrCache(reason);
      swr.setPrivateSwrIdentity(account);
      expect(mount().api().jobs).toEqual([]);
    },
  );

  it.each(["logout", "unauthorized", "switch"] as const)(
    "aborts without recording a running export on %s", async reason => {
      const first = mount();
      await startBrowserExport(first);
      act(() => {
        if (reason === "switch") swr.setPrivateSwrIdentity({ userId: "account-b" });
        else swr.clearPrivateSwrCache(reason);
      });
      expect(running[0]!.signal.aborted).toBe(true);
      expect(first.api().interruptedExport).toBeNull();
      expect(first.api().jobs).toEqual([]);
      act(() => { swr.setPrivateSwrIdentity(account); });
      expect(first.api().jobs).toEqual([]);
    },
  );

  it("cannot write back a retired task if unmount races a 401", async () => {
    const first = mount();
    await startBrowserExport(first);
    act(() => {
      swr.clearPrivateSwrCache("unauthorized");
      first.unmount();
    });
    swr.setPrivateSwrIdentity(account);
    expect(mount().api().jobs).toEqual([]);
  });

  it("does not recover an unscoped attempt", async () => {
    swr.setPrivateSwrIdentity(null);
    const first = mount();
    await startBrowserExport(first);
    first.unmount();
    expect(mount().api().jobs).toEqual([]);
    act(() => { swr.setPrivateSwrIdentity(account); });
    expect(mount().api().jobs).toEqual([]);
  });

  it.each(["complete", "failed"] as const)("does not reclassify a %s export", async status => {
    if (status === "complete") runIsolatedBrowserExportMock.mockResolvedValueOnce({ blobUrl: "blob:fixture", durationMs: 1 });
    else runIsolatedBrowserExportMock.mockRejectedValueOnce(new Error("Encoder failed"));
    const first = mount();
    await act(async () => { await first.api().startRender(options); });
    await vi.waitFor(() => expect(first.api().jobs[0]?.status).toBe(status));
    first.unmount();
    expect(mount().api().jobs).toEqual([]);
  });

  it.each(["browser", "server", "hide"] as const)("removes the old row and notice on %s", async action => {
    const first = mount();
    await startBrowserExport(first);
    first.unmount();
    const next = mount();
    expect(next.api().jobs[0]?.interrupted).toBe(true);
    await act(async () => {
      if (action === "hide") next.api().clearCompleted();
      else await next.api().startRender({ ...options, engine: action });
    });
    expect(next.api().interruptedExport).toBeNull();
    expect(next.api().jobs.some(job => job.interrupted)).toBe(false);
    if (action !== "hide") expect(next.api().jobs[0]?.status).toBe("rendering");
    if (action === "browser") await act(async () => { await next.api().cancelRender(next.api().jobs[0]!.id); });
    next.unmount();
    expect(mount().api().jobs).toEqual([]);
  });

  it("blocks two starts before React flushes the queue", async () => {
    const first = mount();
    await act(async () => { await Promise.all([first.api().startRender(options), first.api().startRender(options)]); });
    expect(runIsolatedBrowserExportMock).toHaveBeenCalledTimes(1);
    expect(first.api().jobs).toHaveLength(1);
  });

  it.each(["unmount", "logout"])("ignores a start held by pending saves across %s", async boundary => {
    const first = mount();
    const start = first.api().startRender;
    if (boundary === "logout") act(() => swr.clearPrivateSwrCache("logout"));
    else first.unmount();
    await act(async () => { await start(options); });
    expect(runIsolatedBrowserExportMock).not.toHaveBeenCalled();
  });

  it("does not send a stale panel browser request to the server", async () => {
    const fetchMock = stubRenderFetch();
    const first = mount();
    await act(async () => { await first.api().startRender({ ...options, composition: "other.html" }); });
    expect(renderPosts(fetchMock)).toHaveLength(0);
    expect(runIsolatedBrowserExportMock).not.toHaveBeenCalled();
  });

  it("aborts a project switch in place without announcing a remount on return", async () => {
    const activeComp = { current: "index.html" };
    let queue!: ReturnType<typeof useRenderQueue>;
    function Harness({ projectId }: { projectId: string }) {
      queue = useRenderQueue(projectId, activeComp);
      return null;
    }
    root = createRoot(document.createElement("div"));
    const show = (projectId: string) => act(async () => { root?.render(<Harness projectId={projectId} />); });
    await show("demo");
    await act(async () => { await queue.startRender(options); });
    await show("other");
    expect(running[0]!.signal.aborted).toBe(true);
    expect(queue.jobs).toEqual([]);
    await show("demo");
    expect(queue.jobs).toEqual([]);
    expect(queue.interruptedExport).toBeNull();
  });

  it("only forgets a matching account's stopped jobs", async () => {
    const first = mount();
    await startBrowserExport(first);
    first.unmount();
    forgetInterruptedBrowserExports("demo", "account-b:workspace");
    expect(interruptedBrowserExports("demo", null)).toEqual([]);
    expect(interruptedBrowserExports("demo", "account-b:workspace")).toEqual([]);
    expect(interruptedBrowserExports("demo", swr.getPrivateSwrIdentity())).toHaveLength(1);
  });

  it("keeps the newest ten, isolates projects, announces the batch once and expires at six hours", () => {
    const scope = swr.getPrivateSwrIdentity();
    const now = Date.now();
    for (let i = 0; i < 11; i++) {
      recordInterruptedBrowserExport({
        projectId: i === 1 ? "other" : "demo", scope,
        job: { id: String(i), filename: "fixture.webm", createdAt: now, progress: 10 },
        retry: { ...options, composition: "index.html" },
      });
    }
    const first = mount();
    expect(first.api().jobs).toHaveLength(9);
    expect(first.api().interruptedExport).toBe("10");
    act(() => first.api().acknowledgeInterruptedExport("10"));
    first.unmount();
    expect(mount().api().interruptedExport).toBeNull();
    expect(unannouncedBrowserExport("other", scope)).toBe("1");
    vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 60 * 1000);
    expect(unannouncedBrowserExport("other", scope)).toBeNull();
    expect(interruptedBrowserExports("demo", scope)).toEqual([]);
  });
});

describe("retry action for an interrupted browser export", () => {
  const interrupted: RenderJob = {
    id: "stopped",
    browserLocal: true,
    status: "failed",
    progress: 51,
    filename: "demo.webm",
    createdAt: 1,
    interrupted: true,
    error: INTERRUPTED_BROWSER_EXPORT_MESSAGE,
    retry: { format: "webm", quality: "high", fps: 60, resolution: "landscape", composition: "index.html" },
  };

  function renderQueue(jobs: RenderJob[], onStartRender: StartRenderHandler, canBrowserExport = true) {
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
            isRendering={false}
            canBrowserExport={canBrowserExport}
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

  it("queues one browser attempt from the panel after saves and replaces the interrupted scene", async () => {
    const scene = "compositions/title.html";
    const saves = Promise.withResolvers<void>();
    const waitForPendingDomEditSaves = vi.fn(() => saves.promise);
    const first = mountRenderQueue(useRenderQueue, "demo", scene);
    try {
      await startBrowserExport(first);
    } finally {
      first.unmount();
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const activeComp = { current: scene };
    function Panel() {
      const renderQueue = useRenderQueue("demo", activeComp);
      const shell = { projectId: "demo", activeCompPath: scene, waitForPendingDomEditSaves, renderQueue } as StudioShellValue;
      return <StudioShellProvider value={shell}><RenderQueuePanel /></StudioShellProvider>;
    }
    await act(async () => { root?.render(<Panel />); });
    const button = retryButton(host)!;
    act(() => { button.click(); button.click(); });
    expect(waitForPendingDomEditSaves).toHaveBeenCalledTimes(1);
    expect(running).toHaveLength(1);
    await act(async () => { saves.resolve(); });
    expect(running).toHaveLength(2);
    expect(running[1]).toMatchObject({
      activeCompPath: scene, format: "webm", quality: "high", resolution: "landscape", fps: 60,
    });
    expect(host.textContent).not.toContain(INTERRUPTED_BROWSER_EXPORT_MESSAGE);
  });

  it("locks retry while saves are pending and reuses non-default settings", async () => {
    const saves = Promise.withResolvers<void>();
    const onStartRender = vi.fn<StartRenderHandler>(() => saves.promise);
    const host = renderQueue([interrupted], onStartRender);
    expect(host.textContent).toContain(INTERRUPTED_BROWSER_EXPORT_MESSAGE);
    const button = retryButton(host)!;
    act(() => { button.click(); button.click(); });
    await act(async () => { saves.resolve(); });
    expect(onStartRender).toHaveBeenCalledExactlyOnceWith("webm", "high", "landscape", 60, undefined, undefined, "browser");
  });

  it("withholds retry when the selected scene is not open", () => {
    expect(retryButton(renderQueue([interrupted], vi.fn(), false))).toBeUndefined();
  });

  it("withholds retry when another scene is now open", () => {
    const other = { ...interrupted, retry: { ...interrupted.retry, composition: "other.html" } };
    expect(retryButton(renderQueue([other], vi.fn()))).toBeUndefined();
  });

  it("offers no retry for an ordinary failure", () => {
    const host = renderQueue([{ ...interrupted, interrupted: undefined, retry: undefined, error: "Browser export failed" }], vi.fn());
    expect(retryButton(host)).toBeUndefined();
  });
});
