export type SwrCacheScope = "public" | "private";

type SwrEnvelope<T> = {
  v: 1;
  savedAt: number;
  expiresAt: number;
  data: T;
};

const STORAGE_PREFIX = "om:swr:v1:";
const PRIVATE_SCOPE_STORAGE_KEY = "om:swr:v1:private-scope";
const ACCOUNT_CHANGE_STORAGE_KEY = "om:account-change";
const DEFAULT_PUBLIC_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PRIVATE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PUBLIC_BYTES = 512 * 1024;
const MAX_PRIVATE_BYTES = 256 * 1024;

function createMemoryCache(persistent: boolean) {
  return {
    entries: new Map<string, SwrEnvelope<unknown>>(),
    privateScope: undefined as string | null | undefined,
    persistent,
  };
}

const standaloneCache = createMemoryCache(true);
let cache = standaloneCache;

export function connectSwrCache(standalone: boolean): () => void {
  const releaseCrossTabSync = standalone ? retainCrossTabAccountSync() : undefined;
  const current = standalone ? standaloneCache : createMemoryCache(false);
  cache = current;
  return () => {
    if (cache !== current) return;
    // Module-level private stores outlive a mounted product; retire them with its account.
    if (!standalone) invalidatePrivateCaches(true);
    cache = standaloneCache;
    releaseCrossTabSync?.();
  };
}
let testModeOverride: boolean | null = null;
let privateCacheEpoch = 0;
let privateCacheController = new AbortController();
const privateCacheListeners = new Set<() => void>();
const identityListeners = new Set<(scope: string | null) => void>();
const accountBoundaryListeners = new Set<(signedOut: boolean) => void>();

/** A tab-local generation shared by private caches and asynchronous reads. */
export function getPrivateCacheEpoch(): number {
  return privateCacheEpoch;
}
export function getPrivateCacheSignal(): AbortSignal {
  return privateCacheController.signal;
}

export function subscribePrivateCacheInvalidation(listener: () => void): () => void {
  privateCacheListeners.add(listener);
  return () => {
    privateCacheListeners.delete(listener);
  };
}

// A confirmed identity (including signed-out) differs from a mounted cache disconnect.
export function subscribePrivateSwrIdentity(listener: (scope: string | null) => void): () => void {
  identityListeners.add(listener);
  return () => { identityListeners.delete(listener); };
}

function publishIdentity(scope: string | null): void {
  for (const listener of identityListeners) {
    try {
      listener(scope);
    } catch {
      // fail-open: continue retiring other private stores after a subscriber fails.
    }
  }
}

/** Remote transitions and local session loss require account-summary reconciliation. */
export function subscribeAccountBoundaryChange(listener: (signedOut: boolean) => void): () => void {
  accountBoundaryListeners.add(listener);
  return () => {
    accountBoundaryListeners.delete(listener);
  };
}

function notifyAccountBoundary(signedOut: boolean): void {
  for (const listener of accountBoundaryListeners) {
    try {
      listener(signedOut);
    } catch {
      // fail-open: continue notifying other account stores.
    }
  }
}

function invalidatePrivateCaches(remote = false): void {
  if (remote) clearSwrMemory("private");
  else clearSwrScope("private");
  const previous = privateCacheController;
  privateCacheController = new AbortController();
  privateCacheEpoch++;
  previous.abort();
  for (const listener of privateCacheListeners) {
    try {
      listener();
    } catch {
      // fail-open: one subscriber must not prevent other stores from retiring.
    }
  }
}

export function captureSwrCache() {
  const current = cache;
  return () => cache === current;
}

function isTestRuntime(): boolean {
  if (testModeOverride !== null) return !testModeOverride;
  const metaEnv = (import.meta as ImportMeta & { env?: { MODE?: string } }).env;
  if (metaEnv?.MODE === "test") return true;
  if (typeof process !== "undefined" && process.env?.VITEST) return true;
  return false;
}

function getStorage(): Storage | null {
  if (!cache.persistent) return null;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function persistedScope(): string | null {
  try {
    return getStorage()?.getItem(PRIVATE_SCOPE_STORAGE_KEY)?.trim() || null;
  } catch {
    // fail-open: blocked storage means no persisted private scope.
    return null;
  }
}

function readAccountChange(): string | null {
  try {
    return getStorage()?.getItem(ACCOUNT_CHANGE_STORAGE_KEY) ?? null;
  } catch {
    // fail-open: blocked storage means no account change was published.
    return null;
  }
}

let lastAccountChange = readAccountChange();

type AccountChange = { revision: string; scope: string | null; signedOut: boolean };

function parseAccountChange(raw: string | null): AccountChange | null {
  try {
    const change = JSON.parse(raw ?? "null") as Partial<AccountChange> | null;
    if (
      change &&
      typeof change.revision === "string" &&
      (change.scope === null || typeof change.scope === "string") &&
      typeof change.signedOut === "boolean"
    ) {
      return change as AccountChange;
    }
  } catch {
    // fail-open: ignore malformed markers.
  }
  return null;
}

function persistAccountChange(scope: string | null, signedOut: boolean): void {
  const storage = getStorage();
  if (!storage) return;
  // Publish the complete boundary first. The old scope key remains a startup mirror
  // and a compatibility signal for tabs running a previous Studio release.
  try {
    lastAccountChange = JSON.stringify({
      revision: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
      scope,
      signedOut,
    });
    storage.setItem(ACCOUNT_CHANGE_STORAGE_KEY, lastAccountChange);
  } catch {
    // fail-open: local invalidation still holds when storage is unavailable.
  }
  try {
    if (scope) storage.setItem(PRIVATE_SCOPE_STORAGE_KEY, scope);
    else storage.removeItem(PRIVATE_SCOPE_STORAGE_KEY);
  } catch {
    // fail-open: ignore storage write failures.
  }
}

export function getPrivateSwrIdentity(): string | null {
  if (cache.privateScope !== undefined) {
    return cache.privateScope;
  }
  const storage = getStorage();
  if (!storage) return null;
  try {
    const persisted = persistedScope();
    const published = parseAccountChange(readAccountChange());
    // An interrupted or in-progress compatibility-mirror write must not restore
    // another identity's private snapshots on a new page load.
    cache.privateScope = published && published.scope !== persisted ? null : persisted;
    return cache.privateScope;
  } catch {
    return null;
  }
}

/**
 * Binds private SWR snapshots to the verified account + workspace identity.
 * Any identity switch (user change, workspace switch, or sign-out) immediately
 * clears previously cached private entries so cross-account/cross-workspace
 * data is never restored from storage.
 */
export function setPrivateSwrIdentity(
  identity: { userId?: string | null; workspaceId?: string | null } | null,
): boolean {
  const userPart = identity?.userId?.trim() || "";
  const workspacePart = identity?.workspaceId?.trim() || "";
  const nextScope = userPart ? `${userPart}:${workspacePart}` : null;
  const currentScope = getPrivateSwrIdentity();
  publishIdentity(nextScope);
  // Another tab may have already published exactly the identity this request verified,
  // while its storage event is still queued. Adopt it without purging or echoing it.
  const raw = readAccountChange();
  const observed = parseAccountChange(raw);
  if (
    raw !== lastAccountChange &&
    observed &&
    !observed.signedOut &&
    observed.scope === nextScope
  ) {
    cache.privateScope = nextScope;
    lastAccountChange = raw;
    invalidatePrivateCaches(true);
    return true;
  }
  if (currentScope === nextScope) return false;
  cache.privateScope = nextScope;
  invalidatePrivateCaches();
  persistAccountChange(nextScope, false);
  return true;
}

function fullKey(scope: SwrCacheScope, key: string): string | null {
  if (scope === "private") {
    const identity = getPrivateSwrIdentity();
    if (!identity) return null;
    return `${STORAGE_PREFIX}private:${identity}:${key}`;
  }
  return `${STORAGE_PREFIX}${scope}:${key}`;
}

export function setSwrCacheEnabledForTests(enabled: boolean | null): void {
  testModeOverride = enabled;
}

export function readSwrCache<T>(scope: SwrCacheScope, key: string): T | null {
  if (isTestRuntime()) return null;
  const k = fullKey(scope, key);
  if (!k) return null;
  const now = Date.now();
  const inMem = cache.entries.get(k);
  if (inMem) {
    if (inMem.expiresAt > now) return inMem.data as T;
    cache.entries.delete(k);
  }
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(k);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SwrEnvelope<T>> | null;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      !("data" in parsed)
    ) {
      storage.removeItem(k);
      return null;
    }
    if (parsed.expiresAt <= now) {
      storage.removeItem(k);
      return null;
    }
    const envelope: SwrEnvelope<T> = {
      v: 1,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : now,
      expiresAt: parsed.expiresAt,
      data: parsed.data as T,
    };
    cache.entries.set(k, envelope);
    return envelope.data;
  } catch {
    try {
      storage.removeItem(k);
    } catch {}
    return null;
  }
}

export function writeSwrCache<T>(
  scope: SwrCacheScope,
  key: string,
  data: T,
  ttlMs = scope === "public" ? DEFAULT_PUBLIC_TTL_MS : DEFAULT_PRIVATE_TTL_MS,
): void {
  if (isTestRuntime()) return;
  const k = fullKey(scope, key);
  if (!k) return;
  const now = Date.now();
  const envelope: SwrEnvelope<T> = {
    v: 1,
    savedAt: now,
    expiresAt: now + Math.max(1000, ttlMs),
    data,
  };
  cache.entries.set(k, envelope);
  const storage = getStorage();
  if (!storage) return;
  try {
    const serialized = JSON.stringify(envelope);
    const maxBytes = scope === "public" ? MAX_PUBLIC_BYTES : MAX_PRIVATE_BYTES;
    if (serialized.length > maxBytes) return;
    storage.setItem(k, serialized);
  } catch {
    // Ignore storage quota / privacy mode errors; in-memory cache still serves the session.
  }
}

function clearSwrMemory(scope: SwrCacheScope): void {
  const prefix = `${STORAGE_PREFIX}${scope}:`;
  for (const key of [...cache.entries.keys()]) {
    if (key.startsWith(prefix)) cache.entries.delete(key);
  }
}

export function clearSwrScope(scope: SwrCacheScope): void {
  clearSwrMemory(scope);
  const prefix = `${STORAGE_PREFIX}${scope}:`;
  const storage = getStorage();
  if (!storage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) keysToRemove.push(k);
    }
    for (const k of keysToRemove) storage.removeItem(k);
  } catch {
    // Ignore storage enumeration failures.
  }
}

export function clearPrivateSwrCache(
  reason: "transition" | "logout" | "unauthorized" = "transition",
): void {
  const hadScope = getPrivateSwrIdentity() !== null;
  publishIdentity(null);
  cache.privateScope = null;
  invalidatePrivateCaches();
  if (reason !== "unauthorized" || hadScope) persistAccountChange(null, reason === "logout");
  // The receiving tabs already reconcile their account and editor; the tab that
  // detected session loss must retire the same mounted state without treating it as a user logout.
  if (reason === "unauthorized" && hadScope) notifyAccountBoundary(false);
}

export function clearAllSwrCache(): void {
  clearSwrScope("public");
  clearSwrScope("private");
}

let crossTabSyncHolders = 0;

// The originating tab owns the shared-storage purge. Receiving tabs only clear
// resident state, so they cannot delete the new account's freshly written snapshots.
function handleCrossTabStorage(event: StorageEvent): void {
  if (event.storageArea && event.storageArea !== getStorage()) return;
  if (
    event.key !== PRIVATE_SCOPE_STORAGE_KEY &&
    event.key !== ACCOUNT_CHANGE_STORAGE_KEY &&
    event.key !== null
  )
    return;
  const marker = readAccountChange();
  const markerChanged = marker !== lastAccountChange;
  if (!markerChanged && event.key === ACCOUNT_CHANGE_STORAGE_KEY) return;
  const change = markerChanged ? parseAccountChange(marker) : null;
  const nextScope = change ? change.scope : persistedScope();
  const scopeChanged = cache.privateScope !== nextScope;
  if (!scopeChanged && !markerChanged && event.key !== null) return;
  publishIdentity(nextScope);
  cache.privateScope = nextScope;
  lastAccountChange = marker;
  invalidatePrivateCaches(true);
  notifyAccountBoundary(nextScope === null && change?.signedOut === true);
}

function retainCrossTabAccountSync(): () => void {
  if (typeof window === "undefined") return () => {};
  if (crossTabSyncHolders === 0) window.addEventListener("storage", handleCrossTabStorage);
  crossTabSyncHolders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    crossTabSyncHolders -= 1;
    if (crossTabSyncHolders === 0) window.removeEventListener("storage", handleCrossTabStorage);
  };
}
