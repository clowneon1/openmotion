import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SESSION_COOKIE_NAME, createBrowserSession } from "../../src/auth/index.ts";
import { createApiFixture } from "./api-app.fixture.ts";

describe("Account resolution cap", () => {
  for (const mounted of [false, true]) {
    const config = mounted
      ? {
          AUTH_MODE: "oidc",
          MOTION_PUBLIC_BASE_PATH: "/motion/_svc",
          AUTH_COOKIE_PREFIX: "omm_",
          AUTH_COOKIE_PATH: "/motion",
        }
      : { AUTH_MODE: "oidc" };
    const cookieName = mounted ? "omm_session" : SESSION_COOKIE_NAME;

    function createResolutionCapFixture() {
      const fixture = createApiFixture({ config });
      const url = `${fixture.config.APP_PUBLIC_ORIGIN}/motion-api/account/resolution-cap`;
      return { ...fixture, url };
    }

    it(`requires authentication for the account resolution cap (${cookieName})`, async () => {
      const { app, url } = createResolutionCapFixture();
      const res = await app.request(`${url}?modelId=gpt-image-2`);
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { code: string }).code, "UNAUTHORIZED");
    });

    it(`returns an uncached null resolution cap with or without a model ID (${cookieName})`, async (t) => {
      const { app, authStore, gateway, url } = createResolutionCapFixture();
      const billing = t.mock.method(gateway, "getBillingSummary");
      const { user, workspace } = authStore.seedWorkspace({ role: "owner" });
      const session = await createBrowserSession(authStore, {
        userId: user.id,
        workspaceId: workspace.id,
      });

      if (mounted) {
        const res = await app.request(url, {
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
        });
        assert.equal(res.status, 401);
      }
      for (const query of ["", "?modelId=gpt-image-2"]) {
        const res = await app.request(url + query, {
          headers: { Cookie: `${cookieName}=${session.token}` },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("Cache-Control"), "no-store");
        assert.deepEqual(await res.json(), { cap: null });
      }
      assert.equal(billing.mock.callCount(), 0);
    });
  }
});
