import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { app, dialog, handlers, main, Menu, nativeTheme, powerSaveBlocker, renderer } from './electron.mjs';

const root = app.getAppPath();
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
globalThis.fetch = async () => { throw new Error('Offline smoke test'); };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron-updater') throw new Error('Native updates disabled during smoke');
    if (specifier === 'electron') return { shortCircuit: true, url: new URL('./electron.mjs', import.meta.url).href };
    return next(specifier, context);
  },
});
process.on('unhandledRejection', error => { console.error(error); process.exit(1); });
process.on('uncaughtException', error => { console.error(error); process.exit(1); });
await import(pathToFileURL(path.join(root, readJson(path.join(root, 'package.json')).main)));
// Drain ready callbacks and the first deferred menu setup before driving IPC.
await new Promise(resolve => setImmediate(resolve));
main.emit('ready-to-show');
const sender = main.webContents;
const event = { sender, senderFrame: sender.mainFrame };
const baseline = readJson(new URL('./host-v1.json', import.meta.url));
const { webPreferences } = main.options;
assert.equal(webPreferences.sandbox, true);
assert.equal(webPreferences.contextIsolation, true);
assert.equal(webPreferences.nodeIntegration, false);
const preload = readFileSync(webPreferences.preload, 'utf8');
const studio = sender.getURL();
let caller = event;
renderer.invoke = async (channel, payload) => handlers.get(channel)(caller, payload);

function expose(url, top = true) {
  const window = { location: new URL(url) };
  window.self = window;
  window.top = top ? window : {};
  const globals = {};
  const contextBridge = { exposeInMainWorld(name, value) { globals[name] = value; } };
  runInNewContext(preload, {
    window,
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge, ipcRenderer: renderer };
    },
  });
  return globals;
}

const host = expose(studio).__OPENMOTION_HOST__;
assert.deepEqual(Object.keys(host).sort(), ['capabilities', 'info', 'invoke', 'subscribe']);
assert.deepEqual(expose(studio, false), {});
assert.deepEqual(expose(new URL('/auth/login', studio)), {});
assert.deepEqual(expose('http://studio.invalid'), {});
for (const page of ['splash', 'retry', 'env-switcher']) {
  const url = pathToFileURL(path.join(path.dirname(webPreferences.preload), page + '.html'));
  const globals = expose(url);
  const switcher = page === 'env-switcher';
  const name = switcher ? '__OPENMOTION_ENV_SWITCHER__' : '__OPENMOTION_LOCAL_PAGE__';
  assert.deepEqual(Object.keys(globals), [name]);
  assert.deepEqual(Object.keys(globals[name]).sort(), switcher
    ? ['close', 'getState', 'reset', 'select']
    : ['exportDiagnostics', 'openEnvironmentSwitcher', 'resetEnvironment', 'retryStartup', 'windowControl']);
}

// A lookalike local page gets a narrow preload, but no main-process authority.
const fakeRetry = pathToFileURL(path.join(process.env.HOME, 'retry.html'));
sender.mainFrame.url = fakeRetry.href;
const local = expose(fakeRetry).__OPENMOTION_LOCAL_PAGE__;
assert.equal((await local.retryStartup()).error.code, 'ORIGIN_DENIED');
sender.mainFrame.url = studio;
assert.deepEqual([...handlers.keys()].filter(key => key.startsWith('openmotion:host:')).sort(), [
  'openmotion:host:capabilities', 'openmotion:host:info', 'openmotion:host:invoke',
]);
const info = await host.info();
assert.equal(info.hostKind, 'desktop');
assert.equal(info.contractVersion, '1.0.0');
assert.equal(info.shellVersion, app.getVersion());
assert.equal(info.isPackaged, true);
assert.deepEqual(await host.capabilities(), baseline.capabilities);
const sampleFor = (capability, event) => baseline.events.find(
  sample => sample.capability === capability && sample.event === event,
).payload;
assert.deepEqual(await host.invoke('account', 'getLoginState'), {
  ok: true, data: baseline.queries.account.getLoginState,
});
assert.deepEqual(await host.invoke('updater', 'getState'), {
  ok: true, data: { ...baseline.queries.updater.getState, currentVersion: app.getVersion() },
});
main.minimize = () => { throw new Error('Synthetic native failure'); };
for (const [capability, method, params, code] of [
  ['window', 'minimize', {}, 'INTERNAL_ERROR'],
  ['missing', 'getState', {}, 'UNSUPPORTED'],
  ['window', 'missing', {}, 'UNSUPPORTED'],
  ['window', 'setTheme', { theme: 'unknown' }, 'INVALID_PARAMS'],
]) {
  const result = await host.invoke(capability, method, params);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
}

const channel = 'openmotion:host:event';
assert.deepEqual(baseline.events.map(({ capability, event }) => [capability, event]),
  baseline.capabilities.flatMap(cap => cap.events.map(name => [cap.name, name])));
for (const sample of baseline.events) {
  const received = [];
  const stop = host.subscribe(sample.capability, sample.event, payload => received.push(payload));
  assert.deepEqual(received, []);
  for (const message of [null, ...baseline.events]) renderer.emit(channel, {}, message);
  stop();
  renderer.emit(channel, {}, sample);
  assert.deepEqual(received, [sample.payload]);
  assert.equal(renderer.listenerCount(channel), 0);
}

// Exercise both native window events and a renderer-initiated change end to end.
function captureWindowEvent(name, trigger) {
  const seen = [];
  const unsubscribe = host.subscribe('window', name, payload => seen.push(payload));
  trigger();
  unsubscribe();
  assert.equal(seen.length, 1, name);
  return seen[0];
}
assert.deepEqual(captureWindowEvent('focus', () => main.emit('focus')), sampleFor('window', 'focus'));
assert.deepEqual(captureWindowEvent('resizing', () => {
  main.emit('resize');
  main.emit('resize');
}), sampleFor('window', 'resizing'));
main.emit('resized');
assert.deepEqual(captureWindowEvent('themeChanged', () => {
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit('updated');
  nativeTheme.emit('updated');
}), sampleFor('window', 'themeChanged'));
const chrome = captureWindowEvent('chromeState', () => main.emit('leave-full-screen'));
assert.deepEqual(chrome, (await host.invoke('window', 'getChromeState')).data);
if (process.platform === 'linux') assert.deepEqual(chrome, sampleFor('window', 'chromeState'));
const link = captureWindowEvent('deepLink', () => {
  app.emit('open-url', { preventDefault() {} }, 'openmotion://open');
});
assert.equal(new Date(link.receivedAt).toISOString(), link.receivedAt);
assert.deepEqual(link, { ...sampleFor('window', 'deepLink'), receivedAt: link.receivedAt });

const changes = [];
const stopChanges = host.subscribe('preferences', 'changed', payload => changes.push(payload));
const changed = await host.invoke('preferences', 'set', { key: 'confirmBeforeQuit', value: true });
stopChanges();
assert.equal(changed.ok, true);
assert.deepEqual(changes, [changed.data.snapshot]);
if (process.platform === 'linux') assert.deepEqual(changes, [sampleFor('preferences', 'changed')]);

// Keep a previously authorized subscription alive across navigation.
const received = [];
const stop = host.subscribe('window', 'visibility', payload => received.push(payload));
main.emit('hide');
assert.deepEqual(received, [sampleFor('window', 'visibility')]);
async function expectDenial(code) {
  await assert.rejects(host.info());
  await assert.rejects(host.capabilities());
  const result = await host.invoke('account', 'getLoginState');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
}
caller = { ...event, senderFrame: { url: studio, parent: sender.mainFrame } };
await expectDenial('UNAUTHORIZED');
caller = { ...event, sender: { id: 2 } };
await expectDenial('UNAUTHORIZED');
caller = event;
for (const url of [new URL('/auth/login', studio).href, 'https://other.invalid', 'http://127.0.0.1:4173']) {
  sender.mainFrame.url = url;
  await expectDenial('ORIGIN_DENIED');
  main.emit('show');
}
sender.mainFrame.url = studio;
main.emit('show');
stop();
main.emit('hide');
assert.deepEqual(received, [{ visible: false }, { visible: true }]);

const taskId = 'synthetic-export';
assert.ok((await host.invoke('window', 'acquireWakeLock', { taskId })).ok);
assert.ok((await host.invoke('window', 'setTaskProgress', { taskId, progress: 0.5 })).ok);
const sessionFile = path.join(info.logDir, 'session-state.json');
assert.equal(readJson(sessionFile).active, true);
assert.equal(main.progress, 0.5);
assert.equal(powerSaveBlocker.active.size, 1);
assert.ok(main.overlay);

// A cancelled quit must leave the active session and outstanding work intact.
main.isVisible = () => true;
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
let prevented = false;
app.emit('before-quit', { preventDefault() { prevented = true; } });
await new Promise(resolve => setImmediate(resolve));
assert.equal(prevented, true);
assert.equal(readJson(sessionFile).active, true);
assert.equal(powerSaveBlocker.active.size, 1);
assert.equal(main.progress, 0.5);
// Settings is queued until the renderer announces readiness.
const menuActions = [];
const stopMenu = host.subscribe('window', 'menuAction', action => menuActions.push(action));
const settings = Menu.template.flatMap(item => item.submenu ?? [])
  .find(item => item.accelerator === 'CmdOrCtrl+,');
settings.click();
assert.deepEqual(menuActions, []);
assert.equal((await host.invoke('window', 'rendererReady')).ok, true);
stopMenu();
assert.deepEqual(menuActions, [sampleFor('window', 'menuAction')]);

main.isVisible = () => false;
app.emit('before-quit', {});
app.emit('will-quit');
assert.equal(main.overlay, null);
assert.equal(powerSaveBlocker.active.size, 0);
assert.equal(main.progress, -1);
assert.equal(readJson(sessionFile).active, false);
assert.equal(readJson(sessionFile).endReason, 'quit');
console.log('Desktop host smoke passed', info.shellVersion, process.platform, process.arch);
