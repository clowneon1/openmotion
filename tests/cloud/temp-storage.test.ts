import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLogger } from '../../src/infra/logger.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { allocatedBytes, startTempMetrics, sweepMediaTempDirs } from '../../src/infra/temp-storage.ts';

test('media startup removes only owned work directories and preserves symlinks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-test-media-sweep-'));
  try {
    const uuid = randomUUID();
    const stale = ['ingest', 'probe', 'imgthumb', 'peaks', 'loudness', 'freeze', 'read', 'inline-preview',
      'sprite-0123456789ab', 'proxy-0123456789ab', 'gen-' + uuid].map(prefix => 'om-' + prefix + '-' + uuid);
    const keep = ['om-ingest-foreign', 'OM-INGEST-' + uuid, 'om-render-' + uuid, 'other'];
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
    const server = metrics.server!;
    try {
      await Promise.all([once(server, 'listening'), sampled.promise]);
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const origin = 'http://127.0.0.1:' + address.port;
      assert.equal((await fetch(origin + '/')).status, 404);
      assert.equal(await (await fetch(origin + '/metrics')).text(),
        '# TYPE openmotion_tmp_used_bytes gauge\nopenmotion_tmp_used_bytes ' + expected + '\n');
    } finally {
      let closed = false;
      server.once('close', () => { closed = true; });
      await metrics.close();
      assert.equal(closed, true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('optional storage settings ignore blank values but reject zero and invalid ports', () => {
  const env = { NODE_ENV: 'test', AUTH_MODE: 'dev', MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://localhost/openmotion', REDIS_URL: 'redis://localhost' };
  for (const blank of ['', '  ']) {
    const config = parseConfig({ ...env, TMP_METRICS_PORT: blank, RENDER_SCRATCH_LIMIT_BYTES: blank });
    assert.equal(config.TMP_METRICS_PORT, undefined);
    assert.equal(config.RENDER_SCRATCH_LIMIT_BYTES, undefined);
  }
  assert.throws(() => parseConfig({ ...env, TMP_METRICS_PORT: '65536' }), /TMP_METRICS_PORT/);
  assert.throws(() => parseConfig({ ...env, RENDER_SCRATCH_LIMIT_BYTES: '0' }), /RENDER_SCRATCH_LIMIT_BYTES/);
  assert.equal(parseConfig({ ...env, TMP_METRICS_PORT: '9991' }).TMP_METRICS_PORT, 9991);
});

test('scratch enforcement is opt-in, treats blank values as unset and rejects invalid switches', () => {
  const env = { NODE_ENV: 'test', AUTH_MODE: 'dev', MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://localhost/openmotion', REDIS_URL: 'redis://localhost' };
  for (const value of [undefined, '', '  ', 'false', '0', 'off', 'no']) {
    assert.equal(parseConfig({ ...env, RENDER_SCRATCH_ENFORCE: value }).RENDER_SCRATCH_ENFORCE, false);
  }
  for (const value of ['true', '1', 'ON', ' yes ']) {
    assert.equal(parseConfig({ ...env, RENDER_SCRATCH_ENFORCE: value }).RENDER_SCRATCH_ENFORCE, true);
  }
  for (const value of ['2', 'enabled', 'treu']) {
    assert.throws(() => parseConfig({ ...env, RENDER_SCRATCH_ENFORCE: value }), /RENDER_SCRATCH_ENFORCE/);
  }
});

test('no metrics listener starts by default and shutdown can always be awaited', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-no-port-'));
  try {
    const metrics = startTempMetrics(createLogger({ sink() {} }), undefined, root);
    assert.equal(metrics.server, undefined);
    const closed = metrics.close();
    assert.ok(closed instanceof Promise);
    await closed;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('du returns zero when a scratch directory disappeared before the scan', {
  skip: process.platform !== 'linux',
}, async () => {
  assert.equal(await allocatedBytes(path.join(tmpdir(), randomUUID())), 0);
});

test('media sweep tolerates a missing root and handles uppercase job UUIDs', async () => {
  const logger = createLogger({ sink() {} });
  const root = await mkdtemp(path.join(tmpdir(), 'om-sweep-'));
  try {
    await mkdir(path.join(root, 'om-ingest-' + randomUUID().toUpperCase()));
    await sweepMediaTempDirs(root, logger);
    assert.deepEqual(await readdir(root), []);
    await sweepMediaTempDirs(path.join(root, 'missing'), logger);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('usage logs coalesce small changes and refresh every five minutes', async () => {
  const { createUsageReporter } = await import('../../src/infra/temp-storage.ts');
  const logs: number[] = [];
  const report = createUsageReporter(createLogger({
    sink: (_, line) => logs.push(JSON.parse(line).openmotion_tmp_used_bytes),
  }));
  const mib = 1024 ** 2;
  report(0, 0);
  report(mib, 15_000);
  report(4 * mib, 30_000);
  report(4 * mib, 329_999);
  report(4 * mib, 330_000);
  report(0, 345_000);
  assert.deepEqual(logs, [0, 4 * mib, 4 * mib, 0]);
});

test('du honors the configured PATH and forces the C locale', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-du-path-'));
  const previous = process.env.PATH;
  try {
    await writeFile(path.join(root, 'du'), '#!/bin/sh\n[ "$LC_ALL" = C ] || exit 2\nprintf "137\\t.\\n"\n', { mode: 0o700 });
    process.env.PATH = root;
    assert.equal(await allocatedBytes(root), 137 * 1024);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('metrics return 503 without a valid sample and after the 45 second freshness window', {
  skip: process.platform !== 'linux', timeout: 5000,
}, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const root = await mkdtemp(path.join(tmpdir(), 'om-usage-freshness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A symlink loop in an intermediate component makes the initial du fail.
  await symlink('loop', path.join(root, 'loop'));
  for (const valid of [false, true]) {
    const sampled = Promise.withResolvers<void>();
    const logger = createLogger({ sink: (_, line) => {
      if (line.includes(valid ? 'openmotion_tmp_used_bytes' : 'Temporary storage measurement failed')) sampled.resolve();
    } });
    const metrics = startTempMetrics(logger, 0, valid ? root : path.join(root, 'loop', 'child'));
    try {
      await Promise.all([once(metrics.server!, 'listening'), sampled.promise]);
      const address = metrics.server!.address();
      assert.ok(address && typeof address === 'object');
      const url = 'http://127.0.0.1:' + address.port + '/metrics';
      if (valid) {
        t.mock.timers.tick(45_000);
        assert.equal((await fetch(url)).status, 200);
        t.mock.timers.tick(1);
      }
      const response = await fetch(url);
      assert.equal(response.status, 503);
      assert.equal(await response.text(), '');
    } finally {
      await metrics.close();
    }
  }
});
