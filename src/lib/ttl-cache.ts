/**
 * Small in-memory caches for data that rarely changes (configuration rows, requirement lists,
 * dashboard counts). Free-plan friendly: every cache is bounded (at most `max` keys, the least
 * recently used dropped first) and every entry expires after `ttlMs`.
 *
 *  - One cache per name, kept on globalThis like the server's other caches, so a Next.js hot reload
 *    reuses it instead of starting a second one.
 *  - Single-flight: callers asking for the same key while it loads share that one load.
 *  - A failed load is never cached: the next caller tries again.
 *  - delete() / clear() drop entries at once. A load already running when they are called is not
 *    stored back (its own callers still get its answer), so a write followed by a read never sees
 *    the value from before the write.
 *  - Callers share the cached value: never mutate it (wrap it in a copy where callers might).
 *
 * Pure (no database, no "server-only"), so scripts/perf-selftest.ts tests it directly.
 */

export interface TtlCache<V> {
  /** The cached value for [key], or the result of [load] (stored for ttlMs). */
  get(key: string, load: () => Promise<V>): Promise<V>;
  delete(key: string): void;
  clear(): void;
  readonly size: number;
}

interface Entry<V> {
  at: number;
  value: Promise<V>;
}

const g = globalThis as unknown as { __psmTtlCaches?: Map<string, Map<string, Entry<unknown>>> };

export function ttlCache<V>(name: string, opts: { ttlMs: number; max?: number; now?: () => number }): TtlCache<V> {
  const ttl = Math.max(0, opts.ttlMs);
  const max = Math.max(1, opts.max ?? 50);
  const now = opts.now ?? Date.now;
  const caches = (g.__psmTtlCaches ??= new Map());
  const entries = () => {
    let m = caches.get(name) as Map<string, Entry<V>> | undefined;
    if (!m) {
      m = new Map();
      caches.set(name, m as Map<string, Entry<unknown>>);
    }
    return m;
  };
  return {
    get(key, load) {
      const m = entries();
      const hit = m.get(key);
      if (hit && now() - hit.at < ttl) {
        // Most recently used last: eviction drops from the front.
        m.delete(key);
        m.set(key, hit);
        return hit.value;
      }
      if (hit) m.delete(key);
      const entry: Entry<V> = { at: now(), value: (async () => load())() };
      m.set(key, entry);
      while (m.size > max) {
        const oldest = m.keys().next().value;
        if (oldest === undefined) break;
        m.delete(oldest);
      }
      entry.value.catch(() => {
        if (m.get(key) === entry) m.delete(key);
      });
      return entry.value;
    },
    delete(key) {
      entries().delete(key);
    },
    clear() {
      entries().clear();
    },
    get size() {
      return entries().size;
    },
  };
}
