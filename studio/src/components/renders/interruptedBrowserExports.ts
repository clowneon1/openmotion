import type { RenderJob, StartRenderOptions } from "./useRenderQueue";

/**
 * Browser export runs inside the mounted editor: it captures the live preview
 * iframe and encodes in this document. When the host remounts the editor (for
 * example after it rechecks the sign-in), the running export cannot survive.
 * Until now it was aborted silently and the queue came back empty, so the user
 * saw the Export panel vanish with no file and no reason.
 *
 * This registry lives at module scope, so it outlives an editor remount in the
 * same document. It records the attempts that were stopped by the remount and
 * the settings they ran with; the remounted queue shows them as failed rows
 * with a retry action and reopens the Export panel once.
 */
export const INTERRUPTED_BROWSER_EXPORT_MESSAGE =
  "Browser export stopped because the editor reloaded. No file was saved. Export again to retry.";

export type BrowserExportRetry = Pick<StartRenderOptions, "format" | "quality" | "fps" | "resolution">;

type Interrupted = {
  projectId: string;
  scope: string | null;
  job: RenderJob;
  announced: boolean;
};

const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_ENTRIES = 10;
let entries: Interrupted[] = [];

function prune(now = Date.now()) {
  entries = entries.filter(entry => now - entry.job.createdAt < MAX_AGE_MS).slice(-MAX_ENTRIES);
}

export function recordInterruptedBrowserExport(input: {
  projectId: string;
  scope: string | null;
  job: Pick<RenderJob, "id" | "requestId" | "filename" | "createdAt" | "progress" | "settings">;
  retry: BrowserExportRetry;
}): void {
  prune();
  entries = entries.filter(entry => entry.job.id !== input.job.id);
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

/** Identity must match when both sides know it; another account never sees the row. */
function visible(entry: Interrupted, projectId: string, scope: string | null) {
  return entry.projectId === projectId && (entry.scope === null || scope === null || entry.scope === scope);
}

export function interruptedBrowserExports(projectId: string, scope: string | null): RenderJob[] {
  prune();
  return entries.filter(entry => visible(entry, projectId, scope)).map(entry => entry.job);
}

/** The newest stopped export the user has not been shown yet, if any. */
export function unannouncedBrowserExport(projectId: string, scope: string | null): string | null {
  return entries.filter(entry => !entry.announced && visible(entry, projectId, scope)).at(-1)?.job.id ?? null;
}

export function announceInterruptedBrowserExport(jobId: string): void {
  for (const entry of entries) if (entry.job.id === jobId) entry.announced = true;
}

export function forgetInterruptedBrowserExports(projectId: string, jobIds?: Iterable<string>): void {
  const ids = jobIds ? new Set(jobIds) : null;
  entries = entries.filter(entry => entry.projectId !== projectId || (ids !== null && !ids.has(entry.job.id)));
}

export function clearInterruptedBrowserExports(): void {
  entries = [];
}
