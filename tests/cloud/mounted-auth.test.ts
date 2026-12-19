import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import {
  generatePkcePair,
  oidcEndSessionOnLogoutCacheKey,
  oidcIdTokenCacheKey,
  authCookies,
  assertSafeReturnTo,
  InMemoryAuthCache,
  InMemoryAuthStore,
  OidcService,
  createAuthRoutes,
  oidcConfigFromAppConfig,
} from '../../src/auth/index.ts';
import { makeConfig, makeVelaConfig, signHs256Jwt, VELA_ISSUER } from './oidc.fixture.ts';

it('preserves standalone cookie names and paths, explicit callbacks and default logout', () => {
  const config = makeConfig();
  const client = oidcConfigFromAppConfig(config);
  assert.equal(client.callbackUrl, config.APP_PUBLIC_ORIGIN + '/auth/callback');
  assert.equal(client.postLogoutRedirectUri, undefined);
  const custom = config.APP_PUBLIC_ORIGIN + '/custom/callback';
  assert.equal(oidcConfigFromAppConfig(makeConfig({ OIDC_CALLBACK_URL: custom })).callbackUrl, custom);
  const names = authCookies(config);
  assert.equal(names.SESSION_COOKIE_NAME, 'om_session');
  assert.equal(names.OIDC_TX_COOKIE_NAME, 'om_oidc_tx');
  assert.match(names.serializeCookie('om_session', 'test', { secure: true }), /; Path=\/;/);
  assert.match(names.clearCookie('om_oidc_tx', true, '/auth'), /; Path=\/auth;/);
  assert.match(names.clearCookie('om_desktop_oidc_ctx', true, '/auth/desktop'), /; Path=\/auth\/desktop;/);
});

function mountedAuth() {
  const base = '/motion/_svc';
  const config = makeVelaConfig({
    MOTION_PUBLIC_BASE_PATH: 'motion/_svc/',
    AUTH_COOKIE_PREFIX: 'omm_',
    OIDC_CALLBACK_URL: 'https://motion.example.test/auth/callback',
  });
  const origin = config.APP_PUBLIC_ORIGIN;
  const complete = base + '/auth/silent-complete';
  const client = oidcConfigFromAppConfig(config);
  assert.equal(client.callbackUrl, origin + base + '/auth/callback');
  assert.equal(client.postLogoutRedirectUri, origin + '/motion');
  const cache = new InMemoryAuthCache();
  const store = new InMemoryAuthStore();
  let nonce = '';
  const endSessionRequests: URL[] = [];
  const hooks: { onExchange?: () => Promise<void> } = {};
  const oidc = new OidcService(
    {
      ...client,
      discovery: {
        issuer: VELA_ISSUER,
        authorization_endpoint: VELA_ISSUER + '/authorize',
        token_endpoint: VELA_ISSUER + '/token',
        end_session_endpoint: VELA_ISSUER + '/logout',
        id_token_signing_alg_values_supported: ['HS256'],
      },
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/logout')) {
          endSessionRequests.push(url);
          return new Response(null, { status: 200 });
        }
        assert.equal(new URLSearchParams(String(init?.body)).get('redirect_uri'), client.callbackUrl);
        await hooks.onExchange?.();
        return Response.json({
          id_token: await signHs256Jwt({ sub: 'mounted', name: 'Test', nonce }),
          access_token: 'opaque',
          token_type: 'Bearer',
        });
      },
    },
    cache,
  );
  const app = createAuthRoutes({ config, cache, store, oidc });
  const cookiesOf = (res: Response) =>
    res.headers.getSetCookie().map((header) => {
      assert.match(header, /^omm_.*; Path=\/motion;.*HttpOnly.*SameSite=Lax.*Secure/);
      assert.doesNotMatch(header, /Domain=/i);
      return header.split(';')[0]!;
    });
  const start = async (query: string, cookie = '') => {
    const res = await app.request('/auth/login?' + query, { headers: { cookie } });
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get('location')!);
    assert.equal(url.searchParams.get('redirect_uri'), client.callbackUrl);
    nonce = url.searchParams.get('nonce')!;
    const state = url.searchParams.get('state');
    const sent = cookiesOf(res);
    return {
      sent,
      finish: (result = 'code=ok', cookie = sent.join('; ')) =>
        app.request(
          `/auth/callback?state=${state}&${result}&iss=${encodeURIComponent(VELA_ISSUER)}`,
          { headers: { cookie } },
        ),
    };
  };
  const silent = 'prompt=none&returnTo=/auth/silent-complete';
  const me = (cookie: string, headers = {}) =>
    app.request('/auth/me', { headers: { cookie, ...headers } });
  const logout = (cookie: string, headers = {}) =>
    app.request('/auth/logout', { method: 'POST', headers: { cookie, ...headers } });
  return { app, base, cache, complete, cookiesOf, endSessionRequests, hooks, logout, me, origin, silent, start };
}

it('isolates mounted silent sessions and cancels exchanges on logout', async () => {
  const { complete, cookiesOf, hooks, logout, me, origin, silent, start } = mountedAuth();
  const first = await start(silent);
  assert.match(first.sent[0]!, /^omm_oidc_silent_[a-f0-9]{16}=/);
  const success = await first.finish();
  assert.equal(success.headers.get('location'), complete);
  const issued = cookiesOf(success);
  assert.equal(issued.length, 2);
  const cookie = issued.find((pair) => /^omm_sso_session_[a-f0-9]{16}=./.test(pair))!;
  assert.ok(cookie);
  assert.equal((await me(cookie)).status, 200);
  assert.equal((await me('om_session=' + cookie.split('=')[1])).status, 401);
  assert.equal((await me(cookie, { 'X-OpenMotion-Workspace-Id': randomUUID() })).status, 403);
  assert.equal((await logout(cookie, { 'sec-fetch-site': 'same-origin' })).status, 403);
  assert.equal((await logout(cookie, { origin, 'sec-fetch-site': 'cross-site' })).status, 403);
  const out = await logout(cookie, { origin });
  assert.equal(out.status, 200);
  assert.ok(cookiesOf(out).includes(cookie.split('=')[0] + '='));
  assert.equal((await me(cookie)).status, 401);
  const miss = await start(silent);
  assert.equal(
    (await miss.finish('error=login_required')).headers.get('location'),
    complete + '?od_sso=login_required',
  );
  assert.equal(
    (await (await start(silent)).finish('error=consent_required')).headers.get('location'),
    complete + '?od_sso=miss',
  );
  assert.equal(
    (await (await start(silent)).finish('code=ok', '')).headers.get('location'),
    complete + '?od_sso=miss',
  );
  const late = await start(silent);
  hooks.onExchange = async () => {
    assert.equal((await logout(late.sent.join('; '), { origin })).status, 200);
  };
  const canceled = await late.finish();
  delete hooks.onExchange;
  assert.equal(canceled.headers.get('location'), complete + '?od_sso=miss');
  assert.ok(cookiesOf(canceled).every((pair) => pair.startsWith('omm_oidc_silent_')));
});

it('keeps interactive login independent of cancellation, late callbacks and account switches', async () => {
  const { complete, cookiesOf, me, silent, start } = mountedAuth();
  const aborted = await start('returnTo=/motion/editor');
  const cancel = await aborted.finish('error=access_denied');
  assert.equal(cancel.headers.get('location'), '/motion/editor?auth_cancelled=1');
  assert.ok(cookiesOf(cancel).includes('omm_oidc_tx='));
  const pending = await start(silent);
  const interactive = await start(
    'returnTo=/motion/editor?item=1&hook_id=header_signin',
    pending.sent.join('; '),
  );
  assert.ok(interactive.sent.some((pair) => pair.startsWith('omm_oidc_tx=')));
  assert.ok(interactive.sent.some((pair) => pair.startsWith('omm_auth_attr=')));
  const signedIn = await interactive.finish();
  assert.equal(signedIn.headers.get('location'), '/motion/editor?item=1');
  const explicit = cookiesOf(signedIn)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
  assert.match(explicit, /omm_session=./);
  assert.match(explicit, /omm_oidc_intent=./);
  assert.equal((await me(explicit)).status, 200);
  assert.equal((await me('omm_sso_session_0123456789abcdef=stale; ' + explicit)).status, 200);
  assert.equal((await pending.finish()).headers.get('location'), complete + '?od_sso=miss');
  const stale = await start(silent);
  assert.equal(
    (await stale.finish('code=ok', stale.sent.join('; ') + '; ' + explicit)).headers.get(
      'location',
    ),
    complete + '?od_sso=miss',
  );
  const old = await start('returnTo=/motion/editor');
  await start('switch=1', old.sent.join('; '));
  assert.equal((await old.finish()).headers.get('location'), '/motion');
});

it('discards expired transactions without clearing a newer login or leaving the mount', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { start } = mountedAuth();
  const expired = await start('returnTo=/motion/editor');
  t.mock.timers.tick(600_000);
  const newer = await start('returnTo=/motion/settings');
  for (const cookies of [expired.sent, newer.sent]) {
    const response = await expired.finish('code=old', cookies.join('; '));
    assert.equal(response.headers.get('location'), '/motion');
    assert.deepEqual(response.headers.getSetCookie(), []);
  }
  assert.equal((await newer.finish()).headers.get('location'), '/motion/settings');
});

it('keeps web logout local and ends the upstream session only after a marked desktop exchange with an ID token', async () => {
  const { app, base, cache, cookiesOf, endSessionRequests, logout, me, origin, start } = mountedAuth();
  const { codeChallenge, codeVerifier } = generatePkcePair();
  const desktop = new URLSearchParams({
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    redirect_uri: 'http://127.0.0.1:45123/callback',
    state: 'desktop-test',
  });
  const login = new URL(
    (await app.request('/auth/desktop/start?' + desktop)).headers.get('location')!,
    origin,
  );
  assert.equal(login.pathname, base + '/auth/login');
  assert.equal(login.searchParams.get('returnTo'), base + '/auth/desktop/start?' + desktop);
  const desktopResponse = await (await start(login.searchParams.toString())).finish();
  const browserCookies = cookiesOf(desktopResponse);
  assert.ok(browserCookies.some(pair => pair.startsWith('omm_desktop_oidc_ctx=')));
  const browserSession = browserCookies.find(pair => pair.startsWith('omm_session='))!;
  const browserToken = browserSession.split('=')[1]!;
  const idToken = await cache.get(oidcIdTokenCacheKey(browserToken));
  assert.ok(idToken);
  assert.equal(await cache.get(oidcEndSessionOnLogoutCacheKey(browserToken)), null);
  const handoff = await app.request('/auth/desktop/start?' + desktop, {
    headers: { cookie: browserCookies.join('; ') },
  });
  const code = new URL(handoff.headers.get('location')!).searchParams.get('code');
  const exchange = await app.request('/auth/desktop/exchange', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier, redirectUri: desktop.get('redirect_uri') }),
  });
  assert.equal(exchange.status, 200);
  const desktopCookie = cookiesOf(exchange).find(pair => pair.startsWith('omm_session='))!;
  const desktopToken = desktopCookie.split('=')[1]!;
  assert.equal(await cache.get(oidcEndSessionOnLogoutCacheKey(desktopToken)), '1');
  assert.equal(await cache.get(oidcIdTokenCacheKey(desktopToken)), idToken);

  assert.equal((await logout(browserSession, { origin })).status, 200);
  assert.equal((await me(browserSession)).status, 401);
  assert.equal(await cache.get(oidcIdTokenCacheKey(browserToken)), null);
  assert.equal(endSessionRequests.length, 0);
  // Even a marked session cannot end the upstream session without an ID token.
  const another = await (await start('')).finish();
  const explicit = cookiesOf(another).find(pair => pair.startsWith('omm_session='))!;
  const missing = explicit.split('=')[1]!;
  await cache.set(oidcEndSessionOnLogoutCacheKey(missing), '1', 600);
  await cache.del(oidcIdTokenCacheKey(missing));
  assert.equal((await logout(explicit, { origin })).status, 200);
  assert.equal(endSessionRequests.length, 0);

  const ended = await logout(desktopCookie, { origin });
  assert.deepEqual(await ended.json(), { ok: true });
  assert.equal(endSessionRequests.length, 1);
  assert.equal(endSessionRequests[0]!.searchParams.get('id_token_hint'), idToken);
  assert.equal(endSessionRequests[0]!.searchParams.get('post_logout_redirect_uri'), origin + '/motion');
  assert.equal(await cache.get(oidcEndSessionOnLogoutCacheKey(desktopToken)), null);
  assert.equal((await me(desktopCookie)).status, 401);
});

it('limits mounted login returns to Motion navigation and exact continuations', async () => {
  const config = makeConfig({ AUTH_MODE: 'dev', MOTION_PUBLIC_BASE_PATH: '/motion/_svc' });
  const app = createAuthRoutes({ config, store: new InMemoryAuthStore() });
  for (const value of [
    '/',
    '/motion-api/projects',
    '/settings',
    '//example.test',
    'https://example.test',
    '/motion/../outside',
    '/motion/%2e%2e/outside',
    '/motion/%252e%252e/',
    '/motion/%5Fsvc/auth/login',
    '/motion/_sh%65ll/session',
    '/motion//_svc/auth/login',
    '/motion/%zz',
    '/motion/\\outside',
    '/motion/_shell/session',
    '/motion/_svc/auth/login',
    '/motion/_svc/oauth/authorize/extra',
    '/motion/_svc/oauth/authorize?state=a&state=b',
  ]) {
    const response = await app.request('/auth/login?returnTo=' + encodeURIComponent(value));
    assert.equal(response.headers.get('location'), '/motion', value);
  }
  const duplicate = await app.request('/auth/login?returnTo=/motion/a&returnTo=/motion/b');
  assert.equal(duplicate.headers.get('location'), '/motion');
  for (const value of [
    '/motion/editor?tab=1#clip',
    '/motion/_svc/oauth/authorize?client_id=test&state=s',
  ]) {
    assert.equal(
      (await app.request('/auth/login?returnTo=' + encodeURIComponent(value))).headers.get(
        'location',
      ),
      value,
    );
  }
});

it('requires the mounted callback for each additional host and keeps its own logout URI', () => {
  const origin = 'https://secondary.example.test';
  const host = {
    origin, clientId: 'other-client', cookieDomain: null,
    callbackUrl: origin + '/motion/_svc/auth/callback',
    postLogoutRedirectUri: origin + '/motion',
  };
  const mounted = { AUTH_COOKIE_PREFIX: 'omm_', MOTION_PUBLIC_BASE_PATH: '/motion/_svc' };
  const config = makeConfig({ ...mounted, OIDC_TRUSTED_HOSTS: JSON.stringify([host]) });
  const client = oidcConfigFromAppConfig(config, config.OIDC_TRUSTED_HOSTS![0]);
  assert.equal(client.callbackUrl, host.callbackUrl);
  assert.equal(client.postLogoutRedirectUri, host.postLogoutRedirectUri);
  assert.throws(() => makeConfig({
    ...mounted, OIDC_TRUSTED_HOSTS: JSON.stringify([{ ...host, callbackUrl: origin + '/auth/callback' }]),
  }), /OIDC_TRUSTED_HOSTS/);
});

it('normalizes configured service paths and rejects malformed settings', () => {
  assert.equal(makeConfig({ MOTION_PUBLIC_BASE_PATH: 'motion/_svc/' }).MOTION_PUBLIC_BASE_PATH, '/motion/_svc');
  for (const invalid of [
    '//outside.test/a',
    '/motion/../settings',
    '/motion?query',
    '/motion#hash',
  ]) {
    assert.throws(() => makeConfig({ MOTION_PUBLIC_BASE_PATH: invalid }), /INVALID_CONFIG/);
  }
  assert.throws(() => makeConfig({ AUTH_COOKIE_PREFIX: 'bad;name' }), /INVALID_CONFIG/);
  assert.throws(
    () => makeConfig({ AUTH_COOKIE_PATH: '/motion; Domain=outside.test' }),
    /INVALID_CONFIG/,
  );
});

it('uses the navigation mount for transaction cookies when only a base is configured', () => {
  for (const base of ['/motion/_svc', '/motion']) {
    const config = makeConfig({ MOTION_PUBLIC_BASE_PATH: base });
    const { serializeCookie, clearCookie, OIDC_TX_COOKIE_NAME, silentSignInCookieName } =
      authCookies(config);
    for (const name of [OIDC_TX_COOKIE_NAME, silentSignInCookieName('example')]) {
      assert.match(
        serializeCookie(name, 'test', { secure: true, path: '/auth' }),
        /; Path=\/motion;/,
      );
      assert.match(clearCookie(name, true, '/auth'), /; Path=\/motion;/);
    }
    for (const path of ['/motion/editor?tab=1', '/motion/studios/game', '/motion#clip']) {
      assert.equal(assertSafeReturnTo(path, base), path);
    }
    assert.equal(assertSafeReturnTo(base + '/auth/login', base), '/motion');
    assert.equal(assertSafeReturnTo(base + '/oauth/authorize?state=a&state=b', base), '/motion');
  }
});

it('requires Origin for mounted desktop exchanges and preserves standalone native requests', async () => {
  for (const base of ['', '/motion/_svc']) {
    const config = makeConfig({ MOTION_PUBLIC_BASE_PATH: base });
    const app = createAuthRoutes({ config, store: new InMemoryAuthStore() });
    const exchange = (headers: Record<string, string>) =>
      app.request('/auth/desktop/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      });
    // A 400 means the request reached payload validation without consuming a handoff code.
    assert.equal((await exchange({})).status, base ? 403 : 400);
    assert.equal((await exchange({ origin: config.APP_PUBLIC_ORIGIN })).status, 400);
    assert.equal((await exchange({ origin: 'https://other.example.test' })).status, 403);
  }
});
