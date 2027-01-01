import type { IndexDefinition, SearchDocument, SearchDriver, SearchQuery, SearchResult } from './types.js'

const tokenize = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? []

/** Vocabularies smaller than this are never compacted: rebuilding would cost more than it frees. */
const COMPACT_MIN_WORDS = 1024

type TokenIds = Uint16Array | Uint32Array

/** Reused by every {@link TenantPartition.acquire}: ids are interned here, then copied out at their final width. */
let scratch = new Uint32Array(1024)

/**
 * One stored document and its tokens.
 *
 * Tokens are built lazily, on the first search that needs them, and cached
 * against the searchable fields they were built from (`fields`). When those
 * change (an index registered later, or the sampled fields of an unregistered
 * index), the next search rebuilds them. That keeps the results identical to
 * re-tokenizing on every query, which is what this driver used to do.
 */
interface Entry {
  document: SearchDocument
  /** `JSON.stringify` of the fields `ids` were built from; `undefined` when not built. */
  fields?: string | undefined
  /**
   * The document's tokens, as ids into its tenant's vocabulary: 16-bit while
   * the vocabulary fits (the usual case, half the memory), 32-bit past that.
   */
  ids?: TokenIds | undefined
}

/**
 * Everything one tenant has in one index: its documents in insertion order,
 * and a vocabulary of every distinct token they contain. Nothing is shared
 * between tenants, not even the vocabulary.
 */
class TenantPartition {
  /** By document id (`${id}`), in insertion order. */
  readonly entries = new Map<string, Entry>()
  private vocab = new Map<string, number>()
  private words: string[] = []
  /** How many stored documents reference each word; 0 once no document does. */
  private refs: number[] = []
  private liveWords = 0

  /** Interns `tokens`, counting one reference per occurrence. */
  acquire(tokens: readonly string[]): TokenIds {
    if (scratch.length < tokens.length) scratch = new Uint32Array(Math.max(tokens.length, scratch.length * 2))
    const ids = scratch
    for (let k = 0; k < tokens.length; k++) {
      const token = tokens[k]!
      let id = this.vocab.get(token)
      if (id === undefined) {
        id = this.words.length
        this.vocab.set(token, id)
        this.words.push(token)
        this.refs.push(0)
      }
      if (this.refs[id]! === 0) this.liveWords++
      this.refs[id]!++
      ids[k] = id
    }
    // Ids only ever grow between compactions, so checking the vocabulary size
    // now is enough: every id in this document is below it.
    const out = this.words.length <= 0x10000 ? new Uint16Array(tokens.length) : new Uint32Array(tokens.length)
    out.set(ids.subarray(0, tokens.length))
    return out
  }

  /** Drops an entry's token references (before it is replaced, rebuilt or removed). */
  release(entry: Entry): void {
    const ids = entry.ids
    if (!ids) return
    for (let k = 0; k < ids.length; k++) {
      if (--this.refs[ids[k]!]! === 0) this.liveWords--
    }
    entry.ids = undefined
    entry.fields = undefined
  }

  /**
   * Rebuilds the vocabulary once most of it is dead, so a long-running process
   * that keeps indexing new words (ids, hashes, edits) does not grow it forever.
   * Amortised O(1) per release: it only runs after the dead words outnumber the
   * live ones.
   */
  compactIfSparse(): void {
    if (this.words.length < COMPACT_MIN_WORDS || this.liveWords * 2 > this.words.length) return
    const vocab = new Map<string, number>()
    const words: string[] = []
    const refs: number[] = []
    const remap = new Uint32Array(this.words.length)
    for (let old = 0; old < this.words.length; old++) {
      if (this.refs[old] === 0) continue
      remap[old] = words.length
      vocab.set(this.words[old]!, words.length)
      words.push(this.words[old]!)
      refs.push(this.refs[old]!)
    }
    for (const entry of this.entries.values()) {
      const ids = entry.ids
      if (ids) for (let k = 0; k < ids.length; k++) ids[k] = remap[ids[k]!]!
    }
    this.vocab = vocab
    this.words = words
    this.refs = refs
  }

  /**
   * One table per query term over the vocabulary: 2 for an exact token, 1 for a
   * token the term is a proper prefix of, 0 otherwise. Scoring a document then
   * adds table lookups instead of comparing strings.
   */
  weights(terms: readonly string[]): Uint8Array[] {
    return terms.map((term) => {
      const table = new Uint8Array(this.words.length)
      for (let id = 0; id < this.words.length; id++) {
        if (this.refs[id] === 0) continue
        const word = this.words[id]!
        if (word.length < term.length) continue
        if (word === term) table[id] = 2
        else if (word.startsWith(term)) table[id] = 1
      }
      return table
    })
  }

  /** Bytes held by the vocabulary and token ids, an estimate for diagnostics. */
  approximateBytes(): number {
    let bytes = 0
    for (const word of this.words) bytes += 2 * word.length + 32
    for (const entry of this.entries.values()) bytes += entry.ids ? entry.ids.byteLength + 64 : 0
    return bytes
  }
}

/** One index: per-tenant partitions, plus the global insertion order. */
class IndexStore {
  readonly tenants = new Map<string, TenantPartition>()
  /**
   * Every entry, in insertion order across tenants. Only read to pick the
   * sample document of an unregistered index (the first one stored), which
   * decides its searchable fields.
   */
  readonly order = new Set<Entry>()
}

/**
 * In-process full-text driver for dev and tests — no external engine. Scores by
 * term frequency with prefix matching, requires every query term to match (AND
 * semantics), scopes results to the query's tenant, and supports exact-match
 * filters. Good enough for development; swap in {@link MeilisearchDriver} for
 * production-scale relevance.
 *
 * Documents are partitioned by tenant, so a query only ever touches its own
 * tenant's documents, and its cost grows with that tenant's size, not with the
 * whole index. Each document's tokens are built once and cached (see
 * {@link Entry}), as ids into a per-tenant vocabulary.
 */
export class MemorySearchDriver implements SearchDriver {
  private readonly stores = new Map<string, IndexStore>()
  private readonly configs = new Map<string, IndexDefinition>()

  async register(index: IndexDefinition): Promise<void> {
    this.configs.set(index.name, index)
    this.store(index.name)
  }

  async index(indexName: string, document: SearchDocument): Promise<void> {
    const store = this.store(indexName)
    const id = `${document.id}`
    let partition = store.tenants.get(document.tenantId)
    const existing = partition?.entries.get(id)
    if (existing) {
      // Same tenant and id: replaced in place, keeping its position (as `Map.set` does).
      partition!.release(existing)
      existing.document = document
      return
    }
    if (!partition) {
      partition = new TenantPartition()
      store.tenants.set(document.tenantId, partition)
    }
    const entry: Entry = { document }
    partition.entries.set(id, entry)
    store.order.add(entry)
  }

  async bulk(indexName: string, documents: SearchDocument[]): Promise<void> {
    for (const document of documents) await this.index(indexName, document)
  }

  async remove(indexName: string, tenantId: string, id: string): Promise<void> {
    const store = this.store(indexName)
    const partition = store.tenants.get(tenantId)
    const key = `${id}`
    const entry = partition?.entries.get(key)
    if (!entry) return
    partition!.release(entry)
    partition!.entries.delete(key)
    store.order.delete(entry)
    if (partition!.entries.size === 0) store.tenants.delete(tenantId)
  }

  async clear(indexName: string): Promise<void> {
    this.stores.set(indexName, new IndexStore())
  }

  async clearTenant(indexName: string, tenantId: string): Promise<void> {
    const store = this.store(indexName)
    const partition = store.tenants.get(tenantId)
    if (!partition) return
    for (const entry of partition.entries.values()) store.order.delete(entry)
    store.tenants.delete(tenantId)
  }

  async search(indexName: string, query: SearchQuery): Promise<SearchResult> {
    const fields = this.searchableFields(indexName)
    const terms = tokenize(query.q)
    const offset = query.offset ?? 0
    const limit = query.limit ?? 20

    const partition = this.store(indexName).tenants.get(query.tenantId)
    if (!partition) return { hits: [], total: 0 }
    partition.compactIfSparse()

    // Pass 1, in insertion order: filter, and build the tokens a candidate is
    // missing. Filters and tokenization run per document in the same order as
    // they always did, so a field whose `String()` throws still fails the
    // search at the same document.
    const fieldsKey = JSON.stringify(fields)
    const candidates: Entry[] = []
    for (const entry of partition.entries.values()) {
      if (!this.passesFilters(entry.document, query.filters)) continue
      if (terms.length > 0 && entry.fields !== fieldsKey) {
        // The same text the driver always scored: the fields joined by a space.
        const tokens = tokenize(fields.map((field) => String(entry.document[field] ?? '')).join(' '))
        partition.release(entry)
        entry.ids = partition.acquire(tokens)
        entry.fields = fieldsKey
      }
      candidates.push(entry)
    }

    // Pass 2: score. The weight tables are built once, after the vocabulary
    // stopped growing, and never for a query no document survived.
    const tables = terms.length > 0 && candidates.length > 0 ? partition.weights(terms) : []
    const scored: { id: string; score: number; document: SearchDocument }[] = []
    for (const entry of candidates) {
      const score = terms.length > 0 ? scoreIds(entry.ids!, tables) : 0 // empty query matches everything (listing)
      if (score < 0) continue // a required term didn't match
      scored.push({ id: entry.document.id, score, document: entry.document })
    }

    scored.sort((a, b) => b.score - a.score)
    return { hits: scored.slice(offset, offset + limit), total: scored.length }
  }

  /**
   * Approximate bytes held for `indexName` beyond the documents themselves (the
   * vocabularies and token ids). For diagnostics and benchmarks; not part of
   * the {@link SearchDriver} contract.
   */
  approximateIndexBytes(indexName: string): number {
    let bytes = 0
    for (const partition of this.store(indexName).tenants.values()) bytes += partition.approximateBytes()
    return bytes
  }

  private passesFilters(document: SearchDocument, filters: Record<string, unknown> | undefined): boolean {
    if (!filters) return true
    for (const [field, value] of Object.entries(filters)) {
      const actual = document[field]
      if (Array.isArray(value) ? !value.includes(actual) : actual !== value) return false
    }
    return true
  }

  private searchableFields(indexName: string): string[] {
    const config = this.configs.get(indexName)
    if (config) return config.fields
    // No registered config → search every string field except the identifiers.
    const sample = this.store(indexName).order.values().next().value?.document
    if (!sample) return []
    return Object.keys(sample).filter((k) => k !== 'id' && k !== 'tenantId' && typeof sample[k] === 'string')
  }

  private store(indexName: string): IndexStore {
    let store = this.stores.get(indexName)
    if (!store) {
      store = new IndexStore()
      this.stores.set(indexName, store)
    }
    return store
  }
}

/** Sum of each term's weights over the document's tokens; -1 if a term scores 0 (AND). */
function scoreIds(ids: TokenIds, tables: readonly Uint8Array[]): number {
  let total = 0
  for (const table of tables) {
    let termScore = 0
    for (let k = 0; k < ids.length; k++) termScore += table[ids[k]!]!
    if (termScore === 0) return -1
    total += termScore
  }
  return total
}
