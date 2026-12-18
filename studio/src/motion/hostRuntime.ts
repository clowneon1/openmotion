import { connectServiceBase } from "../../../shared/motion-service-url";
import type { RuntimeEnv } from "@opendesignai/contracts";
import { workspacePathname } from "./runtime/workspaceHistory";
import {
  declareCloudDisklessMode,
  isolatedGamePlayOrigin,
  legacyPreviewOrigin,
  RUNTIME_CONFIG_TIMEOUT_MS,
} from "./runtime/cloudRuntime";
import { MOTION_RUNTIME_CONFIG_ROUTE, isEditorSpaPath } from "../../../shared/spa-routes";
import { prefetchEditorBootstrap } from "../utils/editorOpeningValidation";
import { studioApiFetch } from "../utils/studioApiFetch";
import { requestedProject, validWorkspaceProject } from "./workspaceRouting";

type RuntimeDescriptor = { previewOrigin: string | null; gamePlayOrigin: string | null };
type PreviewScope = { generation: string; accountId: string; workspaceId: string };
export type PreviewHost = {
  getPreviewScope?(): PreviewScope | undefined;
  takeVerifiedPreview?(projectId: string):
    | (PreviewScope & {
        projectId: string;
        verifiedAt: number;
        body: Record<string, unknown>;
      })
    | undefined;
};

type HostedRuntime = {
  preview?: { projectId: string; host: PreviewHost };
  controller?: AbortController;
  descriptor?: RuntimeDescriptor;
  request?: Promise<RuntimeDescriptor | Error>;
};

let mountedEnv: { env: RuntimeEnv } | undefined;
let hosted: HostedRuntime | undefined;
let disconnectActive: (() => void) | undefined;

function requestDescriptor(runtime: HostedRuntime): Promise<RuntimeDescriptor | Error> {
  if (runtime.request) return runtime.request;
  const controller = new AbortController();
  runtime.controller = controller;
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Motion runtime descriptor timed out", "TimeoutError"));
  }, RUNTIME_CONFIG_TIMEOUT_MS);
  runtime.request = studioApiFetch(MOTION_RUNTIME_CONFIG_ROUTE, { signal: controller.signal })
    .then(async (response) => {
      if (!response.ok) throw new Error(`Motion runtime descriptor returned ${response.status}`);
      const { previewOrigin, gamePlayOrigin } = (await response.json()) as {
        previewOrigin?: unknown;
        gamePlayOrigin?: unknown;
      };
      return {
        previewOrigin: typeof previewOrigin === "string" ? new URL(previewOrigin).origin : null,
        gamePlayOrigin: isolatedGamePlayOrigin(gamePlayOrigin),
      };
    })
    .finally(() => clearTimeout(timeout))
    .then(
      (descriptor) => {
        runtime.descriptor = descriptor;
        return descriptor;
      },
      (error: unknown) => {
        runtime.request = undefined;
        return error instanceof Error ? error : new Error(String(error));
      },
    );
  return runtime.request;
}

const storedId = (id: string | null): id is string =>
  !!id && id !== "project" && validWorkspaceProject(id);

function directEditorProject(basePath?: string): string | null {
  const pathname = workspacePathname(location.pathname, basePath);
  const { search, hash } = location;
  const query = new URLSearchParams(search);
  const projectId = requestedProject(search, hash, pathname);
  const sessionId = query.get("session");
  return isEditorSpaPath(pathname, search, hash) &&
    storedId(projectId) &&
    (sessionId === null || storedId(sessionId)) &&
    query.get("templates") !== "1"
    ? projectId
    : null;
}

function sameScopeValue(current: string, verified: string) {
  return typeof current === "string" && current.length > 0 && current === verified;
}

export function takeHostPreview(projectId: string) {
  if (!hosted?.preview) return;
  const preview = hosted.preview;
  delete hosted.preview;
  const { host } = preview;
  if (preview.projectId !== projectId || typeof host.getPreviewScope !== "function") return;
  const receipt = host.takeVerifiedPreview?.(projectId);
  if (!receipt) return;
  const scope = host.getPreviewScope();
  if (!scope) return;
  const age = Date.now() - receipt.verifiedAt;
  if (
    receipt.projectId === projectId &&
    receipt.body?.ok === true &&
    receipt.body.projectId === projectId &&
    Number.isFinite(receipt.verifiedAt) &&
    age >= 0 &&
    age < 5_000 &&
    sameScopeValue(scope.generation, receipt.generation) &&
    sameScopeValue(scope.accountId, receipt.accountId) &&
    sameScopeValue(scope.workspaceId, receipt.workspaceId)
  )
    return receipt.body;
}

export function runtimeMode(): RuntimeEnv["mode"] | undefined {
  return mountedEnv?.env.mode;
}

export function isolatedPreviewOrigin(): string | undefined {
  if (!hosted) return legacyPreviewOrigin();
  return hosted.descriptor?.previewOrigin ?? undefined;
}

/** Undefined once the preview origin is known; otherwise settles when the host's descriptor does. */
export function pendingHostRuntime(): Promise<void> | undefined {
  if (!hosted || hosted.descriptor) return;
  return requestDescriptor(hosted).then((result) => {
    if (result instanceof Error) throw result;
  });
}

export function afterHostRuntime(callback: () => void): void {
  const runtime = hosted;
  if (!runtime || runtime.descriptor) return callback();
  void requestDescriptor(runtime).then((result) => {
    if (hosted === runtime && !(result instanceof Error)) callback();
  });
}

export function motionBasePath(env: RuntimeEnv & { serviceBase?: string }, path: string) {
  return env.serviceBase ? path.replace(/\/+$/, "") || "/" : path;
}

export function connectHostRuntime(
  env: RuntimeEnv & { serviceBase?: string; shellAssetPrefix?: string },
  product: boolean,
  basePath?: string,
  host?: PreviewHost,
): () => void {
  const previous = disconnectActive;
  if (basePath) basePath = motionBasePath(env, basePath);
  const releaseBase = connectServiceBase(
    env.serviceBase,
    env.shellAssetPrefix ?? (basePath && basePath !== "/" ? basePath + "/_shell" : undefined),
    basePath,
  );
  let disconnect: () => void;
  try {
    disconnect = product ? connectProduct(env, basePath, host) : connectEnv(env);
  } catch (error) {
    releaseBase();
    throw error;
  }
  let connected = true;
  const release = () => {
    if (!connected) return;
    connected = false;
    if (disconnectActive === release) disconnectActive = undefined;
    disconnect();
    releaseBase();
  };
  disconnectActive = release;
  previous?.();
  return release;
}

function connectEnv(env: RuntimeEnv): () => void {
  const mounted = { env };
  mountedEnv = mounted;
  return () => {
    if (mountedEnv === mounted) mountedEnv = undefined;
  };
}

function connectProduct(env: RuntimeEnv, basePath?: string, host?: PreviewHost): () => void {
  const releaseEnv = connectEnv(env);
  const diskless: unknown = env.features.diskless;
  if (typeof diskless !== "boolean" && import.meta.env.DEV) {
    console.warn("features.diskless is not set; Motion runs as diskless.");
  }
  const runtime: HostedRuntime = {};
  const readGamePlayOrigin =
    diskless === false
      ? undefined
      : async () => {
          const result = await requestDescriptor(runtime);
          return result instanceof Error ? null : result.gamePlayOrigin;
        };
  const restoreMode = declareCloudDisklessMode(diskless !== false, readGamePlayOrigin);
  hosted = runtime;
  let releaseBootstrap: (() => void) | undefined;
  const dispose = () => {
    releaseBootstrap?.();
    if (hosted === runtime) hosted = undefined;
    runtime.controller?.abort();
    releaseEnv();
    restoreMode();
  };
  try {
    if (diskless === false) runtime.descriptor = { previewOrigin: null, gamePlayOrigin: null };
    else void requestDescriptor(runtime);
    const projectId = directEditorProject(basePath);
    if (projectId && diskless !== false && host?.takeVerifiedPreview)
      runtime.preview = { projectId, host };
    if (projectId) releaseBootstrap = prefetchEditorBootstrap(projectId);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
