import { publicMcpUrls } from "../mcp/public-urls.ts";
import { Hono } from "hono";
import { buildCloudIntegrationInfo } from "../../shared/integration.ts";
import { cloudPhase1Tools } from "../../shared/phase1-tools.ts";
import { isUuid } from "../../shared/project-validation.ts";
import { VERSION } from "../../shared/version.ts";
import {
  type AmrIdentityClient,
  amrIdentityCacheKey,
  isAmrOneTapError,
} from "../auth/amr-identity.ts";
import { getAuthContext, type AuthEnv } from "../auth/middleware.ts";
import { buildOAuth21Config } from "../auth/oauth21.ts";
import { sessionCacheKey } from "../auth/session.ts";
import type { AuthKeyValueCache, AuthStore } from "../auth/store.ts";
import { isCloudError } from "../contracts/errors.ts";
import type { AppConfig } from "../infra/config.ts";
import {
  gatewayCallContextFromAuth,
  type PlatformModelGateway,
} from "../services/model-gateway.ts";
import { modelCatalogCacheKey } from "../services/opendesign-adapter.ts";

export interface AccountRoutesDeps {
  config: AppConfig;
  authStore: AuthStore;
  amrIdentity?: AmrIdentityClient;
  gateway: PlatformModelGateway;
  cache?: AuthKeyValueCache;
}

const billingNavigationKeys = new Set([
  "game",
  "id",
  "project",
  "task",
  "chat",
  "model",
  "template",
  "view",
  "section",
  "tab",
  "scene",
  "skill",
  "mode",
]);

// Keep reserved identifiers aligned with AMR's Studio billing return contract.
const authSegment =
  /^(?:auth|api|login|log-in|signin|sign-in|signup|sign-up|logout|log-out|signout|sign-out|oauth2?|oidc|callback|handoff|register|registration|reset-password|forgot-password|verify-email|sso)(?:$|[-_.])/i;
function validBillingIdentifier(value: string): boolean {
  return value !== "." && value !== ".." && !authSegment.test(value);
}

// Check the raw path before URL normalization. AMR authorizes the exact
// navigation parameters and checks the origin again when resolving the context.
function validMotionBillingReturn(origin: string, raw: string): boolean {
  if (raw.length > 512 || !origin.startsWith("https://") || !raw.startsWith(origin + "/"))
    return false;
  const path = raw.slice(origin.length);
  if (/[^A-Za-z0-9_.?=&/-]/.test(path)) return false;
  const match =
    /^\/studio\/motion(?:\/editor\/([A-Za-z0-9_.-]+))?\/?(?:\?[A-Za-z]+=[A-Za-z0-9_.-]+(?:&[A-Za-z]+=[A-Za-z0-9_.-]+)*)?$/.exec(
      path,
    );
  if (!match || (match[1] && !validBillingIdentifier(match[1]))) return false;
  const params = new URL(raw).searchParams;
  for (const [key, value] of params) {
    if (params.getAll(key).length !== 1 || !validBillingIdentifier(value)) return false;
    if (key === "billingReturn" ? value !== "1" : !billingNavigationKeys.has(key)) return false;
  }
  return true;
}

/**
 * Hono routes mounted at `/motion-api/account`.
 * Exposes cloud user identity, workspace switcher, OpenDesign billing/console link,
 * and Streamable HTTP `/mcp` integration metadata.
 */
export function createAccountRoutes(deps: AccountRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const consoleUrl = deps.config.OPENDESIGN_CONSOLE_URL;
  const oauthCfg = buildOAuth21Config(deps.config);
  const mcpUrls = publicMcpUrls(deps.config.APP_PUBLIC_ORIGIN, deps.config.MOTION_PUBLIC_BASE_PATH);

  app.get("/summary", async (c) => {
    try {
      const auth = getAuthContext(c);
      const refresh = c.req.query("refresh") === "true";
      const gatewayCtx = gatewayCallContextFromAuth(auth, { signal: c.req.raw.signal });
      const [user, activeWorkspace, workspaces, billing, availableModels] = await Promise.all([
        deps.authStore.findUserById(auth.userId),
        deps.authStore.findWorkspaceById(auth.workspaceId),
        deps.authStore.listUserWorkspaces(auth.userId),
        deps.gateway.getBillingSummary
          ? deps.gateway.getBillingSummary(gatewayCtx, { refresh, includeQuota: true })
          : Promise.resolve(null),
        deps.gateway.listMediaModels(gatewayCtx, { refresh }).catch(() => null),
      ]);

      return c.json({
        authenticated: true,
        authMode: auth.authMode,
        authMethod: auth.authMethod,
        upgradeHandoffEnabled: Boolean(
          deps.config.AUTH_MODE === "oidc" && deps.amrIdentity?.isOneTapConfigured(),
        ),
        consoleUrl,
        user: {
          id: auth.userId,
          appUserId: user?.appUserId ?? auth.appUserId ?? null,
          email: user?.email ?? auth.email ?? null,
          displayName: user?.displayName ?? auth.displayName ?? "User",
          avatarUrl: user?.avatarUrl ?? null,
          planTier: billing?.plan ?? user?.planTier ?? null,
        },
        activeWorkspace: activeWorkspace
          ? {
              id: activeWorkspace.id,
              slug: activeWorkspace.slug,
              name: activeWorkspace.name,
              role: auth.role,
              externalWorkspaceId: activeWorkspace.externalWorkspaceId,
            }
          : {
              id: auth.workspaceId,
              slug: "workspace",
              name: "Workspace",
              role: auth.role,
              externalWorkspaceId: auth.externalWorkspaceId ?? null,
            },
        workspaces,
        billing: billing ?? {
          plan: "cloud",
          mediaEntitlement: "unknown",
          unavailable: true,
        },
        ...(billing?.errorStatus ? { billingError: { status: billing.errorStatus } } : {}),
        modelGateway: {
          provider: deps.gateway.providerId,
          mode: deps.gateway.mode,
          ...(availableModels !== null ? { availableModelCount: availableModels.length } : {}),
        },
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 500);
      }
      throw error;
    }
  });

  app.post("/billing-context", async (c) => {
    const auth = getAuthContext(c);
    const site = c.get("mergedSite");
    const hash = c.get("sessionTokenHash");
    if (
      !site ||
      !hash ||
      auth.authMode !== "oidc" ||
      auth.authMethod !== "session_cookie" ||
      !auth.sessionId ||
      c.req.raw.headers.has("authorization")
    )
      return c.json({ code: "FORBIDDEN" }, 403);

    let body: Record<string, unknown> | null;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ code: "INVALID_ARGUMENT" }, 400);
    }
    const { expectedAppUserId, expectedWorkspaceId, billingReturnTo } = body ?? {};
    if (
      !body ||
      Object.keys(body).length !== 3 ||
      !/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? "") ||
      typeof expectedAppUserId !== "string" ||
      !/^\S{1,128}$/.test(expectedAppUserId) ||
      typeof expectedWorkspaceId !== "string" ||
      !isUuid(expectedWorkspaceId) ||
      typeof billingReturnTo !== "string" ||
      !validMotionBillingReturn(site.origin, billingReturnTo)
    )
      return c.json({ code: "INVALID_ARGUMENT" }, 400);

    const { authUserId, appUserId, workspaceId, externalWorkspaceId } = auth;
    if (!appUserId || !authUserId || !externalWorkspaceId || auth.amrWorkspaceRole !== "owner")
      return c.json({ code: "FORBIDDEN" }, 403);
    // A cached session may still describe the previous workspace. Read the
    // active session and local mapping again before returning a usable context.
    const stillActive = async () => {
      const session = await deps.authStore.findActiveSessionByTokenHash(hash);
      if (
        !session ||
        session.id !== auth.sessionId ||
        session.userId !== auth.userId ||
        session.workspaceId !== workspaceId
      )
        return false;
      const member = await deps.authStore.findMembership(workspaceId, auth.userId);
      return (
        member?.user.oidcSub === authUserId &&
        member.user.appUserId === appUserId &&
        member.workspace.externalWorkspaceId === externalWorkspaceId
      );
    };
    try {
      if (
        expectedAppUserId !== appUserId ||
        expectedWorkspaceId !== workspaceId ||
        !(await stillActive())
      )
        return c.json({ code: "IDENTITY_CONFLICT" }, 409);
      if (!deps.amrIdentity) return c.json({ code: "BILLING_UNAVAILABLE" }, 503);
      const billingReturnContext = await deps.amrIdentity.createBillingContext({
        authUserId,
        appUserId,
        workspaceId: externalWorkspaceId,
        billingReturnTo,
      });
      if (!(await stillActive())) return c.json({ code: "IDENTITY_CONFLICT" }, 409);
      return c.json({ appUserId, workspaceId, externalWorkspaceId, billingReturnContext });
    } catch (error) {
      if (isAmrOneTapError(error)) {
        if (error.status === 400) return c.json({ code: "INVALID_ARGUMENT" }, 400);
        if (error.status === 403) return c.json({ code: "FORBIDDEN" }, 403);
        if (error.status === 409) return c.json({ code: "IDENTITY_CONFLICT" }, 409);
      }
      return c.json({ code: "BILLING_UNAVAILABLE" }, 503);
    }
  });

  app.get("/resolution-cap", (c) => {
    getAuthContext(c);
    // The mounted asset composer treats null as no resolution cap for any model.
    c.header("Cache-Control", "no-store");
    return c.json({ cap: null });
  });

  app.get("/workspaces", async (c) => {
    const auth = getAuthContext(c);
    const workspaces = await deps.authStore.listUserWorkspaces(auth.userId);
    return c.json({
      activeWorkspaceId: auth.workspaceId,
      workspaces,
    });
  });

  app.post("/workspaces/switch", async (c) => {
    const auth = getAuthContext(c);
    if (auth.authMethod !== "session_cookie" || !auth.sessionId) {
      return c.json(
        {
          code: "FORBIDDEN",
          error: "Workspace switching requires an interactive browser cookie session.",
        },
        403,
      );
    }

    const body = (await c.req.json().catch(() => null)) as { workspaceId?: unknown } | null;
    const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId : "";
    if (!isUuid(workspaceId)) {
      return c.json({ code: "INVALID_ARGUMENT", error: "workspaceId must be a valid UUID" }, 400);
    }

    const membership = await deps.authStore.findMembership(workspaceId, auth.userId);
    if (!membership) {
      return c.json(
        { code: "WORKSPACE_FORBIDDEN", error: "You do not belong to the requested workspace." },
        403,
      );
    }

    await deps.authStore.updateSessionWorkspace(auth.sessionId, workspaceId);
    const sessionTokenHash = c.get("sessionTokenHash");
    if (deps.cache) {
      const targetExternalWorkspaceId = membership.workspace.externalWorkspaceId ?? null;
      const keysToEvict = new Set<string>();
      if (sessionTokenHash) {
        keysToEvict.add(sessionCacheKey(sessionTokenHash));
      }
      if (auth.authUserId) {
        keysToEvict.add(amrIdentityCacheKey(auth.authUserId, auth.externalWorkspaceId));
        keysToEvict.add(amrIdentityCacheKey(auth.authUserId, targetExternalWorkspaceId));
      }
      keysToEvict.add(
        modelCatalogCacheKey({
          externalWorkspaceId: auth.externalWorkspaceId,
          appUserId: auth.appUserId,
          amrWorkspaceMemberId: auth.amrWorkspaceMemberId,
          externalUserId: auth.authUserId,
        }),
      );
      keysToEvict.add(
        modelCatalogCacheKey({
          externalWorkspaceId: targetExternalWorkspaceId,
          appUserId: auth.appUserId,
          externalUserId: auth.authUserId,
        }),
      );
      await Promise.all([...keysToEvict].map((key) => deps.cache!.del(key)));
    }

    return c.json({
      ok: true,
      activeWorkspace: {
        id: membership.workspace.id,
        slug: membership.workspace.slug,
        name: membership.workspace.name,
        role: membership.role,
        externalWorkspaceId: membership.workspace.externalWorkspaceId ?? null,
      },
    });
  });

  app.get("/integration", (c) => {
    const auth = getAuthContext(c);
    const info = buildCloudIntegrationInfo({
      publicOrigin: mcpUrls.studioUrl,
      serviceUrl: mcpUrls.serviceUrl,
      gamePlayOrigin: deps.config.GAME_PLAY_PUBLIC_ORIGIN,
      version: VERSION,
      workspaceId: auth.workspaceId,
      authMode: deps.config.AUTH_MODE,
      oauth2Enabled: true,
      patEnabled: true,
      authorizationServerUrl: oauthCfg.issuer,
      resourceMetadataUrl: oauthCfg.resourceMetadataUrl,
      tools: cloudPhase1Tools(mcpUrls.serviceUrl).map((tool) => ({
        name: tool.name,
        description: tool.description,
      })),
    });
    return c.json(info);
  });

  return app;
}
