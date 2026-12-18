import type { AppConfig } from "../infra/config.ts";

export interface BrowserAuthHost {
  origin: string;
  additional: boolean;
  merged?: boolean;
}

/**
 * Select browser authentication by the external Host preserved by ingress,
 * never by Origin, Referer, or a forwarded-host hint. HTTPS termination does
 * not affect selection or cookie security; those come from configuration.
 * With no opt-in map, retain the historical single-origin behavior.
 */
export function resolveBrowserAuthHost(
  config: AppConfig,
  request: Request,
): BrowserAuthHost | null {
  // The trusted gateway removes all client copies and writes exactly one public origin.
  // Neither the browser Origin nor a forwarded host may opt into the Studio mount.
  const merged = config.MOTION_MERGED_SITE_ORIGIN;
  const host = (request.headers.get("host") ?? new URL(request.url).host).trim().toLowerCase();
  if (merged) {
    const gateway = request.headers.get("x-od-public-origin");
    if (gateway !== null && (config.TRUST_PROXY_HOPS <= 0 || gateway !== merged)) return null;
    const site = new URL(merged);
    if (gateway === merged || host === site.host || (!site.port && host === site.host + ":443"))
      return { origin: merged, additional: true, merged: true };
  }
  const primary = new URL(config.APP_PUBLIC_ORIGIN);
  if (!config.OIDC_TRUSTED_HOSTS) return { origin: primary.origin, additional: false };

  const origins = [primary, ...config.OIDC_TRUSTED_HOSTS.map((item) => new URL(item.origin))];
  for (const entry of origins) {
    const defaultPort = entry.protocol === "https:" ? "443" : "80";
    if (host !== entry.host && (entry.port || host !== `${entry.host}:${defaultPort}`)) continue;
    return { origin: entry.origin, additional: entry !== primary };
  }
  return null;
}
