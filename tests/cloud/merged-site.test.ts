import assert from "node:assert/strict";
import { it } from "node:test";
import { InMemoryAuthCache, OidcService, oidcConfigFromAppConfig } from "../../src/auth/index.ts";
import { motionHttpPaths } from "../../src/openapi/paths.ts";
import { resolveApiCorsAllowedOrigins } from "../../src/entrypoints/api.ts";
import { BUILTIN_TEMPLATES } from "../../src/services/builtin-template-source.ts";
import { PrismMotionCatalog } from "../../src/services/prism-motion-catalog.ts";
import { createApiFixture } from "./api-app.fixture.ts";
import { makeVelaConfig, signHs256Jwt, VELA_ISSUER } from "./oidc.fixture.ts";

const studio = "https://studio.example.test";
const prefix = "/studio/_api/motion";
const legacy = "https://apps.example.test";
const mounted = {
  AUTH_MODE: "oidc",
  APP_PUBLIC_ORIGIN: legacy,
  MOTION_PUBLIC_BASE_PATH: "/motion/_svc",
  AUTH_COOKIE_PREFIX: "omm_",
  TRUST_PROXY_HOPS: "1",
};
const gateway = { "x-od-public-origin": studio };
const enabled = { ...mounted, MOTION_MERGED_SITE_ORIGIN: studio };

function fixture(config: Record<string, string> = enabled) {
  const authCache = new InMemoryAuthCache();
  const exchanged: (string | null)[] = [];
  const oidc = new OidcService(
    {
      ...oidcConfigFromAppConfig(makeVelaConfig(config)),
      discovery: {
        issuer: VELA_ISSUER,
        authorization_endpoint: VELA_ISSUER + "/authorize",
        token_endpoint: VELA_ISSUER + "/token",
        id_token_signing_alg_values_supported: ["HS256"],
      },
      fetcher: async (_, init) => {
        const form = new URLSearchParams(String(init?.body));
        exchanged.push(form.get("redirect_uri"));
        return Response.json({
          id_token: await signHs256Jwt({ sub: "fixture", nonce: form.get("code") }),
          access_token: "opaque",
          token_type: "Bearer",
        });
      },
    },
    authCache,
  );
  const { app } = createApiFixture({ config, deps: { oidc, authCache } });
  async function start(headers: Record<string, string>, returnTo: string, silent = false) {
    const query = new URLSearchParams({ returnTo, ...(silent && { prompt: "none" }) });
    const res = await app.request("/auth/login?" + query, { headers });
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get("location")!);
    const callback = new URLSearchParams({
      state: url.searchParams.get("state")!,
      iss: VELA_ISSUER,
    });
    const cookie = pairs(res);
    return {
      res,
      redirect: url.searchParams.get("redirect_uri"),
      finish: (via = headers, result = "code=" + url.searchParams.get("nonce")) =>
        app.request("/auth/callback?" + callback + "&" + result, { headers: { ...via, cookie } }),
    };
  }
  return { app, start, exchanged };
}

function pairs(res: Response) {
  return res.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .join("; ");
}

function checkPath(res: Response, path: string) {
  const values = res.headers.getSetCookie();
  assert.ok(values.length);
  for (const value of values) {
    assert.equal(value.match(/; Path=([^;]+)/)?.[1], path);
    assert.match(value, /HttpOnly.*SameSite=Lax.*Secure/);
    assert.doesNotMatch(value, /Domain=/i);
  }
}

for (const merged of [false, true]) {
  it(`logs in, saves a project file and signs out on the ${merged ? "merged" : "legacy"} host`, async () => {
    const { app, start, exchanged } = fixture();
    const via = merged ? gateway : {};
    const origin = merged ? studio : legacy;
    const path = merged ? prefix : "/motion";
    const returnTo = (merged ? "/studio" : "") + "/motion/editor?item=1#clip";
    const tx = await start(via, returnTo);
    const callback = origin + (merged ? prefix : "/motion/_svc") + "/auth/callback";
    assert.equal(tx.redirect, callback);
    checkPath(tx.res, path);
    const result = await tx.finish();
    assert.deepEqual(exchanged, [callback]);
    assert.equal(result.headers.get("location"), returnTo);
    checkPath(result, path);
    const cookie = pairs(result);
    assert.match(cookie, /omm_session=./);
    const headers = { ...via, cookie, origin };
    const project = await app.request(motionHttpPaths.projectCatalog, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ title: "Mounted" }),
    });
    assert.equal(project.status, 201);
    const file =
      motionHttpPaths.studioProject.replace(":id", (await project.json()).projectId) +
      "/files/notes.txt";
    const save = (source: string) =>
      app.request(file, {
        method: "PUT",
        headers: { ...headers, origin: source, "if-none-match": "*" },
        body: "saved",
      });
    for (const other of ["https://outside.example.test", merged ? legacy : studio, "null"])
      assert.equal((await save(other)).status, 403);
    assert.equal((await save(origin)).status, 200);
    assert.equal((await (await app.request(file, { headers })).json()).content, "saved");
    const logout = (extra: Record<string, string>) =>
      app.request("/auth/logout", {
        method: "POST",
        headers: { ...headers, ...extra },
      });
    if (merged) assert.equal((await logout({})).status, 403);
    assert.equal(
      (await logout({ origin: legacy + ".invalid", "sec-fetch-site": "same-origin" })).status,
      403,
    );
    assert.equal((await logout({ "sec-fetch-site": "cross-site" })).status, 403);
    const out = await logout(
      merged ? { referer: studio + "/cloud", "sec-fetch-site": "same-origin" } : {},
    );
    assert.equal(out.status, 200);
    checkPath(out, path);
    assert.equal((await app.request("/auth/me", { headers })).status, 401);
  });
}

it("isolates concurrent transactions, including a callback replayed at the wrong host", async () => {
  const { start, exchanged } = fixture();
  const old = await start({}, "/motion/editor");
  const next = await start(gateway, "/studio/motion");
  const wrong = await next.finish({});
  assert.ok(wrong.status === 401 || wrong.headers.get("location") === "/motion");
  assert.equal(exchanged.length, 0);
  assert.equal((await old.finish()).headers.get("location"), "/motion/editor");
  assert.equal((await next.finish()).headers.get("location"), "/studio/motion");
});

it("uses the configured prefix on silent success, miss and the completion page", async () => {
  const base = "/studio/_api/custom";
  const { app, start } = fixture({ ...enabled, MOTION_MERGED_SITE_AUTH_PREFIX: base });
  const complete = base + "/auth/silent-complete";
  const first = await start(gateway, "/motion", true);
  assert.equal(first.redirect, studio + base + "/auth/callback");
  const loggedIn = await first.finish();
  checkPath(loggedIn, base);
  assert.equal(loggedIn.headers.get("location"), complete);
  const miss = await (await start(gateway, "/", true)).finish(gateway, "error=login_required");
  assert.equal(miss.headers.get("location"), complete + "?od_sso=login_required");
  assert.equal((await app.request("/auth/silent-complete", { headers: gateway })).status, 200);
});

it("limits merged navigation and keeps protocol and desktop routes canonical", async () => {
  const { app } = fixture({ ...enabled, AUTH_MODE: "dev" });
  for (const target of [
    "/motion/editor",
    "/cloud",
    "/studio2/x",
    "/studio/%2e%2e/cloud",
    "/studio/%5fapi/game/auth/logout",
    prefix + "/oauth/authorize",
    prefix + "/auth/desktop/start",
    "/studio/motion/%252e%252e/",
    "/studio//evil",
    "//outside.test",
  ]) {
    const res = await app.request("/auth/login?returnTo=" + encodeURIComponent(target), {
      headers: gateway,
    });
    assert.equal(res.headers.get("location"), "/studio/motion", target);
  }
  for (const path of [
    "/mcp",
    "/oauth/authorize",
    "/.well-known/oauth-authorization-server",
    "/auth/desktop/start",
  ]) {
    assert.equal((await app.request(path, { headers: gateway })).status, 403, path);
  }
});

it("requires a trusted gateway and an exact configured origin", async () => {
  for (const [hops, value] of [
    ["0", studio],
    ["1", studio + ".invalid"],
    ["1", studio + ", " + legacy],
  ] as const) {
    const { app } = fixture({ ...enabled, TRUST_PROXY_HOPS: hops });
    const result = await app.request("/auth/login", { headers: { "x-od-public-origin": value } });
    assert.equal(result.status, 403);
  }
});

it("keeps disabled response bytes, legacy callback and cookies unchanged with spoofed headers", async () => {
  const { app, start } = fixture(mounted);
  const tx = await start(gateway, "/motion");
  assert.equal(tx.redirect, legacy + "/motion/_svc/auth/callback");
  checkPath(tx.res, "/motion");
  for (const path of ["/auth/silent-complete", "/auth/me", "/auth/logout"]) {
    const method = path.endsWith("logout") ? "POST" : "GET";
    const read = async (headers: Record<string, string>) => {
      const res = await app.request(path, { method, headers: { ...headers, origin: studio } });
      return [
        res.status,
        res.headers.get("content-type"),
        res.headers.get("location"),
        await res.text(),
      ];
    };
    assert.deepEqual(await read(gateway), await read({}));
  }
});

it("rejects unsafe merged settings and includes the configured Studio origin for storage", () => {
  for (const origin of [legacy, "http://insecure.test", studio + "/path", studio + "?q"]) {
    assert.throws(
      () => makeVelaConfig({ ...enabled, MOTION_MERGED_SITE_ORIGIN: origin }),
      /INVALID_CONFIG/,
    );
  }
  for (const path of ["/", "//outside.test", "/studio/../cloud", "/studio/_api/motion; Domain=x"]) {
    assert.throws(
      () => makeVelaConfig({ ...enabled, MOTION_MERGED_SITE_AUTH_PREFIX: path }),
      /INVALID_CONFIG/,
    );
  }
  assert.deepEqual(resolveApiCorsAllowedOrigins(makeVelaConfig(enabled)), [legacy, studio]);
});

it("binds isolated preview controls and cached documents to the requesting Studio", async () => {
  const preview = "https://preview.example.test";
  const { app } = fixture({ ...enabled, AUTH_MODE: "dev", PREVIEW_PUBLIC_ORIGIN: preview });
  const created = await app.request(motionHttpPaths.projectCatalog, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Shared preview" }),
  });
  const { projectId } = await created.json();
  for (const merged of [false, true, false]) {
    const headers = merged ? gateway : {};
    const expected = merged ? studio : legacy;
    const base = merged ? prefix : mounted.MOTION_PUBLIC_BASE_PATH;
    const runtime = await app.request(motionHttpPaths.runtimeConfig, { headers });
    assert.equal((await runtime.json()).serviceBase, base);
    const mint = await app.request(
      motionHttpPaths.studioProject.replace(":id", projectId) + "/preview-token",
      {
        method: "POST",
        headers,
      },
    );
    const { previewUrl } = await mint.json();
    const doc = await app.request(previewUrl, { headers: { host: new URL(preview).host } });
    assert.equal(doc.status, 200);
    assert.equal(
      doc.headers.get("content-security-policy"),
      "frame-ancestors 'self' " + expected + ";",
    );
    assert.ok((await doc.text()).includes("&quot;studioOrigin&quot;:&quot;" + expected + "&quot;"));
  }
});

it("recognizes an exact ingress-preserved Studio Host without trusting forwarded host hints", async () => {
  const { start } = fixture();
  const via = { host: new URL(studio).host };
  const login = await start(via, "/studio/motion");
  assert.equal(login.redirect, studio + prefix + "/auth/callback");
  assert.equal((await login.finish()).headers.get("location"), "/studio/motion");
  const spoof = await start({ "x-forwarded-host": via.host, origin: studio }, "/studio/motion");
  assert.equal(spoof.redirect, legacy + mounted.MOTION_PUBLIC_BASE_PATH + "/auth/callback");
});

it("isolates cached guest poster links and validators across Studio and the original host", async (t) => {
  const publication = Object.freeze([]);
  t.mock.method(PrismMotionCatalog.prototype, "getPublication", () => publication);
  const { app } = createApiFixture({
    config: {
      ...enabled,
      PRISM_CONTENT_ENV: "dev",
      PRISM_PUBLIC_ORIGIN: "https://prism.example.test",
    },
  });
  const path = motionHttpPaths.templateCatalog + "?category=all&covered=true&limit=60";
  const original = await app.request(path, { headers: { origin: studio } });
  const etag = original.headers.get("etag");
  assert.ok(etag);
  const originalPage = await original.json();
  const headers = { host: new URL(studio).host };
  const merged = await app.request(path, { headers: { ...headers, "if-none-match": etag } });
  assert.equal(merged.status, 200);
  const { items } = await merged.json();
  assert.equal(items.length, BUILTIN_TEMPLATES.length);
  for (const [index, card] of items.entries()) {
    const poster = motionHttpPaths.templates + "/" + card.id + "/poster";
    assert.equal(card.posterUrl, prefix + poster);
    assert.equal(originalPage.items[index].posterUrl, mounted.MOTION_PUBLIC_BASE_PATH + poster);
    const asset = await app.request(poster, { headers });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "image/jpeg");
  }
  assert.deepEqual(await (await app.request(path)).json(), originalPage);
});

it("uses the configured Studio prefix for catalog media and detail without rewriting CDN URLs", async () => {
  const base = "/custom/motion";
  const { app, pgClient } = createApiFixture({
    config: { ...enabled, MOTION_MERGED_SITE_AUTH_PREFIX: base },
  });
  const coverUrl = "https://cdn.example.test/poster.jpg";
  pgClient.seed("catalog_templates", {
    id: "demo",
    kind: "prism",
    catalog_version: "v1",
    metadata: { localMedia: { preview: "preview.webm" }, entry: { coverUrl } },
    motion_md: "Demo",
  });
  const list = await app.request(motionHttpPaths.templates, { headers: gateway });
  const [card] = (await list.json()).templates;
  const detail = await app.request(motionHttpPaths.templateDetail.replace(":id", "demo"), {
    headers: gateway,
  });
  const template = await detail.json();
  for (const item of [card, template]) {
    assert.equal(item.posterUrl, coverUrl);
    assert.equal(item.previewUrl, base + motionHttpPaths.templates + "/demo/preview");
    assert.equal(
      item.motionDocumentUrl,
      base + motionHttpPaths.templateSource.replace(":id", "demo") + "/motion.md",
    );
  }
  assert.equal(template.motionDocument.path, card.motionDocumentUrl);
});
