import { randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { PERSONAL_MESSAGE_MAX_AGE_MS, PERSONAL_MAX_FUTURE_SKEW_MS, redactPersonalLog } from './guard'

// Orca's default ambient Node types expose only a subset of node:fs. Resolve the synchronous
// primitives used by this file through one narrow adapter rather than changing global declarations.
const {
  closeSync,
  chmodSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} = nodeFs as unknown as {
  closeSync(fd: number): void
  constants: { O_RDONLY: number; O_CREAT: number; O_EXCL: number; O_NOFOLLOW?: number; O_NONBLOCK?: number }
  chmodSync(path: string, mode: number): void
  existsSync(path: string): boolean
  fsyncSync(fd: number): void
  lstatSync(path: string): { isFile(): boolean; size: number; nlink: number }
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): unknown
  openSync(path: string, flags: string | number, mode?: number): number
  readFileSync(path: string, encoding: 'utf8'): string
  renameSync(oldPath: string, newPath: string): void
  rmSync(path: string, options?: { force?: boolean }): void
  writeFileSync(fd: number, data: string, encoding: 'utf8'): void
}

export type PersonalDeliveryStatus = 'pending' | 'sent' | 'uncertain' | 'failed_before_send'

export interface PersonalDeliveryRecord {
  messageId: string
  status: PersonalDeliveryStatus
  createdAt: number
  updatedAt: number
  replyMessageId?: string
  reason?: string
  /** Unique per acquisition. Absent in entries written by older versions. */
  claim?: string
}

export interface PersonalLedgerSnapshot {
  version: 1
  entries: PersonalDeliveryRecord[]
}

/** Synchronous store boundary: a save must be durable before acquireSendLock can return true. */
export interface PersonalLedgerStore {
  load(): PersonalLedgerSnapshot | undefined | null
  save(snapshot: PersonalLedgerSnapshot): void
  /** Runs a load and save with no other writer in between, or throws without running it. */
  exclusive<T>(run: () => T): T
}

export interface PersonalDeliveryLedgerOptions {
  filePath?: string
  store?: PersonalLedgerStore
  /** Soft safety cap: sent/failed records are evicted FIFO; pending/uncertain records are not. */
  maxEntries?: number
  now?: () => number
}

const DEFAULT_MAX_ENTRIES = 2000
/** BSD open-and-flock flag, which Node passes through but does not name. */
const O_EXLOCK = 0x20
const HAS_EXLOCK = (process as unknown as { platform: string }).platform === 'darwin'
const STATUSES = new Set<PersonalDeliveryStatus>(['pending', 'sent', 'uncertain', 'failed_before_send'])

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

/** Undefined when missing. Throws for a link, a non-file or an oversized file. */
export function readPrivateFile(filePath: string, maxBytes: number): string | undefined {
  try {
    const info = lstatSync(filePath)
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error('Unsafe personal state file')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
  chmodSync(filePath, 0o600)
  return readFileSync(filePath, 'utf8')
}

/** Durable same-directory atomic replacement with mode 0600. */
export function writePrivateJson(filePath: string, value: unknown): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  )
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    chmodSync(temporary, 0o600)
    renameSync(temporary, filePath)
    const parent = openSync(directory, 'r', 0)
    try { fsyncSync(parent) } finally { closeSync(parent) }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best effort */ }
    }
    if (existsSync(temporary)) rmSync(temporary, { force: true })
  }
}

/** JSON file store with mode 0600, same-directory atomic replacement and fail-closed loading. */
export class JsonPersonalLedgerStore implements PersonalLedgerStore {
  readonly filePath: string

  constructor(filePath: string, private readonly kernelLock = HAS_EXLOCK) {
    if (!filePath.trim()) throw new Error('Personal ledger path is empty')
    this.filePath = filePath
  }

  load(): PersonalLedgerSnapshot | undefined {
    const raw = readPrivateFile(this.filePath, 4 * 1024 * 1024)
    if (raw === undefined) return undefined
    if (!raw.trim()) throw new Error('Personal delivery ledger is empty; refusing to reset send locks')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('Personal delivery ledger is corrupt; refusing to reset send locks')
    }
    return normalizeSnapshot(parsed)
  }

  save(snapshot: PersonalLedgerSnapshot): void {
    writePrivateJson(this.filePath, snapshot)
  }

  /**
   * Never waits. On macOS the kernel drops the lock with its holder. Elsewhere the lock is the file
   * itself, and one left by a crash refuses every change until it is removed by hand: guessing that a
   * lock is stale could let two writers in, and a lost reply is better than a duplicate.
   */
  exclusive<T>(run: () => T): T {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const { O_RDONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants
    const path = this.filePath + '.lock'
    const fd = openSync(path, O_RDONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | (this.kernelLock ? O_EXLOCK : O_EXCL), 0o600)
    try { return run() } finally {
      closeSync(fd)
      if (!this.kernelLock) try { rmSync(path, { force: true }) } catch { /* Stays locked. */ }
    }
  }
}

function normalizeSnapshot(value: unknown): PersonalLedgerSnapshot {
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) {
    throw new Error('Personal delivery ledger has an unsupported version')
  }
  const rawEntries = (value as { entries?: unknown }).entries
  if (!Array.isArray(rawEntries)) throw new Error('Personal delivery ledger has an unsupported format')

  const seen = new Set<string>()
  const entries: PersonalDeliveryRecord[] = []
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') throw new Error('Personal delivery ledger contains an invalid record')
    const record = raw as Partial<PersonalDeliveryRecord>
    if (
      typeof record.messageId !== 'string' ||
      !record.messageId ||
      typeof record.status !== 'string' ||
      !STATUSES.has(record.status as PersonalDeliveryStatus) ||
      typeof record.createdAt !== 'number' ||
      !Number.isFinite(record.createdAt) ||
      typeof record.updatedAt !== 'number' ||
      !Number.isFinite(record.updatedAt) ||
      seen.has(record.messageId)
    ) {
      throw new Error('Personal delivery ledger contains an invalid or duplicate record')
    }
    seen.add(record.messageId)
    entries.push({
      messageId: record.messageId,
      status: record.status as PersonalDeliveryStatus,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(typeof record.replyMessageId === 'string' ? { replyMessageId: record.replyMessageId } : {}),
      ...(typeof record.reason === 'string' ? { reason: record.reason.slice(0, 500) } : {}),
      ...(typeof record.claim === 'string' ? { claim: record.claim.slice(0, 64) } : {})
    })
  }
  return { version: 1, entries }
}

function evictable(record: PersonalDeliveryRecord, now: number): boolean {
  return record.status === 'failed_before_send' ||
    (record.status === 'sent' && now - record.createdAt > PERSONAL_MESSAGE_MAX_AGE_MS + PERSONAL_MAX_FUTURE_SKEW_MS)
}

function settled(record: PersonalDeliveryRecord): boolean {
  return record.status === 'sent' || record.status === 'uncertain'
}

/**
 * Durable per-source-message send claim.
 *
 * There is deliberately no timeout-based unlock. Only `releaseOnlyIfNeverAttempted` can release a
 * pending claim, and only before transport attempted delivery. When every eviction candidate is a
 * live pending/uncertain lock, a new message is refused rather than deleting that protection.
 *
 * Workers can overlap on a restart, so every change is applied to the current file, under the store's
 * lock, and only to a claim that this instance acquired itself. Reloading never forgets a lock.
 */
export class PersonalDeliveryLedger {
  /** Last known file contents, refreshed by every write. */
  private records = new Map<string, PersonalDeliveryRecord>()
  /** Claim ID by message, only for claims acquired here. Loaded records belong to another worker. */
  private readonly claims = new Map<string, string>()
  private readonly store?: PersonalLedgerStore
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: PersonalDeliveryLedgerOptions | string = {}) {
    const resolved = typeof options === 'string' ? { filePath: options } : options
    this.maxEntries = Math.max(1, Math.floor(resolved.maxEntries ?? DEFAULT_MAX_ENTRIES))
    this.now = resolved.now ?? Date.now
    this.store = resolved.store ?? (resolved.filePath ? new JsonPersonalLedgerStore(resolved.filePath) : undefined)

    const snapshot = this.store?.load()
    if (snapshot) {
      for (const record of snapshot.entries) this.records.set(record.messageId, record)
    }
  }

  get size(): number {
    return this.records.size
  }

  get(messageId: string): PersonalDeliveryRecord | undefined {
    const record = this.records.get(messageId)
    return record ? { ...record } : undefined
  }

  status(messageId: string): PersonalDeliveryStatus | undefined {
    return this.records.get(messageId)?.status
  }

  isLocked(messageId: string): boolean {
    const status = this.status(messageId)
    return status === 'pending' || status === 'sent' || status === 'uncertain'
  }

  /** Atomically creates/reloads the durable pending claim before any network send. */
  acquireSendLock(messageId: string): boolean {
    if (!messageId || this.isLocked(messageId)) return false
    try {
      return this.exclusive(() => this.acquire(messageId))
    } catch {
      // A lock that could not be persisted must not permit an at-most-once send attempt. It may
      // still be on disk (a failed fsync after the rename), so remember whatever is there.
      try { this.records = this.latest() } catch { /* Keep the last known locks. */ }
      return false
    }
  }

  private acquire(messageId: string): boolean {
    const next = this.latest()
    const existing = next.get(messageId)
    if (existing && existing.status !== 'failed_before_send') {
      this.records = next
      return false
    }
    const timestamp = this.now()
    const claim = randomUUID()
    if (existing) {
      next.set(messageId, {
        ...existing,
        status: 'pending',
        updatedAt: timestamp,
        replyMessageId: undefined,
        reason: undefined,
        claim
      })
    } else {
      while (next.size >= this.maxEntries) {
        const oldestEvictable = [...next.values()].find(record => evictable(record, timestamp))
        if (!oldestEvictable) return false
        next.delete(oldestEvictable.messageId)
      }
      next.set(messageId, {
        messageId,
        status: 'pending',
        createdAt: timestamp,
        updatedAt: timestamp,
        claim
      })
    }

    this.commit(next)
    this.claims.set(messageId, claim)
    for (const id of this.claims.keys()) if (!next.has(id)) this.claims.delete(id)
    return true
  }

  markSent(messageId: string, replyMessageId?: string): void {
    this.update(messageId, (record) => ({
      ...record,
      // Uncertainty remains an auditable terminal state even if a late transport receipt arrives.
      status: record.status === 'uncertain' ? 'uncertain' : 'sent',
      updatedAt: this.now(),
      ...(replyMessageId ? { replyMessageId } : {})
    }))
  }

  markUncertain(messageId: string, reason: string): void {
    this.update(messageId, (record) => ({
      ...record,
      status: 'uncertain',
      updatedAt: this.now(),
      reason: redactPersonalLog(reason || 'delivery outcome unknown').slice(0, 500)
    }))
  }

  /** Releases only a never-attempted pending claim; sent/uncertain records stay permanently locked. */
  releaseOnlyIfNeverAttempted(messageId: string, reason?: string): boolean {
    return this.update(messageId, (current) => current.status === 'pending' && ({
      ...current,
      status: 'failed_before_send',
      updatedAt: this.now(),
      ...(reason ? { reason: redactPersonalLog(reason).slice(0, 500) } : {})
    }))
  }

  private update(
    messageId: string,
    change: (record: PersonalDeliveryRecord) => PersonalDeliveryRecord | false
  ): boolean {
    const claim = this.claims.get(messageId)
    if (!claim) return false
    return this.exclusive(() => {
      const next = this.latest()
      const current = next.get(messageId)
      const changed = current?.claim === claim && change(current)
      if (!changed) {
        this.records = next
        return false
      }
      next.set(messageId, changed)
      try {
        this.commit(next)
      } catch (error) {
        // The rename can land before its fsync fails. Losing it later only restores the pending lock.
        const saved = this.latest()
        const record = saved.get(messageId)
        if (record?.claim !== claim || record.status !== changed.status) throw error
        this.records = saved
      }
      return true
    })
  }

  private exclusive<T>(run: () => T): T {
    return this.store ? this.store.exclusive(run) : run() // Without a store there is no other writer.
  }

  private latest(): Map<string, PersonalDeliveryRecord> {
    const snapshot = this.store?.load()
    if (!snapshot) return new Map(this.records)
    const latest = new Map(snapshot.entries.map(record => [record.messageId, record]))
    const now = this.now()
    for (const [id, known] of this.records) {
      const saved = latest.get(id)
      // The file wins, unless it lost a lock that still matters or undid a final state.
      if (saved ? settled(known) && !settled(saved) : !evictable(known, now)) latest.set(id, known)
    }
    return latest
  }

  private commit(next: Map<string, PersonalDeliveryRecord>): void {
    // Never mutate the live cache before durable commit. A failed write must preserve *all* locks.
    this.persist(next)
    this.records = next
  }

  private persist(records: Map<string, PersonalDeliveryRecord>): void {
    if (!this.store) return
    const entries = [...records.values()].map((record) => ({ ...record }))
    this.store.save({ version: 1, entries })
  }
}
