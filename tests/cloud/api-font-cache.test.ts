import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('API image embeds and reuses Google subsets without writing CSS or WOFF2 to the pod volume', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-font-test-'));
  const cache = path.join(root, 'cache');
  const core = path.join(root, 'core');
  try {
    await cp('node_modules/@hyperframes/core', core, { recursive: true });
    await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
    const module = pathToFileURL(path.join(core, 'dist/fonts/deterministicFonts.js')).href;
    const run = () => execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { injectDeterministicFontFaces } from '${module}';
      let downloads = 0;
      const fetchImpl = async url => {
        if (url.startsWith('https://fonts.googleapis.com/')) {
          return new Response("@font-face{font-family:'Test Family';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/example.woff2) format('woff2');}");
        }
        downloads++;
        return new Response(Buffer.from('font sample'));
      };
      for (let i = 0; i < 2; i++) {
        const result = await injectDeterministicFontFaces('<html><head><style>body{font-family:"Test Family"}</style></head><body>Hello</body></html>', {
          fetchImpl, allowSystemFontCapture: false, logger: { info() {}, warn() {} },
        });
        if (!result.includes(Buffer.from('font sample').toString('base64'))) throw Error('missing embedded font');
      }
      if (downloads !== 1) throw Error('expected a cache hit');
    `], { env: { ...process.env, HYPERFRAMES_FONT_CACHE_DIR: cache } });
    run();
    assert.ok((await readdir(cache, { recursive: true })).some(name => name.endsWith('.woff2')));
    await rm(cache, { recursive: true });
    execFileSync(process.execPath, ['scripts/patch-api-font-cache.mjs', core]);
    run();
    await assert.rejects(readdir(cache), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('image patch fails closed when the upstream source changes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-font-drift-'));
  try {
    await cp('node_modules/@hyperframes/core', root, { recursive: true });
    await appendFile(path.join(root, 'dist/fonts/deterministicFonts.js'), '\n// changed upstream\n');
    assert.throws(() => execFileSync(process.execPath, ['scripts/patch-api-font-cache.mjs', root], {
      stdio: 'pipe',
    }), /Review the API font cache patch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('patched embedder reuses Redis CSS and keeps hot subsets across a sequential scan', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'om-font-scan-'));
  const core = path.join(root, 'core');
  try {
    await cp('node_modules/@hyperframes/core', core, { recursive: true });
    await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
    execFileSync(process.execPath, ['scripts/patch-api-font-cache.mjs', core]);
    const { injectDeterministicFontFaces } = await import(pathToFileURL(path.join(core, 'dist/fonts/deterministicFonts.js')).href);
    const { createCachedFontFetch } = await import('../../src/studio/engine/preview-bundler.ts');
    const styles = new Map<string, string>();
    let cssHits = 0;
    let downloads = 0;
    const fetchImpl = createCachedFontFetch({
      async getFontCss(key) { if (styles.has(key)) cssHits++; return styles.get(key) ?? null; },
      async setFontCss(key, value) { styles.set(key, value); return true; },
    }, async input => {
      const url = new URL(String(input));
      if (url.hostname === 'fonts.googleapis.com') {
        const family = url.searchParams.get('family')!.split(':')[0];
        const faces = family === 'First Family' ? 1 : 4200;
        return new Response(Array.from({ length: faces }, (_, i) =>
          `@font-face{font-family:'${family}';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/${faces}-${i}.woff2) format('woff2');}`,
        ).join(''));
      }
      downloads++;
      return new Response(Buffer.from('font sample'));
    });
    const render = async (family: string) => {
      const html = await injectDeterministicFontFaces(
        `<html><head><style>body{font-family:"${family}"}</style></head><body>Hello</body></html>`,
        { fetchImpl, allowSystemFontCapture: false, logger: { info() {}, warn() {} } });
      assert.ok(html.includes(Buffer.from('font sample').toString('base64')));
    };
    await render('First Family');
    await render('First Family');
    assert.equal(cssHits, 1);
    assert.equal(downloads, 1);
    await render('Scanning Family');
    assert.equal(downloads, 4201);
    await render('First Family');
    assert.equal(downloads, 4201);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('font cache enforces byte and count limits, refreshes hits and bypasses oversized entries', async () => {
  const { createFontCache } = await import('../../src/infra/preview-font-cache.mjs');
  const cache = createFontCache(8, 4);
  for (const key of ['a', 'b', 'c', 'd']) cache.set(key, Buffer.alloc(2));
  assert.equal(cache.get('a')?.length, 2);
  cache.set('e', Buffer.alloc(2));
  assert.equal(cache.get('b'), undefined);
  cache.set('huge', Buffer.alloc(9));
  assert.equal(cache.get('huge'), undefined);
  assert.equal(cache.get('a')?.length, 2);
  cache.set('f', Buffer.alloc(5));
  assert.equal(cache.get('c'), undefined);
  assert.equal(cache.get('e'), undefined);
  assert.equal(cache.get('f')?.length, 5);
  const tiny = createFontCache(100, 2);
  for (const key of ['a', 'b', 'c']) tiny.set(key, Buffer.alloc(1));
  assert.equal(tiny.get('a'), undefined);
});

test('a cold sequential batch larger than the budget retains its own prefix', async () => {
  const { createFontCache } = await import('../../src/infra/preview-font-cache.mjs');
  const cache = createFontCache(8, 4);
  const batch = Symbol();
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) cache.set(key, Buffer.alloc(2), batch);
  assert.equal(cache.get('e'), undefined);
  assert.equal(cache.get('f'), undefined);
  for (const key of ['a', 'b', 'c', 'd']) assert.equal(cache.get(key)?.length, 2);
});
