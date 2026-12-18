import type { Hono, MiddlewareHandler } from "hono";
import { assertSafeReturnTo } from "./return-to.ts";
import type { AuthEnv, AuthMiddlewareDeps } from "./middleware.ts";
import {
  oneTapSessionBindingCacheKey,
  oneTapSessionProofCacheKey,
  parseCookies,
  readBrowserSession,
  resolveBrowserSession,
  resolveBrowserSessionByHash,
  revokeBrowserSession,
  serializeCookie,
  sessionCookieName,
  signInBinding,
  silentSessionName,
} from "./session.ts";
import { randomBase64Url, sha256Hex, timingSafeStringEqual } from "./store.ts";

const path = "/auth/legacy-handoff";
const stateKey = (hash: string) => "om:legacy:state:" + hash;
const codeKey = (code: string) => "om:legacy:code:" + sha256Hex(code);
const opaque = /^[A-Za-z0-9_-]{43}$/;

function studioTarget(raw?: string) {
  const safe = assertSafeReturnTo(raw, "/studio");
  if (
    !safe.startsWith("/studio/") ||
    /^\/studio\/(?:_api|_shell|auth|oauth|mcp|\.well-known)(?:\/|$)/i.test(
      decodeURIComponent(safe.split(/[?#]/, 1)[0]!),
    )
  )
    return "/studio/";
  return safe;
}

interface Attempt {
  returnTo: string;
  binding: string;
}
interface Ticket extends Attempt {
  stateHash: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  tokenHash: string;
}

export function mountLegacyHandoff(
  app: Hono<AuthEnv>,
  { config, store, cache }: AuthMiddlewareDeps,
) {
  const merged = config.MOTION_MERGED_SITE_ORIGIN;
  const prefix = config.MOTION_MERGED_SITE_AUTH_PREFIX ?? "/studio/_api/motion";
  const base = config.MOTION_PUBLIC_BASE_PATH;
  if (!merged || !base || config.AUTH_MODE !== "oidc" || config.TRUST_PROXY_HOPS <= 0) return;
  if (!/^([/][A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/.test(prefix)) return;
  const legacy = new URL(config.APP_PUBLIC_ORIGIN);
  const destination = new URL(merged);
  if (
    legacy.protocol !== "https:" ||
    destination.protocol !== "https:" ||
    destination.origin !== merged ||
    legacy.origin === merged
  )
    return;

  store.sessionLineageEnabled = true;
  const stateName = config.AUTH_COOKIE_PREFIX + "legacy_state";
  const transactionName = config.AUTH_COOKIE_PREFIX + "oidc_tx";
  const cookieOptions = { secure: true, path: prefix };
  const current = async (cookies: Record<string, string>) => {
    const raw = readBrowserSession(config, cookies);
    return raw ? resolveBrowserSession(store, raw, { authMode: config.AUTH_MODE, cache }) : null;
  };

  // Only a successful explicit browser replacement retires its predecessor. Failed
  // callbacks, clearing cookies and late silent responses must not sign anybody out.
  const retirePrevious: MiddlewareHandler<AuthEnv> = async (c, next) => {
    await next();
    const previous = readBrowserSession(config, parseCookies(c.req.header("cookie")));
    if (!previous || c.res.status >= 400) return;
    const name = sessionCookieName(config);
    if (
      c.res.headers.getSetCookie().some((h) => h.startsWith(name + "=") && parseCookies(h)[name])
    ) {
      await revokeBrowserSession(store, { rawToken: previous }, cache);
    }
  };
  app.use("/auth/callback", retirePrevious);
  app.use("/auth/one-tap", retirePrevious);

  app.use(path + "/*", async (c, next) => {
    c.header("Referrer-Policy", "no-referrer");
    const marker = c.req.header("x-od-public-origin");
    // The gateway strips client-supplied markers and replaces Host for mounted services.
    const host =
      c.req.header("x-forwarded-host") ?? c.req.header("host") ?? new URL(c.req.url).host;
    const trusted =
      c.req.path === path
        ? marker === undefined && !c.get("browserAuthHost").additional && host === legacy.host
        : marker === merged;
    if (
      !trusted ||
      c.req.method !== "GET" ||
      c.req.header("sec-fetch-mode") !== "navigate" ||
      c.req.header("sec-fetch-dest") !== "document"
    )
      return c.body(null, 403);
    await next();
  });

  app.get(path + "/start", async (c) => {
    const cookies = parseCookies(c.req.header("cookie"));
    const returnTo = studioTarget(
      c.req.queries("returnTo")?.length === 1 ? c.req.query("returnTo") : undefined,
    );
    if (!cache?.getdel || cookies[transactionName] || (await current(cookies)))
      return c.redirect(returnTo, 302);
    // Keep the cookie secret out of both redirect URLs, even on the old host.
    const secret = randomBase64Url(32);
    const state = sha256Hex(secret);
    const attempt: Attempt = { returnTo, binding: signInBinding(config, cookies) };
    await cache.set(stateKey(sha256Hex(state)), JSON.stringify(attempt), 120);
    c.header(
      "Set-Cookie",
      serializeCookie(stateName, secret, { ...cookieOptions, maxAgeSec: 120 }),
    );
    return c.redirect(legacy.origin + base + path + "?state=" + state, 302);
  });

  app.get(path, async (c) => {
    const state = c.req.query("state") ?? "";
    if (!/^[a-f0-9]{64}$/.test(state) || c.req.queries("state")?.length !== 1)
      return c.redirect(merged + "/studio/", 302);
    const stateHash = sha256Hex(state);
    const raw = await cache?.getdel?.(stateKey(stateHash), true);
    if (!raw || !cache) return c.redirect(merged + "/studio/", 302);
    const attempt = JSON.parse(raw) as Attempt;
    const target = studioTarget(attempt.returnTo);
    const session = await current(parseCookies(c.req.header("cookie")));
    if (!session?.auth.sessionId) return c.redirect(merged + target, 302);
    const code = randomBase64Url(32);
    const ticket: Ticket = {
      ...attempt,
      returnTo: target,
      stateHash,
      userId: session.auth.userId,
      workspaceId: session.auth.workspaceId,
      sessionId: session.auth.sessionId,
      tokenHash: session.tokenHash,
    };
    await cache.set(codeKey(code), JSON.stringify(ticket), 60);
    return c.redirect(merged + prefix + path + "/complete?state=" + state + "&code=" + code, 302);
  });

  app.get(path + "/complete", async (c) => {
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const cookies = parseCookies(c.req.header("cookie"));
    const secret = cookies[stateName] ?? "";
    if (
      !opaque.test(secret) ||
      !timingSafeStringEqual(sha256Hex(secret), state) ||
      c.req.queries("state")?.length !== 1 ||
      c.req.queries("code")?.length !== 1 ||
      !opaque.test(code)
    )
      return c.redirect("/studio/", 302);
    c.header("Set-Cookie", serializeCookie(stateName, "", { ...cookieOptions, maxAgeSec: 0 }));
    const raw = await cache?.getdel?.(codeKey(code), true);
    if (!raw || !cache) return c.redirect("/studio/", 302);
    const ticket = JSON.parse(raw) as Ticket;
    if (ticket.stateHash !== sha256Hex(state)) return c.redirect("/studio/", 302);
    const target = studioTarget(ticket.returnTo);
    if (
      ticket.binding !== signInBinding(config, cookies) ||
      cookies[transactionName] ||
      (await current(cookies))
    )
      return c.redirect(target, 302);
    // Recheck membership and One Tap logout barriers as well as the locked PG row.
    const source = await resolveBrowserSessionByHash(store, ticket.tokenHash, {
      authMode: config.AUTH_MODE,
      cache,
    });
    if (
      !source ||
      source.auth.sessionId !== ticket.sessionId ||
      source.auth.userId !== ticket.userId ||
      source.auth.workspaceId !== ticket.workspaceId
    )
      return c.redirect(target, 302);
    const token = randomBase64Url(32);
    const tokenHash = sha256Hex(token);
    const child = await store.copySession({
      sourceId: ticket.sessionId,
      userId: ticket.userId,
      workspaceId: ticket.workspaceId,
      tokenHash,
      csrfTokenHash: sha256Hex(randomBase64Url(32)),
    });
    if (!child) return c.redirect(target, 302);
    for (const key of [oneTapSessionBindingCacheKey, oneTapSessionProofCacheKey]) {
      await cache.copyExpiring?.(key(ticket.tokenHash), key(tokenHash));
    }
    const remaining = Math.floor((child.expiresAt.getTime() - Date.now()) / 1000);
    if (remaining > 0) {
      // Existing mounted silent cookie lookup also isolates late responses after a switch.
      c.header(
        "Set-Cookie",
        serializeCookie(silentSessionName(config, cookies), token, {
          ...cookieOptions,
          maxAgeSec: remaining,
        }),
        { append: true },
      );
    }
    return c.redirect(target, 302);
  });
}
