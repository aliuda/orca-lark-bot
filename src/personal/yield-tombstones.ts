import { PERSONAL_MAX_FUTURE_SKEW_MS, PERSONAL_MESSAGE_MAX_AGE_MS } from './guard'
import { readPrivateFile, writePrivateJson } from './ledger'

/** After this the personal guard refuses the message as too old, so the record is no longer needed. */
const RETENTION_MS = PERSONAL_MESSAGE_MAX_AGE_MS + PERSONAL_MAX_FUTURE_SKEW_MS
const MAX_ENTRIES = 1000
const MAX_BYTES = 256 * 1024

/** Personal messages the official channel already took, by the same hashed key as the ledger.
 * Kept outside ledger.json so an older version can still read that file. Unlike the ledger this
 * fails open: an unreadable file is an empty one, and a failed write still counts in memory. */
export class YieldTombstones {
  private readonly entries = new Map<string, number>()

  constructor(
    private readonly filePath: string,
    private readonly now: () => number,
    private readonly maxEntries = MAX_ENTRIES
  ) {
    try {
      const saved = JSON.parse(readPrivateFile(filePath, MAX_BYTES) ?? '{}') as { version?: unknown; entries?: unknown } | null
      if (saved?.version !== 1 || !Array.isArray(saved.entries)) return
      for (const entry of saved.entries) {
        if (!Array.isArray(entry)) continue
        const [key, at] = entry as unknown[]
        if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) && Number.isSafeInteger(at)) {
          this.entries.set(key, at as number)
        }
      }
      this.prune()
    } catch { /* Fail open. The next add replaces the file. */ }
  }

  get size(): number {
    return this.entries.size
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  add(key: string): void {
    if (this.entries.has(key)) return
    this.entries.set(key, this.now())
    this.prune()
    try {
      writePrivateJson(this.filePath, { version: 1, entries: [...this.entries] })
    } catch { /* Still suppressed until restart. */ }
  }

  private prune(): void {
    const now = this.now()
    for (const [key, at] of this.entries) {
      if (now - at > RETENTION_MS) this.entries.delete(key)
    }
    for (const key of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break
      this.entries.delete(key)
    }
  }
}
