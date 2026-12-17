// Copied next to the pinned embedder in the API image. Keep this module standalone.
// Newly fetched subsets compete in probation. A second access earns protection
// from one-off scans, with at least a quarter of capacity left for new families.
export function createFontCache(maxBytes = 128 * 1024 ** 2, maxEntries = 4096) {
  const probation = new Map();
  const hot = new Map();
  let retained = 0;
  let protectedBytes = 0;

  return {
    get(key) {
      const entry = hot.get(key) ?? probation.get(key);
      if (!entry) return undefined;
      if (probation.delete(key)) protectedBytes += entry.bytes.length;
      hot.delete(key);
      hot.set(key, entry);
      while (protectedBytes > maxBytes * 0.75 || hot.size > maxEntries * 0.75) {
        const [oldest, demoted] = hot.entries().next().value;
        hot.delete(oldest);
        protectedBytes -= demoted.bytes.length;
        probation.set(oldest, demoted);
      }
      return entry.bytes;
    },

    set(key, bytes, batch) {
      if (hot.has(key) || probation.has(key) || bytes.length > maxBytes - protectedBytes) return;
      while (retained + bytes.length > maxBytes || probation.size + hot.size >= maxEntries) {
        const [oldest, victim] = probation.entries().next().value;
        // Stop an oversized preview from evicting its own prefix on every pass.
        if (batch && victim.batch === batch) return;
        probation.delete(oldest);
        retained -= victim.bytes.length;
      }
      probation.set(key, { bytes, batch });
      retained += bytes.length;
    },
  };
}
