import { resolveProbeSource } from "../components/thumbnailUtils";
import { TIMELINE_VIEWPORT_BUDGETS } from "./timelineViewportBudgets";
import { isMediaReadAbort, mediaUrlSourceOptions, reportMediaFetchFailure } from "./mediaFetch";

export interface MediaProbeResult {
  duration: number;
  width?: number;
  height?: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

interface CachedProbe {
  result: MediaProbeResult;
  lastAccess: number;
}

type ProbeConsumer = () => boolean;

interface PendingProbe {
  promise: Promise<MediaProbeResult | null>;
  consumers: Set<ProbeConsumer>;
  cancelReads?: () => void;
}

const alwaysCurrent = () => true;
const cache = new Map<string, CachedProbe>();
const inflight = new Map<string, PendingProbe>();
// URLs whose probe failed (CORS, 404, non-media). Remembered so the rAF-driven
// timeline re-derive doesn't re-fetch them every frame and flood the console.
const failed = new Map<string, { failedAt: number; lastAccess: number }>();
let accessSequence = 0;
let activeProbes = 0;

interface QueuedProbe {
  key: string;
  resolve: (result: MediaProbeResult | null) => void;
}

const probeQueue: QueuedProbe[] = [];

let mediabunnyModule: typeof import("mediabunny") | null | false = null;

async function loadMediabunny() {
  if (mediabunnyModule === false) return null;
  if (mediabunnyModule) return mediabunnyModule;
  try {
    mediabunnyModule = await import("mediabunny");
    return mediabunnyModule;
  } catch {
    mediabunnyModule = false;
    return null;
  }
}

function normalizeUrl(url: string): string {
  try {
    return new URL(url, window.location.href).href;
  } catch {
    return url;
  }
}

async function probeOne(url: string, pending: PendingProbe): Promise<MediaProbeResult | null> {
  const mb = await loadMediabunny();
  if (!mb || inflight.get(url) !== pending) return null;

  const options = mediaUrlSourceOptions("probe");
  const input = new mb.Input({
    source: new mb.UrlSource(url, options),
    formats: mb.ALL_FORMATS,
  });
  pending.cancelReads = options.cancelReads;
  try {
    const duration = await input.getDurationFromMetadata();
    if (duration == null || !Number.isFinite(duration) || duration <= 0) return null;

    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();

    const result: MediaProbeResult = {
      duration,
      width: videoTrack?.displayWidth,
      height: videoTrack?.displayHeight,
      hasVideo: videoTrack != null,
      hasAudio: audioTracks.length > 0,
    };
    return result;
  } finally {
    input.dispose();
    options.cancelReads();
  }
}

function getCachedProbe(url: string): MediaProbeResult | undefined {
  const cached = cache.get(normalizeUrl(url));
  if (cached) cached.lastAccess = ++accessSequence;
  return cached?.result;
}

function evictMetadataOverflow(): void {
  const overflow = cache.size + failed.size - TIMELINE_VIEWPORT_BUDGETS.metadataRegistryEntries;
  if (overflow <= 0) return;
  const entries = [
    ...Array.from(cache, ([key, value]) => ({ key, at: value.lastAccess, failed: false })),
    ...Array.from(failed, ([key, value]) => ({ key, at: value.lastAccess, failed: true })),
  ].sort((left, right) => left.at - right.at);
  for (const entry of entries.slice(0, overflow)) {
    if (entry.failed) failed.delete(entry.key);
    else cache.delete(entry.key);
  }
}

/**
 * Re-apply the cached probe `sourceDuration` to media elements that arrive
 * without it. Re-deriving the timeline (e.g. after a clip move) produces fresh
 * objects whose duration the DOM scan may not have, and the async probe skips
 * already-cached srcs — so without this, trimmed waveforms lose their window.
 */
export function applyCachedSourceDurations<
  T extends { src?: string; tag: string; sourceDuration?: number },
>(elements: T[], projectId: string | null): T[] {
  return elements.map((el) => {
    const tag = el.tag.toLowerCase();
    if (!el.src || el.sourceDuration != null || (tag !== "audio" && tag !== "video")) return el;
    const source = resolveProbeSource(el.src, projectId);
    const cached = source ? getCachedProbe(source) : undefined;
    return cached?.duration && cached.duration > 0
      ? { ...el, sourceDuration: cached.duration }
      : el;
  });
}

/**
 * Probe (header-only, cheap) any media elements still missing sourceDuration
 * after the cache pass, applying each resolved duration via `apply(key, secs)`.
 * Skips already-cached srcs.
 */
export async function probeMissingSourceDurations<
  T extends { src?: string; tag: string; sourceDuration?: number; key?: string; id: string },
>(
  elements: T[],
  projectId: string | null,
  apply: (key: string, durationSeconds: number) => void,
  isCurrent: ProbeConsumer = alwaysCurrent,
): Promise<void> {
  const needs = elements.flatMap((el) => {
    if (
      !el.src ||
      el.sourceDuration != null ||
      !["video", "audio"].includes(el.tag.toLowerCase())
    ) {
      return [];
    }
    const source = resolveProbeSource(el.src, projectId);
    if (!source) return [];
    return !getCachedProbe(source) && !hasFreshFailure(normalizeUrl(source))
      ? [{ el, source }]
      : [];
  });
  if (needs.length === 0) return;
  await Promise.allSettled(
    needs.map(async ({ el, source }) => {
      const result = await probeMediaUrl(source, isCurrent);
      if (result && isCurrent()) apply(el.key ?? el.id, result.duration);
    }),
  );
}

function hasFreshFailure(key: string): boolean {
  const failedAt = failed.get(key);
  if (failedAt === undefined) return false;
  if (Date.now() - failedAt.failedAt < TIMELINE_VIEWPORT_BUDGETS.metadataFailureTtlMs) {
    failedAt.lastAccess = ++accessSequence;
    return true;
  }
  failed.delete(key);
  return false;
}

export async function probeMediaUrl(
  url: string,
  isCurrent: ProbeConsumer = alwaysCurrent,
): Promise<MediaProbeResult | null> {
  const key = normalizeUrl(url);
  const cached = getCachedProbe(key);
  if (cached) return cached;
  if (hasFreshFailure(key)) return null;

  const existing = inflight.get(key);
  if (existing) {
    existing.consumers.add(isCurrent);
    return existing.promise;
  }

  const promise = new Promise<MediaProbeResult | null>((resolve) => {
    probeQueue.push({ key, resolve });
  });
  if (!inflight.size) window.addEventListener("pagehide", retireProbes);
  inflight.set(key, { promise, consumers: new Set([isCurrent]) });
  pumpProbeQueue();
  return promise;
}

function pumpProbeQueue(): void {
  while (activeProbes < TIMELINE_VIEWPORT_BUDGETS.concurrentMetadataJobs) {
    const queued = probeQueue.shift();
    if (!queued) return;
    activeProbes++;
    void runProbe(queued, inflight.get(queued.key)!);
  }
}

async function runProbe({ key, resolve }: QueuedProbe, pending: PendingProbe) {
  let result: MediaProbeResult | null = null;
  let interrupted = false;
  try {
    result = await probeOne(key, pending);
  } catch (error) {
    // Timeline discovery and track audio share a read. One component leaving
    // must not mask a real failure for another consumer of the same URL.
    interrupted = inflight.get(key) !== pending || isMediaReadAbort(error) ||
      !Array.from(pending.consumers).some(isCurrent => isCurrent());
    if (!interrupted) reportMediaFetchFailure(error);
  } finally {
    const current = inflight.get(key) === pending;
    if (current) {
      inflight.delete(key);
      if (!inflight.size) window.removeEventListener("pagehide", retireProbes);
      if (result) cache.set(key, { result, lastAccess: ++accessSequence });
      else if (!interrupted) failed.set(key, { failedAt: Date.now(), lastAccess: ++accessSequence });
      evictMetadataOverflow();
    }
    resolve(current ? result : null);
    activeProbes--;
    pumpProbeQueue();
  }
}

function retireProbes(): void {
  window.removeEventListener("pagehide", retireProbes);
  for (const queued of probeQueue.splice(0)) queued.resolve(null);
  for (const pending of inflight.values()) pending.cancelReads?.();
  inflight.clear();
}

export function getMediaProbeDiagnostics() {
  return { cached: cache.size, failed: failed.size, inflight: inflight.size };
}

export function resetMediaProbeRegistry(): void {
  retireProbes();
  cache.clear();
  failed.clear();
  accessSequence = 0;
}
