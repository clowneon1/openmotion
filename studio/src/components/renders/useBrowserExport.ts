import { useCallback, useEffect, useRef } from "react";
import { getPrivateCacheEpoch, getPrivateSwrIdentity } from "../../motion/swrCache";
import type { BrowserExportOptions } from "../../render/browserExport";
import { isIsolatedPreviewIframe } from "../../render/browserExportPreflight";
import { recordInterruptedBrowserExport } from "./interruptedBrowserExports";
import type { RenderJob } from "./useRenderQueue";

type Attempt = Parameters<typeof recordInterruptedBrowserExport>[0] & {
  controller: AbortController;
  epoch: number;
};

export function useBrowserExport(
  projectId: string | null,
  accountEpoch: number,
  setJobs: (update: (jobs: RenderJob[]) => RenderJob[]) => void,
) {
  const active = useRef<Attempt | null>(null);
  const mounted = useRef(false);
  const blobs = useRef(new Set<string>());
  const releaseBlob = useCallback((url: string) => {
    URL.revokeObjectURL(url);
    blobs.current.delete(url);
  }, []);

  const reset = useCallback(() => {
    active.current?.controller.abort();
    active.current = null;
    blobs.current.forEach(releaseBlob);
  }, [releaseBlob]);

  useEffect(() => {
    reset();
  }, [projectId, accountEpoch, reset]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const attempt = active.current;
      if (attempt && !attempt.controller.signal.aborted && attempt.epoch === getPrivateCacheEpoch()) {
        recordInterruptedBrowserExport(attempt);
      }
      reset();
    };
  }, [reset]);

  const run = useCallback(async (
    job: RenderJob, options: BrowserExportOptions, previewOrigin: string | undefined, composition: string,
  ) => {
    const { projectId, format, quality, fps, resolution, iframe } = options;
    const controller = new AbortController();
    const attempt: Attempt = {
      projectId, controller, epoch: accountEpoch, scope: getPrivateSwrIdentity(),
      job: { ...job }, retry: { format, quality, fps, resolution, composition },
    };
    active.current = attempt;
    const update = (patch: Partial<RenderJob>) => {
      if (active.current !== attempt) return;
      setJobs(previous => previous.map(item => item.id === job.id ? { ...item, ...patch } : item));
    };
    const common: BrowserExportOptions = {
      ...options, signal: controller.signal,
      onProgress: ({ progress, stage }) => {
        if (controller.signal.aborted) return;
        attempt.job.progress = progress;
        update({ progress, stage });
      },
    };
    try {
      const result = previewOrigin && (!iframe || isIsolatedPreviewIframe(iframe))
        ? await import("../../render/isolatedBrowserExport").then(({ runIsolatedBrowserExport }) =>
            runIsolatedBrowserExport({ ...common, previewOrigin, activeCompPath: composition }))
        : await import("../../render/browserExport").then(({ runBrowserExport }) => runBrowserExport(common));
      if (active.current !== attempt || controller.signal.aborted) {
        URL.revokeObjectURL(result.blobUrl);
        update({ status: "cancelled", stage: "cancelled" });
        return;
      }
      blobs.current.add(result.blobUrl);
      const fpsInfo = result.stats
        ? ` · ${result.stats.effectiveFps.toFixed(1)} fps (${result.stats.htmlMode}, snapdom ×${result.stats.snapdomCaptures})`
        : "";
      update({
        status: "complete", progress: 100, stage: `Completed${fpsInfo}`, localBlobUrl: result.blobUrl,
        fileAvailable: true, durationMs: result.durationMs,
      });
    } catch (err) {
      const aborted = controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError");
      update(aborted
        ? { status: "cancelled", stage: "cancelled" }
        : { status: "failed", error: err instanceof Error ? err.message : "Browser export failed" });
    } finally {
      if (active.current === attempt) active.current = null;
    }
  }, [accountEpoch, setJobs]);

  return { active, mounted, run, releaseBlob };
}
