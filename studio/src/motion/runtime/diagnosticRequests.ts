import type { ShellSdk } from "@opendesignai/shell-sdk";
import {
  isMountedServicePath,
  serviceBase,
  serviceRoutePath,
  serviceUrl,
} from "../../../../shared/motion-service-url";

export type SessionConfirmationHost = {
  onSessionConfirmed?(listener: () => void): () => void;
};

type ReadPause = { state: string; reportedAt: number };
type ServiceSession = {
  client: ShellSdk["session"];
  accountBlocked: boolean;
  pause?: ReadPause;
  confirmation?: ReturnType<typeof createConfirmationSubscription>;
  listeners: Set<() => void>;
};
let session: ServiceSession | undefined;

function createConfirmationSubscription(host: SessionConfirmationHost) {
  function subscribe() {
    const listener: { resume?: () => void; stop?: () => void } = {};
    listener.stop = host.onSessionConfirmed?.(() => listener.resume?.());
    return listener;
  }

  let active = subscribe();
  return {
    bindPause(current: ServiceSession, pause: ReadPause) {
      // A queued callback must still refer to its original pause after a second outage.
      if (active.resume) {
        active.stop?.();
        active = subscribe();
      }
      active.resume = () => {
        if (!current.accountBlocked) resume(current, pause);
      };
    },
    stop: () => active.stop?.(),
  };
}

export function connectServiceSession(client: ShellSdk["session"]) {
  const current: ServiceSession = { client, accountBlocked: false, listeners: new Set() };
  session = current;
  return Object.assign(
    () => {
      // Account changes replace the session object but keep this mount's listeners.
      if (session?.listeners === current.listeners) session = undefined;
      current.confirmation?.stop();
      current.confirmation = undefined;
    },
    {
      watchConfirmation(host: SessionConfirmationHost) {
        if (host.onSessionConfirmed) current.confirmation = createConfirmationSubscription(host);
      },
    },
  );
}

export function serviceAccountChanged(client: ShellSdk["session"], state: string) {
  if (session && client === mountedServiceSession()) {
    session = { ...session, accountBlocked: state !== "signed-in", pause: undefined };
  }
}

export function mountedServiceSession() {
  return serviceBase() ? session?.client : undefined;
}

export function serviceReadsPaused() {
  return Boolean(serviceBase() && (session?.accountBlocked || session?.pause));
}

export function subscribeServiceResume(listener: () => void) {
  if (!session || !serviceBase()) return;
  const { listeners } = session;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function resume(current: ServiceSession, pause: ReadPause | undefined) {
  if (!pause || current !== session || current.pause !== pause || !serviceBase()) return;
  current.pause = undefined;
  if (!current.accountBlocked) {
    for (const listener of current.listeners) listener();
  }
}

export function retryServiceRead(retry: () => void) {
  const current = session;
  if (!current || !serviceBase()) return retry();
  const pause = current.pause;
  return current.client.getAccount({ refresh: true }).then(
    (result) => {
      if (current !== session || !serviceBase() || !result.ok || result.data.state !== "signed-in")
        return;
      if (current.pause && current.pause !== pause) return;
      if (current.confirmation && (current.accountBlocked || current.pause)) return;
      current.accountBlocked = false;
      resume(current, pause);
      retry();
    },
    () => {
      console.warn("Motion could not refresh the shell account");
    },
  );
}

export function isGatewayPause(status: number | undefined, state: unknown): state is string {
  return (
    (status === 403 && (state === "account_mismatch" || state === "workspace_mismatch")) ||
    (status === 503 && state === "unavailable")
  );
}

export function serviceFailureCode(data: Record<string, unknown>) {
  const nested = data?.error as { code?: unknown } | undefined;
  const code = data?.state ?? data?.errorCode ?? data?.code ?? nested?.code;
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/i.test(code) ? code : undefined;
}

function businessRequest(url: string): boolean {
  if (!globalThis.location) return false;
  const target = new URL(url, location.href);
  return (
    target.origin === location.origin &&
    isMountedServicePath(target.pathname) &&
    /^\/(?:api|motion-api|design-api|connect)(?:\/|$)/.test(serviceRoutePath(target.pathname))
  );
}

async function notifySession(current: ServiceSession, status: number, response?: Response) {
  let data: Record<string, unknown> = {};
  if (response?.headers.get("content-type")?.includes("application/json")) {
    data = await response
      .clone()
      .json()
      .catch(() => ({ code: undefined }));
  }
  if (current !== session || !serviceBase()) return;
  const state = data?.state;
  const code = serviceFailureCode(data);
  if (current.confirmation && status === 403 && isGatewayPause(status, code)) {
    current.accountBlocked = true;
  }
  let pause: ReadPause | undefined;
  if (isGatewayPause(status, state)) {
    const reportedAt = Date.now();
    if (current.pause?.state === state && reportedAt - current.pause.reportedAt < 5000) return;
    pause = { state, reportedAt };
    current.pause = pause;
    if (state === "unavailable" && !current.accountBlocked) {
      current.confirmation?.bindPause(current, pause);
    }
  }
  // Report only the bounded machine code, never service messages or request URLs.
  void reportFailure(current, status, code, pause);
}

async function reportFailure(
  current: ServiceSession,
  status: number,
  code: string | undefined,
  pause?: ReadPause,
) {
  try {
    const result = await current.client.reportAuthFailure({ status, code });
    if (result.ok && result.data.handled) return;
  } catch {
    console.warn("Motion could not report the service status to the shell", status);
  }
  if (!current.confirmation) resume(current, pause);
}

export function observeServiceStatus(target: string, deferUnauthorized = false) {
  const current = session;
  if (!current || !serviceBase() || !businessRequest(target)) return;
  return (status: number, response?: Response) => {
    if (current.confirmation && status === 401) current.accountBlocked = true;
    if (!current.confirmation && status >= 200 && status < 300) resume(current, current.pause);
    if (status === 403 || status === 503 || (status === 401 && !deferUnauthorized)) {
      return notifySession(current, status, response).catch(() => {
        console.warn("Motion could not read the service status", status);
      });
    }
  };
}

function send(input: RequestInfo | URL, init?: RequestInit) {
  return init === undefined ? globalThis.fetch(input) : globalThis.fetch(input, init);
}

export function serviceFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  deferUnauthorized = false,
): Promise<Response> {
  if (!serviceBase()) return send(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const target = serviceUrl(url);
  let request = input;
  if (target !== url) {
    if (typeof input === "string") request = target;
    else if (input instanceof URL) request = new URL(target);
    else request = new Request(target, input);
  }
  const observe = observeServiceStatus(target, deferUnauthorized);
  const pending = send(request, init);
  if (!observe) return pending;
  return pending.then(async (response) => {
    await observe(response.status, response);
    return response;
  });
}

export function serviceEvents(url: string): EventSource {
  return new EventSource(serviceUrl(url));
}
