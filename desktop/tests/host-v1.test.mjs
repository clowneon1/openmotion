import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildDesktop } from '../scripts/build.mjs';

test('desktop host v1 survives bundling, IPC authorization and shutdown', async () => {
  await buildDesktop();
  const smoke = fileURLToPath(new URL('../scripts/smoke-packaged.mjs', import.meta.url));
  execFileSync(process.execPath, [smoke], { stdio: 'inherit' });
});
