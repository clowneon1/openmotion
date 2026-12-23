import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyLoadFailure,
  createIncidentId,
  isElectronNavigationAbort,
  isLocalStudioRefusal,
  isRetainedDocumentLoadAbort,
  studioLoadReportLevel,
  probeConnectivity,
} from '../src/startup-health.ts';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('createIncidentId yields a short reference without look-alike characters', () => {
  assert.equal(createIncidentId(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])), 'ABCD-EFGH');
  assert.equal(createIncidentId(Uint8Array.from([255, 254, 253, 252, 31, 30, 29, 28])), 'HGFE-A987');
  const seen = new Set();
  for (let index = 0; index < 200; index += 1) {
    const id = createIncidentId();
    assert.match(id, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    seen.add(id);
  }
  assert.equal(seen.size, 200);
});

test('classifyLoadFailure separates timeouts, network failures and everything else', () => {
  assert.deepEqual(classifyLoadFailure('NET_TIMEOUT'), { outcome: 'timeout', network: true });
  assert.deepEqual(classifyLoadFailure('NET_ERR_INTERNET_DISCONNECTED'), {
    outcome: 'network_error',
    network: true,
  });
  assert.deepEqual(classifyLoadFailure('LOAD_FAILED'), { outcome: 'network_error', network: true });
  assert.deepEqual(classifyLoadFailure('RENDERER_CRASHED'), { outcome: 'error', network: false });
  assert.deepEqual(classifyLoadFailure(undefined), { outcome: 'error', network: false });
});

test('probeConnectivity tells an offline machine from an unreachable Studio', async () => {
  const calls = [];
  const reachable = await probeConnectivity('https://releases.example.com/stable.json', async (url, init) => {
    calls.push([url, init.method, init.cache]);
    return { status: 403 };
  });
  // Any HTTP answer, even a refusal, proves the network path works.
  assert.equal(reachable, 'studio_unreachable');
  assert.deepEqual(calls, [['https://releases.example.com/stable.json', 'HEAD', 'no-store']]);

  assert.equal(
    await probeConnectivity('https://releases.example.com/stable.json', async () => {
      throw new TypeError('net::ERR_INTERNET_DISCONNECTED');
    }),
    'offline',
  );

  const startedAt = Date.now();
  const hung = await probeConnectivity(
    'https://releases.example.com/stable.json',
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    30,
  );
  assert.equal(hung, 'offline');
  assert.ok(Date.now() - startedAt < 2_000);
});

test('the retry page shows the reference that the shell reported the failure under', () => {
  const retryHtml = readFileSync(path.join(desktopRoot, 'src', 'retry.html'), 'utf8');
  assert.match(retryHtml, /params\.get\('incident'\)/);
  assert.match(retryHtml, /'Ref: ' \+ info\.incident\.trim\(\)/);

  const main = readFileSync(path.join(desktopRoot, 'src', 'main.ts'), 'utf8');
  const showRetryPage = main.slice(main.indexOf('async function showRetryPage('), main.indexOf('async function loadStudioIntoMainWindow('));
  // Every caller goes through here, so a failure cannot reach the user unreported or unnumbered.
  assert.match(showRetryPage, /reportLoadFailure\(\{ code: info\.code, detail: info\.detail, incidentId, targetUrl: info\.targetUrl \}\)/);
  assert.match(showRetryPage, /query\.incident = incidentId/);
});

test('canceled platform navigation retains a trusted document without entering retry', () => {
  const studioOrigin = 'https://shell.example.test';
  const previousUrl = studioOrigin + '/motion/editor/project';
  const options = {
    error: "ERR_ABORTED (-3) loading 'https://shell.example.test/motion/explore'",
    previousUrl,
    currentUrl: previousUrl,
    studioOrigin,
  };
  assert.equal(isRetainedDocumentLoadAbort(options), true);
  assert.equal(isRetainedDocumentLoadAbort({ ...options, error: 'ERR_CONNECTION_RESET (-101)' }), false);
  assert.equal(isRetainedDocumentLoadAbort({ ...options, currentUrl: studioOrigin + '/motion/explore' }), false);
  assert.equal(isRetainedDocumentLoadAbort({ ...options, previousUrl: '', currentUrl: '' }), false);
  assert.equal(isRetainedDocumentLoadAbort({ ...options, studioOrigin: 'https://other.example.test' }), false);
  for (const url of ['file:///retry.html', 'about:blank', 'https://user@shell.example.test/motion']) {
    assert.equal(isRetainedDocumentLoadAbort({ ...options, previousUrl: url, currentUrl: url }), false);
  }
});

test('a superseded load cannot clear the active watchdog or restore the old readiness state', async () => {
  const { createStudioLoadGeneration } = await import('../src/startup-health.ts');
  const loads = createStudioLoadGeneration();
  let rendererReady = true;
  let authFallback = true;
  let watchdog = 'old';
  const previousReady = rendererReady;
  const previousAuthFallback = authFallback;
  const oldIsCurrent = loads.begin();
  rendererReady = false;
  authFallback = false;
  watchdog = 'new';
  const newIsCurrent = loads.begin();

  // Both loading attempts can still report the same previous URL, but only
  // the latest generation owns the shared readiness and watchdog state.
  if (oldIsCurrent()) {
    watchdog = null;
    rendererReady = previousReady;
    authFallback = previousAuthFallback;
  }
  assert.equal(watchdog, 'new');
  assert.equal(rendererReady, false);
  assert.equal(authFallback, false);
  assert.equal(newIsCurrent(), true);
});

test('recognizes Electron errno -3 even with the empty code used by overlapping loads', () => {
  const aborted = Object.assign(new Error(" (-3) loading 'file:///retry.html'"), { code: '', errno: -3 });
  assert.equal(isElectronNavigationAbort(aborted), true);
  assert.equal(isElectronNavigationAbort(Object.assign(new Error('refused'), { errno: -102 })), false);
  assert.equal(isElectronNavigationAbort(new Error('arbitrary (-3) string')), false);
  const previousUrl = 'https://shell.example.test/';
  assert.equal(isRetainedDocumentLoadAbort({
    error: aborted, previousUrl, currentUrl: previousUrl, studioOrigin: new URL(previousUrl).origin,
  }), true);
});

test('retry page and cloud navigation share a generation and a pending abort leaves the cloud watchdog armed', () => {
  const main = readFileSync(path.join(desktopRoot, 'src', 'main.ts'), 'utf8');
  const retry = main.slice(main.indexOf('async function showRetryPage('), main.indexOf('async function loadStudioIntoMainWindow('));
  const load = main.slice(main.indexOf('async function loadStudioIntoMainWindow('), main.indexOf('const sessionDownloads'));
  assert.match(retry, /studioLoadGeneration\.begin\(\)/);
  assert.match(retry, /if \(!isCurrentRetry\(\) \|\| shuttingDown\) return/);
  assert.match(retry, /if \(!isCurrentRetry\(\) \|\| !showingRetryPage \|\| shuttingDown\) return/);
  const caught = load.slice(load.indexOf('await win.loadURL(targetUrl)'));
  assert.ok(caught.indexOf('isElectronNavigationAbort(error) && win.webContents.isLoadingMainFrame()') >= 0);
  assert.ok(caught.indexOf('isElectronNavigationAbort(error) && win.webContents.isLoadingMainFrame()') < caught.indexOf('clearStartupLoadWatchdog()'));
  assert.match(caught, /isOdShellPrototypeActive\(\) \|\| previousRendererReady \|\| !previousWasLoading/);
});

test('only a refused connection to the currently selected local test/dev Studio is expected', () => {
  const local = { code: 'NET_-102', targetUrl: 'http://127.0.0.1:4173/editor', activeStudioUrl: 'http://127.0.0.1:4173/', channel: 'test' };
  assert.equal(isLocalStudioRefusal(local), true);
  assert.equal(isLocalStudioRefusal({ ...local, channel: 'dev' }), true);
  for (const change of [
    { channel: 'stable' }, { code: 'NET_-100' }, { code: 'LOAD_FAILED' },
    { targetUrl: undefined }, { targetUrl: 'https://studio.example.test/' },
    { targetUrl: 'http://127.0.0.1:4174/' }, { targetUrl: 'http://127.0.0.1.example.test:4173/' },
    { activeStudioUrl: 'https://studio.example.test/' }, { targetUrl: 'http://user@127.0.0.1:4173/' },
  ]) assert.equal(isLocalStudioRefusal({ ...local, ...change }), false);
  assert.equal(studioLoadReportLevel('local_unreachable'), 'warning');
  assert.equal(studioLoadReportLevel('offline'), 'warning');
  assert.equal(studioLoadReportLevel('studio_unreachable'), 'error');
  assert.equal(studioLoadReportLevel('not_checked'), 'error');
});

test('retry script renders the incident from navigation and clears stale details', () => {
  const html = readFileSync(path.join(desktopRoot, 'src', 'retry.html'), 'utf8');
  const detail = { hidden: true };
  const window = {
    location: { search: '?locale=en&code=NET_-102&incident=ABCD-EFGH&detail=Connection%20refused' },
    addEventListener() {},
  };
  const document = { getElementById: id => id === 'retry-detail' ? detail : null };
  const [, script] = html.match(/<script>([\s\S]*?)<\/script>/);
  runInNewContext(script, { window, document, URLSearchParams });
  assert.equal(detail.hidden, false);
  assert.equal(detail.textContent, 'Error: NET_-102 — Ref: ABCD-EFGH — Connection refused');
  window.__setDesktopRetryError({});
  assert.equal(detail.textContent, '');
  assert.equal(detail.hidden, true);
});
