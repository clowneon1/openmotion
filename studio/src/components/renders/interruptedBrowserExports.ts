import { subscribePrivateSwrIdentity } from "../../motion/swrCache";
import type { RenderJob, StartRenderOptions } from "./useRenderQueue";

export const INTERRUPTED_BROWSER_EXPORT_MESSAGE =
  "Browser export was interrupted. No file was saved. Select the original scene and export again.";

export type BrowserExportRetry = Pick<StartRenderOptions, "format" | "quality" | "fps" | "resolution"> & { composition: string };

type Interrupted = {
  projectId: string;
  scope: string;
  job: RenderJob;
  announced: boolean;
};

const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_ENTRIES = 10;
let entries: Interrupted[] = [];

// Keep same-account attempts across editor mounts, including the gap before getAccount resolves.
subscribePrivateSwrIdentity(scope => {
  entries = entries.filter(entry => entry.scope === scope);
});

function prune(now = Date.now()) {
  entries = entries.filter(entry => now - entry.job.createdAt < MAX_AGE_MS).slice(-MAX_ENTRIES);
}

export function recordInterruptedBrowserExport(input: {
  projectId: string;
  scope: string | null;
  job: Pick<RenderJob, "id" | "requestId" | "filename" | "createdAt" | "progress" | "settings">;
  retry: BrowserExportRetry;
}): void {
  if (!input.scope) return;
  forgetInterruptedBrowserExports(input.projectId, input.scope, [input.job.id]);
  entries.push({
    projectId: input.projectId,
    scope: input.scope,
    announced: false,
    job: {
      id: input.job.id,
      requestId: input.job.requestId,
      browserLocal: true,
      status: "failed",
      progress: input.job.progress,
      filename: input.job.filename,
      createdAt: input.job.createdAt,
      settings: input.job.settings,
      error: INTERRUPTED_BROWSER_EXPORT_MESSAGE,
      interrupted: true,
      retry: input.retry,
    },
  });
  prune();
}

function visible(entry: Interrupted, projectId: string, scope: string | null) {
  return entry.projectId === projectId && entry.scope === scope;
}

export function interruptedBrowserExports(projectId: string, scope: string | null): RenderJob[] {
  prune();
  return entries.filter(entry => visible(entry, projectId, scope)).map(entry => entry.job);
}

/** The newest stopped export the user has not been shown yet, if any. */
export function unannouncedBrowserExport(projectId: string, scope: string | null): string | null {
  prune();
  return entries.filter(entry => !entry.announced && visible(entry, projectId, scope)).at(-1)?.job.id ?? null;
}

export function announceInterruptedBrowserExports(projectId: string, scope: string | null): void {
  for (const entry of entries) if (visible(entry, projectId, scope)) entry.announced = true;
}

export function forgetInterruptedBrowserExports(projectId: string, scope: string | null, jobIds?: Iterable<string>): void {
  const ids = jobIds ? new Set(jobIds) : null;
  entries = entries.filter(entry => !visible(entry, projectId, scope) || (ids !== null && !ids.has(entry.job.id)));
}

export function clearInterruptedBrowserExports(): void {
  entries = [];
}
