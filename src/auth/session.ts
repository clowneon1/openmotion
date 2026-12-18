import type { AppConfig } from "../infra/config.ts";
import { createHmac } from "node:crypto";
import { ONE_TAP_CHALLENGE_TTL_SEC } from "../../shared/one-tap-diagnostics.ts";
import type { AuthContext, AuthMode } from "../contracts/auth.ts";
import { CloudError } from "../contracts/errors.ts";
import { isUuid } from "../../shared/project-validation.ts";
import {
  randomBase64Url,
  roleAllowedScopes,
  sha256Hex,
  type AuthKeyValueCache,
  type AuthStore,
} from "./store.ts";

// Match the AMR internal One Tap challenge lifetime (AMR #1447).
export const ONETAP_CTX_TTL_SEC = ONE_TAP_CHALLENGE_TTL_SEC;
export const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const SESSION_CACHE_TTL_SEC = 60;

export function sessionCookieName(config: Pick<AppConfig, "AUTH_COOKIE_PREFIX">): string {
  return `${config.AUTH_COOKIE_PREFIX}session`;
}

type BrowserConfig = Pick<AppConfig, "AUTH_COOKIE_PREFIX" | "MOTION_PUBLIC_BASE_PATH">;

export function signInBinding(config: BrowserConfig, cookies: Record<string, string>): string {
  const intent = cookies[config.AUTH_COOKIE_PREFIX + "oidc_intent"] ?? "";
  const explicit = cookies[sessionCookieName(config)] ?? "";
  return sha256Hex(JSON.stringify([intent, explicit]));
}

// Late silent responses must never overwrite the interactive session. After a switch or
// logout the browser looks up a different suffix, even if responses arrive out of order.
export function silentSessionName(config: BrowserConfig, cookies: Record<string, string>): string {
  return config.AUTH_COOKIE_PREFIX + "sso_session_" + signInBinding(config, cookies).slice(0, 16);
}

export function readBrowserSession(
  config: BrowserConfig,
  cookies: Record<string, string>,
  merged = false,
) {
  if (config.MOTION_PUBLIC_BASE_PATH || merged) {
    const silent = cookies[silentSessionName(config, cookies)];
    if (silent) return silent;
  }
  return cookies[sessionCookieName(config)];
}

export function authCookies(config: Pick<AppConfig, "AUTH_COOKIE_PREFIX" | "AUTH_COOKIE_PATH">) {
  const { AUTH_COOKIE_PREFIX: prefix, AUTH_COOKIE_PATH: path } = config;
  const challengePrefix = `${prefix}onetap_ctx_`;
  return {
    SESSION_COOKIE_NAME: sessionCookieName(config),
    OIDC_INTENT_COOKIE_NAME: `${prefix}oidc_intent`,
    OIDC_TX_COOKIE_NAME: `${prefix}oidc_tx`,
    ONETAP_CTX_COOKIE_NAME: `${prefix}onetap_ctx`,
    ONETAP_CTX_COOKIE_PREFIX: challengePrefix,
    DESKTOP_OIDC_CTX_COOKIE_NAME: `${prefix}desktop_oidc_ctx`,
    AUTH_ATTR_COOKIE_NAME: `${prefix}auth_attr`,
    oneTapChallengeCookieName: (id: string) => challengePrefix + sha256Hex(id).slice(0, 16),
    silentSignInCookieName: (state: string) =>
      `${prefix}oidc_silent_${sha256Hex(state).slice(0, 16)}`,
    serializeCookie: (
      name: string,
      value: string,
      options: Parameters<typeof serializeCookie>[2],
    ) => serializeCookie(name, value, { ...options, path: path ?? options.path }),
    clearCookie: (name: string, secure: boolean, legacyPath: string) =>
      clearCookie(name, secure, path ?? legacyPath),
  };
}

// Compatibility exports for callers using the original deployment defaults.
export const {
  SESSION_COOKIE_NAME,
  OIDC_TX_COOKIE_NAME,
  ONETAP_CTX_COOKIE_NAME,
  DESKTOP_OIDC_CTX_COOKIE_NAME,
  oneTapChallengeCookieName,
} = authCookies({ AUTH_COOKIE_PREFIX: "om_" });

export function oneTapRevokedBindingCacheKey(bindingHash: string): string {
  return `om:onetap:revoked-binding:${bindingHash}`;
}

export function oneTapUserLogoutEpochCacheKey(userId: string): string {
  return `om:onetap:logout-user:${userId}`;
}

export function oneTapSessionBindingCacheKey(tokenHash: string): string {
  return `om:onetap:session-binding:${tokenHash}`;
}

/** AMR Motion session proof stored for a browser session; required to mint a billing handoff ticket. */
export function oneTapSessionProofCacheKey(tokenHash: string): string {
  return `om:amr:session-proof:${tokenHash}`;
}

export function oidcIdTokenCacheKey(rawSessionToken: string): string {
  return `oidc:id_token:${sha256Hex(rawSessionToken)}`;
}

/**
 * Marks a desktop-client session whose logout must also end the upstream OpenDesign session (OPEND-5726).
 * Hosted Studio browser sessions never carry it: signing out of a sub-product keeps the OpenDesign website
 * signed in (OPEND-6189 REQ-03).
 */
export function oidcEndSessionOnLogoutCacheKey(rawSessionToken: string): string {
  return `oidc:end_session_on_logout:${sha256Hex(rawSessionToken)}`;
}

export function isHttpsOrigin(origin: string): boolean {
  try {
    return new URL(origin).protocol === "https:";
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader: string | null | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

export function serializeCookie(
  name: string,
  value: string,
  options: {
    httpOnly?: boolean;
    secure: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    path?: string;
    maxAgeSec?: number;
  },
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? "/"}`];
  if (options.maxAgeSec !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`);
  }
  if (options.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function clearCookie(name: string, secure: boolean, path = "/"): string {
  const parts = [
    `${name}=`,
    `Path=${path}`,
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function sessionCacheKey(tokenHash: string): string {
  return `om:auth:session:${tokenHash}`;
}

export interface CreatedBrowserSession {
  sessionId: string;
  token: string;
  tokenHash: string;
  csrfToken: string;
  expiresAt: Date;
}

/**
 * Create an authoritative browser session row in PG `auth_sessions`.
 */
export async function createBrowserSession(
  store: AuthStore,
  input: {
    userId: string;
    workspaceId: string;
    ttlSec?: number;
  },
): Promise<CreatedBrowserSession> {
  const token = randomBase64Url(32);
  const csrfToken = randomBase64Url(32);
  const tokenHash = sha256Hex(token);
  const csrfTokenHash = sha256Hex(csrfToken);
  const ttlSec = input.ttlSec ?? DEFAULT_SESSION_TTL_SEC;
  const expiresAt = new Date(Date.now() + ttlSec * 1000);

  const row = await store.createSession({
    userId: input.userId,
    workspaceId: input.workspaceId,
    tokenHash,
    csrfTokenHash,
    expiresAt,
  });

  return {
    sessionId: row.id,
    token,
    tokenHash,
    csrfToken,
    expiresAt: row.expiresAt,
  };
}

interface CachedSessionPayload {
  id: string;
  userId: string;
  workspaceId: string;
  csrfTokenHash: string;
  expiresAtMs: number;
}

export interface ResolvedBrowserSession {
  auth: AuthContext;
  csrfTokenHash: string;
  tokenHash: string;
  expiresAt: Date;
}

/**
 * Resolve a browser `om_session` cookie authoritatively from PG `auth_sessions`
 * (with optional short-lived Redis lookup cache invalidated on revoke/switch).
 */
export async function resolveBrowserSession(
  store: AuthStore,
  rawToken: string,
  options: {
    authMode: AuthMode;
    requestedWorkspaceId?: string | null;
    cache?: AuthKeyValueCache;
  },
): Promise<ResolvedBrowserSession | null> {
  if (!rawToken || rawToken.length < 24 || rawToken.length > 256) return null;
  return resolveBrowserSessionByHash(store, sha256Hex(rawToken), options);
}

/** Only for server-side lookups. A token hash is never a browser credential. */
export async function resolveBrowserSessionByHash(
  store: AuthStore,
  tokenHash: string,
  options: Parameters<typeof resolveBrowserSession>[2],
): Promise<ResolvedBrowserSession | null> {
  const cacheKey = sessionCacheKey(tokenHash);

  // Enforce One Tap logout revocation even if /auth/logout completed after
  // POST /auth/one-tap finished its final pre-response barrier check.
  if (options.cache) {
    const rawBinding = await options.cache.get(oneTapSessionBindingCacheKey(tokenHash));
    if (rawBinding) {
      let bindingHash: string | undefined;
      try {
        const parsedBinding = JSON.parse(rawBinding) as { bindingHash?: string };
        bindingHash = parsedBinding.bindingHash;
      } catch {
        // Malformed binding record cannot be trusted; treat as unparseable.
      }
      if (bindingHash) {
        // Read revocation marker OUTSIDE try/catch so Redis read failures fail closed.
        const revokedMarker = await options.cache.get(oneTapRevokedBindingCacheKey(bindingHash));
        if (revokedMarker) {
          // Revoke DB session and evict session cache without swallowing errors.
          // Retain oneTapSessionBindingCacheKey until its full 7-day session TTL
          // expires so a cached or retried session can NEVER resurrect after logout.
          await store.revokeSessionByTokenHash(tokenHash);
          await options.cache.del(cacheKey);
          await options.cache.del(oneTapSessionProofCacheKey(tokenHash)).catch(() => {});
          return null;
        }
      }
    }
  }

  let sessionMeta: CachedSessionPayload | null = null;
  // An old cache hit can race a sibling logout on another API replica.
  if (options.cache && !store.sessionLineageEnabled) {
    const cached = await options.cache.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as CachedSessionPayload;
        if (parsed.expiresAtMs > Date.now()) {
          sessionMeta = parsed;
        } else {
          await options.cache.del(cacheKey);
        }
      } catch {
        await options.cache.del(cacheKey);
      }
    }
  }

  if (!sessionMeta) {
    const row = await store.findActiveSessionByTokenHash(tokenHash);
    if (!row) return null;
    sessionMeta = {
      id: row.id,
      userId: row.userId,
      workspaceId: row.workspaceId,
      csrfTokenHash: row.csrfTokenHash,
      expiresAtMs: row.expiresAt.getTime(),
    };
    if (options.cache && !store.sessionLineageEnabled) {
      const remainingSec = Math.floor((sessionMeta.expiresAtMs - Date.now()) / 1000);
      if (remainingSec > 0) {
        await options.cache.set(
          cacheKey,
          JSON.stringify(sessionMeta),
          Math.min(SESSION_CACHE_TTL_SEC, remainingSec),
        );
      }
    }
    if (
      !store.sessionLineageEnabled ||
      Date.now() - row.lastSeenAt.getTime() >= SESSION_CACHE_TTL_SEC * 1000
    ) {
      void store.touchSession(row.id).catch(() => {});
    }
  }

  let targetWorkspaceId = sessionMeta.workspaceId;
  if (options.requestedWorkspaceId) {
    if (!isUuid(options.requestedWorkspaceId)) {
      throw new CloudError("INVALID_ARGUMENT", "Invalid X-OpenMotion-Workspace-Id header", {
        status: 400,
      });
    }
    targetWorkspaceId = options.requestedWorkspaceId;
  }

  const membership = await store.findMembership(targetWorkspaceId, sessionMeta.userId);
  if (!membership) {
    if (options.requestedWorkspaceId && options.requestedWorkspaceId !== sessionMeta.workspaceId) {
      throw new CloudError(
        "WORKSPACE_FORBIDDEN",
        "You do not have access to the requested workspace.",
        { status: 403 },
      );
    }
    return null;
  }

  return {
    auth: {
      workspaceId: membership.workspace.id,
      userId: membership.user.id,
      role: membership.role,
      scopes: [...roleAllowedScopes(membership.role)],
      authMode: options.authMode,
      authMethod: "session_cookie",
      entry: "web",
      externalWorkspaceId: membership.workspace.externalWorkspaceId,
      authUserId: membership.user.oidcSub,
      appUserId: membership.user.appUserId ?? null,
      sessionId: sessionMeta.id,
      email: membership.user.email,
      displayName: membership.user.displayName,
      avatarUrl: membership.user.avatarUrl,
    },
    csrfTokenHash: sessionMeta.csrfTokenHash,
    tokenHash,
    expiresAt: new Date(sessionMeta.expiresAtMs),
  };
}

export async function revokeBrowserSession(
  store: AuthStore,
  input: { sessionId?: string; rawToken?: string; tokenHash?: string },
  cache?: AuthKeyValueCache,
): Promise<boolean> {
  const tokenHash = input.tokenHash ?? (input.rawToken ? sha256Hex(input.rawToken) : undefined);
  let revoked = false;
  if (tokenHash) {
    revoked = await store.revokeSessionByTokenHash(tokenHash);
    if (cache) {
      await cache.del(sessionCacheKey(tokenHash));
      await cache.del(oneTapSessionBindingCacheKey(tokenHash)).catch(() => {});
    }
  } else if (input.sessionId) {
    revoked = await store.revokeSessionById(input.sessionId);
  }
  return revoked;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

/**
 * CSRF defense for cookie-authenticated mutations.
 * Requires `Origin` to match the configured browser origin exactly (never `'null'` or foreign origin).
 * If `Origin` is omitted by a browser, falls back to `Sec-Fetch-Site: same-origin` or matching `Referer`.
 */
export function verifyCsrfOrigin(request: Request, publicOrigin: string, strict = false): boolean {
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicOrigin).origin;
  } catch {
    return false;
  }

  const originHeader = request.headers.get("origin");
  if (strict) {
    const site = request.headers.get("sec-fetch-site");
    return originHeader === expectedOrigin && (site === null || site === "same-origin");
  }
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") return false;
    try {
      return new URL(trimmed).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "same-origin") {
    return true;
  }

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  return false;
}

/** Server-only HMAC key that binds upgrade-handoff retry URLs to the originating browser session. */
export function resolveTrackingAttestationSecret(config: {
  SESSION_SECRET?: string;
  APP_PUBLIC_ORIGIN: string;
}): string {
  const base = config.SESSION_SECRET?.trim() || `om-dev-track-att:${config.APP_PUBLIC_ORIGIN}`;
  return createHmac("sha256", base)
    .update("openmotion:tracking-attestation:v1", "utf8")
    .digest("hex");
}
