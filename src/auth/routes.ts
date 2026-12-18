import { mountOAuthDiscovery } from "./oauth-discovery.ts";
import {
  extractLoginAttributionForOidc,
  SILENT_SIGNIN_STATE_PREFIX,
  isSilentSignInState,
  readSilentSignInAttempt,
  silentSignInErrorLocation,
  parseAuthAttributionCookie,
} from "./login-context.ts";
import {
  sanitizeOneTapAttribution,
  resolveGuestPricingRedirectUrl,
  extractUpgradeAttributionParams,
  resolveSafeUpgradeTargetPath,
  resolveFallbackUpgradeRedirectUrl,
  renderUpgradeHandoffNoticeHtml,
  renderUpgradeHandoffUnavailableHtml,
  sanitizeOptionalShortString,
} from "./upgrade-handoff.ts";
import type { WebLoginStage } from "../../tracking/tool-fields.ts";
import { createHmac, randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { isCloudError } from "../contracts/errors.ts";
import {
  sanitizeBrowserDeviceId,
  sanitizeEntryId,
  sanitizeHookId,
  type CloudTrackingHandle,
} from "../cloud-tracking.ts";
import { createLogger } from "../infra/logger.ts";
import {
  OD_SILENT_SIGNIN_COMPLETE_PATH,
  OD_SILENT_SIGNIN_COOKIE_MAX_AGE_SEC,
} from "../../shared/od-silent-signin.ts";
import { isUuid } from "../../shared/project-validation.ts";
import { isAmrOneTapError, type AmrOneTapError } from "./amr-identity.ts";
import {
  DESKTOP_OIDC_CTX_TTL_SEC,
  DesktopOidcProvenanceStore,
  desktopHostTokenHash,
  isSafeOpenDesignHandoffUrl,
  mountDesktopHandoffRoutes,
  parseDesktopStartReturnTo,
} from "./desktop-handoff.ts";
import {
  authNoStore,
  createAuthMiddleware,
  getAuthContext,
  type AuthEnv,
  type AuthMiddlewareDeps,
} from "./middleware.ts";
import {
  buildOAuth21Config,
  exchangeOAuthToken,
  formatRedirectHostLabel,
  httpsRedirectHostname,
  isAllowedHttpsHost,
  isVerifiedOAuthRedirectUri,
  issueAuthorizationCode,
  registerOAuthClient,
  renderOAuthConsentHtml,
  revokeOAuthToken,
  validateAuthorizeRequest,
  type OAuth21Config,
} from "./oauth21.ts";
import { signInAttempts } from "./sign-in-attempts.ts";
import { resolveBrowserAuthHost, type BrowserAuthHost } from "./hosts.ts";
import { OidcService, oidcConfigFromAppConfig } from "./oidc.ts";
import { createPat, listPats, revokePat } from "./pat.ts";
import {
  authCookies,
  readBrowserSession,
  silentSessionName,
  DEFAULT_SESSION_TTL_SEC,
  ONETAP_CTX_TTL_SEC,
  createBrowserSession,
  isHttpsOrigin,
  oidcEndSessionOnLogoutCacheKey,
  oidcIdTokenCacheKey,
  oneTapRevokedBindingCacheKey,
  oneTapSessionBindingCacheKey,
  oneTapSessionProofCacheKey,
  oneTapUserLogoutEpochCacheKey,
  parseCookies,
  resolveBrowserSession,
  resolveTrackingAttestationSecret,
  revokeBrowserSession,
  verifyCsrfOrigin,
} from "./session.ts";
import {
  InMemoryAuthCache,
  assertSafeReturnTo,
  randomBase64Url,
  sha256Hex,
  timingSafeStringEqual,
} from "./store.ts";
const OAUTH_CONSENT_TTL_SEC = 600;

/**
 * Notice pages render no script, image or frame; they may only load the design-system stylesheet and
 * its fonts from this origin, plus the page-local layout `<style>`.
 */
const UPGRADE_NOTICE_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'";

/**
 * AMR handoff-ticket rejections that retrying with the same Motion session cannot fix: the stored
 * session proof is invalid, expired or no longer matches the account (401 SESSION_PROOF_INVALID), or
 * the proof's account no longer exists (404 USER_NOT_FOUND).
 */
function oneTapErrorResponse(c: Context, error: unknown): Response {
  if (isAmrOneTapError(error)) {
    return c.json(
      {
        ...error.toJSON(),
        ...(error.reason ? { reason: error.reason } : {}),
        ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
      },
      error.status,
    );
  }
  if (isCloudError(error)) {
    return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 409 | 500 | 503);
  }
  throw error;
}

function isTerminalSessionProofRejection(error: AmrOneTapError): boolean {
  return (
    (error.status === 401 && error.code === "SESSION_PROOF_INVALID") ||
    (error.status === 404 && error.code === "USER_NOT_FOUND")
  );
}

function parseBasicClientAuth(
  header: string | undefined,
): { clientId: string; clientSecret: string } | null {
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    return null;
  }
}

export interface AuthRoutesDeps extends AuthMiddlewareDeps {
  oauth21?: OAuth21Config;
  cloudTracking?: CloudTrackingHandle;
}

/** Redirect hosts (never full URIs) for DCR audit logs; input may be unvalidated request JSON. */
function describeRedirectHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 10)
    .map((uri) =>
      typeof uri === "string" ? formatRedirectHostLabel(uri).slice(0, 200) : typeof uri,
    );
}

/**
 * Mounts:
 * - `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/me`
 * - `/auth/desktop/start`, `/auth/desktop/exchange`
 * - `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`
 * - `/.well-known/oauth-authorization-server`
 * - `/oauth/register`, `/oauth/authorize` (GET/POST), `/oauth/token`, `/oauth/revoke`
 * - `/motion-api/tokens` (GET/POST), `/motion-api/tokens/:id` (DELETE)
 */
export function createAuthRoutes(deps: AuthRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const base = deps.config.MOTION_PUBLIC_BASE_PATH;
  const {
    DESKTOP_OIDC_CTX_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    ONETAP_CTX_COOKIE_NAME,
    ONETAP_CTX_COOKIE_PREFIX,
    OIDC_TX_COOKIE_NAME,
    oneTapChallengeCookieName,
    AUTH_ATTR_COOKIE_NAME,
    silentSignInCookieName,
  } = authCookies(deps.config);
  const oauthCfg = deps.oauth21 ?? buildOAuth21Config(deps.config);
  const oauthLog = createLogger({ bindings: { component: "oauth" } });
  const oidcCache = deps.cache ?? new InMemoryAuthCache();
  const { MOTION_MERGED_SITE_ORIGIN: origin, MOTION_MERGED_SITE_AUTH_PREFIX: prefix } = deps.config;
  function browserFlow(config: AuthRoutesDeps["config"], merged: boolean) {
    const base = config.MOTION_PUBLIC_BASE_PATH;
    return {
      ...authCookies(config),
      config,
      base,
      home: assertSafeReturnTo(null, base, merged),
      silentComplete: base + OD_SILENT_SIGNIN_COMPLETE_PATH,
      attempts: base ? signInAttempts(config, oidcCache, merged ? "studio:" : "") : null,
    };
  }
  const primary = browserFlow(deps.config, false);
  const studio =
    origin && prefix
      ? {
          ...browserFlow(
            { ...deps.config, MOTION_PUBLIC_BASE_PATH: prefix, AUTH_COOKIE_PATH: prefix },
            true,
          ),
          oidc: deps.oidc?.forMergedSite(origin, prefix),
        }
      : null;
  const additionalOidc = new Map(
    (deps.config.OIDC_TRUSTED_HOSTS ?? []).map((host) => [
      host.origin,
      new OidcService(oidcConfigFromAppConfig(deps.config, host), oidcCache),
    ]),
  );
  function flow(host: BrowserAuthHost) {
    if (studio && host.merged) return studio;
    return { ...primary, oidc: host.additional ? additionalOidc.get(host.origin) : deps.oidc };
  }

  app.use("/auth/*", authNoStore);
  if (studio) {
    app.use("*", async (c, next) => {
      const host = resolveBrowserAuthHost(deps.config, c.req.raw);
      if (!host?.merged && !c.req.raw.headers.has("x-od-public-origin")) return next();
      if (
        !host?.merged ||
        /^\/(?:mcp|mcp-ui|oauth|\.well-known|auth\/desktop)(?:\/|$)/.test(c.req.path)
      )
        return c.json({ code: "FORBIDDEN", error: "Invalid Studio gateway request" }, 403);
      c.set("mergedSite", { origin: host.origin, serviceBase: studio.base });
      return next();
    });
  }
  app.use("/auth/*", async (c, next) => {
    const host = resolveBrowserAuthHost(deps.config, c.req.raw);
    if (!host) return c.json({ code: "FORBIDDEN", error: "Untrusted browser host" }, 403);
    c.set("browserAuthHost", host);
    await next();
  });
  // OAuth resource and issuer metadata remain canonical; alternate hosts are for browser sign-in.
  app.use("/oauth/authorize", async (c, next) => {
    const host = resolveBrowserAuthHost(deps.config, c.req.raw);
    if (!host || host.additional)
      return c.json(
        { error: "access_denied", error_description: "Use the canonical OAuth origin" },
        403,
      );
    await next();
  });
  const authMiddleware = createAuthMiddleware({ ...deps, oauth21: oauthCfg });
  const desktopOidcProvenanceStore = new DesktopOidcProvenanceStore(deps.cache);
  const trackingAttestationSecret = resolveTrackingAttestationSecret(deps.config);

  // Server-side AMR Motion sessionProof store (keyed by session tokenHash) required by
  // AMR /api/internal/auth/one-tap/handoff-ticket so Motion proves AMR actually authenticated
  // this user (via One Tap exchange or OIDC id_token claim) before minting a billing handoff ticket.
  const SESSION_PROOF_TTL_SEC = DEFAULT_SESSION_TTL_SEC;
  // AMR advertises when a proof stops verifying; never keep it past that or past the Motion session.
  // An unparseable expiry falls back to the session lifetime (AMR still rejects an expired proof,
  // which the upgrade handoff turns into a fresh sign-in); a past expiry yields 0 so nothing is stored.
  const resolveSessionProofTtlSec = (expiresAt: string | undefined): number => {
    const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresAtMs)) return SESSION_PROOF_TTL_SEC;
    return Math.max(
      0,
      Math.min(SESSION_PROOF_TTL_SEC, Math.floor((expiresAtMs - Date.now()) / 1000)),
    );
  };
  const localSessionProofs = new Map<string, { proof: string; expiresAt: number }>();
  const saveSessionProof = async (
    tokenHash: string,
    proof: string,
    ttlSec = SESSION_PROOF_TTL_SEC,
  ): Promise<void> => {
    const trimmed = proof.trim();
    if (!trimmed) return;
    if (deps.cache) {
      await deps.cache.set(oneTapSessionProofCacheKey(tokenHash), trimmed, ttlSec);
      return;
    }
    localSessionProofs.set(tokenHash, { proof: trimmed, expiresAt: Date.now() + ttlSec * 1000 });
  };
  const readSessionProof = async (tokenHash: string): Promise<string | null> => {
    if (deps.cache) {
      return (await deps.cache.get(oneTapSessionProofCacheKey(tokenHash))) ?? null;
    }
    const entry = localSessionProofs.get(tokenHash);
    if (!entry || entry.expiresAt <= Date.now()) {
      localSessionProofs.delete(tokenHash);
      return null;
    }
    return entry.proof;
  };
  const deleteSessionProof = async (tokenHash: string): Promise<void> => {
    localSessionProofs.delete(tokenHash);
    if (deps.cache) {
      await deps.cache.del(oneTapSessionProofCacheKey(tokenHash));
    }
  };

  // Server-side logout revocation barrier: prevents in-flight One Tap exchanges from issuing
  // an om_session after a concurrent /auth/logout completes in another tab.
  let barrierSeq = 0;
  const nextBarrierEpoch = (): number => {
    barrierSeq += 1;
    return Date.now() * 1000 + (barrierSeq % 1000);
  };
  const localRevokedBindings = new Map<string, number>();
  const localUserLogoutEpochs = new Map<string, number>();
  const revokedBindingCacheKey = oneTapRevokedBindingCacheKey;
  const userLogoutEpochCacheKey = oneTapUserLogoutEpochCacheKey;

  const revokeOneTapBinding = async (bindingHash: string): Promise<void> => {
    const expiresAt = Date.now() + DEFAULT_SESSION_TTL_SEC * 1000;
    if (deps.cache) {
      await deps.cache.set(
        revokedBindingCacheKey(bindingHash),
        String(expiresAt),
        DEFAULT_SESSION_TTL_SEC,
      );
    } else {
      localRevokedBindings.set(bindingHash, expiresAt);
    }
  };
  const isOneTapBindingRevoked = async (bindingHash: string): Promise<boolean> => {
    if (deps.cache) {
      const val = await deps.cache.get(revokedBindingCacheKey(bindingHash));
      return Boolean(val);
    }
    const expiresAt = localRevokedBindings.get(bindingHash);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      localRevokedBindings.delete(bindingHash);
      return false;
    }
    return true;
  };
  const recordUserLogoutBarrier = async (userId: string): Promise<void> => {
    const epoch = nextBarrierEpoch();
    if (deps.cache) {
      await deps.cache.set(userLogoutEpochCacheKey(userId), String(epoch), ONETAP_CTX_TTL_SEC);
      return;
    }
    const cutoffEpoch = (Date.now() - ONETAP_CTX_TTL_SEC * 1000) * 1000;
    for (const [key, recordedEpoch] of localUserLogoutEpochs.entries()) {
      if (recordedEpoch < cutoffEpoch) {
        localUserLogoutEpochs.delete(key);
      }
    }
    localUserLogoutEpochs.set(userId, epoch);
  };
  const hasUserLoggedOutSince = async (userId: string, startedEpoch: number): Promise<boolean> => {
    if (deps.cache) {
      const raw = await deps.cache.get(userLogoutEpochCacheKey(userId));
      const parsed = raw ? Number(raw) : NaN;
      return Number.isFinite(parsed) && parsed > startedEpoch;
    }
    const localEpoch = localUserLogoutEpochs.get(userId);
    if (localEpoch === undefined) return false;
    const cutoffEpoch = (Date.now() - ONETAP_CTX_TTL_SEC * 1000) * 1000;
    if (localEpoch < cutoffEpoch) {
      localUserLogoutEpochs.delete(userId);
      return false;
    }
    return localEpoch > startedEpoch;
  };

  mountOAuthDiscovery(app, oauthCfg);

  // -------------------------------------------------------------------------
  // Browser OIDC Login / Callback / Logout / Me
  // -------------------------------------------------------------------------

  app.get("/auth/login", async (c) => {
    const host = c.get("browserAuthHost");
    const secureCookie = isHttpsOrigin(host.origin);
    const { base, home, silentComplete, attempts, oidc, serializeCookie, clearCookie, config } =
      flow(host);
    const entryId = sanitizeEntryId(c.req.query("entry_id"));
    const deviceId = sanitizeBrowserDeviceId(c.req.query("device_id"));
    const switchAccount = c.req.query("switch") === "1";
    const prompt = c.req.query("prompt") ?? (switchAccount ? "login" : null);
    const silent = prompt === "none" && !switchAccount;
    const returnTo =
      silent && base
        ? silentComplete
        : base && (c.req.queries("returnTo")?.length ?? 0) > 1
          ? home
          : assertSafeReturnTo(c.req.query("returnTo"), base, host.merged);
    const requestedHookId = sanitizeHookId(c.req.query("hook_id"));
    const hookId = silent
      ? "silent_sync"
      : requestedHookId === "silent_sync"
        ? undefined
        : requestedHookId;

    const cookies = parseCookies(c.req.header("cookie"));
    if (base && silent && cookies[OIDC_TX_COOKIE_NAME]) {
      return c.redirect(silentSignInErrorLocation(silentComplete, "miss", base), 302);
    }
    if (switchAccount) {
      const rawSession = readBrowserSession(config, cookies);
      if (rawSession) {
        await revokeBrowserSession(deps.store, { rawToken: rawSession }, deps.cache);
        await deps.cache?.del(oidcIdTokenCacheKey(rawSession)).catch(() => {});
      }
    }

    if (deps.config.AUTH_MODE === "dev") {
      return c.redirect(returnTo, 302);
    }
    if (!oidc) {
      return c.json({ code: "SERVICE_UNAVAILABLE", error: "OIDC service is not configured" }, 503);
    }
    const oidcAttribution = extractLoginAttributionForOidc(c.req.url, c.req.header("cookie"), {
      silent,
    });
    const { authorizationUrl, txCookieValue, state } = await oidc
      .startLogin(returnTo, {
        prompt: switchAccount ? "login" : prompt,
        ...(silent ? { statePrefix: SILENT_SIGNIN_STATE_PREFIX } : {}),
        ...(Object.keys(oidcAttribution).length > 0 ? { attribution: oidcAttribution } : {}),
      })
      .catch((error) => {
        deps.cloudTracking?.trackWebSignInResult({
          outcome: "failure",
          failedStage: "authorization_start",
          hookId,
          entryId,
          deviceId,
        });
        throw error;
      });
    const headers = new Headers();
    await attempts?.start(
      cookies,
      headers,
      secureCookie,
      txCookieValue,
      state,
      silent,
      switchAccount,
    );
    if (silent) {
      // Never write (or clear) the shared interactive cookies: another tab may be mid sign-in.
      headers.append(
        "Set-Cookie",
        serializeCookie(
          silentSignInCookieName(state),
          encodeURIComponent(
            JSON.stringify({
              tx: txCookieValue,
              returnTo,
              hookId,
              entryId,
              deviceId,
              startedAt: Date.now(),
            }),
          ),
          {
            httpOnly: true,
            secure: secureCookie,
            sameSite: "Lax",
            path: "/auth",
            maxAgeSec: OD_SILENT_SIGNIN_COOKIE_MAX_AGE_SEC,
          },
        ),
      );
      headers.set("Location", authorizationUrl);
      return new Response(null, { status: 302, headers });
    }
    if (switchAccount) {
      headers.append("Set-Cookie", clearCookie(SESSION_COOKIE_NAME, secureCookie, "/"));
    }
    headers.append(
      "Set-Cookie",
      serializeCookie(OIDC_TX_COOKIE_NAME, txCookieValue, {
        httpOnly: true,
        secure: secureCookie,
        sameSite: "Lax",
        path: "/auth",
        maxAgeSec: 600,
      }),
    );
    if (hookId || entryId || deviceId) {
      headers.append(
        "Set-Cookie",
        serializeCookie(
          AUTH_ATTR_COOKIE_NAME,
          encodeURIComponent(JSON.stringify({ hookId, entryId, deviceId, startedAt: Date.now() })),
          {
            httpOnly: true,
            secure: secureCookie,
            sameSite: "Lax",
            path: "/auth",
            maxAgeSec: 600,
          },
        ),
      );
    } else {
      headers.append("Set-Cookie", clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, "/auth"));
    }
    headers.set("Location", authorizationUrl);
    return new Response(null, { status: 302, headers });
  });

  // Landing page for Studio's hidden-frame OpenDesign session sync. The callback has already set (or not set)
  // the session cookie; Studio reads the final frame URL and then checks the account again.
  app.get(
    OD_SILENT_SIGNIN_COMPLETE_PATH,
    () =>
      new Response('<!doctype html><meta charset="utf-8"><title></title>', {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; frame-ancestors 'self'",
          "x-frame-options": "SAMEORIGIN",
          "referrer-policy": "no-referrer",
        },
      }),
  );

  app.get("/auth/callback", async (c) => {
    const host = c.get("browserAuthHost");
    const secureCookie = isHttpsOrigin(host.origin);
    const { base, home, silentComplete, attempts, oidc, serializeCookie, clearCookie, config } =
      flow(host);
    if (deps.config.AUTH_MODE === "dev") {
      return c.redirect(home, 302);
    }
    if (!oidc) {
      return c.json({ code: "SERVICE_UNAVAILABLE", error: "OIDC service is not configured" }, 503);
    }
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const iss = c.req.query("iss") ?? null;
    const oauthError = c.req.query("error") ?? null;
    const cookies = parseCookies(c.req.header("cookie"));
    // A silent attempt reads and clears only its own state-named cookie; interactive cookies stay untouched.
    const silentSignIn = isSilentSignInState(state)
      ? readSilentSignInAttempt(cookies[silentSignInCookieName(state)], base)
      : null;
    const txCookieValue = silentSignIn
      ? silentSignIn.txCookieValue
      : (cookies[OIDC_TX_COOKIE_NAME] ?? null);
    const authAttribution = silentSignIn
      ? silentSignIn.attribution
      : parseAuthAttributionCookie(cookies[AUTH_ATTR_COOKIE_NAME]);
    const clearAttemptCookies = (headers: Headers) => {
      if (silentSignIn) {
        headers.append(
          "Set-Cookie",
          clearCookie(silentSignInCookieName(state), secureCookie, "/auth"),
        );
        return;
      }
      headers.append("Set-Cookie", clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, "/auth"));
      headers.append("Set-Cookie", clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, "/auth"));
    };

    const staleCallback = () => {
      const headers = new Headers();
      // An old interactive response must not erase a newer tab's transaction.
      if (silentSignIn) clearAttemptCookies(headers);
      headers.set(
        "Location",
        silentSignIn ? silentSignInErrorLocation(silentComplete, "miss", base) : home,
      );
      return new Response(null, { status: 302, headers });
    };
    let failedStage: WebLoginStage | undefined;
    try {
      if (attempts && !(await attempts.current(cookies, txCookieValue, state)))
        return staleCallback();
      if (attempts && silentSignIn) {
        if (cookies[OIDC_TX_COOKIE_NAME]) return staleCallback();
        const active = readBrowserSession(config, cookies);
        if (
          active &&
          (await resolveBrowserSession(deps.store, active, {
            authMode: deps.config.AUTH_MODE,
            cache: deps.cache,
          }))
        )
          return staleCallback();
      }
      if (oauthError) {
        const { returnTo, verified } = await oidc.resolveCancelledCallback({
          state,
          txCookieValue,
          iss,
          error: oauthError,
        });
        if (attempts && !(await attempts.current(cookies, txCookieValue, state, true)))
          return staleCallback();
        if (silentSignIn) {
          // No usable OpenDesign session (or the IdP needs interaction): return quietly so Studio shows its normal
          // signed-out state. Reported as `cancelled` under the silent hook, so it never mixes with user cancels.
          if (verified) {
            deps.cloudTracking?.trackWebSignInResult({
              outcome: "cancelled",
              cancelSource: "silent_sync",
              hookId: authAttribution.hookId,
              entryId: authAttribution.entryId,
              deviceId: authAttribution.deviceId,
              durationMs: authAttribution.startedAt ? Date.now() - authAttribution.startedAt : 0,
            });
          }
          const headers = new Headers();
          clearAttemptCookies(headers);
          const result = verified && oauthError === "login_required" ? "login_required" : "miss";
          headers.set(
            "Location",
            silentSignInErrorLocation(
              verified && !base ? returnTo : silentSignIn.returnTo,
              result,
              base,
            ),
          );
          return new Response(null, { status: 302, headers });
        }
        if (verified) {
          deps.cloudTracking?.trackWebSignInResult({
            outcome: "cancelled",
            cancelSource: "browser",
            hookId: authAttribution.hookId,
            entryId: authAttribution.entryId,
            deviceId: authAttribution.deviceId,
            durationMs: authAttribution.startedAt ? Date.now() - authAttribution.startedAt : 0,
          });
        }
        const redirectTarget = new URL(
          assertSafeReturnTo(returnTo, base, host.merged),
          "http://local.invalid",
        );
        redirectTarget.searchParams.set("auth_cancelled", "1");
        const location = `${redirectTarget.pathname}${redirectTarget.search}${redirectTarget.hash}`;
        const headers = new Headers();
        if (verified) {
          headers.append("Set-Cookie", clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, "/auth"));
          headers.append("Set-Cookie", clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, "/auth"));
        }
        headers.set("Location", location);
        return new Response(null, { status: 302, headers });
      }

      const { membership, isNewUser, returnTo, oneTapVerified, idToken, motionSessionProof } =
        await oidc.completeCallback(deps.store, {
          code,
          state,
          txCookieValue,
          iss,
          error: oauthError,
          amrIdentity: deps.amrIdentity,
          onVerifiedStage: (stage) => {
            failedStage = stage;
          },
        });

      if (attempts && !(await attempts.current(cookies, txCookieValue, state)))
        return staleCallback();
      failedStage = "session_creation";
      const session = await createBrowserSession(deps.store, {
        userId: membership.user.id,
        workspaceId: membership.workspace.id,
        ttlSec: DEFAULT_SESSION_TTL_SEC,
      });
      await deps.cache
        ?.set(oidcIdTokenCacheKey(session.token), idToken, DEFAULT_SESSION_TTL_SEC)
        .catch(() => {});
      if (motionSessionProof) {
        await saveSessionProof(session.tokenHash, motionSessionProof, SESSION_PROOF_TTL_SEC);
      }

      if (attempts) {
        let current = false;
        try {
          current = await attempts.current(cookies, txCookieValue, state, true);
        } finally {
          if (!current) {
            await revokeBrowserSession(deps.store, { rawToken: session.token }, deps.cache);
            await deleteSessionProof(session.tokenHash);
            await deps.cache?.del(oidcIdTokenCacheKey(session.token));
          }
        }
        if (!current) return staleCallback();
      }
      failedStage = undefined;
      deps.cloudTracking?.trackWebSignInResult({
        outcome: "success",
        ...(typeof isNewUser === "boolean" ? { isNewUser } : {}),
        hookId: authAttribution.hookId,
        entryId: authAttribution.entryId,
        deviceId: authAttribution.deviceId,
        userId: membership.user.appUserId ?? membership.user.id,
        durationMs: authAttribution.startedAt ? Date.now() - authAttribution.startedAt : 0,
      });

      const headers = new Headers();
      clearAttemptCookies(headers);
      if (attempts && !silentSignIn) attempts.rotate(headers, cookies, secureCookie);
      const sessionName =
        attempts && silentSignIn ? silentSessionName(deps.config, cookies) : SESSION_COOKIE_NAME;
      headers.append(
        "Set-Cookie",
        serializeCookie(sessionName, session.token, {
          httpOnly: true,
          secure: secureCookie,
          sameSite: "Lax",
          path: "/",
          maxAgeSec: DEFAULT_SESSION_TTL_SEC,
        }),
      );
      const desktopTarget = parseDesktopStartReturnTo(returnTo, base);
      if (desktopTarget) {
        const oidcCtxToken = randomBase64Url(24);
        await desktopOidcProvenanceStore.save(desktopHostTokenHash(host, oidcCtxToken), {
          userId: membership.user.id,
          codeChallenge: desktopTarget.codeChallenge,
          redirectUri: desktopTarget.redirectUri,
          oneTapVerified,
          sessionProof: motionSessionProof,
        });
        headers.append(
          "Set-Cookie",
          serializeCookie(DESKTOP_OIDC_CTX_COOKIE_NAME, oidcCtxToken, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: "Lax",
            path: "/auth/desktop",
            maxAgeSec: DESKTOP_OIDC_CTX_TTL_SEC,
          }),
        );
      }
      headers.set(
        "Location",
        silentSignIn && base ? silentComplete : assertSafeReturnTo(returnTo, base, host.merged),
      );
      return new Response(null, { status: 302, headers });
    } catch (error) {
      if (failedStage) {
        deps.cloudTracking?.trackWebSignInResult({
          outcome: "failure",
          failedStage,
          hookId: authAttribution.hookId,
          entryId: authAttribution.entryId,
          deviceId: authAttribution.deviceId,
          durationMs: authAttribution.startedAt ? Date.now() - authAttribution.startedAt : 0,
        });
      }
      if (silentSignIn) {
        // A silent attempt must never strand the user on an error page; interactive sign-in still reports errors.
        const headers = new Headers();
        clearAttemptCookies(headers);
        headers.set("Location", silentSignInErrorLocation(silentSignIn.returnTo, "miss", base));
        return new Response(null, { status: 302, headers });
      }
      if (isCloudError(error)) {
        c.header("Set-Cookie", clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, "/auth"), {
          append: true,
        });
        c.header("Set-Cookie", clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, "/auth"), {
          append: true,
        });
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 500 | 502 | 503);
      }
      throw error;
    }
  });

  app.post("/auth/logout", async (c) => {
    const host = c.get("browserAuthHost");
    const secureCookie = isHttpsOrigin(host.origin);
    const { base, attempts, oidc, clearCookie, config } = flow(host);
    const cookies = parseCookies(c.req.header("cookie"));
    const rawSession = readBrowserSession(config, cookies);
    const oneTapCookieEntries = Object.entries(cookies).filter(
      ([name, value]) =>
        Boolean(value) &&
        (name === ONETAP_CTX_COOKIE_NAME || name.startsWith(ONETAP_CTX_COOKIE_PREFIX)),
    );

    if (base || rawSession || oneTapCookieEntries.length > 0) {
      if (
        !verifyCsrfOrigin(c.req.raw, host.origin, Boolean(base)) ||
        (host.merged && c.req.header("sec-fetch-site") !== "same-origin")
      ) {
        return c.json({ code: "FORBIDDEN", error: "CSRF Origin check failed on logout" }, 403);
      }
    }

    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    if (attempts) {
      await attempts.cancel(cookies, headers, secureCookie);
      attempts.rotate(headers, cookies, secureCookie);
      headers.append("Set-Cookie", clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, "/auth"));
      headers.append("Set-Cookie", clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, "/auth"));
      headers.append(
        "Set-Cookie",
        clearCookie(DESKTOP_OIDC_CTX_COOKIE_NAME, secureCookie, "/auth/desktop"),
      );
    }
    let cachedIdToken: string | null = null;
    if (rawSession) {
      const tokenHash = sha256Hex(rawSession);
      const resolved = await resolveBrowserSession(deps.store, rawSession, {
        authMode: deps.config.AUTH_MODE,
        cache: deps.cache,
      }).catch(() => null);
      await deleteSessionProof(tokenHash);
      await revokeBrowserSession(deps.store, { rawToken: rawSession }, deps.cache);
      const idTokenKey = oidcIdTokenCacheKey(rawSession);
      const endSessionKey = oidcEndSessionOnLogoutCacheKey(rawSession);
      // Only desktop-client sessions end the upstream OpenDesign session; a hosted Studio sign-out keeps the
      // OpenDesign website signed in.
      const endsIdpSession = (await deps.cache?.get(endSessionKey).catch(() => null)) === "1";
      cachedIdToken = endsIdpSession
        ? ((await deps.cache?.get(idTokenKey).catch(() => null)) ?? null)
        : null;
      await deps.cache?.del(idTokenKey).catch(() => {});
      await deps.cache?.del(endSessionKey).catch(() => {});
      if (resolved?.auth.userId) {
        await recordUserLogoutBarrier(resolved.auth.userId);
      }
    }

    headers.append("Set-Cookie", clearCookie(SESSION_COOKIE_NAME, secureCookie, "/"));
    if (!config.AUTH_COOKIE_PATH) {
      headers.append(
        "Set-Cookie",
        clearCookie(ONETAP_CTX_COOKIE_NAME, secureCookie, "/auth/one-tap"),
      );
    }
    headers.append("Set-Cookie", clearCookie(ONETAP_CTX_COOKIE_NAME, secureCookie, "/auth"));
    for (const [cookieName, cookieValue] of oneTapCookieEntries) {
      await revokeOneTapBinding(sha256Hex(cookieValue));
      if (cookieName.startsWith(ONETAP_CTX_COOKIE_PREFIX)) {
        headers.append("Set-Cookie", clearCookie(cookieName, secureCookie, "/auth"));
      }
    }

    if (cachedIdToken && deps.config.AUTH_MODE === "oidc" && oidc) {
      await oidc.endSession(cachedIdToken);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  });

  app.get("/auth/me", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    const workspaces = await deps.store.listUserWorkspaces(auth.userId);
    return c.json({
      authenticated: true,
      authMode: auth.authMode,
      authMethod: auth.authMethod,
      user: {
        id: auth.userId,
        appUserId: auth.appUserId ?? null,
        email: auth.email ?? null,
        displayName: auth.displayName ?? "User",
      },
      activeWorkspaceId: auth.workspaceId,
      role: auth.role,
      scopes: [...auth.scopes],
      workspaces,
    });
  });

  // -------------------------------------------------------------------------
  // Same-Origin Google One Tap & Upgrade Handoff (OIDC + configured One Tap S2S)
  // -------------------------------------------------------------------------

  if (deps.config.AUTH_MODE === "oidc" && deps.amrIdentity?.isOneTapConfigured()) {
    const amrIdentity = deps.amrIdentity;

    const oneTapLog = createLogger({ bindings: { component: "auth-one-tap" } });
    for (const [path, stage] of [
      ["/auth/one-tap/challenge", "challenge"],
      ["/auth/one-tap", "exchange"],
    ] as const) {
      app.use(path, async (c, next) => {
        if (c.req.method !== "POST") return next();
        const startedAt = performance.now();
        try {
          await next();
        } finally {
          oneTapLog.info("Motion One Tap request result", {
            stage,
            httpStatus: c.res.status,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          });
        }
      });
    }

    app.post("/auth/one-tap/challenge", async (c) => {
      const host = c.get("browserAuthHost");
      const { base, serializeCookie } = flow(host);
      const expectedOrigin = host.origin;
      const secureCookie = isHttpsOrigin(expectedOrigin);
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");

      if (!verifyCsrfOrigin(c.req.raw, expectedOrigin, Boolean(base))) {
        return c.json(
          {
            code: "ORIGIN_NOT_ALLOWED",
            error: "Origin check failed for One Tap challenge",
            message: "Origin check failed for One Tap challenge",
          },
          403,
        );
      }

      let rawBody: Record<string, unknown> = {};
      const contentType = c.req.header("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          const parsed = await c.req.json();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return c.json(
              {
                code: "INVALID_ARGUMENT",
                error: "Invalid JSON body",
                message: "Invalid JSON body",
              },
              400,
            );
          }
          rawBody = parsed as Record<string, unknown>;
        } catch {
          return c.json(
            { code: "INVALID_ARGUMENT", error: "Invalid JSON body", message: "Invalid JSON body" },
            400,
          );
        }
      }

      let attemptId: string;
      if (rawBody.attemptId === undefined) {
        attemptId = randomUUID();
      } else {
        const sanitized = sanitizeOptionalShortString(rawBody.attemptId, 128);
        if (!sanitized) {
          return c.json(
            {
              code: "INVALID_ARGUMENT",
              error: "attemptId must be a non-empty string up to 128 characters",
              message: "attemptId must be a non-empty string up to 128 characters",
            },
            400,
          );
        }
        attemptId = sanitized;
      }

      // Issue an isolated per-challenge binding cookie (Path=/auth) so concurrent cookieless tabs
      // never overwrite each other's challenge bindings, while /auth/logout can revoke all active bindings.
      const ctxToken = randomBase64Url(32);
      const browserBindingHash = sha256Hex(ctxToken);

      try {
        const challenge = await amrIdentity.requestOneTapChallenge({
          expectedOrigin,
          surface: "motion_web",
          attemptId,
          browserBindingHash,
        });

        const cookieName = oneTapChallengeCookieName(challenge.challengeId);
        const headers = new Headers({
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          pragma: "no-cache",
          date: new Date().toUTCString(),
        });
        headers.append(
          "Set-Cookie",
          serializeCookie(cookieName, ctxToken, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: "Lax",
            path: "/auth",
            maxAgeSec: ONETAP_CTX_TTL_SEC,
          }),
        );
        return new Response(
          JSON.stringify({
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            clientId: challenge.clientId,
            expiresAt: challenge.expiresAt,
          }),
          { status: 200, headers },
        );
      } catch (error) {
        return oneTapErrorResponse(c, error);
      }
    });

    app.post("/auth/one-tap", async (c) => {
      const host = c.get("browserAuthHost");
      const { base, serializeCookie, clearCookie, attempts } = flow(host);
      const expectedOrigin = host.origin;
      const secureCookie = isHttpsOrigin(expectedOrigin);
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");

      if (!verifyCsrfOrigin(c.req.raw, expectedOrigin, Boolean(base))) {
        return c.json(
          {
            code: "ORIGIN_NOT_ALLOWED",
            error: "Origin check failed for One Tap login",
            message: "Origin check failed for One Tap login",
          },
          403,
        );
      }

      let rawBody: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json(
            { code: "INVALID_ARGUMENT", error: "Invalid JSON body", message: "Invalid JSON body" },
            400,
          );
        }
        rawBody = parsed as Record<string, unknown>;
      } catch {
        return c.json(
          { code: "INVALID_ARGUMENT", error: "Invalid JSON body", message: "Invalid JSON body" },
          400,
        );
      }

      const challengeId = sanitizeOptionalShortString(rawBody.challengeId, 256);
      const idToken = sanitizeOptionalShortString(rawBody.idToken, 16_384);
      if (!challengeId || !idToken) {
        return c.json(
          {
            code: "INVALID_ARGUMENT",
            error: "challengeId and idToken are required",
            message: "challengeId and idToken are required",
          },
          400,
        );
      }

      const cookies = parseCookies(c.req.header("cookie"));
      const challengeCookieName = oneTapChallengeCookieName(challengeId);
      const perChallengeToken = cookies[challengeCookieName];
      const legacyToken = cookies[ONETAP_CTX_COOKIE_NAME];
      const ctxToken = perChallengeToken || legacyToken;
      const matchedCookieName = perChallengeToken ? challengeCookieName : ONETAP_CTX_COOKIE_NAME;
      const matchedCookiePath = perChallengeToken ? "/auth" : "/auth/one-tap";
      if (!ctxToken || !ctxToken.trim()) {
        c.header("Set-Cookie", clearCookie(challengeCookieName, secureCookie, "/auth"));
        return c.json(
          {
            code: "CHALLENGE_INVALID",
            error: "Missing One Tap browser challenge binding cookie",
            message: "Missing One Tap browser challenge binding cookie",
          },
          400,
        );
      }

      const exchangeStartedEpoch = nextBarrierEpoch();
      const browserBindingHash = sha256Hex(ctxToken);
      if (await isOneTapBindingRevoked(browserBindingHash)) {
        c.header("Set-Cookie", clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
        return c.json(
          {
            code: "CHALLENGE_INVALID",
            error: "One Tap sign-in was canceled after logout.",
            message: "One Tap sign-in was canceled after logout.",
          },
          409,
        );
      }

      const attribution = sanitizeOneTapAttribution(rawBody.attribution);
      const referralCode = sanitizeOptionalShortString(rawBody.referralCode, 128);

      try {
        const exchanged = await amrIdentity.exchangeOneTapCredential({
          challengeId,
          idToken,
          expectedOrigin,
          surface: "motion_web",
          browserBindingHash,
          ...(attribution ? { attribution } : {}),
          ...(referralCode ? { referralCode } : {}),
        });

        const { membership } = await amrIdentity.resolveAndProjectLogin(deps.store, {
          authUserId: exchanged.authUserId,
          email: exchanged.email,
          displayName: exchanged.name || exchanged.email || "User",
          avatarUrl: exchanged.image,
        });

        // Re-check logout revocation barriers right before creating om_session so a slow in-flight
        // exchange can never resurrect a session after another tab completed /auth/logout.
        const bindingRevokedDuringExchange = await isOneTapBindingRevoked(browserBindingHash);
        const userLoggedOutDuringExchange = await hasUserLoggedOutSince(
          membership.user.id,
          exchangeStartedEpoch,
        );
        if (bindingRevokedDuringExchange || userLoggedOutDuringExchange) {
          c.header("Set-Cookie", clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
          return c.json(
            {
              code: "CHALLENGE_INVALID",
              error: "One Tap sign-in was canceled because you signed out in another tab.",
              message: "One Tap sign-in was canceled because you signed out in another tab.",
            },
            409,
          );
        }

        const session = await createBrowserSession(deps.store, {
          userId: membership.user.id,
          workspaceId: membership.workspace.id,
          ttlSec: DEFAULT_SESSION_TTL_SEC,
        });

        // Close the TOCTOU window across both DB session commit AND Redis sessionProof save:
        // check after commit, persist sessionProof, then run a final logout barrier check
        // right before returning Set-Cookie.
        const bindingRevokedAfterCommit = await isOneTapBindingRevoked(browserBindingHash);
        const userLoggedOutAfterCommit = await hasUserLoggedOutSince(
          membership.user.id,
          exchangeStartedEpoch,
        );
        if (bindingRevokedAfterCommit || userLoggedOutAfterCommit) {
          await revokeBrowserSession(deps.store, { rawToken: session.token }, deps.cache).catch(
            () => {},
          );
          c.header("Set-Cookie", clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
          return c.json(
            {
              code: "CHALLENGE_INVALID",
              error: "One Tap sign-in was canceled because you signed out in another tab.",
              message: "One Tap sign-in was canceled because you signed out in another tab.",
            },
            409,
          );
        }

        if (deps.cache) {
          await deps.cache.set(
            oneTapSessionBindingCacheKey(session.tokenHash),
            JSON.stringify({
              bindingHash: browserBindingHash,
              userId: membership.user.id,
              startedEpoch: exchangeStartedEpoch,
            }),
            DEFAULT_SESSION_TTL_SEC,
          );
        }

        const sessionProofTtlSec = resolveSessionProofTtlSec(exchanged.sessionProofExpiresAt);
        if (exchanged.sessionProof && sessionProofTtlSec > 0) {
          await saveSessionProof(session.tokenHash, exchanged.sessionProof, sessionProofTtlSec);
          const bindingRevokedAfterProof = await isOneTapBindingRevoked(browserBindingHash);
          const userLoggedOutAfterProof = await hasUserLoggedOutSince(
            membership.user.id,
            exchangeStartedEpoch,
          );
          if (bindingRevokedAfterProof || userLoggedOutAfterProof) {
            await deleteSessionProof(session.tokenHash).catch(() => {});
            await revokeBrowserSession(deps.store, { rawToken: session.token }, deps.cache).catch(
              () => {},
            );
            c.header("Set-Cookie", clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
            return c.json(
              {
                code: "CHALLENGE_INVALID",
                error: "One Tap sign-in was canceled because you signed out in another tab.",
                message: "One Tap sign-in was canceled because you signed out in another tab.",
              },
              409,
            );
          }
        }

        const headers = new Headers({
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          pragma: "no-cache",
        });
        if (attempts) {
          await attempts.cancel(cookies, headers, secureCookie);
          attempts.rotate(headers, cookies, secureCookie);
        }
        headers.append(
          "Set-Cookie",
          serializeCookie(SESSION_COOKIE_NAME, session.token, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: "Lax",
            path: "/",
            maxAgeSec: DEFAULT_SESSION_TTL_SEC,
          }),
        );
        headers.append(
          "Set-Cookie",
          clearCookie(matchedCookieName, secureCookie, matchedCookiePath),
        );

        return new Response(
          JSON.stringify({
            authenticated: true,
            user: {
              id: membership.user.id,
              appUserId: exchanged.appUserId,
              email: membership.user.email,
              displayName: membership.user.displayName,
            },
            activeWorkspaceId: membership.workspace.id,
            isNewUser: exchanged.isNewUser,
            planTier: exchanged.planTier,
          }),
          { status: 200, headers },
        );
      } catch (error) {
        return oneTapErrorResponse(c, error);
      }
    });

    app.get("/auth/upgrade-handoff", async (c) => {
      const host = c.get("browserAuthHost");
      const { base, home, oidc, config } = flow(host);
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");

      // Non-session Bearer/PAT credentials must never mint browser upgrade handoff tickets.
      if (c.req.header("authorization")) {
        return c.json(
          {
            code: "FORBIDDEN",
            error: "Upgrade handoff requires an interactive browser cookie session.",
          },
          403,
        );
      }

      const acceptHeader = (c.req.header("accept") ?? "").toLowerCase();
      const prefersHtml =
        acceptHeader.includes("text/html") && !acceptHeader.includes("application/json");
      const attributionParams = extractUpgradeAttributionParams(c.req.url, c.req.header("cookie"));
      const targetPath = resolveSafeUpgradeTargetPath(c.req.query("targetPath"), attributionParams);
      const parsedReqUrl = new URL(c.req.url);
      parsedReqUrl.pathname = base + parsedReqUrl.pathname;
      const expectedAppUserIdParam = c.req.query("expectedAppUserId")?.trim() || null;
      const expectedSessionParam = c.req.query("expectedSession")?.trim() || null;
      const requireAuth =
        c.req.query("requireAuth") === "1" ||
        Boolean(expectedAppUserIdParam) ||
        Boolean(expectedSessionParam);

      const cookies = parseCookies(c.req.header("cookie"));
      const rawSession = readBrowserSession(config, cookies);
      const isUnavailableView = c.req.query("unavailable") === "1";
      const hasAttemptedSignIn =
        c.req.query("reauth") === "1" || c.req.query("auth_cancelled") === "1";
      const signUpgradeSessionBinding = (sessionToken: string): string =>
        createHmac("sha256", trackingAttestationSecret)
          .update(`upgrade-retry:${sha256Hex(sessionToken)}`)
          .digest("base64url")
          .slice(0, 32);
      const buildBoundRetryPath = (
        boundAppUserId?: string | null,
        options?: { unavailable?: boolean },
      ): string => {
        const retryUrl = new URL(parsedReqUrl.toString());
        retryUrl.searchParams.set("requireAuth", "1");
        const effectiveSessionSig =
          expectedSessionParam || (rawSession ? signUpgradeSessionBinding(rawSession) : null);
        if (effectiveSessionSig) {
          retryUrl.searchParams.set("expectedSession", effectiveSessionSig);
        }
        const effectiveExpected = boundAppUserId?.trim() || expectedAppUserIdParam;
        if (effectiveExpected) {
          retryUrl.searchParams.set("expectedAppUserId", effectiveExpected);
        }
        if (options?.unavailable) {
          retryUrl.searchParams.set("unavailable", "1");
        } else {
          retryUrl.searchParams.delete("unavailable");
        }
        return `${retryUrl.pathname}${retryUrl.search}`;
      };
      const buildReauthReturnToPath = (): string => {
        const reauthUrl = new URL(parsedReqUrl.toString());
        reauthUrl.searchParams.set("requireAuth", "1");
        reauthUrl.searchParams.delete("expectedSession");
        reauthUrl.searchParams.delete("expectedAppUserId");
        reauthUrl.searchParams.delete("unavailable");
        // Bound automatic sign-in to one attempt, regardless of which auth check
        // fails on return. This marker controls navigation only, never authorization.
        reauthUrl.searchParams.set("reauth", "1");
        reauthUrl.searchParams.delete("auth_cancelled");
        return `${reauthUrl.pathname}${reauthUrl.search}`;
      };
      const buildLoginHref = (options?: {
        promptLogin?: boolean;
        switchAccount?: boolean;
      }): string => {
        const params = new URLSearchParams();
        if (options?.switchAccount) {
          params.set("switch", "1");
        } else if (options?.promptLogin) {
          params.set("prompt", "login");
        }
        params.set("returnTo", buildReauthReturnToPath());
        return `${base}/auth/login?${params.toString()}`;
      };
      const htmlNoticeResponse = (status: 401 | 403 | 409 | 503, html: string) =>
        new Response(html, {
          status,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            pragma: "no-cache",
            "content-security-policy": UPGRADE_NOTICE_CSP,
            "x-content-type-options": "nosniff",
          },
        });
      const authRequiredResponse = (
        code: "UNAUTHORIZED" | "REAUTH_REQUIRED",
        errorMessage: string,
        options?: { promptLogin?: boolean },
      ) => {
        const loginHref = buildLoginHref({
          promptLogin: options?.promptLogin,
        });
        if (prefersHtml) {
          if (oidc && !hasAttemptedSignIn) {
            return c.redirect(loginHref, 302);
          }
          return htmlNoticeResponse(
            401,
            renderUpgradeHandoffNoticeHtml({
              serviceBase: base,
              title: "Sign in to OpenDesign",
              heading: "Sign in required to continue",
              message: errorMessage,
              primaryHref: loginHref,
              primaryLabel: "Sign in",
              secondaryHref: home,
              secondaryLabel: "Back to Studio",
            }),
          );
        }
        return c.json(
          {
            code,
            error: errorMessage,
            ...(code === "REAUTH_REQUIRED" ? { loginUrl: loginHref } : {}),
          },
          401,
        );
      };
      const forbiddenResponse = (errorMessage: string) => {
        if (prefersHtml) {
          return htmlNoticeResponse(
            403,
            renderUpgradeHandoffNoticeHtml({
              serviceBase: base,
              title: "OpenDesign Account Verification Required",
              heading: "Account session is no longer active",
              message: errorMessage,
              primaryHref: buildLoginHref({ switchAccount: true }),
              primaryLabel: "Sign in again",
              secondaryHref: home,
              secondaryLabel: "Back to Studio",
            }),
          );
        }
        return c.json({ code: "FORBIDDEN", error: errorMessage }, 403);
      };
      const accountMismatchResponse = (errorMessage: string) => {
        if (prefersHtml) {
          return htmlNoticeResponse(
            409,
            renderUpgradeHandoffNoticeHtml({
              serviceBase: base,
              title: "OpenDesign Account Changed",
              heading: "Signed-in account changed",
              message: errorMessage,
              primaryHref: home,
              primaryLabel: "Back to Studio",
              secondaryHref: buildLoginHref({ switchAccount: true }),
              secondaryLabel: "Switch account",
            }),
          );
        }
        return c.json({ code: "ACCOUNT_MISMATCH", error: errorMessage }, 409);
      };
      const unavailableResponse = (boundAppUserId?: string | null) => {
        // Before displaying a 503 page on an unbound URL, navigate the browser via same-origin
        // 303 to the session-bound URL so reloading the 503 page FOREVER preserves requireAuth +
        // expectedSession in the URL itself (never relying on an expiring cookie).
        if (!expectedSessionParam && rawSession) {
          const boundUnavailablePath = buildBoundRetryPath(boundAppUserId, { unavailable: true });
          return c.redirect(boundUnavailablePath, 303);
        }
        const boundRetryPath = buildBoundRetryPath(boundAppUserId, { unavailable: false });
        return htmlNoticeResponse(503, renderUpgradeHandoffUnavailableHtml(boundRetryPath, base));
      };

      if (!rawSession) {
        // Bound retries/reloads (requireAuth=1, expectedSession, or expectedAppUserId)
        // MUST NEVER fall back to unbound guest Pricing when the session cookie disappears.
        if (requireAuth) {
          return authRequiredResponse(
            "UNAUTHORIZED",
            "Your session is no longer present. Please sign in again before upgrading.",
          );
        }
        // Only genuine guests (no om_session cookie and not a bound retry) requesting public
        // Pricing paths via same-origin /auth/upgrade-handoff are safely forwarded to Pricing.
        const guestPricingUrl = resolveGuestPricingRedirectUrl(targetPath, deps.config);
        if (guestPricingUrl) {
          return c.redirect(guestPricingUrl, 302);
        }
        return authRequiredResponse(
          "UNAUTHORIZED",
          "Authentication is required for this upgrade handoff target.",
        );
      }

      // Enforce cryptographic binding to the originating session BEFORE touching DB/AMR so a
      // pre-enrichment 503 reload or retry can NEVER switch billing to a different Motion account.
      if (
        expectedSessionParam &&
        !timingSafeStringEqual(expectedSessionParam, signUpgradeSessionBinding(rawSession))
      ) {
        return accountMismatchResponse(
          "Your signed-in session changed before retrying upgrade. Please reopen Pricing from the active account.",
        );
      }

      // Render the bound 503 page directly on the post-303 URL without re-hitting a down DB/AMR;
      // clicking Retry strips unavailable=1 while keeping requireAuth + expectedSession.
      if (isUnavailableView && expectedSessionParam) {
        return unavailableResponse(expectedAppUserIdParam);
      }

      let authUserId: string | null = null;
      let appUserId: string | null = null;

      try {
        const resolved = await resolveBrowserSession(deps.store, rawSession, {
          authMode: deps.config.AUTH_MODE,
          cache: deps.cache,
        });
        if (!resolved) {
          // A presented om_session cookie that is expired or revoked MUST fail closed
          // instead of falling through to unbound guest Pricing where a different AMR
          // browser account could be billed.
          return authRequiredResponse(
            "UNAUTHORIZED",
            "Your session has expired. Please sign in again before upgrading.",
          );
        }
        const enriched = await amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth);
        authUserId = enriched.authUserId ?? null;
        appUserId = enriched.appUserId ?? null;
        if (expectedAppUserIdParam && appUserId !== expectedAppUserIdParam) {
          return accountMismatchResponse(
            "Your signed-in account changed before retrying upgrade. Please reopen Pricing from the active account.",
          );
        }
      } catch (error) {
        // NEVER downgrade a session-bearing upgrade request to unbound guest Pricing on
        // upstream 401/403 or on any DB/Redis/503 error.
        if (isCloudError(error) && (error.status === 401 || error.status === 403)) {
          if (error.status === 403) {
            return forbiddenResponse(
              "Your session is no longer active. Please sign in again before upgrading.",
            );
          }
          return authRequiredResponse(
            "UNAUTHORIZED",
            "Your session is no longer active. Please sign in again before upgrading.",
          );
        }
        return unavailableResponse(appUserId);
      }

      if (!authUserId || !appUserId) {
        return authRequiredResponse(
          "REAUTH_REQUIRED",
          "Your current session needs a fresh sign-in before opening billing so we can verify your OpenDesign account.",
          { promptLogin: true },
        );
      }

      let sessionProof: string | null = null;
      try {
        sessionProof = await readSessionProof(sha256Hex(rawSession));
      } catch {
        return unavailableResponse(appUserId);
      }

      if (!sessionProof) {
        // Terminal for this session: legacy sessions created before this rollout or OIDC logins
        // without motion_session_proof cannot recover by retrying the same session cookie.
        return authRequiredResponse(
          "REAUTH_REQUIRED",
          "Your current session needs a fresh sign-in before opening billing so we can verify your OpenDesign account.",
          { promptLogin: true },
        );
      }

      try {
        const ticket = await amrIdentity.createOneTapHandoffTicket({
          authUserId,
          appUserId,
          sessionProof,
          targetPath,
        });
        if (isSafeOpenDesignHandoffUrl(ticket.handoffUrl, deps.config)) {
          return c.redirect(ticket.handoffUrl, 302);
        }
      } catch (error) {
        if (isAmrOneTapError(error)) {
          if (isTerminalSessionProofRejection(error)) {
            // Retrying with this session's proof can never succeed; drop it and ask for a fresh sign-in.
            await deleteSessionProof(sha256Hex(rawSession)).catch(() => {});
            return authRequiredResponse(
              "REAUTH_REQUIRED",
              "Your OpenDesign sign-in verification has expired. Please sign in again before opening billing.",
              { promptLogin: true },
            );
          }
          if (error.code === "ACCOUNT_BANNED" || error.code === "ACCOUNT_FROZEN") {
            return forbiddenResponse(
              "Your OpenDesign account is no longer active, so billing cannot be opened.",
            );
          }
        }
        // Transient failures (network, timeouts, 5xx, unknown errors) keep the session-bound retry page and
        // never redirect to an unbound Pricing page where another AMR browser session could be billed.
      }

      return unavailableResponse(appUserId);
    });
  } else {
    // Fallback when AMR identity handoff is not configured (e.g. standalone OIDC without AMR client
    // or dev mode) so browser Pricing/Manage-subscription links never land on a 404.
    app.get("/auth/upgrade-handoff", (c) => {
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");

      if (c.req.header("authorization")) {
        return c.json(
          {
            code: "FORBIDDEN",
            error: "Upgrade handoff requires an interactive browser cookie session.",
          },
          403,
        );
      }

      const attributionParams = extractUpgradeAttributionParams(c.req.url, c.req.header("cookie"));
      const targetPath = resolveSafeUpgradeTargetPath(c.req.query("targetPath"), attributionParams);
      const fallbackUrl = resolveFallbackUpgradeRedirectUrl(targetPath, deps.config);
      if (fallbackUrl) {
        return c.redirect(fallbackUrl, 302);
      }
      return c.json(
        {
          code: "SERVICE_UNAVAILABLE",
          error: "Upgrade handoff target is not configured.",
        },
        503,
      );
    });
  }

  mountDesktopHandoffRoutes(app, deps, { oidcProvenanceStore: desktopOidcProvenanceStore });

  // -------------------------------------------------------------------------
  // OAuth 2.1 Proxy Endpoints (DCR, PKCE Authorize, Token, Revoke)
  // -------------------------------------------------------------------------

  // Per-IP sliding window counter for DCR anti-abuse.
  const localDcrHits = new Map<string, { count: number; resetAt: number }>();

  const checkDcrRateLimit = async (rawIp: string): Promise<boolean> => {
    const ip = rawIp.trim() || "unknown";
    const limit = oauthCfg.dcrRateLimitPerMin;
    if (deps.cache) {
      const bucket = Math.floor(Date.now() / 60_000);
      const key = `om:oauth:dcr:rl:${sha256Hex(ip)}:${bucket}`;
      const currentRaw = await deps.cache.get(key);
      const current = currentRaw ? Number.parseInt(currentRaw, 10) || 0 : 0;
      if (current >= limit) return false;
      await deps.cache.set(key, String(current + 1), 65);
      return true;
    }
    const now = Date.now();
    const entry = localDcrHits.get(ip);
    if (!entry || now >= entry.resetAt) {
      localDcrHits.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };

  app.post("/oauth/register", async (c) => {
    if (oauthCfg.mode !== "proxy") {
      return c.json(
        { error: "unsupported_operation", error_description: "DCR is delegated to external IdP" },
        404,
      );
    }
    const clientIp =
      (deps.config.TRUST_PROXY_HOPS > 0
        ? c.req.header("x-forwarded-for")?.split(",")[0]?.trim()
        : undefined) ||
      c.req.header("x-real-ip")?.trim() ||
      "local";
    if (!(await checkDcrRateLimit(clientIp))) {
      c.header("Retry-After", "60");
      return c.json(
        {
          error: "too_many_requests",
          error_description: "Dynamic client registration rate limit exceeded",
        },
        429,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(
        { error: "invalid_client_metadata", error_description: "Invalid JSON body" },
        400,
      );
    }
    try {
      const registered = await registerOAuthClient(deps.store, body, {
        blockedHttpsHosts: oauthCfg.blockedHttpsHosts,
      });
      oauthLog.info("oauth dcr client registered", {
        clientId: registered.client_id,
        clientName: registered.client_name,
        redirectHosts: describeRedirectHosts(registered.redirect_uris),
        unverifiedHttpsHosts: registered.redirect_uris
          .map(httpsRedirectHostname)
          .filter(
            (host): host is string =>
              host !== null && !isAllowedHttpsHost(host, oauthCfg.verifiedHttpsHosts),
          ),
      });
      return c.json(registered, 201);
    } catch (error) {
      if (isCloudError(error)) {
        oauthLog.warn("oauth dcr registration rejected", {
          reason: error.message,
          redirectHosts: describeRedirectHosts(body.redirect_uris),
        });
        return c.json({ error: "invalid_client_metadata", error_description: error.message }, 400);
      }
      throw error;
    }
  });

  app.get("/oauth/authorize", async (c) => {
    if (oauthCfg.mode !== "proxy") {
      return c.json(
        { error: "unsupported_operation", error_description: "OAuth is delegated" },
        404,
      );
    }

    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, oauthCfg, {
        clientId: c.req.query("client_id"),
        redirectUri: c.req.query("redirect_uri"),
        responseType: c.req.query("response_type"),
        codeChallenge: c.req.query("code_challenge"),
        codeChallengeMethod: c.req.query("code_challenge_method"),
        scope: c.req.query("scope"),
        state: c.req.query("state"),
        resource: c.req.query("resource"),
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json({ error: "invalid_request", error_description: error.message }, 400);
      }
      throw error;
    }

    // Resolve browser user session (or dev tenant in AUTH_MODE=dev).
    const cookies = parseCookies(c.req.header("cookie"));
    const rawSession = readBrowserSession(deps.config, cookies);
    let userId: string | null = null;
    let workspaceId: string | null = null;
    let workspaceName = "Workspace";
    let userEmail: string | null = null;
    let userDisplayName: string | null = null;
    let userAvatarUrl: string | null = null;

    if (rawSession) {
      try {
        const resolved = await resolveBrowserSession(deps.store, rawSession, {
          authMode: deps.config.AUTH_MODE,
          cache: deps.cache,
        });
        if (resolved) {
          const auth =
            deps.config.AUTH_MODE === "oidc" && deps.amrIdentity
              ? await deps.amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth)
              : resolved.auth;
          userId = auth.userId;
          workspaceId = auth.workspaceId;
          userEmail = auth.email ?? null;
          userDisplayName = auth.displayName ?? null;
          userAvatarUrl = auth.avatarUrl ?? null;
          const ws = await deps.store.findWorkspaceById(workspaceId);
          if (ws) workspaceName = ws.name;
        }
      } catch (error) {
        if (isCloudError(error) && error.status === 503) {
          return c.json(error.toJSON(), 503);
        }
        // Inactive / revoked account -> force re-login.
        userId = null;
        workspaceId = null;
      }
    } else if (deps.config.AUTH_MODE === "dev") {
      const dev = await deps.store.ensureDevTenant({
        workspaceId: deps.config.DEV_WORKSPACE_ID,
        userId: deps.config.DEV_USER_ID,
      });
      userId = dev.user.id;
      workspaceId = dev.workspace.id;
      workspaceName = dev.workspace.name;
      userEmail = dev.user.email;
      userDisplayName = dev.user.displayName;
      userAvatarUrl = dev.user.avatarUrl;
    }

    const currentPath = base + "/oauth/authorize" + new URL(c.req.url).search;
    if (!userId || !workspaceId) {
      return c.redirect(`${base}/auth/login?returnTo=${encodeURIComponent(currentPath)}`, 302);
    }

    // Mounted consent follows the account and active workspace aligned by the gateway.
    const userWorkspaces = base ? [] : await deps.store.listUserWorkspaces(userId);

    // Bind consent submission to a single-use CSRF token stored in cache.
    const consentToken = randomBase64Url(24);
    if (deps.cache) {
      await deps.cache.set(
        `om:oauth:consent:${sha256Hex(consentToken)}`,
        JSON.stringify({ userId, workspaceId, clientId: validated.client.clientId }),
        OAUTH_CONSENT_TTL_SEC,
      );
    }

    const html = renderOAuthConsentHtml({
      clientName: validated.client.clientName,
      redirectUri: validated.redirectUri,
      redirectHostVerified: isVerifiedOAuthRedirectUri(
        validated.redirectUri,
        oauthCfg.verifiedHttpsHosts,
      ),
      workspaceName,
      serviceBase: base,
      workspaceId,
      workspaces: userWorkspaces.map((w) => ({ id: w.id, name: w.name, role: w.role })),
      userEmail,
      userDisplayName,
      userAvatarUrl,
      switchAccountUrl: base
        ? undefined
        : `/auth/login?switch=1&returnTo=${encodeURIComponent(currentPath)}`,
      scopes: validated.scopes,
      formAction: base + "/oauth/authorize",
      hiddenFields: {
        consent_token: consentToken,
        client_id: validated.client.clientId,
        redirect_uri: validated.redirectUri,
        response_type: "code",
        code_challenge: validated.codeChallenge,
        code_challenge_method: "S256",
        scope: validated.scope,
        ...(validated.state ? { state: validated.state } : {}),
        ...(validated.resource ? { resource: validated.resource } : {}),
      },
    });
    return c.html(html, 200);
  });

  app.post("/oauth/authorize", async (c) => {
    if (oauthCfg.mode !== "proxy") {
      return c.json({ error: "unsupported_operation" }, 404);
    }

    // Parse form or JSON body.
    const contentType = c.req.header("content-type") ?? "";
    let fields: Record<string, string> = {};
    if (contentType.includes("application/json")) {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") fields[k] = v;
      }
    } else {
      const text = await c.req.text();
      const params = new URLSearchParams(text);
      for (const [k, v] of params.entries()) fields[k] = v;
    }

    // Authenticate the browser session (or dev mode) + enforce CSRF Origin check on cookie sessions.
    const cookies = parseCookies(c.req.header("cookie"));
    const rawSession = readBrowserSession(deps.config, cookies);
    let auth;
    if (rawSession) {
      if (!verifyCsrfOrigin(c.req.raw, deps.config.APP_PUBLIC_ORIGIN, Boolean(base))) {
        return c.json(
          { error: "access_denied", error_description: "CSRF Origin check failed" },
          403,
        );
      }
      if (base && fields.selected_workspace_id !== undefined) {
        return c.json(
          { error: "access_denied", error_description: "Use the active workspace" },
          403,
        );
      }
      const requestedWs =
        fields.selected_workspace_id && isUuid(fields.selected_workspace_id)
          ? fields.selected_workspace_id
          : null;
      const resolved = await resolveBrowserSession(deps.store, rawSession, {
        authMode: deps.config.AUTH_MODE,
        requestedWorkspaceId: requestedWs,
        cache: deps.cache,
      });
      if (!resolved) {
        return c.json({ error: "access_denied", error_description: "Session expired" }, 401);
      }
      try {
        auth =
          deps.config.AUTH_MODE === "oidc" && deps.amrIdentity
            ? await deps.amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth)
            : resolved.auth;
      } catch (error) {
        if (isCloudError(error)) {
          return c.json(error.toJSON(), error.status as 401 | 403 | 404 | 503);
        }
        throw error;
      }
    } else if (deps.config.AUTH_MODE === "dev") {
      const dev = await deps.store.ensureDevTenant({
        workspaceId: deps.config.DEV_WORKSPACE_ID,
        userId: deps.config.DEV_USER_ID,
      });
      auth = {
        workspaceId: dev.workspace.id,
        userId: dev.user.id,
        role: dev.role,
        scopes: [...oauthCfg.supportedScopes],
        authMode: "dev" as const,
        authMethod: "dev_bypass" as const,
      };
    } else {
      return c.json({ error: "access_denied", error_description: "Authentication required" }, 401);
    }

    // Mounted consent must remain bound to the workspace displayed at approval time.
    if (base && !deps.cache) {
      return c.json({ error: "temporarily_unavailable" }, 503);
    }
    // Require and verify single-use consent token whenever cache is available.
    if (deps.cache) {
      if (!fields.consent_token) {
        return c.json(
          { error: "invalid_request", error_description: "Missing consent_token" },
          400,
        );
      }
      const key = `om:oauth:consent:${sha256Hex(fields.consent_token)}`;
      const stored = await deps.cache.get(key);
      await deps.cache.del(key);
      if (!stored) {
        return c.json(
          { error: "invalid_request", error_description: "Consent token expired or already used" },
          400,
        );
      }
      const parsed = JSON.parse(stored) as {
        userId: string;
        workspaceId: string;
        clientId: string;
      };
      if (
        !timingSafeStringEqual(parsed.userId, auth.userId) ||
        (base && parsed.workspaceId !== auth.workspaceId) ||
        parsed.clientId !== fields.client_id
      ) {
        return c.json({ error: "access_denied", error_description: "Consent token mismatch" }, 403);
      }
    }

    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, oauthCfg, {
        clientId: fields.client_id,
        redirectUri: fields.redirect_uri,
        responseType: fields.response_type ?? "code",
        codeChallenge: fields.code_challenge,
        codeChallengeMethod: fields.code_challenge_method ?? "S256",
        scope: fields.scope,
        state: fields.state,
        resource: fields.resource,
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json({ error: "invalid_request", error_description: error.message }, 400);
      }
      throw error;
    }

    if (fields.decision === "deny") {
      const denyUrl = new URL(validated.redirectUri);
      denyUrl.searchParams.set("error", "access_denied");
      if (validated.state) denyUrl.searchParams.set("state", validated.state);
      if (oauthCfg.issuer) denyUrl.searchParams.set("iss", oauthCfg.issuer);
      return c.redirect(denyUrl.toString(), 302);
    }

    const { redirectUrl } = await issueAuthorizationCode(deps.store, auth, validated, {
      issuer: oauthCfg.issuer,
    });
    return c.redirect(redirectUrl, 302);
  });

  app.post("/oauth/token", async (c) => {
    if (oauthCfg.mode !== "proxy") {
      return c.json({ error: "unsupported_operation" }, 404);
    }

    const contentType = c.req.header("content-type") ?? "";
    let body: Record<string, string> = {};
    if (contentType.includes("application/json")) {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") body[k] = v;
      }
    } else {
      const params = new URLSearchParams(await c.req.text());
      for (const [k, v] of params.entries()) body[k] = v;
    }

    const basic = parseBasicClientAuth(c.req.header("authorization"));
    const clientId = basic?.clientId ?? body.client_id;
    const clientSecret = basic?.clientSecret ?? body.client_secret;

    try {
      const tokenResponse = await exchangeOAuthToken(deps.store, oauthCfg, {
        grantType: body.grant_type ?? "",
        code: body.code,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
        refreshToken: body.refresh_token,
        clientId,
        clientSecret,
        resource: body.resource,
      });
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");
      return c.json(tokenResponse, 200);
    } catch (error) {
      if (isCloudError(error)) {
        const oauthError =
          error.status === 401
            ? "invalid_client"
            : error.message.startsWith("unsupported_grant_type")
              ? "unsupported_grant_type"
              : "invalid_grant";
        return c.json(
          { error: oauthError, error_description: error.message },
          error.status as 400 | 401,
        );
      }
      throw error;
    }
  });

  app.post("/oauth/revoke", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let token = "";
    if (contentType.includes("application/json")) {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof raw.token === "string") token = raw.token;
    } else {
      const params = new URLSearchParams(await c.req.text());
      token = params.get("token") ?? "";
    }
    await revokeOAuthToken(deps.store, token);
    return c.json({ ok: true }, 200);
  });

  // -------------------------------------------------------------------------
  // Personal Access Token (PAT) Lifecycle Endpoints
  // -------------------------------------------------------------------------

  app.get("/motion-api/tokens", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    const tokens = await listPats(deps.store, auth);
    return c.json({ tokens });
  });

  app.post("/motion-api/tokens", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    // Restrict PAT minting to browser sessions or dev bypass (prevent PAT-minting-PAT privilege loops).
    if (auth.authMethod !== "session_cookie" && auth.authMethod !== "dev_bypass") {
      return c.json(
        {
          code: "FORBIDDEN",
          error: "Personal access tokens can only be created from an interactive browser session.",
        },
        403,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ code: "INVALID_ARGUMENT", error: "Invalid JSON body" }, 400);
    }
    try {
      const created = await createPat(deps.store, auth, {
        name: typeof body.name === "string" ? body.name : "",
        scopes: Array.isArray(body.scopes) ? (body.scopes as string[]) : undefined,
        expiresInDays:
          typeof body.expiresInDays === "number" || body.expiresInDays === null
            ? (body.expiresInDays as number | null)
            : undefined,
      });
      return c.json(created, 201);
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 409 | 500);
      }
      throw error;
    }
  });

  app.delete("/motion-api/tokens/:id", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    if (auth.authMethod !== "session_cookie" && auth.authMethod !== "dev_bypass") {
      return c.json(
        {
          code: "FORBIDDEN",
          error: "Personal access tokens can only be revoked from an interactive browser session.",
        },
        403,
      );
    }
    const tokenId = c.req.param("id");
    if (!isUuid(tokenId)) {
      return c.json({ code: "INVALID_ARGUMENT", error: "Invalid token ID" }, 400);
    }
    const revoked = await revokePat(deps.store, auth, tokenId);
    if (!revoked) {
      return c.json({ code: "NOT_FOUND", error: "Token not found or already revoked" }, 404);
    }
    return c.json({ ok: true, id: tokenId });
  });

  // -------------------------------------------------------------------------
  // Connected OAuth Applications ("已连接的应用") Management
  // -------------------------------------------------------------------------

  app.get("/motion-api/connections", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    const apps = await deps.store.listConnectedApps(auth.userId);
    return c.json({
      connections: apps.map((item) => ({
        clientId: item.clientId,
        clientName: item.clientName,
        redirectHost: item.redirectUris[0]
          ? formatRedirectHostLabel(item.redirectUris[0])
          : "Unknown",
        redirectUris: item.redirectUris,
        workspaceId: item.workspaceId,
        scopes: item.scopes,
        firstAuthorizedAt: item.firstAuthorizedAt.toISOString(),
        lastUsedAt: item.lastUsedAt ? item.lastUsedAt.toISOString() : null,
        activeTokenCount: item.activeTokenCount,
      })),
    });
  });

  app.delete("/motion-api/connections/:clientId", authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    if (auth.authMethod !== "session_cookie" && auth.authMethod !== "dev_bypass") {
      return c.json(
        {
          code: "FORBIDDEN",
          error: "Connected applications can only be revoked from an interactive browser session.",
        },
        403,
      );
    }
    const clientId = c.req.param("clientId").trim();
    if (!clientId) {
      return c.json({ code: "INVALID_ARGUMENT", error: "Invalid clientId" }, 400);
    }
    const revokedTokens = await deps.store.revokeOAuthClientForUser(auth.userId, clientId);
    return c.json({ ok: true, clientId, revokedTokens }, 200);
  });

  return app;
}
