import { motionMountPath, publicBasePath } from "../infra/public-base.ts";

export function assertSafeReturnTo(
  raw: string | undefined | null,
  base = publicBasePath(),
  merged = false,
): string {
  const mount = merged ? "/studio" : motionMountPath(base);
  const fallback = merged ? "/studio/motion" : mount || "/";
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f]/.test(trimmed)
  ) {
    return fallback;
  }
  if (base) {
    // Only allow navigation inside this mount and the specific service continuations.
    const path = trimmed.split(/[?#]/, 1)[0]!;
    if (
      raw !== trimmed ||
      path.includes("//") ||
      /[\x00-\x1f\x7f]/.test(raw) ||
      /%(?:25|2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(path)
    )
      return fallback;
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return fallback;
    }
    if (decoded.split("/").some((part) => part === "." || part === "..")) return fallback;
    const target = new URL(trimmed, "https://motion.invalid");
    const pathname = target.pathname;
    if (merged) {
      if (
        pathname === base + "/auth/silent-complete" ||
        pathname === base + "/auth/upgrade-handoff"
      )
        return trimmed;
      if (
        !pathname.startsWith("/studio/") ||
        decoded === base ||
        decoded.startsWith(base + "/") ||
        /^\/studio\/(?:_api|_shell|mcp|oauth|\.well-known|auth)(?:\/|$)/i.test(decoded)
      )
        return fallback;
      return trimmed;
    }
    if (pathname !== mount && !pathname.startsWith(mount + "/")) return fallback;
    if (decoded === mount + "/_shell" || decoded.startsWith(mount + "/_shell/")) return fallback;
    const serviceTarget =
      base === mount
        ? /^\/(?:auth|oauth|api|motion-api|_svc)(?:\/|$)/.test(decoded.slice(mount.length))
        : decoded === base || decoded.startsWith(base + "/");
    if (serviceTarget) {
      if (decoded !== pathname) return fallback;
      const continuation = pathname.slice(base.length);
      if (
        ![
          "/auth/desktop/start",
          "/auth/upgrade-handoff",
          "/auth/silent-complete",
          "/oauth/authorize",
        ].includes(continuation)
      )
        return fallback;
      if (
        continuation === "/oauth/authorize" &&
        (target.hash || new Set(target.searchParams.keys()).size !== target.searchParams.size)
      )
        return fallback;
    }
  }
  return trimmed;
}
