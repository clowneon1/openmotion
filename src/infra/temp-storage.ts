import { execFile } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from './logger.ts';

const run = promisify(execFile);

// Count allocated blocks, including hidden files. Never follow symlinks or cross mounts.
// The runtime images include coreutils. A file may disappear while du is walking a job.
export async function allocatedBytes(root: string): Promise<number> {
  const { stdout } = await run('du', ['-skx', '--', root], { timeout: 10_000, env: { ...process.env, LC_ALL: 'C' } })
    .catch(error => {
      if (error.code === 1 && error.stderr && error.stderr.trim().split('\n')
        .every((line: string) => line.endsWith('No such file or directory'))) return { stdout: String(error.stdout || '0\t') };
      throw error;
    });
  const kib = /^(\d+)\s/.exec(stdout)?.[1];
  if (!kib) throw new Error('No disk usage sample');
  return Number(kib) * 1024;
}

export function sampleStorage(
  root: string, intervalMs: number, logger: Logger,
  report: (bytes: number, sharedBytes: number) => void, sharedRoot?: string,
) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let lastSharedBytes = 0;
  const measureShared = async (dir: string) => {
    try {
      lastSharedBytes = await allocatedBytes(dir);
    } catch {
      // A bad shared sample must not disable the per-job guard.
      if (!stopped) logger.warn('Cannot measure shared render font cache');
    }
    return lastSharedBytes;
  };
  const sample = async () => {
    try {
      const [bytes, sharedBytes] = await Promise.all([
        allocatedBytes(root), sharedRoot ? measureShared(sharedRoot) : 0,
      ]);
      if (!stopped) report(bytes, sharedBytes);
    } catch {
      if (!stopped) logger.warn('Temporary storage measurement failed');
    } finally {
      if (!stopped) timer = setTimeout(sample, intervalMs).unref();
    }
  };
  void sample();
  return () => { stopped = true; clearTimeout(timer); };
}

// Cleanup failures must be visible without masking an earlier job error.
export async function removeWorkDir(root: string, logger?: Logger): Promise<boolean> {
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch (error) {
    logger?.warn('Failed to remove temporary work directory', { code: (error as NodeJS.ErrnoException).code });
    return false;
  }
}

// Only used before starting consumers in a pod with its own emptyDir.
export async function sweepMediaTempDirs(root: string, logger: Logger) {
  const uuid = '[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}';
  const owned = new RegExp('^om-(?:(?:ingest|probe|imgthumb|peaks|loudness|freeze|read|inline-preview)-' +
    uuid + '|(?:sprite|proxy)-[a-f0-9]{12}-' + uuid + '|gen-' + uuid + '-' + uuid + ')$');
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    logger.warn('Cannot scan stale media directories', { code: error.code });
    return [];
  });
  for (const entry of entries) {
    if (entry.isDirectory() && owned.test(entry.name)) {
      await removeWorkDir(path.join(root, entry.name), logger);
    }
  }
}

export function createUsageReporter(logger: Logger) {
  let previous: number | undefined;
  let loggedAt = 0;
  return (bytes: number, now: number) => {
    if (previous !== undefined && Math.abs(bytes - previous) < 4 * 1024 ** 2 && now - loggedAt < 300_000) return;
    previous = bytes;
    loggedAt = now;
    logger.info('Temporary storage usage', { openmotion_tmp_used_bytes: bytes });
  };
}

// One process-wide counter. Job IDs belong in logs, never in metric labels.
let renderScratchWouldExceed = 0;

export function recordRenderScratchWouldExceed() {
  renderScratchWouldExceed++;
}

export function startTempMetrics(
  logger: Logger, port?: number, root = tmpdir(), role: 'api' | 'media' | 'render' = 'api',
) {
  let last = 0;
  let usage = 0;
  const report = createUsageReporter(logger);
  const stop = process.platform === 'linux' ? sampleStorage(root, 15_000, logger, bytes => {
    last = Date.now();
    usage = bytes;
    report(bytes, last);
  }) : () => {};
  // Independent of the public Hono router. Enable only on a private scrape port.
  const server = port === undefined ? undefined : createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') return response.writeHead(404).end();
    if (Date.now() - last > 45_000) return response.writeHead(503).end();
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
    response.write('# TYPE openmotion_tmp_used_bytes gauge\nopenmotion_tmp_used_bytes ' + usage + '\n');
    if (role === 'render') {
      response.write('# TYPE openmotion_render_scratch_would_exceed_total counter\n' +
        'openmotion_render_scratch_would_exceed_total ' + renderScratchWouldExceed + '\n');
    }
    response.end();
  });
  server?.on('error', () => logger.warn('Temporary storage metrics listener unavailable'));
  const ready = server && new Promise<void>(resolve => {
    server.once('error', () => resolve());
    server.listen(port, '0.0.0.0', resolve).unref();
  });
  return {
    server,
    async close() {
      stop();
      await ready;
      if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
