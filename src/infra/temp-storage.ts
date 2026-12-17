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
  const { stdout } = await run('du', ['-skx', '--', root], { timeout: 10_000, env: { LC_ALL: 'C' } })
    .catch(error => {
      if (error.code === 1 && error.stderr && error.stderr.trim().split('\n')
        .every((line: string) => line.endsWith('No such file or directory'))) return { stdout: String(error.stdout) };
      throw error;
    });
  const kib = /^(\d+)\s/.exec(stdout)?.[1];
  if (!kib) throw new Error('No disk usage sample');
  return Number(kib) * 1024;
}

export function sampleStorage(root: string, intervalMs: number, logger: Logger, report: (bytes: number) => void) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const sample = async () => {
    try {
      const bytes = await allocatedBytes(root);
      if (!stopped) report(bytes);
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
  const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
  const owned = new RegExp('^om-(?:(?:ingest|probe|imgthumb|peaks|loudness|freeze|read|inline-preview)-' +
    uuid + '|(?:sprite|proxy)-[a-f0-9]{12}-' + uuid + '|gen-' + uuid + '-' + uuid + ')$');
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && owned.test(entry.name)) {
      await removeWorkDir(path.join(root, entry.name), logger);
    }
  }
}

export function startTempMetrics(logger: Logger, port?: number, root = tmpdir()) {
  let last = 0;
  let usage = 0;
  const stop = process.platform === 'linux' ? sampleStorage(root, 15_000, logger, bytes => {
    last = Date.now();
    usage = bytes;
    logger.info('Temporary storage usage', { openmotion_tmp_used_bytes: bytes });
  }) : () => {};
  // Independent of the public Hono router. Enable only on a private scrape port.
  const server = port === undefined ? undefined : createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') return response.writeHead(404).end();
    if (Date.now() - last > 45_000) return response.writeHead(503).end();
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
    response.end('# TYPE openmotion_tmp_used_bytes gauge\nopenmotion_tmp_used_bytes ' + usage + '\n');
  });
  server?.on('error', () => logger.warn('Temporary storage metrics listener unavailable'));
  server?.listen(port, '0.0.0.0').unref();
  return { server, close: () => { stop(); server?.close(); } };
}
