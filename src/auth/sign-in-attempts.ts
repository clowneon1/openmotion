import { OD_SILENT_SIGNIN_COOKIE_MAX_AGE_SEC } from '../../shared/od-silent-signin.ts';
import { OIDC_TX_TTL_SEC } from './oidc.ts';
import type { AppConfig } from '../infra/config.ts';
import { authCookies, DEFAULT_SESSION_TTL_SEC, signInBinding } from './session.ts';
import { randomBase64Url, sha256Hex, type AuthKeyValueCache } from './store.ts';

type Cookies = Record<string, string>;
const attemptKey = (tx: string) => 'om:auth:attempt:' + sha256Hex(tx);

// Mounted login spans several requests and possibly several API replicas. Keep the
// cancellation marker independent of the single-use OIDC state consumed at exchange.
export function signInAttempts(config: AppConfig, cache: AuthKeyValueCache) {
  const {
    OIDC_INTENT_COOKIE_NAME,
    OIDC_TX_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    serializeCookie,
    clearCookie,
  } = authCookies(config);
  const prefix = config.AUTH_COOKIE_PREFIX;
  const silentSession = prefix + 'sso_session_';
  const silentAttempt = prefix + 'oidc_silent_';

  function rotate(headers: Headers, cookies: Cookies, secure: boolean) {
    const intent = randomBase64Url(24);
    headers.append(
      'Set-Cookie',
      serializeCookie(OIDC_INTENT_COOKIE_NAME, intent, {
        secure,
        maxAgeSec: DEFAULT_SESSION_TTL_SEC + OIDC_TX_TTL_SEC,
      }),
    );
    for (const name of Object.keys(cookies)) {
      if (
        name.startsWith(silentSession) &&
        /^[a-f0-9]{16}$/.test(name.slice(silentSession.length))
      ) {
        headers.append('Set-Cookie', clearCookie(name, secure, '/'));
      }
    }
    return intent;
  }

  async function cancel(cookies: Cookies, headers: Headers, secure: boolean) {
    const tx = cookies[OIDC_TX_COOKIE_NAME];
    if (tx) await cache.del(attemptKey(tx));
    for (const [name, value] of Object.entries(cookies)) {
      if (
        !name.startsWith(silentAttempt) ||
        !/^[a-f0-9]{16}$/.test(name.slice(silentAttempt.length))
      )
        continue;
      headers.append('Set-Cookie', clearCookie(name, secure, '/auth'));
      let attempt;
      try {
        attempt = JSON.parse(decodeURIComponent(value));
      } catch {
        continue;
      }
      if (typeof attempt?.tx === 'string') await cache.del(attemptKey(attempt.tx));
    }
  }

  return {
    rotate,
    cancel,
    async start(
      cookies: Cookies,
      headers: Headers,
      secure: boolean,
      tx: string,
      state: string,
      silent: boolean,
      switching: boolean,
    ) {
      if (!silent) await cancel(cookies, headers, secure);
      if (switching) {
        cookies[OIDC_INTENT_COOKIE_NAME] = rotate(headers, cookies, secure);
        delete cookies[SESSION_COOKIE_NAME];
      }
      await cache.set(
        attemptKey(tx),
        state + ':' + signInBinding(config, cookies),
        silent ? OD_SILENT_SIGNIN_COOKIE_MAX_AGE_SEC : OIDC_TX_TTL_SEC,
      );
    },
    async current(cookies: Cookies, tx: string | null, state: string, consume = false) {
      if (!tx) return false;
      const key = attemptKey(tx);
      const binding = consume && cache.getdel ? await cache.getdel(key) : await cache.get(key);
      if (consume && !cache.getdel) await cache.del(key);
      return binding === state + ':' + signInBinding(config, cookies);
    },
  };
}
