import { randomUUID } from 'node:crypto'
import {
  BoundedCollection,
  STORAGE_VALUE_BYTES,
  serializedBytes,
  writeBoundedValue,
  type KeyValueStorage
} from './bounded-storage'
import { clipMarkdown, trimBlankLines } from './lark/card-markdown'
import { CARD_TEXT_LIMITS } from './lark/cards'
import { truncateRunes } from './lark/message-content'
import type {
  BridgeRequestRecord,
  ConversationBinding,
  DiscoveredGroup,
  DmProbeReceipt,
  OwnerPairingState,
  RouteVerification,
  QuestionRecord,
  ReplyHandleBinding,
  ThreadBinding
} from './types'

export type { KeyValueStorage } from './bounded-storage'

export const STORAGE_KEYS = {
  dedupe: 'bridge:dedupe:v1',
  bindings: 'bridge:bindings:v1',
  replyHandles: 'bridge:reply-handles:v1',
  requests: 'bridge:requests:v1',
  owner: 'bridge:owner:v1',
  /** Setup wizard facts that survive restarts (MCP bridge last seen). */
  setup: 'bridge:setup:v1',
  dmProbe: 'bridge:dm-probe:v1',
  /** Latest delivered Bot reply per (app scope, route fingerprint); outlives request history. */
  routeVerified: 'bridge:route-verified:v1',
  /** Threads opened by the Bot (thread bindings + item card state). */
  threads: 'bridge:threads:v1',
  /** Decision cards posted with lark_bridge_ask. */
  questions: 'bridge:questions:v1',
  /** Non-allowlisted groups that @-mentioned the bot (panel only). */
  discoveredGroups: 'bridge:groups:discovered:v1',
  /** Group display names read from Feishu (cache). */
  chatNames: 'bridge:groups:names:v1',
  /**
   * Read-only watch: inbox roots whose binding descriptor may still be ACTIVE on disk. Added when
   * an active descriptor is published, removed only once its deactivation durably succeeded, so a
   * restart can still revoke a root the watch was switched away from while the worker was stopped.
   */
  watchRoots: 'bridge:watch-roots:v1'
} as const

const MAX_WATCH_ROOTS = 16

export const MAX_THREAD_ENTRIES = 300
export const MAX_QUESTION_ENTRIES = 200
export const MAX_DISCOVERED_GROUPS = 20
export const MAX_ROUTE_VERIFICATIONS = 64
/** Marks a `bridge:route-verified:v1` read that failed at load (distinct from a missing key). */
const ROUTE_VERIFIED_UNREAD = Symbol('route-verified-unread')
const MAX_CHAT_NAMES = 200

export interface ChatNameEntry {
  chatId: string
  name: string
  fetchedAt: number
}

const MAX_DEDUPE_ENTRIES = 1000
const MAX_BINDING_ENTRIES = 500
const MAX_REQUEST_RECORDS = 200
const MIN_HISTORY_SLOTS = 50

interface DedupeEntry {
  messageId: string
  seenAt: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Evicts eligible records in caller-supplied order, including JSON array punctuation in the budget. */
function prune<T>(items: T[], oldestFirst: T[], maxEntries: number): T[] {
  const kept = new Map(items.map((item) => [item, serializedBytes(item) + 1]))
  let bytes = 1
  for (const size of kept.values()) bytes += size
  for (const item of oldestFirst) {
    if (kept.size <= maxEntries && bytes <= STORAGE_VALUE_BYTES) break
    bytes -= kept.get(item)!
    kept.delete(item)
  }
  return Array.from(kept.keys())
}

/** Retain the text used for delivery while a request is pending and only previews once posted. */
function compactRequest(record: BridgeRequestRecord): BridgeRequestRecord {
  const posted = record.status === 'posted'
  const preview = (text: string | undefined, limit: number): string | undefined =>
    text === undefined ? undefined : truncateRunes(text.trim(), limit)
  const body = (text: string | undefined, postedLimit: number, pendingLimit: number) =>
    posted || text === undefined ? preview(text, postedLimit) : clipMarkdown(trimBlankLines(text), pendingLimit)
  const progressHistory = !record.outcome && !posted
    ? (record.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries).map((entry) => ({
        at: entry.at,
        stage: preview(entry.stage, CARD_TEXT_LIMITS.progressStage),
        text: preview(entry.text, CARD_TEXT_LIMITS.progressText) ?? ''
      }))
    : []
  return {
    ...record,
    rawText: posted ? '' : preview(record.rawText, CARD_TEXT_LIMITS.prompt) ?? '',
    promptText: preview(record.promptText || record.rawText, posted ? 80 : CARD_TEXT_LIMITS.prompt) ?? '',
    progressHistory,
    finalAnswer: body(record.finalAnswer, 120, CARD_TEXT_LIMITS.answer),
    errorMessage: body(record.errorMessage, 200, CARD_TEXT_LIMITS.error),
    deliveryError: preview(record.deliveryError, 240)
  }
}

/**
 * Persistent state store backed by Orca plugin storage (`storage:own`).
 * Serializes mutations via an internal promise queue so concurrent Feishu events
 * or out-of-order Bot callbacks never clobber each other's writes.
 */
export class BridgeStore {
  private readonly bindings: BoundedCollection
  private readonly replyHandles: BoundedCollection
  private readonly requests: BoundedCollection
  private readonly threads: BoundedCollection
  private readonly questions: BoundedCollection
  private loading?: Promise<void>
  private dedupeMap = new Map<string, number>()
  private bindingsMap = new Map<string, ConversationBinding>()
  private replyHandlesMap = new Map<string, ReplyHandleBinding>()
  private requestsMap = new Map<string, BridgeRequestRecord>()
  private threadsMap = new Map<string, ThreadBinding>()
  private questionsMap = new Map<string, QuestionRecord>()
  private discovered: DiscoveredGroup[] = []
  private chatNames = new Map<string, ChatNameEntry>()
  private ownerState: OwnerPairingState = {}
  private dmProbeReceipt?: DmProbeReceipt
  /** Newest first, at most `MAX_ROUTE_VERIFICATIONS`. */
  private routeVerifications: RouteVerification[] = []
  /** The index could not be read at load: re-read before any write so it is never overwritten unread. */
  private routeVerificationsUnread = false
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {
    this.bindings = new BoundedCollection(storage, STORAGE_KEYS.bindings)
    this.replyHandles = new BoundedCollection(storage, STORAGE_KEYS.replyHandles)
    this.requests = new BoundedCollection(storage, STORAGE_KEYS.requests)
    this.threads = new BoundedCollection(storage, STORAGE_KEYS.threads)
    this.questions = new BoundedCollection(storage, STORAGE_KEYS.questions)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  load(): Promise<void> {
    this.loading ??= this.loadState().catch((err) => {
      this.loading = undefined
      throw err
    })
    return this.loading
  }

  private async loadState(): Promise<void> {
    const [
      rawDedupe, rawBindings, rawReplyHandles, rawRequests, rawOwner, rawThreads, rawQuestions, rawDiscovered, rawNames,
      rawDmProbe, rawRouteVerified
    ] =
      await Promise.all([
        this.storage.get(STORAGE_KEYS.dedupe),
        this.bindings.load(),
        this.replyHandles.load(),
        this.requests.load(),
        this.storage.get(STORAGE_KEYS.owner),
        this.threads.load(),
        this.questions.load(),
        this.storage.get(STORAGE_KEYS.discoveredGroups),
        this.storage.get(STORAGE_KEYS.chatNames),
        this.storage.get(STORAGE_KEYS.dmProbe).catch(() => null),
        this.storage.get(STORAGE_KEYS.routeVerified).catch(() => ROUTE_VERIFIED_UNREAD)
      ])

    this.threadsMap.clear()
    for (const item of rawThreads) {
      if (isObject(item) && typeof item.conversationKey === 'string' && typeof item.threadId === 'string') {
        this.threadsMap.set(item.conversationKey, item as unknown as ThreadBinding)
      }
    }
    this.questionsMap.clear()
    for (const item of rawQuestions) {
      if (isObject(item) && typeof item.questionId === 'string' && typeof item.messageId === 'string') {
        this.questionsMap.set(item.questionId, item as unknown as QuestionRecord)
      }
    }
    this.discovered = Array.isArray(rawDiscovered)
      ? (rawDiscovered.filter(
          (item) => isObject(item) && typeof item.chatId === 'string'
        ) as unknown as DiscoveredGroup[])
      : []
    this.chatNames.clear()
    if (Array.isArray(rawNames)) {
      for (const item of rawNames) {
        if (isObject(item) && typeof item.chatId === 'string' && typeof item.name === 'string') {
          this.chatNames.set(item.chatId, item as unknown as ChatNameEntry)
        }
      }
    }

    this.dedupeMap.clear()
    if (Array.isArray(rawDedupe)) {
      for (const item of rawDedupe) {
        if (isObject(item) && typeof item.messageId === 'string' && typeof item.seenAt === 'number') {
          this.dedupeMap.set(item.messageId, item.seenAt)
        }
      }
    }

    this.bindingsMap.clear()
    for (const item of rawBindings) {
      if (isObject(item) && typeof item.conversationKey === 'string') {
        this.bindingsMap.set(item.conversationKey, item as unknown as ConversationBinding)
      }
    }
    this.replyHandlesMap.clear()
    for (const item of rawReplyHandles) {
      if (
        isObject(item) && item.visibility === 'owner-dm' && typeof item.conversationKey === 'string' &&
        typeof item.sourceChatId === 'string' && typeof item.ownerOpenId === 'string' &&
        typeof item.pairingRevision === 'string' && typeof item.targetBot === 'string' &&
        typeof item.lastMessageId === 'string' && typeof item.updatedAt === 'number'
      ) {
        this.replyHandlesMap.set(item.conversationKey, item as unknown as ReplyHandleBinding)
      }
    }

    this.requestsMap.clear()
    for (const item of rawRequests) {
      if (isObject(item) && typeof item.requestId === 'string') {
        this.requestsMap.set(item.requestId, compactRequest(item as unknown as BridgeRequestRecord))
      }
    }

    if (isObject(rawOwner)) {
      this.ownerState = rawOwner as unknown as OwnerPairingState
    } else {
      this.ownerState = {}
    }
    if (
      isObject(rawDmProbe) &&
      typeof rawDmProbe.revision === 'string' &&
      typeof rawDmProbe.pairingRevision === 'string' &&
      typeof rawDmProbe.botName === 'string' &&
      typeof rawDmProbe.verifiedAt === 'string' &&
      Number.isFinite(Date.parse(rawDmProbe.verifiedAt))
    ) {
      this.dmProbeReceipt = {
        revision: rawDmProbe.revision,
        pairingRevision: rawDmProbe.pairingRevision,
        botName: rawDmProbe.botName,
        verifiedAt: rawDmProbe.verifiedAt
      }
    }
    // A failed read only hides verification badges until it succeeds; it never fails startup.
    this.routeVerificationsUnread = rawRouteVerified === ROUTE_VERIFIED_UNREAD
    this.routeVerifications = this.routeVerificationsUnread ? [] : parseRouteVerifications(rawRouteVerified)
  }

  /**
   * Atomically checks & records `messageId`. Returns `true` if newly claimed, `false` if duplicate.
   * The claim is written durably before it is published in memory, so a failed write leaves the
   * id unclaimed and a Feishu redelivery is still processed.
   */
  async claimMessageId(messageId: string, now: number): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (this.dedupeMap.has(messageId)) {
        return false
      }
      const next = new Map(this.dedupeMap)
      next.set(messageId, now)
      await this.commitDedupe(next, messageId)
      return true
    })
  }

  /**
   * Rolls back a claim whose follow-up acceptance write failed, so the redelivered event is
   * processed instead of being dropped as a duplicate.
   */
  async releaseMessageId(messageId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.dedupeMap.has(messageId)) return
      const next = new Map(this.dedupeMap)
      next.delete(messageId)
      await this.commitDedupe(next)
    })
  }

  private async commitDedupe(next: Map<string, number>, claimedId?: string): Promise<void> {
    const entries: DedupeEntry[] = Array.from(next, ([messageId, seenAt]) => ({ messageId, seenAt }))
    const oldest = entries.filter(({ messageId }) => messageId !== claimedId).sort((a, b) => a.seenAt - b.seenAt)
    const kept = prune(entries, oldest, MAX_DEDUPE_ENTRIES)
    await writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, kept)
    this.dedupeMap = new Map(kept.map(({ messageId, seenAt }) => [messageId, seenAt]))
  }

  hasMessageId(messageId: string): boolean {
    return this.dedupeMap.has(messageId)
  }

  dedupeCount(): number {
    return this.dedupeMap.size
  }

  getOwnerState(): OwnerPairingState {
    return structuredClone(this.ownerState)
  }

  getDmProbeReceipt(): DmProbeReceipt | undefined {
    return this.dmProbeReceipt && { ...this.dmProbeReceipt }
  }

  async saveDmProbeReceipt(receipt: DmProbeReceipt): Promise<void> {
    await this.enqueue(async () => {
      await this.load()
      await writeBoundedValue(this.storage, STORAGE_KEYS.dmProbe, receipt)
      this.dmProbeReceipt = { ...receipt }
    })
  }

  /** Durable route verifications, newest first (copies). */
  listRouteVerifications(): RouteVerification[] {
    return this.routeVerifications.map((entry) => ({ ...entry }))
  }

  /** Records one delivered reply (see `recordRouteVerifications`). */
  async recordRouteVerification(entry: RouteVerification): Promise<void> {
    await this.recordRouteVerifications([entry])
  }

  /**
   * Records delivered replies by `key`. An older time never replaces a newer one; the oldest
   * entries are evicted past `MAX_ROUTE_VERIFICATIONS`; nothing is written when nothing changes.
   * Durable first: a failed write leaves memory on the previous (still persisted) index. An index
   * that could not be read at load is read again first, and a failed read refuses the write.
   */
  async recordRouteVerifications(entries: readonly RouteVerification[]): Promise<void> {
    await this.enqueue(async () => {
      await this.load()
      if (this.routeVerificationsUnread) {
        this.routeVerifications = parseRouteVerifications(await this.storage.get(STORAGE_KEYS.routeVerified))
        this.routeVerificationsUnread = false
      }
      const byKey = new Map(this.routeVerifications.map((e) => [e.key, e]))
      for (const entry of entries) {
        const at = Date.parse(entry.verifiedAt)
        const existing = byKey.get(entry.key)
        if (!entry.key || !Number.isFinite(at) || (existing && Date.parse(existing.verifiedAt) >= at)) continue
        byKey.set(entry.key, { ...entry })
      }
      const next = Array.from(byKey.values())
        .sort((a, b) => Date.parse(b.verifiedAt) - Date.parse(a.verifiedAt))
        .slice(0, MAX_ROUTE_VERIFICATIONS)
      if (JSON.stringify(next) === JSON.stringify(this.routeVerifications)) return
      await writeBoundedValue(this.storage, STORAGE_KEYS.routeVerified, next)
      this.routeVerifications = next
    })
  }

  /** Roots that may hold an active watch descriptor (see `STORAGE_KEYS.watchRoots`). */
  async listWatchRoots(): Promise<string[]> {
    return this.enqueue(async () => parseWatchRoots(await this.storage.get(STORAGE_KEYS.watchRoots)))
  }

  async addWatchRoot(root: string): Promise<void> {
    await this.enqueue(async () => {
      const roots = parseWatchRoots(await this.storage.get(STORAGE_KEYS.watchRoots))
      if (roots.includes(root)) return
      await this.storage.set(STORAGE_KEYS.watchRoots, [...roots, root].slice(-MAX_WATCH_ROOTS))
    })
  }

  async removeWatchRoot(root: string): Promise<void> {
    await this.enqueue(async () => {
      const roots = parseWatchRoots(await this.storage.get(STORAGE_KEYS.watchRoots))
      if (!roots.includes(root)) return
      await this.storage.set(STORAGE_KEYS.watchRoots, roots.filter((r) => r !== root))
    })
  }

  async saveOwnerState(nextState: OwnerPairingState): Promise<OwnerPairingState> {
    return this.enqueue(async () => {
      await this.load()
      // Durable first: a failed write keeps memory on the previous (still persisted) owner state.
      const next = withPairingEpoch(this.ownerState, structuredClone(nextState))
      await writeBoundedValue(this.storage, STORAGE_KEYS.owner, next)
      this.ownerState = next
      return structuredClone(next)
    })
  }

  /**
   * Binds the current pairing's epoch to `appId`, durably. An epoch minted for another App ID (or
   * by no App ID: a legacy record or a fresh pairing) is replaced by a NEW epoch, so work produced
   * under an earlier app can never share an epoch with the new one. Never called on load (loading
   * stays write-free); the engine calls it only when the read-only @Owner watch is enabled.
   * Returns the current epoch, if paired.
   */
  async ensurePairingEpoch(appId: string): Promise<string | undefined> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.ownerState.ownerOpenId) return undefined
      if (this.ownerState.pairingEpoch && this.ownerState.pairingAppId === appId) return this.ownerState.pairingEpoch
      const next: OwnerPairingState = { ...structuredClone(this.ownerState), pairingEpoch: randomUUID(), pairingAppId: appId }
      await writeBoundedValue(this.storage, STORAGE_KEYS.owner, next)
      this.ownerState = next
      return next.pairingEpoch
    })
  }

  getBinding(conversationKey: string): ConversationBinding | undefined {
    const existing = this.bindingsMap.get(conversationKey)
    return existing ? structuredClone(existing) : undefined
  }

  listBindings(): ConversationBinding[] {
    return Array.from(this.bindingsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => structuredClone(item))
  }

  countBindings(): number {
    return this.bindingsMap.size + this.replyHandlesMap.size
  }

  async upsertBinding(binding: ConversationBinding): Promise<ConversationBinding> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitBinding(structuredClone(binding))
      return structuredClone(binding)
    })
  }

  async touchBinding(conversationKey: string, updatedAt: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const binding = this.bindingsMap.get(conversationKey)
      if (binding && updatedAt > binding.updatedAt) {
        await this.commitBinding({ ...binding, updatedAt })
      }
    })
  }

  private async commitBinding(binding: ConversationBinding): Promise<void> {
    const next = new Map(this.bindingsMap)
    next.set(binding.conversationKey, binding)
    if (next.size > MAX_BINDING_ENTRIES) {
      const active = new Set([binding.conversationKey])
      for (const request of this.requestsMap.values()) {
        if (request.status !== 'posted') active.add(request.conversationKey)
      }
      const oldest = Array.from(next.values())
        .filter((item) => !active.has(item.conversationKey))
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_BINDING_ENTRIES)
      for (const item of oldest) next.delete(item.conversationKey)
    }
    await this.bindings.save(Array.from(next.values()))
    this.bindingsMap = next
  }

  getReplyHandle(conversationKey: string): ReplyHandleBinding | undefined {
    const handle = this.replyHandlesMap.get(conversationKey)
    return handle && { ...handle }
  }

  async upsertReplyHandle(handle: ReplyHandleBinding): Promise<void> {
    await this.enqueue(async () => {
      await this.load()
      const current = this.replyHandlesMap.get(handle.conversationKey)
      if (current && current.updatedAt > handle.updatedAt) return
      await this.commitReplyHandle(handle)
    })
  }

  async touchReplyHandle(conversationKey: string, updatedAt: number, sourceChatName?: string): Promise<void> {
    await this.enqueue(async () => {
      await this.load()
      const handle = this.replyHandlesMap.get(conversationKey)
      if (!handle || (!sourceChatName && updatedAt <= handle.updatedAt)) return
      await this.commitReplyHandle({
        ...handle,
        sourceChatName: sourceChatName || handle.sourceChatName,
        updatedAt: Math.max(updatedAt, handle.updatedAt)
      })
    })
  }

  private async commitReplyHandle(handle: ReplyHandleBinding): Promise<void> {
    const next = new Map(this.replyHandlesMap)
    next.delete(handle.conversationKey)
    next.set(handle.conversationKey, {
      ...handle,
      sourceChatName: handle.sourceChatName && truncateRunes(handle.sourceChatName, 120)
    })
    if (next.size > MAX_BINDING_ENTRIES) {
      const oldest = Array.from(next.values())
        .filter((item) => item.conversationKey !== handle.conversationKey)
        .sort((a, b) => a.updatedAt - b.updatedAt)[0]
      next.delete(oldest.conversationKey)
    }
    await this.replyHandles.save(Array.from(next.values()))
    this.replyHandlesMap = next
  }

  getRequest(requestId: string): BridgeRequestRecord | undefined {
    const rec = this.requestsMap.get(requestId)
    return rec ? structuredClone(rec) : undefined
  }

  /** Whether an accepted request record exists for this Feishu `message_id` (durable acceptance). */
  hasRequestForMessage(messageId: string): boolean {
    for (const rec of this.requestsMap.values()) {
      if (rec.messageId === messageId) return true
    }
    return false
  }

  /**
   * Every persisted request, oldest first, with no display cap: used for recovery (startup
   * reconciliation, delivery flush, timeout sweeps), which must never skip older records.
   */
  listAllRequests(): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((item) => structuredClone(item))
  }

  /** Requests still waiting for their Bot, over every record: active ones can be older than the display cap. */
  countInFlightRequests(): number {
    let count = 0
    for (const r of this.requestsMap.values()) {
      if (r.kind !== 'notify' && (r.status === 'received' || r.status === 'dispatched')) count++
    }
    return count
  }

  /** Newest-first history, capped for display. */
  listRequests(limit = MAX_REQUEST_RECORDS): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }

  /**
   * Writes `next` durably, then publishes it in memory. A failed write leaves memory on the
   * previous (still persisted) collection so callers can retry.
   */
  private async commitRequests(next: Map<string, BridgeRequestRecord>): Promise<void> {
    const records = Array.from(next.values())
    // Unposted records include active requests and results awaiting delivery on reconnect.
    const history = records.filter((record) => record.status === 'posted')
      .sort((a, b) => (a.postedAt ?? a.createdAt) - (b.postedAt ?? b.createdAt))
    // Leave room for recent outcomes (including late callbacks after a timeout) during a backlog.
    const maxEntries = Math.max(MAX_REQUEST_RECORDS, records.length - history.length + MIN_HISTORY_SLOTS)
    const kept = prune(records, history, maxEntries)
    await this.requests.save(kept)
    this.requestsMap = new Map(kept.map((record) => [record.requestId, record]))
  }

  async saveRequest(record: BridgeRequestRecord): Promise<BridgeRequestRecord> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.requestsMap)
      const compacted = compactRequest(structuredClone(record))
      next.set(record.requestId, compacted)
      await this.commitRequests(next)
      return structuredClone(compacted)
    })
  }

  async updateRequest(
    requestId: string,
    updater: (current: BridgeRequestRecord) => BridgeRequestRecord
  ): Promise<BridgeRequestRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.requestsMap.get(requestId)
      if (!current) return null
      const updated = compactRequest(updater(structuredClone(current)))
      const next = new Map(this.requestsMap)
      next.set(requestId, structuredClone(updated))
      await this.commitRequests(next)
      return structuredClone(updated)
    })
  }

  // ---- Bot-opened threads -------------------------------------------------------------------

  getThread(conversationKey: string): ThreadBinding | undefined {
    const found = this.threadsMap.get(conversationKey)
    return found ? structuredClone(found) : undefined
  }

  /** The binding of the thread a group message belongs to (same chat), if the Bot opened it. */
  findThread(chatId: string, threadId: string): ThreadBinding | undefined {
    for (const item of this.threadsMap.values()) {
      if (item.threadId === threadId && item.chatId === chatId) return structuredClone(item)
    }
    return undefined
  }

  /** The thread whose item card is this message; the first one `listThreads` would return. */
  findThreadByItemCard(messageId: string): ThreadBinding | undefined {
    let newest: ThreadBinding | undefined
    for (const item of this.threadsMap.values()) {
      if (item.itemCard?.messageId !== messageId) continue
      // Strictly newer: on a tie the earlier entry wins, as in the stable sort of `listThreads`.
      if (!newest || item.updatedAt > newest.updatedAt) newest = item
    }
    return newest ? structuredClone(newest) : undefined
  }

  countThreads(): number {
    return this.threadsMap.size
  }

  /** Newest first; every thread unless a display `limit` is given. */
  listThreads(limit?: number): ThreadBinding[] {
    return Array.from(this.threadsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }

  async saveThread(binding: ThreadBinding): Promise<ThreadBinding> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitThread(structuredClone(binding))
      return structuredClone(binding)
    })
  }

  async updateThread(
    conversationKey: string,
    updater: (current: ThreadBinding) => ThreadBinding
  ): Promise<ThreadBinding | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.threadsMap.get(conversationKey)
      if (!current) return null
      const updated = updater(structuredClone(current))
      await this.commitThread(structuredClone(updated))
      return structuredClone(updated)
    })
  }

  private async commitThread(binding: ThreadBinding): Promise<void> {
    const next = new Map(this.threadsMap)
    next.set(binding.conversationKey, binding)
    if (next.size > MAX_THREAD_ENTRIES) {
      // Closed items go first, then the least recently active threads.
      const closed = (t: ThreadBinding) =>
        t.itemCard?.spec.status === 'done' || t.itemCard?.spec.status === 'canceled' ? 0 : 1
      const victims = Array.from(next.values())
        .filter((t) => t.conversationKey !== binding.conversationKey)
        .sort((a, b) => closed(a) - closed(b) || a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_THREAD_ENTRIES)
      for (const t of victims) next.delete(t.conversationKey)
    }
    await this.threads.save(Array.from(next.values()))
    this.threadsMap = next
  }

  // ---- Decision cards -----------------------------------------------------------------------

  getQuestion(questionId: string): QuestionRecord | undefined {
    const found = this.questionsMap.get(questionId)
    return found ? structuredClone(found) : undefined
  }

  listQuestions(): QuestionRecord[] {
    return Array.from(this.questionsMap.values()).map((item) => structuredClone(item))
  }

  findQuestionByMessage(messageId: string): QuestionRecord | undefined {
    for (const item of this.questionsMap.values()) {
      if (item.messageId === messageId) return structuredClone(item)
    }
    return undefined
  }

  async saveQuestion(record: QuestionRecord): Promise<QuestionRecord> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitQuestion(structuredClone(record))
      return structuredClone(record)
    })
  }

  async updateQuestion(
    questionId: string,
    updater: (current: QuestionRecord) => QuestionRecord
  ): Promise<QuestionRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.questionsMap.get(questionId)
      if (!current) return null
      const updated = updater(structuredClone(current))
      await this.commitQuestion(structuredClone(updated))
      return structuredClone(updated)
    })
  }

  private async commitQuestion(record: QuestionRecord): Promise<void> {
    const next = new Map(this.questionsMap)
    next.set(record.questionId, record)
    if (next.size > MAX_QUESTION_ENTRIES) {
      const victims = Array.from(next.values())
        .filter((q) => q.questionId !== record.questionId)
        .sort((a, b) => (a.answered ? 0 : 1) - (b.answered ? 0 : 1) || a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_QUESTION_ENTRIES)
      for (const q of victims) next.delete(q.questionId)
    }
    await this.questions.save(Array.from(next.values()))
    this.questionsMap = next
  }

  // ---- Group discovery & names --------------------------------------------------------------

  /** Newest first. */
  listDiscoveredGroups(): DiscoveredGroup[] {
    return structuredClone([...this.discovered].sort((a, b) => b.lastSeenAt - a.lastSeenAt))
  }

  /**
   * Inserts or updates one discovered group (`updater` receives the current entry, if any) and
   * keeps the newest `MAX_DISCOVERED_GROUPS`.
   */
  async upsertDiscoveredGroup(
    chatId: string,
    updater: (current: DiscoveredGroup | undefined) => DiscoveredGroup
  ): Promise<DiscoveredGroup> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.discovered.find((g) => g.chatId === chatId)
      const updated = updater(current ? structuredClone(current) : undefined)
      const next = [updated, ...this.discovered.filter((g) => g.chatId !== chatId)]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, MAX_DISCOVERED_GROUPS)
      await writeBoundedValue(this.storage, STORAGE_KEYS.discoveredGroups, next)
      this.discovered = next
      return structuredClone(updated)
    })
  }

  async removeDiscoveredGroup(chatId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.discovered.some((g) => g.chatId === chatId)) return false
      const next = this.discovered.filter((g) => g.chatId !== chatId)
      await writeBoundedValue(this.storage, STORAGE_KEYS.discoveredGroups, next)
      this.discovered = next
      return true
    })
  }

  getChatName(chatId: string): ChatNameEntry | undefined {
    const found = this.chatNames.get(chatId)
    return found ? { ...found } : undefined
  }

  async saveChatName(entry: ChatNameEntry): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.chatNames)
      next.set(entry.chatId, { ...entry })
      const entries = Array.from(next.values()).sort((a, b) => b.fetchedAt - a.fetchedAt).slice(0, MAX_CHAT_NAMES)
      await writeBoundedValue(this.storage, STORAGE_KEYS.chatNames, entries)
      this.chatNames = new Map(entries.map((e) => [e.chatId, e]))
    })
  }
}

/** Valid route verification entries from storage, newest first; anything malformed is dropped. */
function parseRouteVerifications(raw: unknown): RouteVerification[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, RouteVerification>()
  for (const item of raw) {
    if (
      !isObject(item) || typeof item.key !== 'string' || !item.key ||
      typeof item.verifiedAt !== 'string' || !Number.isFinite(Date.parse(item.verifiedAt))
    ) continue
    const entry: RouteVerification = { key: item.key, verifiedAt: item.verifiedAt }
    if (typeof item.botName === 'string') entry.botName = item.botName
    const prev = byKey.get(entry.key)
    if (!prev || Date.parse(prev.verifiedAt) < Date.parse(entry.verifiedAt)) byKey.set(entry.key, entry)
  }
  return Array.from(byKey.values())
    .sort((a, b) => Date.parse(b.verifiedAt) - Date.parse(a.verifiedAt))
    .slice(0, MAX_ROUTE_VERIFICATIONS)
}

/**
 * `pairingEpoch` is owned by the store, never by the guard: it is kept while the same pairing
 * (same Owner open_id and `pairedAt`) is rewritten, minted afresh on every pair / re-pair (a new
 * `pairedAt`), and dropped when no Owner is paired, so an unpair-then-re-pair always rotates it.
 */
function withPairingEpoch(prev: OwnerPairingState, next: OwnerPairingState): OwnerPairingState {
  if (!next.ownerOpenId) {
    delete next.pairingEpoch
    delete next.pairingAppId
    return next
  }
  const samePairing = prev.ownerOpenId === next.ownerOpenId && prev.pairedAt === next.pairedAt
  if (samePairing && prev.pairingEpoch) {
    next.pairingEpoch = prev.pairingEpoch
    if (prev.pairingAppId) next.pairingAppId = prev.pairingAppId
    else delete next.pairingAppId
  } else if (!samePairing || !next.pairingEpoch) {
    // A new pairing: a new epoch, bound to an App ID only by ensurePairingEpoch.
    next.pairingEpoch = randomUUID()
    delete next.pairingAppId
  }
  return next
}

function parseWatchRoots(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((r): r is string => typeof r === 'string' && r.startsWith('/')) : []
}
