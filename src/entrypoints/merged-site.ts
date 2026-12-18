import type { AppConfig } from "../infra/config.ts";
import { resolveCorsAllowedOrigins } from "../infra/storage.ts";

type MergedSite = { origin: string; serviceBase: string };

export function resolveApiCorsAllowedOrigins(
  config: Pick<
    AppConfig,
    "APP_PUBLIC_ORIGIN" | "PREVIEW_PUBLIC_ORIGIN" | "MOTION_MERGED_SITE_ORIGIN"
  >,
): string[] {
  return resolveCorsAllowedOrigins(
    config.APP_PUBLIC_ORIGIN,
    [config.PREVIEW_PUBLIC_ORIGIN, config.MOTION_MERGED_SITE_ORIGIN].filter(
      (value): value is string => Boolean(value),
    ),
  );
}

/**
 * The isolated host receives no gateway marker or session cookies. Only a signed document grant
 * can select the merged Studio as its parent. Returns `undefined` without a grant and `null` for
 * an unknown parent.
 */
export function previewParent(
  config: Pick<AppConfig, "MOTION_MERGED_SITE_ORIGIN" | "MOTION_MERGED_SITE_AUTH_PREFIX">,
  studioOrigin: string | undefined,
): MergedSite | null | undefined {
  if (!studioOrigin) return undefined;
  if (studioOrigin !== config.MOTION_MERGED_SITE_ORIGIN || !config.MOTION_MERGED_SITE_AUTH_PREFIX)
    return null;
  return { origin: studioOrigin, serviceBase: config.MOTION_MERGED_SITE_AUTH_PREFIX };
}

/** Service origin of the merged Studio that opened the preview, else the configured fallback. */
export function serviceOrigin(site: MergedSite | undefined, fallback: string): string {
  return site ? site.origin + site.serviceBase : fallback;
}
