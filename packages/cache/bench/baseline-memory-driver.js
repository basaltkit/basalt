// Frozen copy of dist/drivers/memory.js as of main c3986a88 (before the O(1) eviction). Benchmark/test oracle only: never imported by src/.
/**
 * How many entries the in-process driver holds before it starts evicting.
 * It is the DEFAULT driver, so it must be bounded: an unbounded map keyed by
 * user-influenced strings (ids, slugs, query fingerprints) is an OOM vector.
 * Raise it — or pass `maxEntries: Infinity` — if you deliberately want no cap.
 */
const DEFAULT_MAX_ENTRIES = 10_000;
/**
 * Bounded in-process cache with LRU eviction. `get` counts as a use, so hot keys
 * survive; cold ones are evicted first.
 */
export class MemoryCacheDriver {
    store = new Map();
    maxEntries;
    constructor(options = {}) {
        this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    }
    /** Live entry count — useful to assert the bound in tests and diagnostics. */
    get size() {
        return this.store.size;
    }
    async get(key) {
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
        if (this.expired(entry)) {
            this.store.delete(key);
            return undefined;
        }
        // Re-insert to move the key to the most-recently-used end of the Map.
        this.store.delete(key);
        this.store.set(key, entry);
        return entry.value;
    }
    async set(key, value, ttlMs, tags = []) {
        this.store.delete(key); // rewrite counts as a use → move to the MRU end
        this.store.set(key, {
            value,
            ...(ttlMs !== undefined ? { expiresAt: Date.now() + ttlMs } : {}),
            tags: new Set(tags),
        });
        this.evict();
    }
    async delete(key) {
        return this.store.delete(key);
    }
    async flushPrefix(prefix) {
        for (const key of this.store.keys()) {
            if (key.startsWith(prefix))
                this.store.delete(key);
        }
    }
    async flushTags(tags) {
        for (const [key, entry] of this.store) {
            if (tags.some((tag) => entry.tags.has(tag)))
                this.store.delete(key);
        }
    }
    async disconnect() {
        this.store.clear();
    }
    expired(entry) {
        return entry.expiresAt !== undefined && Date.now() >= entry.expiresAt;
    }
    /** Reclaim space: expired entries first (free wins), then least-recently-used. */
    evict() {
        if (this.store.size <= this.maxEntries)
            return;
        for (const [key, entry] of this.store) {
            if (this.store.size <= this.maxEntries)
                return;
            if (this.expired(entry))
                this.store.delete(key);
        }
        for (const key of this.store.keys()) {
            if (this.store.size <= this.maxEntries)
                return;
            this.store.delete(key);
        }
    }
}
