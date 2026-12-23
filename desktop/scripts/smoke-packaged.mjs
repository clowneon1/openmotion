// Exercise the shipped JavaScript with an offline Electron boundary. This does
// not test native installation, OS protocol registration or window rendering.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(path.join(os.tmpdir(), 'desktop-host-'));
try {
  let root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..'));
  if (root.endsWith('.asar')) {
    const { extractAll } = await import('@electron/asar');
    extractAll(root, path.join(home, 'app'));
    root = path.join(home, 'app');
  }
  const runner = fileURLToPath(new URL('../tests/fixtures/run-host.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [runner], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
      SystemRoot: process.env.SystemRoot, HOST_TEST_ROOT: root },
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  assert.match(output, /Desktop host smoke passed/);
  process.stdout.write(output);
} finally {
  rmSync(home, { recursive: true, force: true });
}
