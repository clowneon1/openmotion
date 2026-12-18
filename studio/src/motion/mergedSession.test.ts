// @vitest-environment happy-dom
import { hostOk, type SessionAccount } from "@opendesignai/contracts";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { afterEach, expect, it, vi } from "vitest";
import {
  connectServiceBase,
  serviceMountPath,
  serviceUrl,
} from "../../../shared/motion-service-url";
import { connectMotionSession } from "./sessionSdk";
import { connectSwrCache, getPrivateSwrIdentity } from "./swrCache";

class Channel {
  static opened: Channel[] = [];
  name: string;
  onmessage?: (event: { data: unknown }) => void;
  postMessage = vi.fn();
  close = vi.fn();
  constructor(name: string) {
    this.name = name;
    Channel.opened.push(this);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  Channel.opened.length = 0;
});

it("keeps standalone and legacy mounts off the merged session channel", () => {
  vi.stubGlobal("BroadcastChannel", Channel);
  for (const base of ["", "/motion/_svc"]) {
    const release = connectServiceBase(base);
    const host = createFakeHost({ product: "motion" });
    const disconnect = connectMotionSession(host.bridge, !base);
    disconnect();
    release();
  }
  expect(Channel.opened).toHaveLength(0);
});

it("broadcasts confirmed identity changes without credentials and revalidates peer changes through the host", async ({
  onTestFinished,
}) => {
  vi.stubGlobal("BroadcastChannel", Channel);
  const getAccount = vi.fn(() => hostOk<SessionAccount>({ state: "signed-out" }));
  const host = createFakeHost({ product: "motion", handlers: { "session@1": { getAccount } } });
  onTestFinished(connectServiceBase("/studio/_api/motion"));
  onTestFinished(connectSwrCache(false));
  const disconnect = connectMotionSession(host.bridge, false, true, true);
  onTestFinished(disconnect);
  disconnect.connect();
  const channel = Channel.opened[0]!;
  expect(channel?.name).toBe("od:session");
  expect(serviceMountPath()).toBe("/studio/motion");
  expect(serviceUrl("/auth/login")).toBe("/studio/_api/motion/auth/login");
  await disconnect.verifyAnonymous();
  expect(channel.postMessage).not.toHaveBeenCalled();
  const account = (id: string) => ({ state: "signed-in" as const, user: { id } });
  for (const data of [
    account("one"),
    account("one"),
    account("two"),
    { state: "signed-out" as const },
  ])
    host.emit("session@1", "accountChanged", data);
  expect(channel.postMessage.mock.calls).toEqual(
    ["login", "switch", "logout"].map((reason) => [
      { type: "od-session-changed", source: "studio", reason },
    ]),
  );
  const peer = { type: "od-session-changed", source: "cloud", reason: "login" };
  for (const data of [
    null,
    { ...peer, type: "other" },
    { ...peer, source: "unexpected" },
    { ...peer, reason: "other" },
  ])
    channel.onmessage?.({ data });
  expect(getAccount).toHaveBeenCalledTimes(1);
  getAccount.mockReturnValue(hostOk(account("confirmed")));
  channel.onmessage?.({ data: peer });
  await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe("confirmed:default"));
  expect(host.calls).toContainEqual(
    expect.objectContaining({ method: "getAccount", params: { refresh: true } }),
  );
  getAccount.mockReturnValue(hostOk({ state: "signed-out" }));
  channel.onmessage?.({ data: { ...peer, source: "studio", reason: "logout" } });
  await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBeNull());
  expect(channel.postMessage).toHaveBeenCalledTimes(3);
  disconnect();
  expect(channel.close).toHaveBeenCalledTimes(1);
});
