import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLogger } from '../../src/infra/logger.ts';
import { allocatedBytes, startTempMetrics, sweepMediaTempDirs } from '../../src/infra/temp-storage.ts';

test('media startup removes only owned work directories and preserves symlinks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-test-media-sweep-'));
  try {
    const uuid = randomUUID();
    const stale = ['ingest', 'probe', 'imgthumb', 'peaks', 'loudness', 'freeze', 'read', 'inline-preview',
      'sprite-0123456789ab', 'proxy-0123456789ab', 'gen-' + uuid].map(prefix => 'om-' + prefix + '-' + uuid);
    const keep = ['om-ingest-foreign', 'om-render-' + uuid, 'other'];
    for (const name of [...stale, ...keep]) await mkdir(path.join(root, name));
    const link = 'om-read-' + randomUUID();
    await symlink(path.join(root, 'other'), path.join(root, link), 'dir');
    await sweepMediaTempDirs(root, createLogger());
    assert.deepEqual((await readdir(root)).sort(), [...keep, link].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('private metrics report allocated blocks including hidden data without following links', {
  skip: process.platform !== 'linux', timeout: 5000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-test-usage-'));
  const sampled = Promise.withResolvers<void>();
  const logger = createLogger({ sink: (_, line) => {
    if (line.includes('openmotion_tmp_used_bytes')) sampled.resolve();
  } });
  try {
    await writeFile(path.join(root, '.hidden'), Buffer.alloc(65536, 1));
    await symlink(tmpdir(), path.join(root, 'outside'), 'dir');
    const expected = await allocatedBytes(root);
    assert.ok(expected >= 65536 && expected < 1024 * 1024);
    const metrics = startTempMetrics(logger, 0, root);
    try {
      const server = metrics.server!;
      await Promise.all([once(server, 'listening'), sampled.promise]);
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const origin = 'http://127.0.0.1:' + address.port;
      assert.equal((await fetch(origin + '/')).status, 404);
      assert.equal(await (await fetch(origin + '/metrics')).text(),
        '# TYPE openmotion_tmp_used_bytes gauge\nopenmotion_tmp_used_bytes ' + expected + '\n');
    } finally {
      metrics.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
