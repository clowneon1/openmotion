import { serviceRoutePath, serviceUrl } from "../../../shared/motion-service-url";
import { workspaceEditorProjectId } from "../motion/runtime/workspaceHistory";
import { hasCloudShellSignal } from "../motion/runtime/cloudRuntime";
import { STUDIO_API_SAME_ORIGIN_CREDENTIALS } from "../components/editor/manualEditingAvailability";
import { projectSourceReadUrl } from '../../../shared/project-source-url';
import { parseProjectIdFromHash } from './projectRouting';
import { diagnosticFetch } from '../motion/runtime/diagnosticFetch';

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const prefetched = new Map<string, { response: Promise<Response | undefined>; controller: AbortController }>();

function studioApiCredentials(): RequestCredentials {
  if (STUDIO_API_SAME_ORIGIN_CREDENTIALS) return "same-origin";
  const host = globalThis.location?.hostname;
  if (host && !LOOPBACK_HOSTS.has(host)) return "same-origin";
  // The cloud shell also authenticates with same-origin cookies when served locally.
  return hasCloudShellSignal("session") ? "same-origin" : "omit";
}

/** New cloud hosts advertise an extensionless route for current file responses.
 * A per-file GET always means "latest", even when the path happens to end in .svg. */
function hostedFileReadUrl(input: string, method = "GET"): string {
  if (!/^(GET|HEAD)$/i.test(method)) return input;
  const match = /^\/api\/projects\/([^/?#]+)\/files\/([^?#]+)(?:\?([^#]*))?$/.exec(input);
  if (!match || !hasCloudShellSignal("fileSource")) return input;
  try {
    const read = projectSourceReadUrl(decodeURIComponent(match[1]), decodeURIComponent(match[2]));
    return match[3] ? read + "&" + match[3] : read;
  } catch {
    return input; // Let the API return its normal error for malformed paths.
  }
}

function studioRequestUrl(input: string, method?: string): string {
  const path = projectPath(serviceRoutePath(input));
  return serviceUrl(hostedFileReadUrl(path, method));
}

/** Starts a GET that the next plain `studioApiFetch` of the same URL consumes, like a document preload. */
export function prefetchStudioApi(input: string): () => void {
  const target = studioRequestUrl(input);
  let early = prefetched.get(target);
  if (!early) {
    const controller = new AbortController();
    const discard = (): undefined => {
      if (prefetched.get(target)?.controller === controller) prefetched.delete(target);
      controller.abort();
    };
    const response = diagnosticFetch(target, { credentials: studioApiCredentials(), signal: controller.signal })
      .then((result) => result.ok ? result : discard(), discard);
    early = { response, controller };
    prefetched.set(target, early);
  }
  return () => {
    if (!early || prefetched.get(target) !== early) return;
    prefetched.delete(target);
    early.controller.abort();
  };
}

export async function studioApiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const target = typeof input === "string" ? studioRequestUrl(input, init?.method) : input;
  const read = () => diagnosticFetch(target, { ...init, credentials: studioApiCredentials() });
  if (typeof target !== "string" || init?.method || init?.body) return read();
  const early = prefetched.get(target);
  if (!early) return read();
  if (init?.headers) {
    // A conditional source read supersedes the bootstrap even if a later edit evicts the validated file.
    if (new Headers(init.headers).has("If-None-Match")) {
      prefetched.delete(target);
      early.controller.abort();
    }
    return read();
  }
  const signal = init?.signal;
  signal?.throwIfAborted();
  prefetched.delete(target);
  const response = await (signal ? new Promise<Response | undefined>((resolve, reject) => {
    const abort = () => {
      early.controller.abort(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void early.response.then((result) => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    });
  }) : early.response);
  signal?.throwIfAborted();
  return response ?? read();
}

export function studioProjectUrl(input: string, projectId?: string | null): string {
  return serviceUrl(projectPath(serviceRoutePath(input), projectId));
}

function projectPath(input: string, projectId?: string | null): string {
  if (!input.startsWith('/api/') || input === '/api/projects' || input.startsWith('/api/projects/')) return input;
  const location = globalThis.location;
  const id = projectId ?? (location && (workspaceEditorProjectId(location.pathname) ?? new URLSearchParams(location.search).get('project') ?? parseProjectIdFromHash(location.hash)));
  if (!id) return input;
  const url = new URL(input, 'http://studio.local');
  if (!url.searchParams.has('projectId')) url.searchParams.set('projectId', id);
  return url.pathname + url.search;
}
