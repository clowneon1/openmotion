import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, eq, gt, or } from 'drizzle-orm';
import type { RenderExecutionAdapter } from '../render-execution/adapter.ts';
import type { ExecutionCompletion } from '../render-execution/results.ts';
import { MAX_RENDER_INPUT_BYTES } from '../render-execution/contract.ts';
import { runIsolatedExport, runIsolatedThumbnail, verifyIsolatedExport } from '../render-execution/broker-operations.ts';
import {
  ScratchLimitError,
  pluginRoot,
  resolveTemplateDefaultFps,
  runHyperframesIsolated,
  snapshotExportExpectationIsolated,
  type CommandResult,
  type IsolatedExecuteOptions,
} from '../../hyperframes.ts';
import {
  verificationBinaries,
  verifyExport,
  type ExportExpectation,
  type VerificationReport,
} from '../../scripts/verify-export.ts';
import { computeProjectRevision, projectPath } from '../../shared/project-validation.ts';
import { buildCompThumbCacheKey } from '../contracts/render-cache.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import { classifyRenderFailure } from '../../shared/render-failure.ts';
import { CloudError } from '../contracts/errors.ts';
import type { JobProgressEvent, ProjectEvent, RenderWorkerHealth } from '../contracts/events.ts';
import type { RenderExportJobName, RenderExportPayloadMap } from '../contracts/jobs.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import { projectFiles, projectVersionFiles } from '../db/schema/project-files.ts';
import { workRounds } from '../db/schema/projects.ts';
import { allocatedBytes, recordRenderScratchWouldExceed, removeWorkDir, sampleStorage } from '../infra/temp-storage.ts';
import { safeErrorMessage } from '../infra/db-error.ts';
import type { Logger } from '../infra/logger.ts';
import { cancelChannel, jobChannel, projectChannel, type RedisEventBus } from '../infra/redis.ts';
import {
  compThumbnailKey,
  exportKey,
  isolatedRenderExportKey,
} from '../infra/storage.ts';
import { resolveBlobStorageKey } from '../services/project-files-service.ts';
import type { BlobScope } from '../contracts/storage.ts';
import { mimeTypeForExportFormat } from '../services/export-service.ts';
import {
  RENDER_FONT_CACHE_DIR,
  assertRenderSubprocessEnvClean,
  buildRenderSubprocessEnv,
  injectStudioRenderParityIntoHydratedDir,
} from './render-env.ts';
import {
  processBakeCatalogFilmstripsJob,
  type BakeCatalogFilmstripsDeps,
} from './catalog-filmstrip-bake.ts';

import {
  applyRenderSettingsToExpectation,
  buildRenderExportArgs,
  computeFileSha256,
  defaultRenderCompositionThumbnail,
  extractValidFpsSetting,
  resolveRenderCaptureTuning,
  verifyContainerHeader,
} from './render-operations.ts';
export {
  applyRenderSettingsToExpectation,
  buildRenderExportArgs,
  buildThumbnailSnapshotArgs,
  parseCgroupCpuLimit,
  parseCgroupMemoryLimitMb,
  resolveRenderCaptureTuning,
  type RenderCaptureTuning,
} from './render-operations.ts';

const HYDRATION_CONCURRENCY = 8;
const HYDRATION_LARGE_FILE_BYTES = 10 * 1024 * 1024;
const HYDRATION_LARGE_FILE_CONCURRENCY = 2;
const RENDER_TIMEOUT_MS = 25 * 60_000;
const PROGRESS_PUBLISH_MIN_INTERVAL_MS = 500;
const PROGRESS_DB_PERSIST_MIN_INTERVAL_MS = 2_000;
const DEFAULT_HEALTH_INTERVAL_MS = 15_000;
export interface HydratedSnapshotFile {
  path: string;
  blobScope: BlobScope;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}

export interface HydratedWorkspaceResult {
  projectDir: string;
  fileCount: number;
  skippedUnreferencedCount?: number;
  injectedManualEdits: boolean;
  injectedStudioMotion: boolean;
}

const ALWAYS_HYDRATE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.json',
  '.svg',
  '.xml',
  '.txt',
  '.md',
  '.vtt',
  '.srt',
  '.csv',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.glsl',
  '.vert',
  '.frag',
]);

const REFERENCE_SCAN_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.svg',
  '.vtt',
  '.srt',
]);

const LAZY_MEDIA_MIN_BYTES = 256 * 1024;
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const DYNAMIC_MEDIA_INTERPOLATION_REGEX =
  /\$\{[^}]+\}[^`'"\n]{0,32}\.(mp4|mov|webm|m4v|qt|mp3|wav|m4a|aac|flac|ogg|png|jpe?g|webp|gif|avif)\b/i;

function isAlwaysHydratedSnapshotFile(file: HydratedSnapshotFile): boolean {
  const safePath = projectPath(file.path, true);
  if (safePath.startsWith('.hyperframes/')) return true;
  if (file.sizeBytes <= LAZY_MEDIA_MIN_BYTES) return true;
  const ext = path.posix.extname(safePath).toLowerCase();
  return ALWAYS_HYDRATE_EXTENSIONS.has(ext);
}

function decodePercentSequencesSafe(input: string): string {
  return input.replace(/(?:%[0-9A-Fa-f]{2})+/g, (segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

/**
 * Determine which large binary media candidates are referenced by any hydrated text/code/manifest
 * files in the composition workspace. Uses conservative substring matching (full path, URL-encoded
 * path, and bare basename) plus a dynamic `${...}.ext` interpolation fallback so referenced assets
 * are never accidentally skipped while unreferenced library uploads (>256 KiB) stay out of `/tmp`.
 */
export function selectReferencedMediaCandidates(
  candidates: readonly HydratedSnapshotFile[],
  textSources: readonly string[],
): HydratedSnapshotFile[] {
  if (candidates.length === 0) return [];
  const rawCorpus = textSources.join('\n');
  if (!rawCorpus) return [];
  const decodedCorpus = decodePercentSequencesSafe(rawCorpus);

  if (DYNAMIC_MEDIA_INTERPOLATION_REGEX.test(rawCorpus)) {
    return [...candidates];
  }

  return candidates.filter((file) => {
    const safePath = projectPath(file.path, true);
    const base = path.posix.basename(safePath);
    const encodedPath = safePath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const encodedBase = encodeURIComponent(base);
    return (
      rawCorpus.includes(safePath) ||
      decodedCorpus.includes(safePath) ||
      rawCorpus.includes(encodedPath) ||
      rawCorpus.includes(base) ||
      decodedCorpus.includes(base) ||
      rawCorpus.includes(encodedBase)
    );
  });
}

export interface RenderExportDeps {
  readonly scratchLimitBytes?: number;
  readonly scratchEnforce?: boolean;
  readonly executionAdapter?: RenderExecutionAdapter;
  readonly executionSignal?: AbortSignal;
  readonly assertLease?: () => Promise<void>;
  readonly db: Database;
  readonly storage: StoragePort;
  readonly eventBus: Pick<RedisEventBus, 'publish' | 'subscribe' | 'publishRenderWorkerHealth'>;
  readonly logger: Logger;
  readonly workerId: string;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly runtimeRoot?: string;
  readonly tmpBaseDir?: string;
  readonly concurrency?: number;
  readonly captureWorkers?: 'auto' | number;
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly bakeState?: BakeCatalogFilmstripsDeps['bakeState'];
  readonly shouldYieldCatalogBake?: BakeCatalogFilmstripsDeps['shouldYield'];
  readonly fetchImpl?: typeof fetch;
  readonly renderCatalogCompositionsFn?: BakeCatalogFilmstripsDeps['renderCompositionsFn'];
  readonly runRenderCommand?: (
    runtimeRoot: string,
    projectDir: string,
    args: string[],
    options: IsolatedExecuteOptions,
  ) => Promise<CommandResult>;
  readonly verifyExportFn?: (
    outputPath: string,
    expectation: ExportExpectation,
    signal?: AbortSignal,
  ) => Promise<VerificationReport>;
  readonly extractExpectationFn?: (
    runtimeRoot: string,
    projectDir: string,
    compositionPath: string,
  ) => Promise<ExportExpectation>;
  readonly renderThumbnailFn?: (params: {
    projectDir: string;
    compositionPath: string;
    outputPngPath: string;
    timeSec: number;
    width: number;
    height: number;
    env: Record<string, string>;
    signal?: AbortSignal;
  }) => Promise<void>;
}

// Leave 768 MiB for sampling delay, I/O bursts and shutdown on a 10 GiB volume.
export function renderScratchBudget(total = 9472 * 1024 ** 2, concurrency = 1, sharedBytes = 0): number {
  return Math.max(0, Math.floor((total - sharedBytes) / Math.max(1, concurrency)));
}

export interface RenderHealthHeartbeatHandle {
  pulse: () => Promise<void>;
  stop: () => void;
  setActiveJobs: (count: number) => void;
  setDraining: (draining: boolean) => void;
}

async function checkBinaryExecutable(binaryPath: string | undefined): Promise<boolean> {
  if (!binaryPath) return false;
  if (path.isAbsolute(binaryPath)) {
    try {
      await access(binaryPath);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Periodically publish `RenderWorkerHealth` to Redis (`om:workers:render:health`)
 * so Studio's `GET /api/environment/ffmpeg` accurately reflects live render worker capacity.
 */
export function startRenderHealthHeartbeat(options: {
  eventBus: Pick<RedisEventBus, 'publishRenderWorkerHealth'>;
  logger: Logger;
  workerId: string;
  concurrency: number;
  intervalMs?: number;
  sourceEnv?: NodeJS.ProcessEnv;
  executionAdapter?: RenderExecutionAdapter;
}): RenderHealthHeartbeatHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const sourceEnv = options.sourceEnv ?? process.env;
  let activeJobs = 0;
  let draining = false;
  let stopped = false;

  const pulse = async () => {
    if (stopped) return;
    const binaryHealth = options.executionAdapter
      ? await options.executionAdapter.readiness().catch(() => ({ ffmpeg: false, ffprobe: false, chromium: false }))
      : await (async () => {
          const bins = verificationBinaries();
          const [ffmpeg, ffprobe, chromium] = await Promise.all([
            checkBinaryExecutable(sourceEnv.HYPERFRAMES_FFMPEG_PATH ?? bins.ffmpeg),
            checkBinaryExecutable(sourceEnv.HYPERFRAMES_FFPROBE_PATH ?? bins.ffprobe),
            checkBinaryExecutable(sourceEnv.HYPERFRAMES_BROWSER_PATH ?? sourceEnv.PRODUCER_HEADLESS_SHELL_PATH),
          ]);
          return { ffmpeg, ffprobe, chromium };
        })();
    if (stopped) return;
    const health: RenderWorkerHealth = {
      workerId: options.workerId,
      ...binaryHealth,
      concurrency: options.concurrency,
      activeJobs,
      ...(draining ? { draining: true } : {}),
      updatedAt: Date.now(),
    };
    await options.eventBus.publishRenderWorkerHealth(health, Math.ceil((intervalMs * 3) / 1000));
  };

  void pulse().catch((error) => {
    options.logger.warn('Initial render worker health heartbeat failed', {
      workerId: options.workerId,
      error,
    });
  });

  const timer = setInterval(() => {
    void pulse().catch((error) => {
      options.logger.warn('Periodic render worker health heartbeat failed', {
        workerId: options.workerId,
        error,
      });
    });
  }, intervalMs);
  timer.unref();

  return {
    pulse,
    setActiveJobs(count: number) {
      activeJobs = Math.max(0, count);
    },
    setDraining(next: boolean) {
      draining = next;
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Remove stale ephemeral `/tmp/om-render-*`, `/tmp/om-thumb-*`, and `/tmp/om-filmstrip-*` folders left by hard OOM kills. */
export async function sweepStaleRenderTempDirs(tmpBaseDir = os.tmpdir(), logger?: Logger): Promise<number> {
  let removed = 0;
  try {
    const entries = await readdir(tmpBaseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (
        !entry.name.startsWith('om-render-') &&
        !entry.name.startsWith('om-thumb-') &&
        !entry.name.startsWith('om-filmstrip-')
      ) {
        continue;
      }
      if (await removeWorkDir(path.join(tmpBaseDir, entry.name), logger)) removed += 1;
    }
  } catch (error) {
    logger?.warn('Failed to sweep stale render temp dirs', { tmpBaseDir, error });
  }
  return removed;
}

/**
 * Read an immutable manifest into the renderer's temporary directory. Verify physical
 * blobs by SHA-256 and logical revisions through their baseline and stored splices.
 * Inject runtime-only manual edits and motion scripts into the temporary entry HTML.
 */
export async function hydrateSnapshotFilesToDir(params: {
  storage: StoragePort;
  workspaceId: string;
  projectDir: string;
  compositionPath: string;
  files: readonly HydratedSnapshotFile[];
  onlyReferencedMedia?: boolean;
  isolated?: boolean;
  signal?: AbortSignal;
  scratchLimitBytes?: number;
  scratchEnforce?: boolean;
  onScratchWouldExceed?: (bytes: number, limit: number) => void;
}): Promise<HydratedWorkspaceResult> {
  if (params.isolated && (params.files.length > 4096 ||
      params.files.reduce((total, file) => total + file.sizeBytes, 0) > MAX_RENDER_INPUT_BYTES)) {
    throw new Error('Render fixture exceeds hydration budget');
  }
  const resolvedRoot = path.resolve(params.projectDir);
  await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });

  let largeActive = 0;
  const largeWaiters: Array<() => void> = [];
  const acquireLargeSlot = async () => {
    if (largeActive >= HYDRATION_LARGE_FILE_CONCURRENCY) {
      await new Promise<void>((resolve) => largeWaiters.push(resolve));
    }
    largeActive += 1;
  };
  const releaseLargeSlot = () => {
    largeActive = Math.max(0, largeActive - 1);
    const next = largeWaiters.shift();
    if (next) next();
  };

  let selectedBytes = 0;
  const hydrateBatch = async (batch: readonly HydratedSnapshotFile[]): Promise<void> => {
    if (batch.length === 0) return;
    selectedBytes += batch.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (params.scratchLimitBytes !== undefined && selectedBytes > params.scratchLimitBytes) {
      if (params.scratchEnforce) throw new ScratchLimitError();
      params.onScratchWouldExceed?.(selectedBytes, params.scratchLimitBytes);
    }
    let cursor = 0;
    const workerCount = Math.min(HYDRATION_CONCURRENCY, Math.max(1, batch.length));

    const failure = new AbortController();
    const signal = params.signal ? AbortSignal.any([params.signal, failure.signal]) : failure.signal;
    const runWorker = async () => {
      while (!signal.aborted) {
        const idx = cursor;
        cursor += 1;
        if (idx >= batch.length) return;
        const file = batch[idx];

        // Strict path normalization & directory containment check (zero path traversal).
        const safeRelPath = projectPath(file.path, true);
        const destPath = path.resolve(resolvedRoot, safeRelPath);
        if (destPath !== resolvedRoot && !destPath.startsWith(`${resolvedRoot}${path.sep}`)) {
          throw new CloudError('INVALID_PATH', `Snapshot path escapes hydration directory: ${file.path}`, {
            status: 400,
          });
        }

        const s3Key = resolveBlobStorageKey(params.workspaceId, file.blobScope, file.sha256);

        await mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });

        const isLarge = file.sizeBytes >= HYDRATION_LARGE_FILE_BYTES;
        if (isLarge) {
          await acquireLargeSlot();
        }
        try {
          // A slot may be released by a failed sibling. Do not start another download.
          signal.throwIfAborted();
          const { stream } = await params.storage.getObjectStream(s3Key, undefined, signal);
          // Patch IDs are logical revisions. The storage reader validates their base digest
          // and each splice. Physical CAS objects also verify their content hash here.
          const hash = file.blobScope === 'patch' ? null : createHash('sha256');
          let transferred = 0;
          const hasher = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              transferred += buf.length;
              if ((params.isolated || params.scratchEnforce) && transferred > file.sizeBytes) {
                callback(new Error('Hydrated blob exceeds declared size'));
                return;
              }
              hash?.update(buf);
              callback(null, buf);
            },
          });
          await pipeline(stream, hasher, createWriteStream(destPath, { mode: 0o600 }), { signal });
          const actualSha = hash?.digest('hex');
          if (transferred !== file.sizeBytes || (actualSha && actualSha !== file.sha256)) {
            const detail = transferred !== file.sizeBytes
              ? `size mismatch: expected ${file.sizeBytes} bytes, got ${transferred}`
              : `digest mismatch: expected ${file.sha256}, got ${actualSha}`;
            throw new CloudError(
              'STORAGE_ERROR',
              `Hydrated CAS blob ${detail} (${safeRelPath})`,
              { status: 500 },
            );
          }
        } catch (error) {
          failure.abort(error);
          await rm(destPath, { force: true }).catch(() => {});
          throw error;
        } finally {
          if (isLarge) {
            releaseLargeSlot();
          }
        }
      }
    };

    // Do not let sibling downloads recreate files after the job's finally block.
    await Promise.allSettled(Array.from({ length: workerCount }, () =>
      runWorker().catch(error => failure.abort(error))));
    signal.throwIfAborted();
  };

  let hydratedCount = 0;
  let skippedUnreferencedCount = 0;

  if (params.onlyReferencedMedia) {
    const alwaysFiles: HydratedSnapshotFile[] = [];
    const lazyCandidates: HydratedSnapshotFile[] = [];
    for (const file of params.files) {
      if (isAlwaysHydratedSnapshotFile(file)) {
        alwaysFiles.push(file);
      } else {
        lazyCandidates.push(file);
      }
    }

    await hydrateBatch(alwaysFiles);
    hydratedCount += alwaysFiles.length;

    if (lazyCandidates.length > 0) {
      const textSources: string[] = [];
      for (const file of alwaysFiles) {
        const safeRelPath = projectPath(file.path, true);
        const ext = path.posix.extname(safeRelPath).toLowerCase();
        if (!REFERENCE_SCAN_EXTENSIONS.has(ext) || file.sizeBytes > MAX_SCAN_FILE_BYTES) continue;
        const text = await readFile(path.resolve(resolvedRoot, safeRelPath), 'utf8').catch(() => '');
        if (text) textSources.push(text);
      }
      const referencedMedia = selectReferencedMediaCandidates(lazyCandidates, textSources);
      skippedUnreferencedCount = lazyCandidates.length - referencedMedia.length;
      await hydrateBatch(referencedMedia);
      hydratedCount += referencedMedia.length;
    }
  } else {
    await hydrateBatch(params.files);
    hydratedCount = params.files.length;
  }

  // Inject studio manual edits & studio motion render parity scripts into the ephemeral HTML copy (#9 §6.3).
  const parity = params.isolated
    ? { injectedManualEdits: false, injectedStudioMotion: false }
    : await injectStudioRenderParityIntoHydratedDir(resolvedRoot, params.compositionPath);

  return {
    projectDir: resolvedRoot,
    fileCount: hydratedCount,
    skippedUnreferencedCount,
    injectedManualEdits: parity.injectedManualEdits,
    injectedStudioMotion: parity.injectedStudioMotion,
  };
}

const ANSI_CSI_REGEX = /\x1b\[[0-9;]*[A-Za-z]/g;
const HF_PROGRESS_PREFIX = '@hf-progress ';
const PROGRESS_BAR_LINE_REGEX = /^[█░]+\s+(\d{1,3})%\s+(.+)$/;

function clampRenderPercent(value: number): number {
  return Math.max(0, Math.min(99, Math.round(value)));
}

function parseProgressValue(record: Record<string, unknown>): number | undefined {
  if (typeof record.pct === 'number' && Number.isFinite(record.pct)) {
    return clampRenderPercent(record.pct);
  }
  if (typeof record.percent === 'number' && Number.isFinite(record.percent)) {
    return clampRenderPercent(record.percent);
  }
  if (typeof record.progress === 'number' && Number.isFinite(record.progress)) {
    const raw = record.progress;
    return clampRenderPercent(raw > 0 && raw <= 1 ? raw * 100 : raw);
  }
  return undefined;
}

function formatStageProgressCode(record: Record<string, unknown>): string | undefined {
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  const done = typeof record.done === 'number' && Number.isFinite(record.done) ? Math.max(0, Math.round(record.done)) : undefined;
  const total = typeof record.total === 'number' && Number.isFinite(record.total) ? Math.round(record.total) : undefined;
  const hasCounts = done !== undefined && total !== undefined && total > 0;

  switch (code) {
    case 'start_browsers':
      return hasCounts ? `Starting browsers (${Math.min(done, total)}/${total} ready)` : 'Starting browsers';
    case 'extract_video':
      return 'Extracting video frames';
    case 'capture':
      return hasCounts ? `Capturing frame ${Math.min(done, total)}/${total}` : 'Capturing frame';
    case 'encode':
      return hasCounts ? `Encoding frame ${Math.min(done, total)}/${total}` : 'Encoding video';
    case 'assemble':
      return 'Assembling final video';
    default:
      return typeof record.stage === 'string' && record.stage.trim() ? record.stage.trim() : undefined;
  }
}

/**
 * Parse incremental stdout progress emitted by `hyperframes@0.9.7 render`:
 * - Machine progress lines (`@hf-progress {"code":"capture","done":12,"total":300,"pct":4}`)
 * - Legacy bare JSON progress objects (`{"progress":0.5,"stage":"capturing"}`)
 * - Human progress bar lines (`███░░...  42%  Compiling composition`), with ANSI codes stripped
 */
export function parseRenderProgressLine(line: string): { progress?: number; stage?: string } | null {
  const cleaned = line.replace(ANSI_CSI_REGEX, '').trim();
  if (!cleaned) return null;

  if (cleaned.startsWith(HF_PROGRESS_PREFIX)) {
    const jsonText = cleaned.slice(HF_PROGRESS_PREFIX.length).trim();
    if (!jsonText.startsWith('{') || !jsonText.endsWith('}')) return null;
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const progress = parseProgressValue(parsed);
      const stage = formatStageProgressCode(parsed);
      if (progress === undefined && stage === undefined) return null;
      return { progress, stage };
    } catch {
      return null;
    }
  }

  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      const progress = parseProgressValue(parsed);
      const stage = formatStageProgressCode(parsed);
      if (progress === undefined && stage === undefined) return null;
      return { progress, stage };
    } catch {
      return null;
    }
  }

  const barMatch = PROGRESS_BAR_LINE_REGEX.exec(cleaned);
  if (barMatch) {
    const percent = Number.parseInt(barMatch[1], 10);
    const stage = barMatch[2].trim();
    if (!Number.isFinite(percent)) return null;
    return {
      progress: clampRenderPercent(percent),
      ...(stage ? { stage } : {}),
    };
  }

  return null;
}

function renderStagePhaseKey(stage: string): string {
  const trimmed = stage.trim();
  if (/^Capturing frame\b/i.test(trimmed)) return 'capture';
  if (/^Encoding frame\b/i.test(trimmed)) return 'encode';
  if (/^Starting browsers\b/i.test(trimmed)) return 'start_browsers';
  if (/^Extracting video frames\b/i.test(trimmed)) return 'extract_video';
  if (/^Assembling final video\b/i.test(trimmed)) return 'assemble';
  return trimmed.toLowerCase();
}

/**
 * Execute an `export_render` job on `worker-render` (`attempts: 1`):
 * 1. Acquire fencing `claim_token` on `jobs` (`state = 'queued' -> 'running'`).
 * 2. Subscribe to `om:cancel:{jobId}` for immediate subprocess tree termination.
 * 3. Hydrate frozen `project_version_files` into `/tmp/om-render-<jobId>` + inject Studio parity scripts.
 * 4. Spawn `hyperframes render` with strictly stripped allowlist env (`buildRenderSubprocessEnv`).
 * 5. Run `verify-export` technical validation on MP4 outputs.
 * 6. Upload MP4 + `render.log` to `exportKey(wid, jobId, name)`, update PG `jobs` checking `claim_token`
 *    (or delete uploaded MP4 and finalize `cancelled` if cancelled mid-flight), publish `om:job:{jobId}`.
 * 7. UNCONDITIONALLY wipe `/tmp/om-render-<jobId>` in `finally`!
 */
export async function processExportRenderJob(
  deps: RenderExportDeps,
  payload: RenderExportPayloadMap['export_render'],
): Promise<Record<string, unknown>> {
  const { jobId, workspaceId, projectId, versionId, format } = payload;
  const compositionPath = payload.compositionPath ?? 'index.html';
  const runtimeRoot = deps.runtimeRoot ?? pluginRoot;
  const claimToken = randomUUID();
  const isolated = deps.executionAdapter;
  const renderRootDir = path.join(deps.tmpBaseDir ?? os.tmpdir(), `om-render-${jobId}${isolated ? '-' + claimToken : ''}`);
  const projectDir = path.join(renderRootDir, 'project');
  const ephemeralHomeDir = path.join(renderRootDir, 'home');
  const ephemeralTmpDir = path.join(renderRootDir, 'tmp');
  const outputDir = path.join(renderRootDir, 'out');
  const safeOutputName =
    path
      .basename(payload.outputName)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+|\.+$/g, '') || `export.${format}`;
  const outputFilePath = path.join(outputDir, isolated ? `artifact-0.${format}` : safeOutputName);
  const abortController = new AbortController();
  const startedMs = Date.now();
  const fontCacheDir = deps.tmpBaseDir ? path.join(deps.tmpBaseDir, 'hf-font-cache') : RENDER_FONT_CACHE_DIR;
  const budget = (shared: number) => renderScratchBudget(deps.scratchLimitBytes, deps.concurrency, shared);
  let stopGuard: (() => void) | undefined;
  let unsubscribeCancel: (() => Promise<void>) | null = null;
  let claimed = false;
  let verificationFailure: VerificationReport['checks'][number] | undefined;
  let renderReason: ReturnType<typeof classifyRenderFailure> | undefined;
  let failureStage = 'hydrating';
  let failureCode = 'EXPORT_HYDRATION_FAILED';
  let uploadedOutputKey: string | null = null;
  let uploadedLogKey: string | null = null;
  let isolatedCommitted = false;
  let explicitCancel = false;
  let executionDeadline = startedMs + RENDER_TIMEOUT_MS;
  let isolatedSignal: AbortSignal | undefined;
  let fenceCheck: NodeJS.Timeout | undefined;
  let telemetryOptOut = payload.telemetryOptOut === true;
  let actorUserId: string | undefined = telemetryOptOut ? undefined : payload.userId;
  let effectiveWorkId: string | undefined = telemetryOptOut ? undefined : payload.workId;
  let exportRoute: 'mcp' | 'studio' = payload.exportRoute ?? 'studio';
  let telemetryEmitted = false;

  const emitExportTerminalTelemetry = async (params: {
    jobState: 'completed' | 'failed' | 'cancelled';
    terminalAt: Date;
    durationMs: number;
    technicalCheck: 'passed' | 'failed' | 'unknown';
    failureStage?: string;
    errorCode?: string;
  }): Promise<void> => {
    if (telemetryEmitted || telemetryOptOut || !deps.cloudTracking?.isEnabled()) return;
    telemetryEmitted = true;
    deps.cloudTracking.trackExportResult({
      jobId,
      jobState: params.jobState,
      durationMs: params.durationMs,
      technicalCheck: params.technicalCheck,
      ...(params.jobState === 'failed'
        ? { renderReason, failureStage: params.failureStage, errorCode: params.errorCode,
            verificationCheck: verificationFailure?.name, verificationReason: verificationFailure?.reason }
        : {}),
      userId: actorUserId,
    });
    deps.cloudTracking.trackTaskTerminal({
      taskId: jobId,
      taskType: 'export',
      projectId,
      outcome:
        params.jobState === 'completed'
          ? 'success'
          : params.jobState === 'cancelled'
            ? 'cancelled'
            : 'failure',
      applied: params.jobState === 'completed' ? 'true' : 'false',
      terminalAt: params.terminalAt,
      ...(params.jobState === 'failed' && params.errorCode ? { errorCode: params.errorCode } : {}),
      userId: actorUserId,
      entrypoint: 'worker',
    });
    if (params.jobState === 'completed' && effectiveWorkId) {
      let taskType: 'create' | 'modify' = 'create';
      try {
        const roundRows = await deps.db
          .select({ mode: workRounds.mode })
          .from(workRounds)
          .where(
            and(
              eq(workRounds.id, effectiveWorkId),
              eq(workRounds.workspaceId, workspaceId),
              eq(workRounds.projectId, projectId),
            ),
          )
          .limit(1);
        if (roundRows[0]?.mode === 'modify') {
          taskType = 'modify';
        }
      } catch {
        // Best-effort lookup; export completion must never fail on telemetry metadata.
      }
      deps.cloudTracking.trackWorkGenerationStage({
        workId: effectiveWorkId,
        projectId,
        stage: 'exported',
        taskType,
        versionId,
        revision: payload.revision,
        exportRoute,
        userId: actorUserId,
        entrypoint: 'worker',
      });
    }
  };

  const publishProgress = async (
    state: JobProgressEvent['state'],
    stage: string,
    progress: number,
    extra: Partial<JobProgressEvent> = {},
  ) => {
    const nowTs = Date.now();
    const jobEvent: JobProgressEvent = {
      jobId,
      workspaceId,
      projectId,
      kind: 'export_render',
      state,
      stage,
      progress,
      ts: nowTs,
      ...extra,
    };
    const projEvent: ProjectEvent = {
      type: 'render-updated',
      workspaceId,
      projectId,
      jobId,
      state,
      progress,
      stage,
      ts: nowTs,
    };
    await Promise.allSettled([
      deps.eventBus.publish(jobChannel(jobId), jobEvent),
      deps.eventBus.publish(projectChannel(workspaceId, projectId), projEvent),
    ]);
  };

  const assertClaim = async () => {
    await deps.assertLease?.();
    const [row] = await deps.db.select({ id: jobs.id, state: jobs.state, claimToken: jobs.claimToken })
      .from(jobs).where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId))).limit(1);
    if (row?.claimToken === claimToken && row.state === 'cancelling') {
      explicitCancel = true;
      abortController.abort(new Error('COMMAND_CANCELLED'));
      throw new Error('COMMAND_CANCELLED');
    }
    if (row?.claimToken !== claimToken || row.state !== 'running') throw new Error('RENDER_LEASE_LOST');
  };

  const checkpointStage = async (stage: string, progress: number) => {
    if (isolated) {
      isolatedSignal?.throwIfAborted();
      await deps.assertLease?.();
    }
    const updated = await deps.db
      .update(jobs)
      .set(asUpdate(jobs, { stage, progress, updatedAt: new Date() }))
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.workspaceId, workspaceId),
          eq(jobs.claimToken, claimToken),
          eq(jobs.state, 'running'),
        ),
      )
      .returning({ id: jobs.id });
    if (updated.length === 0) {
      if (isolated) {
        await assertClaim();
        throw new Error('RENDER_LEASE_LOST');
      }
      throw new Error('COMMAND_CANCELLED');
    }
    await publishProgress('running', stage, progress);
  };

  try {
    // 1. Acquire fencing claim_token atomically.
    const now = new Date();
    const claimedRows = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'running',
          stage: 'hydrating',
          progress: 5,
          workerId: deps.workerId,
          claimToken,
          startedAt: now,
          updatedAt: now,
        }),
      )
      .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.state, 'queued')))
      .returning();

    if (claimedRows.length === 0) {
      deps.logger.info('Skipping export_render job (not queued)', { jobId, workspaceId });
      return { skipped: true, jobId };
    }
    claimed = true;
    const claimedRow = claimedRows[0];
    if (isolated) {
      executionDeadline = Math.min(claimedRow.deadlineAt?.getTime() ?? 0, startedMs + RENDER_TIMEOUT_MS);
      if (executionDeadline <= Date.now()) throw new Error('Render fixture deadline expired');
      isolatedSignal = AbortSignal.any([abortController.signal, AbortSignal.timeout(executionDeadline - Date.now()),
        ...(deps.executionSignal ? [deps.executionSignal] : [])]);
      let checking = false;
      fenceCheck = setInterval(() => {
        if (checking) return;
        checking = true;
        void assertClaim().catch(() => {
          if (!explicitCancel) abortController.abort(new Error('RENDER_LEASE_LOST'));
        }).finally(() => { checking = false; });
      }, 1000);
      fenceCheck.unref();
    }
    const claimedInput = (claimedRow.inputPayload ?? {}) as Record<string, unknown>;
    if (claimedInput.telemetryOptOut === true) {
      telemetryOptOut = true;
      actorUserId = undefined;
      effectiveWorkId = undefined;
    } else if (!telemetryOptOut) {
      if (!actorUserId && typeof claimedInput.userId === 'string') {
        actorUserId = claimedInput.userId;
      }
      if (!effectiveWorkId && claimedRow.workId) {
        effectiveWorkId = claimedRow.workId;
      }
    }
    if (!payload.exportRoute && claimedInput.exportRoute === 'mcp') {
      exportRoute = 'mcp';
    }

    // 2. Listen for Redis cancellation signals immediately after claiming.
    unsubscribeCancel = await deps.eventBus.subscribe(cancelChannel(jobId), () => {
      explicitCancel = true;
      abortController.abort(new Error('COMMAND_CANCELLED'));
    });

    await publishProgress('running', 'hydrating', 5);

    // 3. Hydrate frozen project_version_files into ephemeral /tmp/om-render-<jobId>.
    await Promise.all([
      mkdir(projectDir, { recursive: true, mode: 0o700 }),
      mkdir(ephemeralHomeDir, { recursive: true, mode: 0o700 }),
      mkdir(ephemeralTmpDir, { recursive: true, mode: 0o700 }),
      mkdir(outputDir, { recursive: true, mode: 0o700 }),
    ]);

    // Both preflight batches and every runtime sample share the same job-local latch.
    let observed = false;
    const observeOverrun = (bytes: number, scratchLimit: number, phase: 'hydration' | 'runtime') => {
      if (observed) return;
      observed = true;
      recordRenderScratchWouldExceed();
      deps.logger.warn('Export would exceed scratch budget', { jobId, phase, bytes, scratchLimit });
    };
    let scratchLimit: number | undefined;
    if (!isolated && process.platform === 'linux') {
      const initialShared = await allocatedBytes(fontCacheDir).catch(() => {
        deps.logger.warn('Cannot measure shared render font cache');
        return 0;
      });
      scratchLimit = budget(initialShared);
      stopGuard = sampleStorage(renderRootDir, 2000, deps.logger, (bytes, sharedBytes) => {
        const limit = budget(sharedBytes);
        if (bytes > limit && !abortController.signal.aborted) {
          if (!deps.scratchEnforce) return observeOverrun(bytes, limit, 'runtime');
          deps.logger.warn('Export exceeded scratch budget', { jobId, bytes, sharedBytes, scratchLimit: limit });
          abortController.abort(new ScratchLimitError());
        }
      }, fontCacheDir);
    }
    const snapshotRows = await deps.db
      .select({
        path: projectVersionFiles.path,
        blobScope: projectVersionFiles.blobScope,
        sha256: projectVersionFiles.sha256,
        sizeBytes: projectVersionFiles.sizeBytes,
        mimeType: projectVersionFiles.mimeType,
      })
      .from(projectVersionFiles)
      .where(
        and(
          eq(projectVersionFiles.versionId, versionId),
          eq(projectVersionFiles.workspaceId, workspaceId),
          eq(projectVersionFiles.projectId, projectId),
        ),
      );

    if (snapshotRows.length === 0) {
      throw new CloudError('NOT_FOUND', `Frozen version snapshot ${versionId} has no files`, { status: 404 });
    }

    if (isolated && computeProjectRevision(snapshotRows.map(row => ({
      path: row.path, size: Number(row.sizeBytes), hash: row.sha256,
    }))) !== payload.revision) throw new Error('Frozen fixture revision does not match input identity');
    await hydrateSnapshotFilesToDir({
      storage: deps.storage,
      workspaceId,
      projectDir,
      compositionPath,
      files: snapshotRows.map((row) => ({
        path: row.path,
        blobScope: row.blobScope,
        sha256: row.sha256,
        sizeBytes: Number(row.sizeBytes),
        mimeType: row.mimeType,
      })),
      onlyReferencedMedia: true,
      isolated: Boolean(isolated),
      signal: isolatedSignal ?? abortController.signal,
      scratchLimitBytes: scratchLimit,
      scratchEnforce: deps.scratchEnforce,
      onScratchWouldExceed: (bytes, limit) => observeOverrun(bytes, limit, 'hydration'),
    });

    abortController.signal.throwIfAborted();

    // 4. Build strict stripped env (NO secrets!) and spawn hyperframes render.
    failureStage = 'render';
    failureCode = 'EXPORT_RENDER_FAILED';
    await checkpointStage('rendering', 15);

    let renderEnv: Record<string, string> = {};
    let renderArgs: string[] = [];
    if (!isolated) {
      renderEnv = buildRenderSubprocessEnv({
        fontCacheDir,
        ephemeralHomeDir,
        ephemeralTmpDir,
        sourceEnv: deps.sourceEnv,
      });
      assertRenderSubprocessEnvClean(renderEnv);

      const captureTuning = resolveRenderCaptureTuning({
        captureWorkers: deps.captureWorkers,
        concurrency: deps.concurrency,
        sourceEnv: deps.sourceEnv,
      });
      deps.logger.info('Resolved export render capture tuning', {
        jobId,
        workers: captureTuning.workers,
        disableLowMemoryMode: captureTuning.disableLowMemoryMode,
        disableBrowserGpu: captureTuning.disableBrowserGpu,
        cpuLimit: captureTuning.cpuLimit,
        memoryLimitMb: captureTuning.memoryLimitMb,
        source: captureTuning.source,
      });

      // hyperframes@0.9.7 CLI's readCompositionFps does not descend into <template> content, so
      // without an explicit --fps it silently defaults to 30 fps even when the template scene or
      // its index.html host shell declares another data-fps. Forward the authored default so CLI
      // rendering and post-render expectation verification always agree.
      let renderSettings = payload.settings;
      if (compositionPath !== 'index.html' && !extractValidFpsSetting(payload.settings)) {
        const templateDefaultFps = await resolveTemplateDefaultFps(runtimeRoot, projectDir, compositionPath).catch(
          () => undefined,
        );
        if (templateDefaultFps) {
          renderSettings = { ...(payload.settings ?? {}), fps: templateDefaultFps };
        }
      }

      renderArgs = buildRenderExportArgs({
        compositionPath,
        outputFilePath,
        format,
        settings: renderSettings,
        workers: captureTuning.workers,
        disableLowMemoryMode: captureTuning.disableLowMemoryMode,
        disableBrowserGpu: captureTuning.disableBrowserGpu,
      });

    }

    let lastPublishAt = 0;
    let lastDbPersistAt = 0;
    let lastScaledProgress = 15;
    let lastStage = 'rendering';
    let lastStagePhase = renderStagePhaseKey(lastStage);
    let lastPersistedProgress = 15;
    let lastPersistedStage = 'rendering';
    let renderActive = true;
    let pendingDbPersist: Promise<void> | null = null;
    let redisPublishChain: Promise<void> = Promise.resolve();

    const enqueueRedisProgressPublish = (stage: string, progress: number) => {
      redisPublishChain = redisPublishChain
        .then(() => {
          if (abortController.signal.aborted || isolatedSignal?.aborted) return;
          return publishProgress('running', stage, progress);
        })
        .catch(() => undefined);
    };

    const persistRenderProgress = (stage: string, progress: number) => {
      if (!renderActive || pendingDbPersist) return;
      lastDbPersistAt = Date.now();
      lastPersistedProgress = progress;
      lastPersistedStage = stage;
      pendingDbPersist = Promise.resolve()
        .then(() =>
          deps.db
            .update(jobs)
            .set(asUpdate(jobs, { stage, progress, updatedAt: new Date() }))
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                eq(jobs.claimToken, claimToken),
                eq(jobs.state, 'running'),
              ),
            ),
        )
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          pendingDbPersist = null;
        });
    };

    const onStdoutLine = (line: string) => {
          if (!renderActive) return;
          const parsed = parseRenderProgressLine(line);
          if (!parsed) return;
          const candidateProgress =
            parsed.progress !== undefined
              ? Math.max(15, Math.min(85, Math.round(15 + parsed.progress * 0.7)))
              : lastScaledProgress;
          const scaledProgress = Math.max(lastScaledProgress, candidateProgress);
          const reportedStage = parsed.stage;
          const safeStage = !isolated || (reportedStage && /^(Starting browsers(?: \(\d+\/\d+ ready\))?|Extracting video frames|Capturing frame(?: \d+\/\d+)?|Encoding (?:video|frame \d+\/\d+)|Assembling final video|Compiling composition)$/.test(reportedStage))
            ? reportedStage : undefined;
          const nextStage = safeStage ?? lastStage;
          if (scaledProgress === lastScaledProgress && nextStage === lastStage) return;

          const nextPhase = renderStagePhaseKey(nextStage);
          const phaseChanged = nextPhase !== lastStagePhase;
          const nowMs = Date.now();
          if (!phaseChanged && lastPublishAt !== 0 && nowMs - lastPublishAt < PROGRESS_PUBLISH_MIN_INTERVAL_MS) {
            return;
          }
          lastPublishAt = nowMs;
          lastScaledProgress = scaledProgress;
          lastStage = nextStage;
          lastStagePhase = nextPhase;
          enqueueRedisProgressPublish(nextStage, scaledProgress);

          if (
            (phaseChanged || lastDbPersistAt === 0 || nowMs - lastDbPersistAt >= PROGRESS_DB_PERSIST_MIN_INTERVAL_MS) &&
            (scaledProgress > lastPersistedProgress || nextStage !== lastPersistedStage)
          ) {
            persistRenderProgress(nextStage, scaledProgress);
          }
    };
    let renderResult: CommandResult;
    let isolatedCompletion: ExecutionCompletion | undefined;
    try {
      if (isolated) {
        isolatedCompletion = await runIsolatedExport({
          adapter: isolated, projectDir, outputDir, inputIdentity: payload.revision,
          deadlineMs: executionDeadline, signal: isolatedSignal, compositionPath, format,
          settings: payload.settings, onLine: onStdoutLine,
        });
        renderResult = { code: 0, stdout: isolatedCompletion.log, stderr: '' };
      } else {
        const runRender = deps.runRenderCommand ?? runHyperframesIsolated;
        renderResult = await runRender(runtimeRoot, projectDir, renderArgs, {
          env: renderEnv, timeoutMs: RENDER_TIMEOUT_MS, signal: abortController.signal, onStdoutLine,
        });
      }
    } finally {
      stopGuard?.();
      renderActive = false;
      await Promise.allSettled([redisPublishChain, pendingDbPersist]);
    }

    abortController.signal.throwIfAborted();
    const renderLogContent = `${renderResult.stdout}\n${renderResult.stderr}`.trim() + '\n';
    const logKey = isolated ? isolatedRenderExportKey(workspaceId, jobId, claimToken, 'render.log') : exportKey(workspaceId, jobId, 'render.log');
    const logBytes = Buffer.from(renderLogContent, 'utf8');
    if (isolated) await checkpointStage('rendering', 85);
    await deps.storage.putObject(logKey, logBytes, 'text/plain; charset=utf-8', logBytes.byteLength, isolatedSignal)
      .then(() => { if (isolated) uploadedLogKey = logKey; }).catch(() => {});

    if (renderResult.code !== 0) {
      renderReason = classifyRenderFailure(renderLogContent);
      throw new Error(
        `Hyperframes render exited with code ${renderResult.code}: ${(renderResult.stderr || renderResult.stdout).slice(-1800)}`,
      );
    }

    // 5. Output sanity + technical verification via scripts/verify-export.ts.
    failureStage = 'output';
    failureCode = 'EXPORT_OUTPUT_INVALID';
    if (!isolated) await verifyContainerHeader(outputFilePath, format);

    let verificationReport: VerificationReport | undefined;
    if (isolated && isolatedCompletion) {
      failureStage = 'verification';
      failureCode = 'EXPORT_VERIFICATION_FAILED';
      await checkpointStage('verifying', 88);
      verificationReport = await verifyIsolatedExport({
        adapter: isolated, projectDir, outputDir, inputIdentity: payload.revision,
        deadlineMs: executionDeadline, signal: isolatedSignal, compositionPath, format,
        settings: payload.settings, expected: payload.expected, completion: isolatedCompletion,
      });
      if (format === 'mp4' && verificationReport?.status !== 'passed') {
        if (verificationReport?.status === 'blocked') failureCode = 'EXPORT_VERIFICATION_BLOCKED';
        verificationFailure = verificationReport?.checks.find(check => check.status !== 'passed');
        throw new Error('EXPORT_VERIFICATION_FAILED');
      }
    } else if (format === 'mp4') {
      failureStage = 'verification';
      failureCode = 'EXPORT_VERIFICATION_FAILED';
      await checkpointStage('verifying', 88);

      const expectation = payload.expected
        ? payload.expected
        : applyRenderSettingsToExpectation(
            deps.extractExpectationFn
              ? await deps.extractExpectationFn(runtimeRoot, projectDir, compositionPath)
              : await snapshotExportExpectationIsolated(runtimeRoot, projectDir, compositionPath, {
                  env: renderEnv,
                  timeoutMs: 60_000,
                  signal: abortController.signal,
                }),
            payload.settings,
          );

      const verifyFn =
        deps.verifyExportFn ??
        ((file: string, exp: ExportExpectation, signal?: AbortSignal) =>
          verifyExport(file, exp, verificationBinaries(), signal));

      verificationReport = await verifyFn(outputFilePath, expectation, abortController.signal);
      if (verificationReport.status !== 'passed') {
        const checkStatus = verificationReport.status === 'blocked' ? 'not_run' : 'failed';
        verificationFailure = verificationReport.checks.find(check => check.status === checkStatus);
        if (verificationReport.status === 'blocked') {
          failureCode = 'EXPORT_VERIFICATION_BLOCKED';
        }
        throw new Error(`EXPORT_VERIFICATION_FAILED: ${JSON.stringify(verificationReport.checks)}`);
      }
    }

    // 6. Upload verified MP4 to tenant S3 export keyspace and finalize with fencing check.
    failureStage = 'uploading';
    failureCode = 'EXPORT_UPLOAD_FAILED';
    await checkpointStage('uploading', 94);

    const outputStat = await stat(outputFilePath);
    const outputSha256 = verificationReport?.sha256 ?? (await computeFileSha256(outputFilePath));
    const outputKey = isolated ? isolatedRenderExportKey(workspaceId, jobId, claimToken, `artifact.${format}`) : exportKey(workspaceId, jobId, safeOutputName);
    const mimeType = mimeTypeForExportFormat(format);

    if (isolated) {
      const artifact = isolatedCompletion?.artifacts[0];
      if (!artifact || artifact.sha256 !== outputSha256 || artifact.bytes !== outputStat.size) {
        throw new Error('Verified artifact changed before upload');
      }
    }
    await deps.storage.putObject(outputKey, createReadStream(outputFilePath), mimeType, outputStat.size, isolatedSignal);
    uploadedOutputKey = outputKey;
    if (isolated) await checkpointStage('uploading', 94);

    const durationMs = Date.now() - startedMs;
    const resultJson: Record<string, unknown> = {
      s3Key: outputKey,
      logS3Key: logKey,
      outputName: safeOutputName,
      format,
      mimeType,
      bytes: outputStat.size,
      sha256: outputSha256,
      durationMs,
      ...(verificationReport ? { verification: verificationReport } : {}),
    };

    const finishNow = new Date();
    const finalized = await deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'completed',
          stage: 'completed',
          progress: 100,
          resultJson,
          terminalAt: finishNow,
          updatedAt: finishNow,
        }),
      )
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.workspaceId, workspaceId),
          eq(jobs.claimToken, claimToken),
          eq(jobs.state, 'running'),
          ...(isolated ? [gt(jobs.deadlineAt, new Date())] : []),
        ),
      )
      .returning({ id: jobs.id });

    if (finalized.length === 0) {
      // Job was cancelled while uploading; delete uploaded artifact and transition cleanly to cancelled.
      await deps.storage.deleteObject(outputKey).catch(() => {});
      uploadedOutputKey = null;
      if (isolated && uploadedLogKey) {
        await deps.storage.deleteObject(uploadedLogKey).catch(() => {});
        uploadedLogKey = null;
      }
      if (isolated) {
        await assertClaim();
        throw new Error('RENDER_LEASE_LOST');
      }
      await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'cancelled',
            stage: 'cancelled',
            terminalAt: finishNow,
            updatedAt: finishNow,
          }),
        )
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.workspaceId, workspaceId),
            eq(jobs.claimToken, claimToken),
            eq(jobs.state, 'cancelling'),
          ),
        );
      await publishProgress('cancelled', 'cancelled', 0);
      await emitExportTerminalTelemetry({
        jobState: 'cancelled',
        terminalAt: finishNow,
        durationMs: Math.max(0, Date.now() - startedMs),
        technicalCheck: 'unknown',
      });
      return { jobId, state: 'cancelled' };
    }

    if (isolated) isolatedCommitted = true;
    await publishProgress('completed', 'completed', 100, { resultJson });
    await emitExportTerminalTelemetry({
      jobState: 'completed',
      terminalAt: finishNow,
      durationMs,
      technicalCheck: format === 'mp4' && verificationReport?.status === 'passed' ? 'passed' : 'unknown',
    });
    return { jobId, state: 'completed', ...resultJson };
  } catch (error) {
    if (abortController.signal.reason instanceof ScratchLimitError) error = abortController.signal.reason;
    if (claimed && !isolatedCommitted) {
      if (error instanceof ScratchLimitError) failureCode = 'EXPORT_SCRATCH_LIMIT';
      const isCancelled = isolated ? explicitCancel :
        !(error instanceof ScratchLimitError) && (abortController.signal.aborted ||
          (error instanceof Error && error.message === 'COMMAND_CANCELLED'));
      const interrupted = isolated && !isCancelled && (deps.executionSignal?.aborted ||
        (abortController.signal.reason instanceof Error && abortController.signal.reason.message === 'RENDER_LEASE_LOST') ||
        (error instanceof Error && error.message === 'RENDER_LEASE_LOST'));
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
      if (interrupted) {
        failureCode = 'EXPORT_WORKER_INTERRUPTED';
      } else if (failureStage === 'render' && (errCode === 'COMMAND_TIMEOUT' || (isolated && Date.now() >= executionDeadline))) {
        failureCode = 'EXPORT_RENDER_TIMEOUT';
      } else if (failureStage === 'output' && errCode === 'ENOENT') {
        failureCode = 'EXPORT_OUTPUT_MISSING';
      }

      if (uploadedOutputKey) {
        await deps.storage.deleteObject(uploadedOutputKey).catch(() => {});
      }
      if (isolated && uploadedLogKey) await deps.storage.deleteObject(uploadedLogKey).catch(() => {});

      const failNow = new Date();
      if (isolated) {
        // The cancellation transaction may win the race with lease loss before its
        // Redis callback arrives. Keep both writes claim-fenced: a failure can win
        // only while running, then finalize a persisted cancellation if it won first.
        const terminalUpdate = (cancelled: boolean, onlyCancelling = false) =>
          deps.db.update(jobs).set(asUpdate(jobs, {
            state: cancelled ? 'cancelled' : 'failed',
            stage: cancelled ? 'cancelled' : 'failed',
            terminalAt: failNow, updatedAt: failNow,
            ...(!cancelled ? {
              failureStage, errorCode: failureCode, errorMessage: 'Isolated fixture render failed',
            } : {}),
          })).where(and(
            eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken),
            onlyCancelling ? eq(jobs.state, 'cancelling') :
              cancelled ? or(eq(jobs.state, 'running'), eq(jobs.state, 'cancelling')) : eq(jobs.state, 'running'),
          )).returning({ id: jobs.id }).catch(() => []);
        let cancelled = isCancelled;
        let rows = await terminalUpdate(cancelled);
        if (!cancelled && rows.length === 0) {
          cancelled = true;
          rows = await terminalUpdate(true, true);
        }
        if (rows.length) {
          const state = cancelled ? 'cancelled' : 'failed';
          await publishProgress(state, state, 0, cancelled ? {} : { errorCode: failureCode });
          await emitExportTerminalTelemetry({
            jobState: state, terminalAt: failNow, durationMs: Math.max(0, Date.now() - startedMs),
            technicalCheck: !cancelled && failureStage === 'verification' ? 'failed' : 'unknown',
            ...(!cancelled ? { failureStage, errorCode: failureCode } : {}),
          });
        }
        throw error;
      }
      if (isCancelled) {
        try {
          await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'cancelled',
                stage: 'cancelled',
                terminalAt: failNow,
                updatedAt: failNow,
              }),
            )
            .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        } catch {
          // Best-effort terminal persistence during error handling.
        }
        await publishProgress('cancelled', 'cancelled', 0);
        await emitExportTerminalTelemetry({
          jobState: 'cancelled',
          terminalAt: failNow,
          durationMs: Math.max(0, Date.now() - startedMs),
          technicalCheck: 'unknown',
        });
      } else {
        const errorMessage = safeErrorMessage(error, 'Export render failed');
        try {
          await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'failed',
                stage: 'failed',
                failureStage,
                errorCode: failureCode,
                errorMessage,
                terminalAt: failNow,
                updatedAt: failNow,
              }),
            )
            .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        } catch {
          // Best-effort terminal persistence during error handling.
        }
        await publishProgress('failed', 'failed', 0, {
          errorCode: failureCode,
          errorMessage,
        });
        await emitExportTerminalTelemetry({
          jobState: 'failed',
          terminalAt: failNow,
          durationMs: Math.max(0, Date.now() - startedMs),
          technicalCheck: failureStage === 'verification' ? 'failed' : 'unknown',
          failureStage,
          errorCode: failureCode,
        });
      }
    }
    throw error;
  } finally {
    stopGuard?.();
    if (fenceCheck) clearInterval(fenceCheck);
    if (unsubscribeCancel) {
      await unsubscribeCancel().catch(() => {});
    }
    // A duplicate delivery that lost the claim must leave the active worker alone.
    if (claimed) await removeWorkDir(renderRootDir, deps.logger);
  }
}

/**
 * Execute a `render_thumbnail` job on `worker-render`:
 * Hydrates snapshot into ephemeral `/tmp/om-thumb-<uuid>`, injects Studio parity scripts,
 * renders PNG via strictly stripped env, uploads to `compThumbnailKey(wid, projectId, cacheKey)`,
 * and ALWAYS wipes `/tmp` in `finally`.
 */
export async function processRenderThumbnailJob(
  deps: RenderExportDeps,
  payload: RenderExportPayloadMap['render_thumbnail'],
): Promise<{ key: string; bytes: number }> {
  const thumbRootDir = path.join(deps.tmpBaseDir ?? os.tmpdir(), `om-thumb-${randomUUID()}`);
  const projectDir = path.join(thumbRootDir, 'project');
  const ephemeralHomeDir = path.join(thumbRootDir, 'home');
  const ephemeralTmpDir = path.join(thumbRootDir, 'tmp');
  const outputPngPath = path.join(thumbRootDir, 'thumb.png');
  const runtimeRoot = deps.runtimeRoot ?? pluginRoot;

  try {
    await Promise.all([
      mkdir(projectDir, { recursive: true, mode: 0o700 }),
      mkdir(ephemeralHomeDir, { recursive: true, mode: 0o700 }),
      mkdir(ephemeralTmpDir, { recursive: true, mode: 0o700 }),
    ]);

    const snapshotFiles: HydratedSnapshotFile[] = payload.versionId
      ? (
          await deps.db
            .select({
              path: projectVersionFiles.path,
              blobScope: projectVersionFiles.blobScope,
              sha256: projectVersionFiles.sha256,
              sizeBytes: projectVersionFiles.sizeBytes,
              mimeType: projectVersionFiles.mimeType,
            })
            .from(projectVersionFiles)
            .where(
              and(
                eq(projectVersionFiles.versionId, payload.versionId),
                eq(projectVersionFiles.workspaceId, payload.workspaceId),
                eq(projectVersionFiles.projectId, payload.projectId),
              ),
            )
        ).map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }))
      : (
          await deps.db
            .select({
              path: projectFiles.path,
              blobScope: projectFiles.blobScope,
              sha256: projectFiles.sha256,
              sizeBytes: projectFiles.sizeBytes,
              mimeType: projectFiles.mimeType,
            })
            .from(projectFiles)
            .where(
              and(
                eq(projectFiles.workspaceId, payload.workspaceId),
                eq(projectFiles.projectId, payload.projectId),
              ),
            )
        ).map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }));

    if (snapshotFiles.length === 0) {
      throw new CloudError('NOT_FOUND', 'No project files found to render composition thumbnail', { status: 404 });
    }

    if (deps.executionAdapter && (
      computeProjectRevision(snapshotFiles.map(file => ({ path: file.path, size: file.sizeBytes, hash: file.sha256 }))) !== payload.revision ||
      buildCompThumbCacheKey(payload.revision, payload.compositionPath, payload.timeSec, payload.width, payload.height) !== payload.cacheKey
    )) throw new Error('Frozen thumbnail fixture does not match cache identity');
    const thumbnailDeadline = Date.now() + 180_000;
    const thumbnailSignal = deps.executionAdapter ? AbortSignal.any([AbortSignal.timeout(180_000),
      ...(deps.executionSignal ? [deps.executionSignal] : [])]) : undefined;
    await hydrateSnapshotFilesToDir({
      storage: deps.storage,
      workspaceId: payload.workspaceId,
      projectDir,
      compositionPath: payload.compositionPath,
      files: snapshotFiles,
      onlyReferencedMedia: true,
      isolated: Boolean(deps.executionAdapter),
      signal: thumbnailSignal,
    });

    if (deps.executionAdapter) {
      await deps.assertLease?.();
      const png = await runIsolatedThumbnail({
        adapter: deps.executionAdapter, projectDir, outputDir: path.join(thumbRootDir, 'isolated-output'),
        inputIdentity: payload.revision, deadlineMs: thumbnailDeadline, signal: thumbnailSignal,
        compositionPath: payload.compositionPath, width: payload.width, height: payload.height, timeSec: payload.timeSec,
      });
      thumbnailSignal?.throwIfAborted();
      await deps.assertLease?.();
      const destKey = compThumbnailKey(payload.workspaceId, payload.projectId, payload.cacheKey);
      await deps.storage.putBlobIfAbsent(destKey, png, 'image/png');
      return { key: destKey, bytes: png.byteLength };
    }

    const renderEnv = buildRenderSubprocessEnv({
      ephemeralHomeDir,
      ephemeralTmpDir,
      sourceEnv: deps.sourceEnv,
    });
    assertRenderSubprocessEnvClean(renderEnv);

    if (deps.renderThumbnailFn) {
      await deps.renderThumbnailFn({
        projectDir,
        compositionPath: payload.compositionPath,
        outputPngPath,
        timeSec: payload.timeSec,
        width: payload.width,
        height: payload.height,
        env: renderEnv,
      });
    } else {
      await defaultRenderCompositionThumbnail({
        runtimeRoot,
        projectDir,
        compositionPath: payload.compositionPath,
        outputPngPath,
        timeSec: payload.timeSec,
        width: payload.width,
        height: payload.height,
        env: renderEnv,
      });
    }

    const pngBytes = await readFile(outputPngPath);
    const destKey = compThumbnailKey(payload.workspaceId, payload.projectId, payload.cacheKey);
    await deps.storage.putObject(destKey, pngBytes, 'image/png', pngBytes.byteLength);
    return { key: destKey, bytes: pngBytes.byteLength };
  } finally {
    // CRITICAL INVARIANT: ALWAYS wipe ephemeral /tmp/om-thumb-* directory!
    await removeWorkDir(thumbRootDir, deps.logger);
  }
}

export async function processRenderExportQueueJob<K extends RenderExportJobName>(
  deps: RenderExportDeps,
  name: K,
  payload: RenderExportPayloadMap[K],
): Promise<unknown> {
  if (name === 'export_render') {
    return processExportRenderJob(deps, payload as RenderExportPayloadMap['export_render']);
  }
  if (name === 'render_thumbnail') {
    return processRenderThumbnailJob(deps, payload as RenderExportPayloadMap['render_thumbnail']);
  }
  if (name === 'bake_catalog_filmstrips') {
    return processBakeCatalogFilmstripsJob(
      {
        storage: deps.storage,
        logger: deps.logger,
        bakeState: deps.bakeState,
        runtimeRoot: deps.runtimeRoot,
        sourceEnv: deps.sourceEnv,
        tmpBaseDir: deps.tmpBaseDir,
        fetchImpl: deps.fetchImpl,
        shouldYield: deps.shouldYieldCatalogBake,
        renderCompositionsFn: deps.renderCatalogCompositionsFn,
        executionAdapter: deps.executionAdapter,
        assertLease: deps.assertLease,
        executionSignal: deps.executionSignal,
      },
      payload as RenderExportPayloadMap['bake_catalog_filmstrips'],
    );
  }
  throw new Error(`Unknown render-export job: ${String(name)}`);
}
