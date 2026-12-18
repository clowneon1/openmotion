import type { Hono } from "hono";
import { OD_SILENT_SIGNIN_COMPLETE_PATH } from "../../shared/od-silent-signin.ts";
import { resolveBrowserAuthHost, type BrowserAuthHost } from "./hosts.ts";
import type { AuthEnv, AuthMiddlewareDeps } from "./middleware.ts";
import { OidcService, oidcConfigFromAppConfig } from "./oidc.ts";
import { authCookies } from "./session.ts";
import { signInAttempts } from "./sign-in-attempts.ts";
import { InMemoryAuthCache, assertSafeReturnTo } from "./store.ts";

/** Browser sign-in settings for the primary host, trusted additional hosts and the merged Studio origin. */
export function createBrowserFlows(deps: AuthMiddlewareDeps) {
  const oidcCache = deps.cache ?? new InMemoryAuthCache();
  const { MOTION_MERGED_SITE_ORIGIN: origin, MOTION_MERGED_SITE_AUTH_PREFIX: prefix } = deps.config;
  function browserFlow(config: AuthMiddlewareDeps["config"], merged: boolean) {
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
  return { studio, flow };
}

/** Registers the Studio gateway, browser-host and canonical OAuth origin guards in order. */
export function mountBrowserHostGuards(
  app: Hono<AuthEnv>,
  config: AuthMiddlewareDeps["config"],
  studio: { base: string } | null,
): void {
  if (studio) {
    app.use("*", async (c, next) => {
      const host = resolveBrowserAuthHost(config, c.req.raw);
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
    const host = resolveBrowserAuthHost(config, c.req.raw);
    if (!host) return c.json({ code: "FORBIDDEN", error: "Untrusted browser host" }, 403);
    c.set("browserAuthHost", host);
    await next();
  });
  // OAuth resource and issuer metadata remain canonical; alternate hosts are for browser sign-in.
  app.use("/oauth/authorize", async (c, next) => {
    const host = resolveBrowserAuthHost(config, c.req.raw);
    if (!host || host.additional)
      return c.json(
        { error: "access_denied", error_description: "Use the canonical OAuth origin" },
        403,
      );
    await next();
  });
}
