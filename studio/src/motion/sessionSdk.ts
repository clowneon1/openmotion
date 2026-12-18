import { serviceMountPath } from "../../../shared/motion-service-url";
import { connectServiceSession, serviceAccountChanged } from "./runtime/diagnosticRequests";
import type { MountContext, SessionAccount, SignInRequest } from "@opendesignai/contracts";
import { createShellSdk } from "@opendesignai/shell-sdk";
import { useEffect, useSyncExternalStore } from "react";
import { invalidateGatewayCache } from "./gatewayClient";
import { captureSwrCache, setPrivateSwrIdentity } from "./swrCache";

const initial = { account: null, error: false };
const empty = () => initial;
const noop = () => {};
const subscribeEmpty = () => noop;

function normalizeAccount(account: SessionAccount): SessionAccount {
  switch (account.state) {
    case "signed-in":
    case "signed-out":
    case "reauth-required":
    case "unavailable":
      return account;
    default:
      return { state: "unavailable" };
  }
}

function sessionChange(previous: SessionAccount | null, next: SessionAccount) {
  if (previous?.state === "signed-out" && next.state === "signed-in") return "login";
  if (previous?.state !== "signed-in") return;
  if (next.state === "signed-out") return "logout";
  if (
    next.state === "signed-in" &&
    previous.user?.id &&
    next.user?.id &&
    previous.user.id !== next.user.id
  )
    return "switch";
}

function createSessionBinding(
  bridge: MountContext["bridge"],
  standalone: boolean,
  diskless?: boolean,
) {
  const sdk = createShellSdk(bridge, []);
  const listeners = new Set<() => void>();
  let snapshot: { account: SessionAccount | null; error: boolean } = initial;
  let revision = 0;
  let pending: Promise<void> | undefined;
  let disposed = false;
  const isCurrentCache = captureSwrCache();

  const publish = (account: SessionAccount | null, error = false) => {
    snapshot = { account: account && normalizeAccount(account), error };
    if (snapshot.account && isCurrentCache()) {
      const { state, user, workspace } = snapshot.account;
      setPrivateSwrIdentity(
        state === "signed-in"
          ? { userId: user?.id, workspaceId: workspace?.id ?? "default" }
          : null,
      );
    }
    for (const listener of listeners) listener();
  };
  let channel: BroadcastChannel | undefined;
  let refreshing = false;
  const applyAccount = (account: SessionAccount) => {
    revision++;
    serviceAccountChanged(sdk.session, account.state);
    if (isCurrentCache()) invalidateGatewayCache();
    publish(account);
  };
  const unsubscribe = sdk.session.on("accountChanged", (account) => {
    const reason = channel && !refreshing && sessionChange(snapshot.account, account);
    applyAccount(account);
    if (reason) channel?.postMessage({ type: "od-session-changed", source: "studio", reason });
  });

  function connectPeers() {
    if (
      standalone ||
      disposed ||
      channel ||
      serviceMountPath() !== "/studio/motion" ||
      typeof BroadcastChannel === "undefined"
    )
      return;
    try {
      channel = new BroadcastChannel("od:session");
    } catch {
      // fail-open: the host session still works when browser storage policy disables channels.
      return;
    }
    let latest = 0;
    channel.onmessage = async ({ data }) => {
      if (
        disposed ||
        data?.type !== "od-session-changed" ||
        (data.source !== "studio" && data.source !== "cloud") ||
        !["logout", "login", "switch"].includes(data.reason)
      )
        return;
      // A notification has no authority over identity. A newer host event wins over this read.
      const request = ++latest;
      const atRevision = ++revision;
      refreshing = true;
      try {
        const result = await sdk.session.getAccount({ refresh: true });
        if (!disposed && revision === atRevision && result.ok) applyAccount(result.data);
      } catch {
        // fail-open: notifications are hints, so retain the confirmed account if refresh fails.
      } finally {
        if (request === latest) refreshing = false;
      }
    };
  }

  return {
    sdk,
    connectPeers,
    standalone,
    diskless,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load() {
      if (snapshot.account || pending) return pending;
      const requested = revision;
      pending = sdk.session.getAccount().then((result) => {
        pending = undefined;
        if (disposed || requested !== revision) return;
        if (result.ok) publish(result.data);
        else publish(null, true);
      });
      return pending;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      channel?.close();
      listeners.clear();
      unsubscribe();
    },
  };
}

const bindings = new Set<ReturnType<typeof createSessionBinding>>();
const subscribers = new Set<() => void>();
const notify = () => {
  for (const subscriber of subscribers) subscriber();
};

export function connectMotionSession(
  bridge: MountContext["bridge"],
  standalone: boolean,
  diskless?: boolean,
  deferred = false,
) {
  const binding = createSessionBinding(bridge, standalone, diskless);
  const disconnectService = standalone ? undefined : connectServiceSession(binding.sdk.session);
  const connect = () => {
    binding.connectPeers();
    bindings.add(binding);
    notify();
  };
  if (!deferred) connect();
  return Object.assign(
    () => {
      disconnectService?.();
      binding.dispose();
      if (bindings.delete(binding)) {
        invalidateGatewayCache();
        notify();
      }
    },
    {
      connect,
      watchConfirmation: disconnectService?.watchConfirmation,
      async verifyAnonymous() {
        await binding.load();
        return binding.snapshot().account?.state === "signed-out";
      },
      isAnonymous: () => binding.snapshot().account?.state === "signed-out",
    },
  );
}

function currentBinding() {
  return bindings.size === 1 ? bindings.values().next().value : undefined;
}

function subscribeBinding(listener: () => void) {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function useBinding() {
  return useSyncExternalStore(subscribeBinding, currentBinding, currentBinding);
}

export function useAccountSummary({ eager = true } = {}) {
  const binding = useBinding();
  const account = useSyncExternalStore(
    binding?.subscribe ?? subscribeEmpty,
    binding?.snapshot ?? empty,
  );
  useEffect(() => {
    if (eager) binding?.load();
  }, [binding, eager]);
  return account;
}

export function isStandaloneSession() {
  return currentBinding()?.standalone ?? true;
}

export function useStandaloneSession() {
  return useBinding()?.standalone ?? true;
}

export function useSessionClient() {
  return useBinding()?.sdk.session;
}

export function getSessionClient() {
  return currentBinding()?.sdk.session;
}

export function requestSignIn(request: SignInRequest = {}) {
  return currentBinding()?.sdk.chrome.requestSignIn(request);
}

export function useShellSdk() {
  return useBinding()?.sdk;
}

export function getShellSdk() {
  return currentBinding()?.sdk;
}

export function useHostedDisklessMode() {
  const binding = useBinding();
  return binding && !binding.standalone ? binding.diskless : undefined;
}
