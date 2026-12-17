import { buildProjectApiPath } from "../utils/projectRouting";
// @vitest-environment happy-dom
import { hostErr, hostOk, type HostInvokeResult } from "@opendesignai/contracts";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectServiceBase } from "../../../shared/motion-service-url";
import { mount } from "./App";
import {
  serviceFetch,
  serviceReadsPaused,
  subscribeServiceResume,
  retryServiceRead,
} from "./runtime/diagnosticRequests";
import { studioApiFetch } from "../utils/studioApiFetch";
import { gatewayRequest } from "./gatewayClient";
import { motionApi } from "./useWorkspace";
import { connectMotionSession } from "./sessionSdk";
import {
  connectSwrCache,
  getPrivateCacheEpoch,
  getPrivateCacheSignal,
  getPrivateSwrIdentity,
  readSwrCache,
  setPrivateSwrIdentity,
  setSwrCacheEnabledForTests,
  subscribePrivateCacheInvalidation,
  writeSwrCache,
} from "./swrCache";

beforeEach(() => setSwrCacheEnabledForTests(true));
afterEach(() => {
  setSwrCacheEnabledForTests(null);
  vi.restoreAllMocks();
});

it.each(["anonymous", "another account"] as const)(
  "retires private stores on unmount so a remount as %s starts clean",
  (next) => {
    const retired = vi.fn();
    const unsubscribe = subscribePrivateCacheInvalidation(retired);
    const disconnect = connectSwrCache(false);
    setPrivateSwrIdentity({ userId: "fixture-a", workspaceId: "workspace" });
    writeSwrCache("private", "catalog", { items: ["account a"] });
    const signal = getPrivateCacheSignal();
    const epoch = getPrivateCacheEpoch();
    retired.mockClear();

    disconnect();
    expect(retired).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
    expect(getPrivateCacheEpoch()).toBe(epoch + 1);

    const disconnectNext = connectSwrCache(false);
    try {
      expect(getPrivateSwrIdentity()).toBeNull();
      if (next === "another account") {
        setPrivateSwrIdentity({ userId: "fixture-b", workspaceId: "workspace" });
      }
      expect(readSwrCache("private", "catalog")).toBeNull();
    } finally {
      disconnectNext();
      unsubscribe();
    }
  },
);

it("registers cross-tab account sync for standalone only", () => {
  const listen = vi.spyOn(window, "addEventListener");
  const disconnectMounted = connectSwrCache(false);
  expect(listen.mock.calls.filter(([type]) => type === "storage")).toHaveLength(0);
  disconnectMounted();
  const disconnectStandalone = connectSwrCache(true);
  expect(listen.mock.calls.filter(([type]) => type === "storage")).toHaveLength(1);
  disconnectStandalone();
});

it.each([
  [undefined, null],
  [{ id: "fixture-user" }, "fixture-user:default"],
] as const)("scopes private caches only by a unique account id (%j)", async (user, scope) => {
  const host = createFakeHost({
    product: "motion",
    state: { account: { state: "signed-in", user } },
  });
  const disconnectCache = connectSwrCache(false);
  const disconnectSession = connectMotionSession(host.bridge, false);
  try {
    expect(await disconnectSession.verifyAnonymous()).toBe(false);
    expect(getPrivateSwrIdentity()).toBe(scope);
  } finally {
    disconnectSession();
    disconnectCache();
  }
});

it("reports mounted business failures once through session@1, without probing auth or following external failures", async () => {
  const host = createFakeHost({ product: "motion" });
  const disconnectBase = connectServiceBase("/motion/_svc");
  const disconnect = connectMotionSession(host.bridge, false);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ errorCode: "auth_required" }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ code: "AUTH_UNAVAILABLE" }, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    await Promise.all([disconnect.verifyAnonymous(), disconnect.verifyAnonymous()]);
    await expect(motionApi("/projects", { method: "POST" })).rejects.toMatchObject({ status: 401 });
    expect((await studioApiFetch(buildProjectApiPath("p"))).status).toBe(403);
    await expect(gatewayRequest("models")).rejects.toMatchObject({ status: 503 });
    await serviceFetch("https://store.example.test/api/signed");
    const calls = (method: string) =>
      host.calls.filter(
        (call) =>
          call.kind === "invoke" && call.capability === "session@1" && call.method === method,
      );
    await vi.waitFor(() => expect(calls("reportAuthFailure")).toHaveLength(3));
    expect(calls("reportAuthFailure")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          params: expect.objectContaining({ status: 401, code: "auth_required" }),
        }),
        expect.objectContaining({ params: expect.objectContaining({ status: 403 }) }),
        expect.objectContaining({
          params: expect.objectContaining({ status: 503, code: "AUTH_UNAVAILABLE" }),
        }),
      ]),
    );
    expect(calls("getAccount")).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally {
    disconnect();
    disconnectBase();
    vi.unstubAllGlobals();
  }
});

it("does not add session reports to standalone or unconfigured clients", async () => {
  for (const standalone of [true, false]) {
    const host = createFakeHost({ product: "motion" });
    const disconnect = connectMotionSession(host.bridge, standalone);
    vi.stubGlobal("fetch", async () => new Response(null, { status: 403 }));
    try {
      expect((await studioApiFetch(buildProjectApiPath("p"))).status).toBe(403);
      expect(
        host.calls.some((call) => call.kind === "invoke" && call.method === "reportAuthFailure"),
      ).toBe(false);
    } finally {
      disconnect();
      vi.unstubAllGlobals();
    }
  }
});

it("reports new 401 and 403 responses during a pause and ignores unrelated successes", async ({
  onTestFinished,
}) => {
  const host = createFakeHost({ product: "motion" });
  onTestFinished(connectServiceBase("/motion/_svc"));
  onTestFinished(connectMotionSession(host.bridge, false));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ state: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ state: "expired" }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: "WORKSPACE_FORBIDDEN" }, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })),
  );
  const path = buildProjectApiPath("p");
  await serviceFetch(path);
  await serviceFetch("https://store.example.test/api/signed");
  expect(serviceReadsPaused()).toBe(true);
  await serviceFetch(path);
  await serviceFetch(path);
  expect(
    host.calls.filter((call) => call.kind === "invoke" && call.method === "reportAuthFailure"),
  ).toMatchObject([
    { params: { status: 503, code: "unavailable" } },
    { params: { status: 401, code: "expired" } },
    { params: { status: 403, code: "WORKSPACE_FORBIDDEN" } },
  ]);
  expect(serviceReadsPaused()).toBe(true);
  await serviceFetch(path);
  expect(serviceReadsPaused()).toBe(false);
});

it("keeps a newer pause when an earlier response or account's report arrives late", async ({
  onTestFinished,
}) => {
  const report = Promise.withResolvers<ReturnType<typeof hostOk<{ handled: boolean }>>>();
  const host = createFakeHost({
    product: "motion",
    handlers: {
      "session@1": {
        reportAuthFailure: ({ status }) =>
          status === 503 ? report.promise : hostOk({ handled: true }),
      },
    },
  });
  onTestFinished(connectServiceBase("/motion/_svc"));
  onTestFinished(connectMotionSession(host.bridge, false));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const path = buildProjectApiPath("p");
  const previous = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(Response.json({ state: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ state: "workspace_mismatch" }, { status: 403 })),
  );
  const late = serviceFetch(path);
  await serviceFetch(path);
  expect(serviceReadsPaused()).toBe(true);
  host.emit("session@1", "accountChanged", { state: "signed-in", user: { id: "next" } });
  expect(serviceReadsPaused()).toBe(false);
  await serviceFetch(path);
  report.resolve(hostOk({ handled: false }));
  previous.resolve(new Response(null, { status: 204 }));
  await late;
  expect(serviceReadsPaused()).toBe(true);
});

function mountForConfirmation(withHook = true) {
  // Exercise the real mount and runtime request without starting the React tree.
  const storage = Promise.withResolvers<ReturnType<typeof hostOk<{ value: null }>>>();
  const pausedAtReport: boolean[] = [];
  const report = vi.fn(
    async (_failure: unknown): Promise<HostInvokeResult<{ handled: boolean }>> => {
      pausedAtReport.push(serviceReadsPaused());
      return hostOk({ handled: true });
    },
  );
  const host = createFakeHost({
    product: "motion",
    state: { account: { state: "signed-in", user: { id: "same" } } },
    handlers: {
      "storage@1": { get: () => storage.promise },
      "session@1": { reportAuthFailure: report },
    },
  });
  const onSessionConfirmed = vi.fn((_listener: () => void) => vi.fn());
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ previewOrigin: null }));
  vi.stubGlobal("fetch", fetcher);
  const ctx = host.context();
  const env = { ...ctx.env, serviceBase: "/motion/_svc", features: { diskless: true } };
  const handle = mount(document.createElement("div"), {
    ...ctx,
    env,
    ...(withHook && { onSessionConfirmed }),
  });
  const resumed = vi.fn();
  const unsubscribe = subscribeServiceResume(resumed);
  return {
    report,
    pausedAtReport,
    resumed,
    latestStop: () => onSessionConfirmed.mock.results.at(-1)!.value,
    host,
    fetcher,
    onSessionConfirmed,
    listener() {
      expect(onSessionConfirmed).toHaveBeenCalled();
      return onSessionConfirmed.mock.calls.at(-1)![0];
    },
    async respond(
      status = 503,
      failure: string | { code: string } = "unavailable",
      method = "GET",
    ) {
      const body = typeof failure === "string" ? { state: failure } : failure;
      fetcher.mockResolvedValueOnce(Response.json(body, { status }));
      await serviceFetch(buildProjectApiPath("p"), { method });
    },
    async unmount() {
      unsubscribe?.();
      await handle.unmount();
      storage.resolve(hostOk({ value: null }));
      await handle.ready;
      vi.unstubAllGlobals();
    },
  };
}

it("keeps the legacy success fallback when the mount has no confirmation hook", async ({
  onTestFinished,
}) => {
  const app = mountForConfirmation(false);
  onTestFinished(app.unmount);
  await app.respond();
  expect(serviceReadsPaused()).toBe(true);
  await app.respond(200, "ok");
  expect(serviceReadsPaused()).toBe(false);
  expect(app.resumed).toHaveBeenCalledOnce();
});

it("registers before the first request, reports a 503 immediately and never replays the write", async ({
  onTestFinished,
}) => {
  const app = mountForConfirmation();
  onTestFinished(app.unmount);
  expect(app.onSessionConfirmed).toHaveBeenCalledBefore(app.fetcher);
  await app.respond(503, "unavailable", "POST");
  expect(app.pausedAtReport).toEqual([true]);
  expect(app.report.mock.calls[0]?.[0]).toMatchObject({ status: 503, code: "unavailable" });
  expect(serviceReadsPaused()).toBe(true);
  await app.respond(200, "ok");
  const retry = vi.fn();
  await retryServiceRead(retry);
  expect(retry).not.toHaveBeenCalled();
  expect(serviceReadsPaused()).toBe(true);
  const confirm = app.listener();
  confirm();
  confirm();
  expect(serviceReadsPaused()).toBe(false);
  expect(app.resumed).toHaveBeenCalledOnce();
  expect(app.fetcher).toHaveBeenCalledTimes(3);
  await app.unmount();
  expect(app.latestStop()).toHaveBeenCalledOnce();
});

it("ignores confirmation for a superseded unavailable report", async ({ onTestFinished }) => {
  const app = mountForConfirmation();
  onTestFinished(app.unmount);
  await app.respond();
  const old = app.listener();
  const firstStop = app.latestStop();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  await app.respond();
  expect(app.report).toHaveBeenCalledTimes(2);
  expect(firstStop).toHaveBeenCalledOnce();
  const lastStop = app.latestStop();
  expect(lastStop).not.toHaveBeenCalled();
  old();
  expect(serviceReadsPaused()).toBe(true);
  app.listener()();
  expect(app.resumed).toHaveBeenCalledOnce();
  await app.unmount();
  expect(firstStop).toHaveBeenCalledOnce();
  expect(lastStop).toHaveBeenCalledOnce();
});

it("rejects a stale confirmation after another pause, account change or remount", async ({
  onTestFinished,
}) => {
  const first = mountForConfirmation();
  onTestFinished(first.unmount);
  await first.respond();
  const old = first.listener();
  old();
  await first.respond();
  old();
  expect(serviceReadsPaused()).toBe(true);
  const previousAccount = first.listener();
  first.host.emit("session@1", "accountChanged", { state: "signed-in", user: { id: "next" } });
  await first.respond();
  previousAccount();
  expect(serviceReadsPaused()).toBe(true);
  const previousMount = first.listener();
  await first.unmount();
  const next = mountForConfirmation();
  onTestFinished(next.unmount);
  await next.respond();
  previousMount();
  expect(serviceReadsPaused()).toBe(true);
  next.listener()();
  expect(serviceReadsPaused()).toBe(false);
});

it.for(["signed-out", "expired", "account_mismatch", "workspace_mismatch"])(
  "keeps %s blocked across a late confirmation and another 503",
  async (state, { onTestFinished }) => {
    const app = mountForConfirmation();
    onTestFinished(app.unmount);
    await app.respond();
    const confirm = app.listener();
    if (state === "signed-out") app.host.emit("session@1", "accountChanged", { state });
    else await app.respond(state === "expired" ? 401 : 403, state);
    confirm();
    expect(serviceReadsPaused()).toBe(true);
    await app.respond();
    app.listener()();
    expect(serviceReadsPaused()).toBe(true);
    expect(app.resumed).not.toHaveBeenCalled();
  },
);

it.for(["account change", "non-gateway 503"])(
  "isolates the first gateway pause after a preceding %s",
  async (event, { onTestFinished }) => {
    const app = mountForConfirmation();
    onTestFinished(app.unmount);
    const old = app.listener();
    const stop = app.latestStop();
    if (event === "account change") {
      app.host.emit("session@1", "accountChanged", { state: "signed-in", user: { id: "next" } });
      expect(stop).toHaveBeenCalledOnce();
    } else {
      await app.respond(503, { code: "AUTH_UNAVAILABLE" });
      expect(app.report.mock.calls[0]?.[0]).toMatchObject({
        status: 503,
        code: "AUTH_UNAVAILABLE",
      });
    }
    expect(serviceReadsPaused()).toBe(false);
    await app.respond();
    old();
    expect(serviceReadsPaused()).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(app.resumed).not.toHaveBeenCalled();
    app.listener()();
    expect(app.resumed).toHaveBeenCalledOnce();
    expect(serviceReadsPaused()).toBe(false);
    await app.unmount();
    for (const subscription of app.onSessionConfirmed.mock.results) {
      expect(subscription.value).toHaveBeenCalledOnce();
    }
  },
);

it.for(["unhandled", "failed", "rejected"])(
  "falls back to read recovery when the shell report is %s",
  async (outcome, { onTestFinished }) => {
    const app = mountForConfirmation();
    onTestFinished(app.unmount);
    app.report.mockImplementationOnce(async () => {
      if (outcome === "rejected") throw new Error("Bridge unavailable");
      if (outcome === "failed") return hostErr("INVALID_PARAMS", "Unsupported");
      return hostOk({ handled: false });
    });
    await app.respond();
    await vi.waitFor(() => expect(app.resumed).toHaveBeenCalledOnce());
    expect(serviceReadsPaused()).toBe(false);
    await app.respond();
    expect(serviceReadsPaused()).toBe(true);
    app.listener()();
    expect(app.resumed).toHaveBeenCalledTimes(2);
  },
);

it.for(["WORKSPACE_FORBIDDEN", "account_mismatch", "workspace_mismatch"])(
  "distinguishes a code-only 403 %s during a pending recheck",
  async (code, { onTestFinished }) => {
    const app = mountForConfirmation();
    onTestFinished(app.unmount);
    await app.respond();
    const confirm = app.listener();
    await app.respond(403, { code });
    expect(serviceReadsPaused()).toBe(true);
    confirm();
    expect(serviceReadsPaused()).toBe(code !== "WORKSPACE_FORBIDDEN");
    expect(app.resumed).toHaveBeenCalledTimes(code === "WORKSPACE_FORBIDDEN" ? 1 : 0);
  },
);

it("runs a manual read retry when confirmation arrives during account refresh", async ({
  onTestFinished,
}) => {
  const app = mountForConfirmation();
  onTestFinished(app.unmount);
  await app.respond();
  const retry = vi.fn();
  const pending = retryServiceRead(retry);
  app.listener()();
  await pending;
  expect(app.host.calls).toContainEqual(
    expect.objectContaining({ method: "getAccount", params: { refresh: true } }),
  );
  expect(retry).toHaveBeenCalledOnce();
  expect(serviceReadsPaused()).toBe(false);
});

it("does not use a failed report to clear a newer account block", async ({ onTestFinished }) => {
  const app = mountForConfirmation();
  onTestFinished(app.unmount);
  const report = Promise.withResolvers<HostInvokeResult<{ handled: boolean }>>();
  app.report.mockImplementationOnce(() => report.promise);
  await app.respond();
  await app.respond(403, { code: "account_mismatch" });
  report.resolve(hostOk({ handled: false }));
  const retry = vi.fn();
  await retryServiceRead(retry);
  expect(retry).not.toHaveBeenCalled();
  app.listener()();
  expect(serviceReadsPaused()).toBe(true);
  expect(app.resumed).not.toHaveBeenCalled();
});
