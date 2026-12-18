// ---------------------------------------------------------------------------
// Key-Value Cache Seam (Redis or in-memory fallback)
// ---------------------------------------------------------------------------

export interface AuthKeyValueCache {
  /** Copy a live, expiring value without extending its absolute expiry. */
  copyExpiring?(source: string, destination: string): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Atomically read and delete a key (e.g. Redis GETDEL) for single-use tokens. */
  getdel?(key: string, requireAtomic?: boolean): Promise<string | null>;
}

export class InMemoryAuthCache implements AuthKeyValueCache {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSec: number): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + Math.max(1, ttlSec) * 1000 });
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  async copyExpiring(source: string, destination: string) {
    const entry = this.store.get(source);
    if (entry && entry.expiresAt > Date.now()) this.store.set(destination, { ...entry });
  }

  async getdel(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    this.store.delete(key);
    if (Date.now() >= entry.expiresAt) {
      return null;
    }
    return entry.value;
  }
}

export function createRedisAuthCache(redis: {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", duration: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  getdel?(key: string): Promise<string | null>;
  eval?(script: string, numkeys: number, ...args: string[]): Promise<unknown>;
}): AuthKeyValueCache {
  return {
    async get(key: string) {
      return redis.get(key);
    },
    async set(key: string, value: string, ttlSec: number) {
      await redis.set(key, value, "EX", Math.max(1, Math.floor(ttlSec)));
    },
    async del(key: string) {
      await redis.del(key);
    },
    async copyExpiring(source, destination) {
      await redis.eval?.(
        "if redis.call('PTTL', KEYS[1]) > 0 then return redis.call('COPY', KEYS[1], KEYS[2]) end; return 0",
        2,
        source,
        destination,
      );
    },
    async getdel(key: string, requireAtomic = false) {
      if (typeof redis.getdel === "function") {
        return redis.getdel(key);
      }
      if (typeof redis.eval === "function") {
        const res = await redis.eval(
          "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v",
          1,
          key,
        );
        return typeof res === "string" ? res : null;
      }
      if (requireAtomic) return null;
      const value = await redis.get(key);
      if (value === null) return null;
      await redis.del(key);
      return value;
    },
  };
}
