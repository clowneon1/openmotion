import assert from "node:assert/strict";
import { it } from "node:test";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import {
  createAuthRoutes,
  createBrowserSession,
  createPgAuthStore,
  createRedisAuthCache,
  OidcService,
  oidcConfigFromAppConfig,
  oneTapRevokedBindingCacheKey,
  oneTapSessionBindingCacheKey,
  InMemoryAuthCache,
  InMemoryAuthStore,
  oneTapSessionProofCacheKey,
  parseCookies,
  readBrowserSession,
  resolveBrowserSession,
  sessionCacheKey,
  sha256Hex,
  silentSessionName,
  type AuthStore,
  type AuthKeyValueCache,
} from "../../src/auth/index.ts";
import { createDbHandle } from "../../src/db/client.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { serverEnv } from "../../src/infra/process-env.ts";
import { makeConfig, makeVelaConfig, signHs256Jwt, VELA_ISSUER } from "./oidc.fixture.ts";

const legacy = "https://apps.example.test";
const merged = "https://studio.example.test";
const prefix = "/studio/_api/motion";
const route = "/auth/legacy-handoff";
const returnTo = "/studio/projects?a=1#draft";
const settings = {
  APP_PUBLIC_ORIGIN: legacy,
  MOTION_PUBLIC_BASE_PATH: "/motion/_svc",
  AUTH_COOKIE_PREFIX: "omm_",
};
const config = makeVelaConfig({
  ...settings,
  MOTION_MERGED_SITE_ORIGIN: merged,
  MOTION_MERGED_SITE_AUTH_PREFIX: prefix,
});
const navigation = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const gateway = { ...navigation, "x-od-public-origin": merged };
const location = (response: Response) => new URL(response.headers.get("location")!, merged);
const cookiesOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((h) => h.split(";")[0])
    .join("; ");
const issued = (r: Response) => readBrowserSession(config, parseCookies(cookiesOf(r)));
const sessionCookie = (token: string) => "omm_session=" + token;

async function fixture(
  store: AuthStore = new InMemoryAuthStore(),
  cache: AuthKeyValueCache = new InMemoryAuthCache(),
) {
  const app = createAuthRoutes({ config, store, cache });
  const { user, workspace } = await store.upsertOidcUserAndWorkspace({
    oidcSub: randomUUID(),
    displayName: "Test",
  });
  const input = { userId: user.id, workspaceId: workspace.id, ttlSec: 150 };
  const old = await createBrowserSession(store, input);
  const start = (target = returnTo, cookie = "") =>
    app.request(merged + route + "/start?returnTo=" + encodeURIComponent(target), {
      headers: { ...gateway, cookie },
    });
  const issue = (s: Response, cookie = sessionCookie(old.token), headers = navigation) =>
    app.request(legacy + route + location(s).search, { headers: { ...headers, cookie } });
  const complete = (r: Response, cookie: string, search = location(r).search) =>
    app.request(merged + route + "/complete" + search, { headers: { ...gateway, cookie } });
  const exchange = async () => {
    const s = await start();
    assert.equal(s.status, 302);
    assert.equal(location(s).origin + location(s).pathname, legacy + "/motion/_svc" + route);
    const r = await issue(s);
    assert.equal(r.status, 302);
    assert.equal(location(r).origin + location(r).pathname, merged + prefix + route + "/complete");
    assert.match(location(r).searchParams.get("code")!, /^[\w-]{43}$/);
    return { s, r, finish: () => complete(r, cookiesOf(s)) };
  };
  const resolve = (token: string) =>
    resolveBrowserSession(store, token, { authMode: "oidc", cache });
  return { app, store, cache, input, old, start, issue, complete, exchange, resolve };
}

it("exchanges one code once, preserves the source, expiry and server-only proof", async () => {
  const f = await fixture();
  await f.cache.set(oneTapSessionProofCacheKey(f.old.tokenHash), "proof-fixture", 30);
  const { s, r, finish } = await f.exchange();
  assert.match(
    s.headers.get("set-cookie")!,
    /Path=\/studio\/_api\/motion; Max-Age=120; HttpOnly; SameSite=Lax; Secure/,
  );
  assert.equal(r.headers.get("set-cookie"), null);
  const results = await Promise.all([finish(), finish()]);
  const winners = results.filter(issued);
  assert.equal(winners.length, 1);
  const winner = winners[0]!;
  assert.equal(winner.headers.get("location"), returnTo);
  for (const response of [s, r, ...results]) {
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.ok(!JSON.stringify([...response.headers]).includes(f.old.token));
    assert.doesNotMatch(JSON.stringify([...response.headers]), /proof-fixture|Domain=/i);
  }
  const token = issued(winner)!;
  assert.notEqual(token, f.old.token);
  assert.match(
    winner.headers.getSetCookie().find((h) => h.includes(token))!,
    /Path=\/studio\/_api\/motion; Max-Age=1[0-5]\d; HttpOnly; SameSite=Lax; Secure/,
  );
  assert.ok(await f.resolve(f.old.token));
  const child = await f.resolve(token);
  assert.equal(child?.auth.userId, f.input.userId);
  assert.equal(child?.auth.workspaceId, f.input.workspaceId);
  assert.equal(child?.expiresAt.getTime(), f.old.expiresAt.getTime());
  assert.equal(await f.cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), "proof-fixture");
  assert.ok(!issued(await finish()));
});

it("rejects wrong state, tampered cookie, intervening logout and an existing account", async () => {
  const f = await fixture();
  const { s, r } = await f.exchange();
  const wrong = location(r);
  wrong.searchParams.set("state", "a".repeat(43));
  assert.ok(!issued(await f.complete(r, cookiesOf(s), wrong.search)));
  assert.ok(!issued(await f.complete(r, "")));
  assert.ok(!issued(await f.complete(r, cookiesOf(s) + "; omm_oidc_intent=changed")));
  const left = await f.exchange();
  const right = await f.exchange();
  const swapped = location(left.r);
  swapped.searchParams.set("state", location(right.r).searchParams.get("state")!);
  assert.ok(!issued(await f.complete(left.r, cookiesOf(right.s), swapped.search)));
  const other = await fixture(f.store, f.cache);
  const second = await f.exchange();
  assert.ok(
    !issued(
      await f.complete(
        second.r,
        cookiesOf(second.s) + "; " + silentSessionName(config, {}) + "=" + other.old.token,
      ),
    ),
  );
  assert.ok(await f.resolve(other.old.token));
  assert.equal(
    (await f.start(returnTo, sessionCookie(other.old.token))).headers.get("location"),
    returnTo,
  );
});

it("requires a top-level navigation on the correct gateway leg and restricts targets to Studio pages", async () => {
  const f = await fixture();
  assert.equal(
    (await f.app.request(legacy + route + "/start", { headers: navigation })).status,
    403,
  );
  const s = await f.start();
  assert.equal(
    (await f.issue(s, sessionCookie(f.old.token), { ...navigation, "sec-fetch-dest": "iframe" }))
      .status,
    403,
  );
  assert.equal((await f.issue(s, sessionCookie(f.old.token), gateway)).status, 403);
  const forwarded = await f.app.request("http://motion-internal" + route + location(s).search, {
    headers: { ...navigation, "x-forwarded-host": "wrong.example.test" },
  });
  assert.equal(forwarded.status, 403);
  const miss = await f.issue(s, "");
  assert.equal(miss.status, 302);
  assert.equal(location(miss).origin, merged);
  assert.ok(!location(miss).searchParams.has("code"));
  const mounted = await f.start();
  const result = await f.app.request("http://motion-internal" + route + location(mounted).search, {
    headers: {
      ...navigation,
      "x-forwarded-host": new URL(legacy).host,
      cookie: silentSessionName(config, {}) + "=" + f.old.token,
    },
  });
  assert.ok(issued(await f.complete(result, cookiesOf(mounted))));
  for (const target of [
    "//evil.test",
    "/studio/../cloud",
    "/studio/%2e%2e/cloud",
    "/studio/%252e%252e/cloud",
    "/studio/_api/motion/auth/login",
    "/studio/%5c/evil",
    "https://evil.test/",
  ]) {
    const start = await f.start(target);
    const response = await f.issue(start);
    assert.equal(
      (await f.complete(response, cookiesOf(start))).headers.get("location"),
      "/studio/",
    );
  }
});

it("fails after revocation or expiry between issue and redemption, even with primed Redis metadata", async () => {
  for (const change of ["revoke", "expire"]) {
    const store = new InMemoryAuthStore();
    const f = await fixture(store);
    const { finish } = await f.exchange();
    const row = store.sessions.get(f.old.sessionId)!;
    await f.cache.set(
      sessionCacheKey(row.tokenHash),
      JSON.stringify({ ...row, expiresAtMs: row.expiresAt.getTime() }),
      60,
    );
    if (change === "expire") row.expiresAt = new Date(0);
    else await store.revokeSessionById(row.id);
    assert.ok(!issued(await finish()));
    assert.equal(store.sessions.size, 1);
  }
});

it("without proof, links siblings and cascades logout, switch and revocation in either direction", async () => {
  for (const action of ["logout", "switch", "id", "hash"]) {
    const f = await fixture();
    const other = await createBrowserSession(f.store, f.input);
    const one = issued(await (await f.exchange()).finish())!;
    const two = issued(await (await f.exchange()).finish())!;
    const child = await f.resolve(one);
    assert.ok(child);
    assert.ok(await f.resolve(two));
    assert.ok(await f.resolve(f.old.token));
    assert.equal(await f.cache.get(oneTapSessionProofCacheKey(child.tokenHash)), null);
    const headers = { cookie: sessionCookie(one), origin: legacy };
    if (action === "id") await f.store.revokeSessionById(child.auth.sessionId!);
    if (action === "hash") await f.store.revokeSessionByTokenHash(f.old.tokenHash);
    if (action === "logout")
      assert.equal(
        (await f.app.request(legacy + "/auth/logout", { method: "POST", headers })).status,
        200,
      );
    if (action === "switch") await f.app.request(legacy + "/auth/login?switch=1", { headers });
    for (const token of [one, two, f.old.token]) assert.equal(await f.resolve(token), null);
    assert.ok(await f.resolve(other.token));
  }
});

it("does not mount any handoff route or change mounted cookies when disabled", async () => {
  const store = new InMemoryAuthStore();
  const app = createAuthRoutes({
    config: makeConfig(settings),
    store,
    cache: new InMemoryAuthCache(),
  });
  for (const suffix of ["", "/start", "/complete"]) {
    const r = await app.request(legacy + route + suffix, { headers: gateway });
    assert.equal(r.status, 404);
    assert.equal(await r.text(), "404 Not Found");
    assert.equal(r.headers.get("set-cookie"), null);
  }
  const out = await app.request(legacy + "/auth/logout", {
    method: "POST",
    headers: { origin: legacy },
  });
  assert.ok(out.headers.getSetCookie().every((h) => h.includes("Path=/motion;")));
});

it("retires the previous family on successful interactive replacement only", async () => {
  const f = await fixture();
  const copy = issued(await (await f.exchange()).finish())!;
  const oidc = new OidcService(
    {
      ...oidcConfigFromAppConfig(config),
      discovery: {
        issuer: VELA_ISSUER,
        authorization_endpoint: VELA_ISSUER + "/authorize",
        token_endpoint: VELA_ISSUER + "/token",
        id_token_signing_alg_values_supported: ["HS256"],
      },
      fetcher: async (_, init) =>
        Response.json({
          id_token: await signHs256Jwt({
            sub: "fresh",
            nonce: new URLSearchParams(String(init?.body)).get("code"),
          }),
          access_token: "opaque",
          token_type: "Bearer",
        }),
    },
    f.cache,
  );
  const app = createAuthRoutes({ config, cache: f.cache, store: f.store, oidc });
  const cookie = sessionCookie(f.old.token);
  const start = await app.request(legacy + "/auth/login", { headers: { cookie } });
  const query = location(start).searchParams;
  assert.ok(await f.resolve(copy));
  const cb = new URLSearchParams({
    state: query.get("state")!,
    code: query.get("nonce")!,
    iss: VELA_ISSUER,
  });
  const result = await app.request(legacy + "/auth/callback?" + cb, {
    headers: { cookie: cookie + "; " + cookiesOf(start) },
  });
  assert.equal(result.status, 302);
  assert.ok(await f.resolve(issued(result)!));
  assert.equal(await f.resolve(copy), null);
  assert.equal(await f.resolve(f.old.token), null);
});

it("does not transfer a session after a One Tap logout barrier or a membership change", async () => {
  for (const reason of ["binding", "membership"]) {
    const store = new InMemoryAuthStore();
    const f = await fixture(store);
    const { finish } = await f.exchange();
    if (reason === "binding") {
      await f.cache.set(
        oneTapSessionBindingCacheKey(f.old.tokenHash),
        JSON.stringify({ bindingHash: "test" }),
        50,
      );
      await f.cache.set(oneTapRevokedBindingCacheKey("test"), "1", 50);
    } else store.memberships.clear();
    assert.ok(!issued(await finish()));
  }
});

it("expires server state after 120s and one-use codes after 60s, ignoring expired proof", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture();
  const start = await f.start();
  t.mock.timers.tick(120001);
  assert.ok(!location(await f.issue(start)).searchParams.has("code"));
  const g = await fixture();
  const first = await g.exchange();
  t.mock.timers.tick(60001);
  assert.ok(!issued(await first.finish()));
  await g.cache.set(oneTapSessionProofCacheKey(g.old.tokenHash), "old", 1);
  const second = await g.exchange();
  t.mock.timers.tick(1001);
  const token = issued(await second.finish());
  assert.ok(token);
  assert.equal(await g.cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), null);
});

const connectionString = serverEnv.all().OPENMOTION_TEST_DATABASE_URL;
const redisUrl = serverEnv.all().OPENMOTION_TEST_REDIS_URL;
it(
  "serializes PG issue/revoke and atomically consumes Redis codes, retaining proof expiry",
  { skip: !connectionString || !redisUrl },
  async () => {
    await runMigrations({ connectionString });
    const { db, pool, close } = createDbHandle({ connectionString: connectionString! });
    const redis = new Redis(redisUrl!);
    const store = createPgAuthStore(db);
    const cache = createRedisAuthCache(redis);
    const f = await fixture(store, cache);
    try {
      const proofKey = oneTapSessionProofCacheKey(f.old.tokenHash);
      await cache.set(proofKey, "proof-fixture", 40);
      const { finish } = await f.exchange();
      const tokens = (await Promise.all([finish(), finish()])).map(issued).filter(Boolean);
      assert.equal(tokens.length, 1);
      const child = await f.resolve(tokens[0]!);
      assert.ok(child);
      const copied = oneTapSessionProofCacheKey(child.tokenHash);
      assert.equal(await cache.get(copied), "proof-fixture");
      assert.equal(await redis.pexpiretime(copied), await redis.pexpiretime(proofKey));
      const next = await f.exchange();
      await Promise.all([next.finish(), store.revokeSessionByTokenHash(child.tokenHash)]);
      const { rows } = await pool.query(
        "SELECT lineage_root,revoked_at FROM auth_sessions WHERE user_id=$1",
        [f.input.userId],
      );
      assert.ok(rows.length >= 2);
      assert.ok(
        rows.every((r) => r.revoked_at && (!r.lineage_root || r.lineage_root === f.old.sessionId)),
      );
      assert.equal(await f.resolve(f.old.token), null);
      assert.equal(rows.filter((r) => r.lineage_root === null).length, 1);
      await pool.query("DELETE FROM auth_sessions WHERE id=$1", [f.old.sessionId]);
      const remaining = await pool.query("SELECT id FROM auth_sessions WHERE user_id=$1", [
        f.input.userId,
      ]);
      assert.equal(remaining.rowCount, 0);
      await redis.del(proofKey, copied);
    } finally {
      await pool.query("DELETE FROM workspaces WHERE id=$1", [f.input.workspaceId]);
      await pool.query("DELETE FROM users WHERE id=$1", [f.input.userId]);
      redis.disconnect();
      await close();
    }
  },
);
