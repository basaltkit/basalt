import type { CacheDriver } from '../driver.js'

interface Entry {
  key: string
  value: unknown
  /** Always present (possibly `undefined`), so every entry has the same shape. */
  expiresAt: number | undefined
  /** Bumped on every rewrite, so an expiry node from before it is recognised as stale. */
  version: number
  tags: Set<string>
  /** Neighbours in recency order: `prev` is less recently used, `next` more. */
  prev: Entry | undefined
  next: Entry | undefined
}

/**
 * How many entries the in-process driver holds before it starts evicting.
 * It is the DEFAULT driver, so it must be bounded: an unbounded map keyed by
 * user-influenced strings (ids, slugs, query fingerprints) is an OOM vector.
 * Raise it — or pass `maxEntries: Infinity` — if you deliberately want no cap.
 */
const DEFAULT_MAX_ENTRIES = 10_000

/** The expiry heap is rebuilt once stale nodes outnumber live ones by this factor (plus slack). */
const HEAP_SLACK = 64

export interface MemoryCacheDriverOptions {
  /**
   * Maximum number of live entries. Past it, expired entries are dropped first,
   * then the least-recently-used ones. Default 10 000; `Infinity` disables the cap.
   */
  maxEntries?: number
}

/** One scheduled expiry. Stale once it no longer matches its key's entry (see `isCurrent`). */
interface Expiry {
  at: number
  key: string
  entry: Entry
  /** The entry's `version` when this node was pushed. */
  version: number
}

/**
 * Bounded in-process cache with LRU eviction. `get` counts as a use, so hot keys
 * survive; cold ones are evicted first.
 *
 * Complexity: `get`, `delete` and `set` below the cap are O(1); `set` at the cap
 * is O(log n) for entries with a TTL and O(1) otherwise. Recency is a doubly
 * linked list through the entries (a use moves the entry to the tail), so the
 * LRU entry is always the head. It is not the `Map`'s insertion order on
 * purpose: V8 keeps a deleted `Map` slot until the table is rebuilt, so
 * "delete the first key, then find the new first key" walks every slot
 * deleted since, which made eviction O(n) again at a constant size. Entries
 * with a TTL are also kept in a min-heap by expiry, so "drop an expired entry
 * before a live one" never scans the cache.
 */
export class MemoryCacheDriver implements CacheDriver {
  private readonly store = new Map<string, Entry>()
  /** Least recently used end of the recency list. */
  private head: Entry | undefined
  /** Most recently used end. */
  private tail: Entry | undefined
  private readonly maxEntries: number
  /**
   * Min-heap of expiries, by time. Nodes are removed lazily: a key that is
   * rewritten or deleted leaves its old node behind, recognised as stale by
   * entry identity and dropped when it reaches the top or at the next rebuild.
   */
  private heap: Expiry[] = []

  constructor(options: MemoryCacheDriverOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  }

  /** Live entry count — useful to assert the bound in tests and diagnostics. */
  get size(): number {
    return this.store.size
  }

  async get(key: string): Promise<unknown> {
    const entry = this.store.get(key)
    if (!entry) return undefined
    if (this.expired(entry, Date.now())) {
      this.remove(entry)
      return undefined
    }
    // A read is a use: move the entry to the most-recently-used end.
    this.unlink(entry)
    this.append(entry)
    return entry.value
  }

  async set(key: string, value: unknown, ttlMs?: number, tags: string[] = []): Promise<void> {
    const now = Date.now()
    const expiresAt = ttlMs !== undefined ? now + ttlMs : undefined
    let entry = this.store.get(key)
    if (entry) {
      // A rewrite counts as a use: updated in place and moved to the MRU end.
      // Its old expiry node, if any, no longer matches `expiresAt` and is
      // treated as stale (see `isCurrent`).
      entry.value = value
      entry.expiresAt = expiresAt
      entry.version++
      entry.tags = new Set(tags)
      this.unlink(entry)
    } else {
      entry = { key, value, expiresAt, version: 0, tags: new Set(tags), prev: undefined, next: undefined }
      this.store.set(key, entry)
    }
    this.append(entry)
    // NaN (a NaN ttl) never compares as expired, in `expired` or here: keep it
    // off the heap, where it would break the ordering.
    if (entry.expiresAt !== undefined && !Number.isNaN(entry.expiresAt)) {
      this.push({ at: entry.expiresAt, key, entry, version: entry.version })
    }
    this.evict(now)
    this.compactHeap()
  }

  async delete(key: string): Promise<boolean> {
    const entry = this.store.get(key)
    if (!entry) return false
    this.remove(entry)
    return true
  }

  async flushPrefix(prefix: string): Promise<void> {
    for (const entry of this.store.values()) {
      if (entry.key.startsWith(prefix)) this.remove(entry)
    }
    this.compactHeap()
  }

  async flushTags(tags: string[]): Promise<void> {
    for (const entry of this.store.values()) {
      if (tags.some((tag) => entry.tags.has(tag))) this.remove(entry)
    }
    this.compactHeap()
  }

  async disconnect(): Promise<void> {
    this.store.clear()
    this.head = undefined
    this.tail = undefined
    this.heap = []
  }

  private expired(entry: Entry, now: number): boolean {
    return entry.expiresAt !== undefined && now >= entry.expiresAt
  }

  /**
   * Reclaim space: expired entries first (free wins), then least-recently-used.
   * Each iteration removes one entry in O(log n) (an expired one, from the
   * heap) or O(1) (the LRU one, the Map's first key). It never walks the cache.
   */
  private evict(now: number): void {
    while (this.store.size > this.maxEntries) {
      const expired = this.popExpired(now)
      if (expired !== undefined) {
        this.remove(this.store.get(expired)!)
        continue
      }
      if (!this.head) return
      this.remove(this.head)
    }
  }

  /**
   * Whether an expiry node still describes its key: the same entry object is
   * stored (not deleted, evicted or re-created) and it has not been rewritten
   * since the node was pushed. Comparing expiry times would not do: the same
   * TTL written twice in one millisecond gives the same time.
   */
  private isCurrent(node: Expiry): boolean {
    return this.store.get(node.key) === node.entry && node.entry.version === node.version
  }

  /** Drops an entry from the map and the recency list. */
  private remove(entry: Entry): void {
    this.store.delete(entry.key)
    this.unlink(entry)
  }

  private append(entry: Entry): void {
    entry.prev = this.tail
    entry.next = undefined
    if (this.tail) this.tail.next = entry
    else this.head = entry
    this.tail = entry
  }

  private unlink(entry: Entry): void {
    if (entry.prev) entry.prev.next = entry.next
    else if (this.head === entry) this.head = entry.next
    if (entry.next) entry.next.prev = entry.prev
    else if (this.tail === entry) this.tail = entry.prev
    entry.prev = undefined
    entry.next = undefined
  }

  /** The key of a live, expired entry, removed from the heap; `undefined` if none has expired. */
  private popExpired(now: number): string | undefined {
    while (this.heap.length > 0) {
      const top = this.heap[0]!
      if (!this.isCurrent(top)) {
        this.pop() // stale: the key was rewritten, deleted or evicted
        continue
      }
      if (top.at > now) return undefined
      this.pop()
      return top.key
    }
    return undefined
  }

  /**
   * Bounds the heap: stale nodes (rewritten, deleted, flushed or evicted keys)
   * would otherwise pile up under a workload that rewrites the same keys.
   * Rebuilding costs O(heap) and runs only once stale nodes outnumber live
   * ones, so it is O(1) amortised per write.
   */
  private compactHeap(): void {
    if (this.heap.length <= 2 * this.store.size + HEAP_SLACK) return
    const live = this.heap.filter((node) => this.isCurrent(node))
    // Bottom-up heapify: O(n).
    this.heap = live
    for (let i = (live.length >> 1) - 1; i >= 0; i--) this.down(i)
  }

  private push(node: Expiry): void {
    const heap = this.heap
    heap.push(node)
    let i = heap.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (heap[parent]!.at <= node.at) break
      heap[i] = heap[parent]!
      i = parent
    }
    heap[i] = node
  }

  private pop(): void {
    const heap = this.heap
    const last = heap.pop()!
    if (heap.length === 0) return
    heap[0] = last
    this.down(0)
  }

  private down(start: number): void {
    const heap = this.heap
    const node = heap[start]!
    let i = start
    for (;;) {
      let child = 2 * i + 1
      if (child >= heap.length) break
      if (child + 1 < heap.length && heap[child + 1]!.at < heap[child]!.at) child++
      if (heap[child]!.at >= node.at) break
      heap[i] = heap[child]!
      i = child
    }
    heap[i] = node
  }
}
