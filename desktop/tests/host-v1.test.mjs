import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopAuthHandoffManager } from '../src/auth-handoff.ts';
import { CapabilityRegistry } from '../src/capability-registry.ts';
import { DesktopUpdaterController } from '../src/updater.ts';
import { hostOk } from '../../shared/desktop-contract.ts';
import {
  createBundledDefaultConfigPayload, generateEd25519KeyPair, signConfigEnvelope,
  signDailyCertificate, SignedConfigManager,
} from '../../packages/signed-config/index.ts';
import { buildDesktop } from '../scripts/build.mjs';

test('desktop host v1 survives bundling, IPC authorization and shutdown', async () => {
  await buildDesktop();
  const smoke = fileURLToPath(new URL('../scripts/smoke-packaged.mjs', import.meta.url));
  execFileSync(process.execPath, [smoke], { stdio: 'inherit' });
});

test('host queries do not replay state and only a newly applied config emits updated', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'electron') return next(specifier, context);
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const app={},dialog={},nativeTheme={},ipcMain={on(){},handle(){}}',
      };
    },
  });
  t.after(() => hooks.deregister());
  const { registerDesktopCapabilities } = await import('../src/main-capabilities.ts');
  const { registerDesktopIpc } = await import('../src/main-ipc.ts');
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/host-v1.json', import.meta.url)));
  const { queries } = baseline;
  const dataDir = mkdtempSync(path.join(tmpdir(), 'host-config-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.parse('2025-01-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });

  // Use fresh test-only signing material and the production verifier and store.
  const root = generateEd25519KeyPair();
  const daily = generateEd25519KeyPair();
  const certificate = signDailyCertificate({
    keyId: 'fixture-daily',
    publicKeySpkiBase64: daily.publicKeySpkiBase64,
    notBefore: '2024-12-31T23:00:00.000Z',
    notAfter: '2025-01-02T00:00:00.000Z',
    rootPrivateKey: root.privateKey,
  });
  const envelope = signConfigEnvelope({
    sequence: 1,
    issuedAt: new Date(now).toISOString(),
    expiresAt: '2025-01-01T12:00:00.000Z',
    certificate,
    payload: createBundledDefaultConfigPayload('stable'),
    dailyPrivateKey: daily.privateKey,
  });
  let offline = true;
  const signedConfig = new SignedConfigManager({
    dataDir,
    rootPublicKey: root.publicKey,
    fetchFn: async () => offline ? new Response(null, { status: 503 }) : Response.json(envelope),
  });
  const events = [];
  const registry = new CapabilityRegistry({ sinks: [message => events.push(message)] });
  const authHandoff = new DesktopAuthHandoffManager({ studioOrigin: 'https://studio.invalid' });
  const updater = new DesktopUpdaterController({
    currentVersion: '0.2.1',
    isPackaged: true,
    loadAutoUpdater: async () => ({ setFeedURL() {}, on() {}, async checkForUpdates() {} }),
  });
  const deps = { registry, authHandoff, updater, signedConfig };
  registerDesktopCapabilities({
    ...deps,
    atomsRuntime: { capabilities: {} },
    telemetry: { record() {} },
    desktopSentry: { addBreadcrumb() {}, async captureTransaction() {} },
    maybeReloadMainWindowForSignedConfigChange() {},
  });
  registerDesktopIpc({
    ...deps,
    distDir: dataDir,
    refreshDesktopMenus() {},
    isManualUpdateCheckPending: () => false,
  });

  const stateFilePath = path.join(dataDir, 'signed-config', 'state.json');
  assert.deepEqual(await registry.invoke('account', 'getLoginState'), hostOk(queries.account.getLoginState));
  assert.deepEqual(await registry.invoke('updater', 'getState'), hostOk(queries.updater.getState));
  assert.deepEqual(await registry.invoke('signedConfig', 'getStatus'),
    hostOk({ ...queries.signedConfig.getStatus, stateFilePath }));
  assert.deepEqual(events, []);

  // Cancel during the pending support probe, before a loopback server exists.
  authHandoff.cancelLogin(true);
  await updater.checkForUpdates();
  const sample = capability => baseline.events.find(event => event.capability === capability);
  // JSON fixtures omit optional properties whose values are undefined.
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [sample('account'), sample('updater')]);
  events.length = 0;

  const refresh = () => registry.invoke('signedConfig', 'refresh');
  assert.equal((await refresh()).data.applied, false);
  assert.deepEqual(events, []);
  offline = false;
  const first = await refresh();
  assert.equal(first.data.applied, true);
  assert.equal(first.data.unchanged, false);
  const updated = sample('signedConfig');
  const expected = [{ ...updated, payload: { ...updated.payload, stateFilePath } }];
  assert.deepEqual(events, expected);
  const repeated = await refresh();
  assert.equal(repeated.data.applied, true);
  assert.equal(repeated.data.unchanged, true);
  assert.deepEqual(events, expected);
});
