import assert from "node:assert/strict";
import { it } from "node:test";
import { AmrIdentityClient, createBrowserSession } from "../../src/auth/index.ts";
import { motionHttpPaths } from "../../src/openapi/paths.ts";
import { createApiFixture } from "./api-app.fixture.ts";

const origin = "https://studio.example.test";
const path = motionHttpPaths.billingContext;
const billingReturnTo = origin + "/studio/motion/editor/project-1?billingReturn=1";
const appUserId = "app-alice";
const externalWorkspaceId = "amr-team";
const context = "studio_v1_opaque";

async function fixture(role = "owner") {
  const requests: unknown[] = [];
  const response = { appUserId, workspaceId: externalWorkspaceId, billingReturnContext: context };
  const upstream = { status: 200, beforeReply: async () => {} };
  const amrIdentity = new AmrIdentityClient({
    apiUrl: "https://identity.example.test",
    internalToken: "fixture",
    oneTapApiUrl: "https://issuer.example.test",
    oneTapInternalToken: "fixture-issuer",
    logger: { warn() {} },
    fetcher: async (url, init) => {
      if (init?.method === "GET") {
        return Response.json({
          active: true,
          status: "active",
          authUserId: "alice",
          appUserId,
          workspace: {
            workspaceId: externalWorkspaceId,
            workspaceName: "Team",
            workspaceType: "team",
            workspaceMemberId: "member-1",
            role,
            lifecycleState: "active",
            effectiveWriteAccess: "writable",
          },
        });
      }
      assert.equal(init?.redirect, "error");
      requests.push({ url, body: JSON.parse(String(init?.body)) });
      assert.equal(new Headers(init?.headers).get("x-internal-token"), "fixture-issuer");
      await upstream.beforeReply();
      return Response.json(response, { status: upstream.status });
    },
  });
  const { app, authStore } = createApiFixture({
    config: {
      AUTH_MODE: "oidc",
      APP_PUBLIC_ORIGIN: "https://legacy.example.test",
      MOTION_PUBLIC_BASE_PATH: "/motion/_svc",
      AUTH_COOKIE_PREFIX: "omm_",
      TRUST_PROXY_HOPS: "1",
      MOTION_MERGED_SITE_ORIGIN: origin,
    },
    deps: { amrIdentity },
  });
  const member = await authStore.projectAmrUserAndWorkspace({
    oidcSub: "alice",
    appUserId,
    displayName: "Alice",
    externalWorkspaceId,
    workspaceName: "Team",
    role: "owner",
  });
  const workspaceId = member.workspace.id;
  const session = await createBrowserSession(authStore, { userId: member.user.id, workspaceId });
  const headers = {
    "x-od-public-origin": origin,
    origin,
    "content-type": "application/json",
    cookie: "omm_session=" + session.token,
  };
  const input = { expectedAppUserId: appUserId, expectedWorkspaceId: workspaceId, billingReturnTo };
  const post = (data = {}, extra = {}) =>
    app.request(path, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ ...input, ...data }),
    });
  return { app, post, requests, upstream, response, workspaceId, session, authStore, headers };
}

it("binds the active local workspace to the AMR owner without creating a login ticket", async () => {
  const { post, requests, workspaceId } = await fixture();
  const res = await post();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(res.headers.get("location"), null);
  assert.deepEqual(await res.json(), {
    appUserId,
    workspaceId,
    externalWorkspaceId,
    billingReturnContext: context,
  });
  assert.deepEqual(requests, [
    {
      url: "https://issuer.example.test/api/internal/auth/billing-context",
      body: { authUserId: "alice", appUserId, workspaceId: externalWorkspaceId, billingReturnTo },
    },
  ]);
});

it("rejects non-browser, non-owner, stale and unsafe requests before issuance", async () => {
  const { app, post, requests, headers } = await fixture();
  assert.equal((await post({}, { cookie: "" })).status, 401);
  assert.equal((await post({}, { origin: "https://evil.test" })).status, 403);
  assert.equal((await post({}, { authorization: "Bearer invalid" })).status, 401);
  assert.equal(
    (
      await app.request(path, {
        method: "POST",
        headers: { cookie: headers.cookie, origin: "https://legacy.example.test" },
      })
    ).status,
    403,
  );
  assert.equal((await post({ externalWorkspaceId })).status, 400);
  assert.equal((await post({ expectedAppUserId: "other" })).status, 409);
  assert.equal((await post({ expectedWorkspaceId: crypto.randomUUID() })).status, 409);
  assert.equal((await post({ expectedWorkspaceId: externalWorkspaceId })).status, 400);
  for (const target of [
    origin + ".invalid/studio/motion",
    origin + "/studio/game/",
    origin + "/studio/motion/?next=auth",
    origin + "/studio/motion/?project=a&project=b",
    origin + "/studio/motion/?billingReturn=0",
    origin + "/studio/_api/motion",
    origin + "/studio/motion/../motion",
    billingReturnTo + "#fragment",
    origin + "/studio/motion/editor/%2Flogin",
    origin + "/studio/motion/editor/..",
    origin + "/studio/motion/editor/Login",
    origin + "/studio/motion/editor/oauth2-handoff",
    origin + "/studio/motion/?project=AUTH.foo",
    origin + "/studio/motion/?id=callback_1",
    origin + "/studio/motion/?redirect=https://outside.test",
    null,
  ])
    assert.equal((await post({ billingReturnTo: target })).status, 400);
  assert.equal(requests.length, 0);
  for (const role of ["admin", "member"]) {
    const denied = await fixture(role);
    assert.equal((await denied.post()).status, 403);
    assert.equal(denied.requests.length, 0);
  }
});

it("fails closed on an upstream mismatch, outage, revocation or concurrent switch", async () => {
  const { post, upstream, response, session, authStore, requests } = await fixture();
  for (const status of [400, 403, 409, 503]) {
    upstream.status = status;
    const res = await post();
    assert.equal(res.status, status);
    assert.ok(!(await res.text()).includes(context));
  }
  upstream.status = 200;
  response.workspaceId = "wrong-workspace";
  assert.equal((await post()).status, 409);
  response.workspaceId = externalWorkspaceId;
  response.billingReturnContext = "not a context";
  assert.equal((await post()).status, 503);
  response.billingReturnContext = context;
  upstream.beforeReply = async () => {
    await authStore.updateSessionWorkspace(session.sessionId, crypto.randomUUID());
  };
  assert.equal((await post()).status, 409);
  const count = requests.length;
  assert.equal((await post()).status, 409);
  assert.equal(requests.length, count);
});

it("accepts the gateway public Host and drops the result on session revocation", async () => {
  const { app, session, headers, workspaceId, authStore, upstream } = await fixture();
  const viaHost = new Headers(headers);
  viaHost.delete("x-od-public-origin");
  viaHost.set("host", new URL(origin).host);
  const send = () =>
    app.request(path, {
      method: "POST",
      headers: viaHost,
      body: JSON.stringify({
        expectedAppUserId: appUserId,
        expectedWorkspaceId: workspaceId,
        billingReturnTo,
      }),
    });
  assert.equal((await send()).status, 200);
  upstream.beforeReply = async () => {
    await authStore.revokeSessionById(session.sessionId);
  };
  assert.equal((await send()).status, 409);
});

it("marks early session and origin rejections as no-store", async () => {
  const { post, requests } = await fixture();
  for (const [extra, status] of [
    [{ cookie: "" }, 401],
    [{ origin: "" }, 403],
    [{ "sec-fetch-site": "cross-site" }, 403],
    [{ "x-od-public-origin": "https://evil.test" }, 403],
  ] as const) {
    const res = await post({}, extra);
    assert.equal(res.status, status);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  }
  assert.equal(requests.length, 0);
});

for (const phase of ["before", "after"] as const) {
  it(`withholds the context when session storage fails ${phase} issuance`, async () => {
    const { post, requests, authStore } = await fixture();
    assert.equal((await post()).status, 200); // Warm the browser session cache.
    requests.length = 0;
    const read = authStore.findActiveSessionByTokenHash.bind(authStore);
    let reads = 0;
    const failAt = phase === "before" ? 1 : 2;
    authStore.findActiveSessionByTokenHash = async (hash) => {
      if (++reads === failAt) throw new Error("session store unavailable");
      return read(hash);
    };
    const res = await post();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { code: "BILLING_UNAVAILABLE" });
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(requests.length, failAt - 1);
  });
}
