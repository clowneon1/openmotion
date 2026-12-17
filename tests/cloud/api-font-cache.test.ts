import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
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
