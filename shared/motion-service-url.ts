// Browser mount state only. Shared URL builders used outside Studio keep their root paths.
let mount: { base: string; shell: string; studio: boolean } | undefined;

function checkedPath(value: unknown): string {
  const base = typeof value === "string" ? value.replace(/\/+$/, "") : "";
  if (base && (!/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(base) || /\/\.{1,2}(?:\/|$)/.test(base))) {
    throw new Error("Motion serviceBase must be an origin-relative path");
  }
  return base;
}

export function connectServiceBase(
  value: unknown,
  shellAssetPrefix?: string,
  navigationBase?: string,
): () => void {
  const base = checkedPath(value);
  const current = {
    base,
    shell: base ? checkedPath(shellAssetPrefix) : "",
    studio:
      Boolean(base) &&
      (navigationBase === "/studio/motion" ||
        (navigationBase === undefined && base === "/studio/_api/motion")),
  };
  mount = current;
  return () => {
    if (mount === current) mount = undefined;
  };
}

// Match complete segments. In particular, /motion, /mcp-setup and host assets are SPA-owned.
const serviceRoute =
  /^\/(?:api|motion-api|design-api|auth|mcp|oauth|connect|mcp-ui|install\.md|design-system|web|editor-assets|guide-assets|icons\/timeline|__hyperframes_config|preview-browser-export\.js|favicon(?:\.[\w-]+)?)(?:[/?#]|$)/;

export function serviceBase(): string {
  return mount?.base ?? "";
}

export function serviceMountPath(): string {
  if (mount?.studio) return "/studio/motion";
  return serviceBase().replace(/\/_svc$/, "");
}

export function isMountedServicePath(path: string): boolean {
  const base = serviceBase();
  if (!base || !(path === base || path.startsWith(base + "/"))) return false;
  return !/(?:^|[/\\])(?:\.|%2e){2}(?:[/\\]|$)/i.test(path.split(/[?#]/, 1)[0]);
}

/** Remove the gateway prefix for internal route matching and the separate preview origin. */
export function serviceRoutePath(path: string): string {
  return isMountedServicePath(path) ? path.slice(serviceBase().length) : path;
}

function resolvePath(path: string): string {
  if (isMountedServicePath(path)) return path;
  // Feature decisions and consent belong to the gateway, outside Motion API.
  if (/^\/(?:__od|ofrep)(?:[/?#]|$)/.test(path)) return (mount?.shell ?? "") + path;
  return serviceRoute.test(path) ? serviceBase() + path : path;
}

export function serviceUrl(input: string): string;
export function serviceUrl(input: string | undefined): string | undefined;
export function serviceUrl(input: string | undefined): string | undefined {
  const base = serviceBase();
  if (!base || !input) return input;
  if (input.startsWith("/") && !input.startsWith("//")) return resolvePath(input);
  if (!/^(?:https?:)?\/\//i.test(input) || !globalThis.location) return input;
  let url: URL;
  try {
    url = new URL(input, location.href);
  } catch {
    return input;
  }
  if (url.origin !== location.origin) return input;
  const target = resolvePath(url.pathname);
  if (target === url.pathname) return input;
  url.pathname = target;
  return url.href;
}

export function serviceInstallUrl(previewUrl = globalThis.location?.origin ?? "") {
  const root =
    serviceBase() && globalThis.location ? location.origin : previewUrl.replace(/\/+$/, "");
  return root + serviceUrl("/install.md");
}
