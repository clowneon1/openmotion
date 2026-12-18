import { formatRedirectHostLabel } from "./oauth21.ts";

/** Redirect hosts (never full URIs) for DCR audit logs; input may be unvalidated request JSON. */
export function describeRedirectHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 10)
    .map((uri) =>
      typeof uri === "string" ? formatRedirectHostLabel(uri).slice(0, 200) : typeof uri,
    );
}
