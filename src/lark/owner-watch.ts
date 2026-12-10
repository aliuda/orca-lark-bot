// Read-only @Owner watch (Item 232, P0.1 shadow pilot).
//
// Observes group messages in which SOMEONE ELSE explicitly @-mentions the paired Owner, batches
// them per conversation, reads one bounded page of history for context, sanitizes / redacts the
// text locally, and atomically publishes a byte-capped envelope into the Triage Broker's inbox.
//
// Hard rules:
// - `observe` is synchronous, O(mentions), never awaits and never writes to storage or Feishu.
// - It never replies, reacts, notifies, or changes any command / guard decision.
// - Text neutralization is local (`sanitizeWatchText`); the shared `neutralizeReferenceText` used
//   by Owner commands is not touched.
// - Fail closed: missing wire metadata, an unpaired Owner or a missing pairing epoch never match.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, unlink, chmod } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OwnerPairingState, WatchStatusSnapshot, WatchTextMode } from '../types'

export type { WatchTextMode }
import { describeMessageContent, replaceMentionKeys, truncateRunes } from './message-content'
import { fetchWatchWindow, itemText, type WatchContextScope } from './message-context'
import type { LarkHistoryContainer, LarkIncomingMessage, LarkMessageItem, LarkTransport } from './types'

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export const WATCH_LIMITS = {
  quietMs: 8_000,
  maxWaitMs: 20_000,
  cooldownMs: 90_000,
  /** Plugin-side soft cap on batch detaches in any rolling hour. */
  detachesPerHour: 30,
  rollingWindowMs: 3_600_000,
  maxPendingKeys: 50,
  /** Raw text buffered across every pending batch (UTF-16 code units). */
  maxPendingChars: 200_000,
  maxTriggersPerKey: 10,
  maxCharsPerKey: 4_000,
  maxCooldownKeys: 500,
  dedupeEntries: 2_000,
  dedupeTtlMs: 30 * 60_000,
  contextLimit: 15,
  historyTimeoutMs: 5_000,
  envelopeMaxBytes: 16_384,
  triggerClipChars: 200,
  contextItemChars: 500,
  /** Producer back-pressure: stop publishing while the inbox leaf already holds this many files. */
  inboxMaxFiles: 2_000,
  stagingMaxAgeMs: 3_600_000,
  publishAttempts: 2
} as const

export const DEFAULT_WATCH_INBOX_DIR = join(homedir(), 'Library', 'Application Support', 'orca-lark-events')

/** `~/...` is expanded; anything that is not an absolute path falls back to the default root. */
export function resolveWatchInboxDir(raw: string | undefined): string {
  const t = (raw ?? '').trim()
  if (!t) return DEFAULT_WATCH_INBOX_DIR
  if (t === '~' || t.startsWith('~/')) return join(homedir(), t.slice(1))
  return t.startsWith('/') && !t.split('/').includes('..') ? t : DEFAULT_WATCH_INBOX_DIR
}

// ---------------------------------------------------------------------------------------------
// Settings parsing
// ---------------------------------------------------------------------------------------------

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,64}$/

/** Parses `watchChatIds` (one `oc_xxx` per line, or comma / semicolon / space separated). Invalid tokens are reported. */
export function parseWatchChatIds(raw: string): { ids: string[]; invalid: string[] } {
  const ids: string[] = []
  const invalid: string[] = []
  for (const token of raw.split(/[\s,;]+/)) {
    const t = token.trim()
    if (!t) continue
    if (CHAT_ID_RE.test(t)) {
      if (!ids.includes(t)) ids.push(t)
    } else {
      invalid.push(t)
    }
  }
  return { ids, invalid }
}

export function isWatchTextMode(value: unknown): value is WatchTextMode {
  return value === 'full' || value === 'metadata_only'
}

// ---------------------------------------------------------------------------------------------
// Matching (pure)
// ---------------------------------------------------------------------------------------------

export type WatchSkipReason =
  | 'disabled'
  | 'unpaired'
  | 'not_group'
  | 'chat_not_watched'
  | 'not_user_sender'
  | 'owner_or_empty_sender'
  | 'owner_not_mentioned'
  | 'no_pairing_epoch'
  | 'config_stale'
  | 'duplicate'
  | 'disposed'

export interface OwnerMentionContext {
  enabled: boolean
  ownerOpenId: string | undefined
  watchChatSet: ReadonlySet<string>
}

export type OwnerMentionMatch = { matched: true } | { matched: false; reason: WatchSkipReason }

/**
 * Design §1.1, in order (first exclusion wins): disabled, unpaired, `chat_type` on the wire must be
 * exactly `group` (missing = excluded), group must be watched, `sender_type` on the wire must be
 * exactly `user` (missing = excluded), sender must be present and not the Owner, and a STRUCTURED
 * mention must carry the Owner's open_id. `post` `at` nodes without mention metadata never match.
 */
export function matchOwnerMention(msg: LarkIncomingMessage, ctx: OwnerMentionContext): OwnerMentionMatch {
  if (!ctx.enabled) return { matched: false, reason: 'disabled' }
  const owner = ctx.ownerOpenId
  if (!owner) return { matched: false, reason: 'unpaired' }
  if (msg.rawChatType !== 'group') return { matched: false, reason: 'not_group' }
  if (!ctx.watchChatSet.has(msg.chatId)) return { matched: false, reason: 'chat_not_watched' }
  if (msg.rawSenderType !== 'user') return { matched: false, reason: 'not_user_sender' }
  if (!msg.senderOpenId || msg.senderOpenId === owner) return { matched: false, reason: 'owner_or_empty_sender' }
  if (!msg.mentions.some((m) => m.openId === owner)) return { matched: false, reason: 'owner_not_mentioned' }
  return { matched: true }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function postBodies(parsed: Record<string, unknown>): Record<string, unknown>[] {
  // Direct `{title, content}` or locale-wrapped `{zh_cn: {title, content}, en_us: ...}` (and the
  // send-side `{post: {zh_cn: ...}}`).
  if (Array.isArray(parsed.content)) return [parsed]
  const out: Record<string, unknown>[] = []
  const inner = isRecord(parsed.post) ? parsed.post : parsed
  for (const v of Object.values(inner)) {
    if (isRecord(v) && Array.isArray(v.content)) out.push(v)
  }
  return out
}

function postHasAtAll(parsed: Record<string, unknown>): boolean {
  for (const body of postBodies(parsed)) {
    for (const line of body.content as unknown[]) {
      if (!Array.isArray(line)) continue
      for (const node of line) {
        if (!isRecord(node) || node.tag !== 'at') continue
        const id = node.user_id ?? node.userId
        if (id === 'all' || id === '@_all') return true
      }
    }
  }
  return false
}

/** `@_all` as a standalone token, or the send-side `<at user_id="all">` element. Plain "@all" prose is not. */
const TEXT_AT_ALL = /(?:^|[\s　(（\[【])@_all(?![A-Za-z0-9_])|<at\s+user_id\s*=\s*["']all["']/

/**
 * Whether the message ALSO @-mentions everyone. Tag-only (`broadcast_also`): it never makes a
 * message match, and it never stops an explicit @Owner from matching.
 */
export function detectBroadcast(msg: Pick<LarkIncomingMessage, 'mentions' | 'messageType' | 'rawContent'>): boolean {
  if (msg.mentions.some((m) => m.key === '@_all' || m.openId === 'all')) return true
  let parsed: unknown
  try {
    parsed = JSON.parse(msg.rawContent)
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false
  if (msg.messageType === 'text' && typeof parsed.text === 'string') return TEXT_AT_ALL.test(parsed.text)
  if (msg.messageType === 'post') return postHasAtAll(parsed)
  return false
}

// ---------------------------------------------------------------------------------------------
// Local sanitization (never the shared neutralizeReferenceText)
// ---------------------------------------------------------------------------------------------

const REDACTIONS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[REDACTED_KEY]'],
  [/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED_AUTH]'],
  [/\bhttps?:\/\/[^\s<>"'）)】\]]+/gi, '[URL]'],
  [/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abposr]|glpat|AKIA|ASIA|t-g|u-)[-_A-Za-z0-9]{12,}/g, '[REDACTED_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED_TOKEN]'],
  [/\b(?:api[_-]?key|secret|password|passwd|token|access[_-]?key)\s*[:=]\s*\S{6,}/gi, '[REDACTED_SECRET]'],
  [/\b(?:ou|oc|on|om|omt|cli)_[A-Za-z0-9]{8,}\b/g, '[ID]'],
  [/\b[A-Fa-f0-9]{32,}\b/g, '[REDACTED_HEX]'],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[REDACTED_BLOB]']
]

/**
 * Watch-local neutralization and best-effort secret redaction: line breaks normalized, control
 * characters removed, the bridge's fence markers defused, and token / URL / id patterns replaced.
 */
export function sanitizeWatchText(text: string): string {
  let out = text
    .replace(/\r\n|[\r\u0085\u000b\u000c\u2028\u2029]/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/<<</g, '‹‹‹')
    .replace(/>>>/g, '›››')
    .replace(/\[(\s*owner\s+request\s*)\]/gi, '($1)')
  for (const [re, repl] of REDACTIONS) out = out.replace(re, repl)
  return out
}

// ---------------------------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------------------------

export interface WatchTriggerRecord {
  message_id: string
  create_time_ms: number
  sender_label: string
  msg_type: string
  text: string
  broadcast_also: boolean
  tie?: true
}

export interface WatchContextRecord {
  message_id: string
  create_time_ms: number
  sender_label: string
  msg_type: string
  text: string
  tie?: true
}

export interface WatchBody {
  chat_id: string
  chat_name: string
  container: 'chat' | 'thread'
  context_scope: WatchContextScope
  thread_id?: string
  root_id?: string
  text_mode: WatchTextMode
  triggers: WatchTriggerRecord[]
  context: WatchContextRecord[]
  chronology: 'create_time_best_effort'
  trigger_in_context: boolean
  context_gap: boolean
  degraded_reason?: string
  truncated: boolean
  split?: { index: number; total: number }
  overflow: number
}

export interface WatchEnvelope {
  schema_version: 1
  producer: 'plugin_watch'
  kind: 'watch'
  delivery_id: string
  produced_at_ms: number
  recipient_binding: { type: 'bot_owner'; app_id: string; pairing_epoch: string }
  body: WatchBody
}

const encoder = new TextEncoder()

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function watchDeliveryId(appId: string, chatId: string, containerKey: string, triggerIds: readonly string[]): string {
  const sorted = [...triggerIds].sort()
  return `wch_${sha256Hex([appId, chatId, containerKey, sorted.join(',')].join('|')).slice(0, 24)}`
}

export interface EnvelopeInput {
  appId: string
  pairingEpoch: string
  producedAtMs: number
  containerKey: string
  body: Omit<WatchBody, 'triggers' | 'context' | 'truncated' | 'split'> & {
    triggers: WatchTriggerRecord[]
    context: WatchContextRecord[]
  }
}

function makeEnvelope(input: EnvelopeInput, body: WatchBody): WatchEnvelope {
  return {
    schema_version: 1,
    producer: 'plugin_watch',
    kind: 'watch',
    delivery_id: watchDeliveryId(
      input.appId,
      body.chat_id,
      input.containerKey,
      body.triggers.map((t) => t.message_id)
    ),
    produced_at_ms: input.producedAtMs,
    recipient_binding: { type: 'bot_owner', app_id: input.appId, pairing_epoch: input.pairingEpoch },
    body
  }
}

function fits(env: WatchEnvelope, maxBytes: number): boolean {
  return utf8Bytes(JSON.stringify(env)) <= maxBytes
}

/**
 * Design §1.4 byte cap on the serialized envelope: (1) drop context oldest first, (2) clip every
 * trigger to 200 characters, (3) split the triggers by create_time into deterministic parts, each
 * with its own stable `delivery_id` and `split: {index, total}`.
 */
export function buildWatchEnvelopes(input: EnvelopeInput, maxBytes: number = WATCH_LIMITS.envelopeMaxBytes): WatchEnvelope[] {
  const triggers = [...input.body.triggers].sort(
    (a, b) => a.create_time_ms - b.create_time_ms || (a.message_id < b.message_id ? -1 : 1)
  )
  const context = [...input.body.context]
  let truncated = false
  const bodyOf = (ts: WatchTriggerRecord[], ctx: WatchContextRecord[]): WatchBody => ({
    ...input.body,
    triggers: ts,
    context: ctx,
    truncated
  })
  let env = makeEnvelope(input, bodyOf(triggers, context))
  while (!fits(env, maxBytes) && context.length > 0) {
    context.shift()
    truncated = true
    env = makeEnvelope(input, bodyOf(triggers, context))
  }
  if (fits(env, maxBytes)) return [env]
  truncated = true
  const clipped = triggers.map((t) => ({ ...t, text: truncateRunes(t.text, WATCH_LIMITS.triggerClipChars) }))
  env = makeEnvelope(input, bodyOf(clipped, []))
  if (fits(env, maxBytes)) return [env]
  // Deterministic greedy split in create_time order (split metadata reserved in the size check).
  const parts: WatchTriggerRecord[][] = []
  let current: WatchTriggerRecord[] = []
  const probe = (ts: WatchTriggerRecord[]): WatchEnvelope =>
    makeEnvelope(input, { ...bodyOf(ts, []), split: { index: 999, total: 999 } })
  for (const t of clipped) {
    const candidate = [...current, t]
    if (current.length > 0 && !fits(probe(candidate), maxBytes)) {
      parts.push(current)
      current = [t]
    } else {
      current = candidate
    }
  }
  if (current.length > 0) parts.push(current)
  return parts.map((ts, i) => {
    let part = ts
    // A lone trigger that still does not fit (oversized ids / labels) loses its text entirely.
    if (part.length === 1 && !fits(probe(part), maxBytes)) part = [{ ...part[0], text: '' }]
    return makeEnvelope(input, { ...bodyOf(part, []), split: { index: i + 1, total: parts.length } })
  })
}

/** Structural check of a watch envelope (shared with tests; the Broker re-validates independently). */
export function validateWatchEnvelope(value: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(value)) return ['not an object']
  const keys = ['schema_version', 'producer', 'kind', 'delivery_id', 'produced_at_ms', 'recipient_binding', 'body']
  for (const k of Object.keys(value)) if (!keys.includes(k)) errors.push(`unknown key ${k}`)
  if (value.schema_version !== 1) errors.push('schema_version')
  if (value.producer !== 'plugin_watch') errors.push('producer')
  if (value.kind !== 'watch') errors.push('kind')
  if (typeof value.delivery_id !== 'string' || !/^wch_[0-9a-f]{24}$/.test(value.delivery_id)) errors.push('delivery_id')
  if (typeof value.produced_at_ms !== 'number') errors.push('produced_at_ms')
  const rb = value.recipient_binding
  if (!isRecord(rb) || rb.type !== 'bot_owner' || typeof rb.app_id !== 'string' || typeof rb.pairing_epoch !== 'string') {
    errors.push('recipient_binding')
  }
  const body = value.body
  if (!isRecord(body)) return [...errors, 'body']
  if (typeof body.chat_id !== 'string') errors.push('body.chat_id')
  if (!Array.isArray(body.triggers) || body.triggers.length === 0) errors.push('body.triggers')
  if (!Array.isArray(body.context)) errors.push('body.context')
  if (/"(?:open_id|sender_open_id|request_id|conversation_key|thread_link)"/.test(JSON.stringify(body))) {
    errors.push('body carries a forbidden field')
  }
  if (utf8Bytes(JSON.stringify(value)) > WATCH_LIMITS.envelopeMaxBytes) errors.push('too large')
  return errors
}

// ---------------------------------------------------------------------------------------------
// Atomic publisher
// ---------------------------------------------------------------------------------------------

export interface PublishPaths {
  stagingDir: string
  inboxDir: string
}

export function watchPaths(inboxRoot: string): PublishPaths {
  return { stagingDir: join(inboxRoot, 'staging', 'plugin'), inboxDir: join(inboxRoot, 'inbox', 'plugin') }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}

async function fsyncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r')
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/**
 * Stages with `O_CREAT|O_EXCL` (mode 0600) + fsync in the unwatched `staging/plugin`, then
 * renames atomically into the watched `inbox/plugin` leaf and fsyncs that directory. Returns the
 * inbox file name. A crash leaves at most an unwatched staging leftover.
 */
export async function publishEnvelope(paths: PublishPaths, env: WatchEnvelope, nowMs: number): Promise<string> {
  await ensurePrivateDir(paths.stagingDir)
  await ensurePrivateDir(paths.inboxDir)
  const json = JSON.stringify(env)
  const tmp = join(paths.stagingDir, `${env.delivery_id}.${randomUUID().replace(/-/g, '').slice(0, 12)}.tmp`)
  const name = `${nowMs}-${env.delivery_id}.json`
  const fh = await open(tmp, 'wx', 0o600)
  try {
    await fh.writeFile(json, { encoding: 'utf8' })
    await fh.sync()
  } finally {
    await fh.close()
  }
  try {
    await rename(tmp, join(paths.inboxDir, name))
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
  await fsyncDir(paths.inboxDir)
  return name
}

/** Removes staging leftovers older than an hour (crash debris; never watched by the Broker). */
export async function cleanupStaging(paths: PublishPaths, nowMs: number): Promise<number> {
  let removed = 0
  let names: string[]
  try {
    names = await readdir(paths.stagingDir)
  } catch {
    return 0
  }
  for (const name of names) {
    const p = join(paths.stagingDir, name)
    try {
      const st = await lstat(p)
      if (st.isFile() && nowMs - st.mtimeMs > WATCH_LIMITS.stagingMaxAgeMs) {
        await unlink(p)
        removed++
      }
    } catch {
      // Best effort.
    }
  }
  return removed
}

async function countInbox(paths: PublishPaths): Promise<number> {
  try {
    return (await readdir(paths.inboxDir)).length
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

export interface WatchClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: WatchClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms)
    ;(t as unknown as { unref?: () => void }).unref?.()
    return t
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

export interface WatchConfig {
  appId: string
  /** Raw `watchChatIds` setting (compared on every observe to detect a stale instance). */
  watchChatIdsRaw: string
  textMode: WatchTextMode
  inboxRoot: string
}

/** Read-only caches only: never a lookup, never a cache write. */
export interface WatchNameLookup {
  chatName(chatId: string): string | undefined
  memberName(chatId: string, openId: string): string | undefined
}

export type WatchStatus = WatchStatusSnapshot

interface BufferedTrigger {
  messageId: string
  createTimeMs: number
  senderOpenId: string
  messageType: string
  text: string
  broadcastAlso: boolean
}

interface Batch {
  readonly gen: string
  readonly key: string
  readonly chatId: string
  readonly threadId?: string
  readonly rootId?: string
  readonly triggers: readonly BufferedTrigger[]
  readonly overflow: number
}

interface PendingBatch {
  gen: string
  chatId: string
  threadId?: string
  rootId?: string
  triggers: BufferedTrigger[]
  chars: number
  overflow: number
  firstAt: number
  lastAt: number
}

interface Entry {
  entryId: string
  gen: string
  key: string
  pending: PendingBatch | null
  inflight: Batch | null
  abort: AbortController | null
  timer: unknown
  timerAt: number
}

export interface OwnerMentionWatchOptions {
  config: WatchConfig
  getTransport: () => LarkTransport | null
  getOwnerState: () => OwnerPairingState
  names?: WatchNameLookup
  clock?: WatchClock
  onStatusChanged?: () => void
  log?: (msg: string) => void
}

/** `(chat_id, thread_id | root_id | main)`. */
export function watchKey(msg: Pick<LarkIncomingMessage, 'chatId' | 'threadId' | 'rootId'>): string {
  if (msg.threadId) return `${msg.chatId}|t:${msg.threadId}`
  if (msg.rootId) return `${msg.chatId}|r:${msg.rootId}`
  return `${msg.chatId}|main`
}

export class OwnerMentionWatch {
  private readonly config: WatchConfig
  private readonly watchSet: ReadonlySet<string>
  private readonly canonicalChats: string
  private readonly paths: PublishPaths
  private readonly getTransport: () => LarkTransport | null
  private readonly getOwnerState: () => OwnerPairingState
  private readonly names?: WatchNameLookup
  private readonly clock: WatchClock
  private readonly onStatusChanged?: () => void
  private readonly log: (msg: string) => void
  /** Plugin start generation of this instance (part of `gen`). */
  private readonly instanceId = randomUUID()

  private readonly entries = new Map<string, Entry>()
  /** Independent of entries: survives entry deletion, cleaned lazily after expiry. */
  private readonly cooldownUntil = new Map<string, number>()
  private readonly detachRing: number[] = []
  private readonly dedupe = new Map<string, number>()
  private pendingChars = 0
  private disposed = false
  private readonly status: WatchStatus
  private readonly running = new Set<Promise<void>>()

  constructor(options: OwnerMentionWatchOptions) {
    this.config = options.config
    const { ids } = parseWatchChatIds(options.config.watchChatIdsRaw)
    this.watchSet = new Set(ids)
    this.canonicalChats = [...ids].sort().join(',')
    this.paths = watchPaths(options.config.inboxRoot)
    this.getTransport = options.getTransport
    this.getOwnerState = options.getOwnerState
    this.names = options.names
    this.clock = options.clock ?? realClock
    this.onStatusChanged = options.onStatusChanged
    this.log = options.log ?? (() => undefined)
    this.status = {
      enabled: this.watchSet.size > 0,
      watchedChats: this.watchSet.size,
      textMode: options.config.textMode,
      watchPublished: 0,
      watchDropped: 0,
      watchSkippedCounts: {}
    }
  }

  get enabled(): boolean {
    return this.watchSet.size > 0 && !this.disposed
  }

  /** Same configuration => the running instance can be kept across a settings reload. */
  sameConfig(config: WatchConfig): boolean {
    return (
      config.appId === this.config.appId &&
      config.textMode === this.config.textMode &&
      config.inboxRoot === this.config.inboxRoot &&
      config.watchChatIdsRaw === this.config.watchChatIdsRaw
    )
  }

  getStatus(): WatchStatus {
    return JSON.parse(JSON.stringify(this.status)) as WatchStatus
  }

  /** Test / shutdown helper: resolves once every in-flight publish settled. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running])
  }

  /** Best-effort removal of crash leftovers in staging (never blocks observe). */
  startMaintenance(): Promise<number> {
    if (!this.enabled) return Promise.resolve(0)
    return cleanupStaging(this.paths, this.clock.now()).catch(() => 0)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.abortEntry(entry)
    this.entries.clear()
    this.pendingChars = 0
    this.status.enabled = false
  }

  /** `gen = hash(appId, ownerOpenId, pairingEpoch, canonical watchChatIds, instance)`. */
  private currentGen(owner: OwnerPairingState): string | null {
    if (!owner.ownerOpenId || !owner.pairingEpoch) return null
    return sha256Hex(
      [this.config.appId, owner.ownerOpenId, owner.pairingEpoch, this.canonicalChats, this.instanceId].join('|')
    ).slice(0, 32)
  }

  private skip(reason: WatchSkipReason | 'fenced' | 'overflow' | 'rate_wait' | 'inbox_full' | 'publish_error'): void {
    this.status.watchSkippedCounts[reason] = (this.status.watchSkippedCounts[reason] ?? 0) + 1
  }

  private drop(reason: 'fenced' | 'overflow' | 'inbox_full' | 'publish_error', n = 1): void {
    this.status.watchDropped += n
    this.status.watchSkippedCounts[reason] = (this.status.watchSkippedCounts[reason] ?? 0) + n
  }

  /**
   * Synchronous, O(mentions) before the transport ACK: no await, no storage or Feishu writes.
   * Only memory counters and the in-memory batch change.
   */
  observe(
    msg: LarkIncomingMessage,
    ownerState: OwnerPairingState,
    settings: { appId: string; watchChatIds: string }
  ): void {
    if (this.disposed) return
    if (this.watchSet.size === 0) return
    if (settings.appId !== this.config.appId || settings.watchChatIds !== this.config.watchChatIdsRaw) {
      this.skip('config_stale')
      return
    }
    const now = this.clock.now()
    if (msg.rawChatType === 'group' && this.watchSet.has(msg.chatId)) this.status.watchSeenAt = now
    const m = matchOwnerMention(msg, {
      enabled: true,
      ownerOpenId: ownerState.ownerOpenId,
      watchChatSet: this.watchSet
    })
    if (!m.matched) {
      this.skip(m.reason)
      return
    }
    const gen = this.currentGen(ownerState)
    if (!gen) {
      this.skip('no_pairing_epoch')
      return
    }
    this.pruneDedupe(now)
    if (this.dedupe.has(msg.messageId)) {
      this.skip('duplicate')
      return
    }
    this.dedupe.set(msg.messageId, now)
    this.status.watchMatchedAt = now
    this.enqueue(msg, gen, now)
  }

  private pruneDedupe(now: number): void {
    for (const [id, at] of this.dedupe) {
      if (now - at <= WATCH_LIMITS.dedupeTtlMs && this.dedupe.size <= WATCH_LIMITS.dedupeEntries) break
      this.dedupe.delete(id)
    }
    while (this.dedupe.size >= WATCH_LIMITS.dedupeEntries) {
      const oldest = this.dedupe.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.dedupe.delete(oldest)
    }
  }

  private enqueue(msg: LarkIncomingMessage, gen: string, now: number): void {
    const key = watchKey(msg)
    let entry = this.entries.get(key)
    // Enqueue fence: an entry from another generation is aborted and replaced (new entryId).
    if (entry && entry.gen !== gen) {
      if (entry.pending) this.drop('fenced', entry.pending.triggers.length)
      this.removeEntry(entry)
      entry = undefined
    }
    if (!entry) {
      entry = { entryId: randomUUID(), gen, key, pending: null, inflight: null, abort: null, timer: null, timerAt: 0 }
      this.entries.set(key, entry)
    }
    const text = this.config.textMode === 'full' ? triggerText(msg) : ''
    const trigger: BufferedTrigger = {
      messageId: msg.messageId,
      createTimeMs: msg.createTimeMs,
      senderOpenId: msg.senderOpenId,
      messageType: msg.messageType,
      text: truncateRunes(text, WATCH_LIMITS.maxCharsPerKey),
      broadcastAlso: detectBroadcast(msg)
    }
    if (!entry.pending) {
      entry.pending = {
        gen,
        chatId: msg.chatId,
        threadId: msg.threadId,
        rootId: msg.threadId ? undefined : msg.rootId,
        triggers: [],
        chars: 0,
        overflow: 0,
        firstAt: now,
        lastAt: now
      }
    }
    const p = entry.pending
    p.triggers.push(trigger)
    p.chars += trigger.text.length
    this.pendingChars += trigger.text.length
    p.lastAt = now
    // Per-key raw caps: drop the oldest triggers.
    while (p.triggers.length > WATCH_LIMITS.maxTriggersPerKey || (p.chars > WATCH_LIMITS.maxCharsPerKey && p.triggers.length > 1)) {
      const dropped = p.triggers.shift()!
      p.chars -= dropped.text.length
      this.pendingChars -= dropped.text.length
      p.overflow++
      this.drop('overflow')
    }
    this.enforceGlobalCaps(entry)
    if (this.entries.get(key) === entry) this.schedule(entry, now)
  }

  /** Global caps: at most 50 keys and 200K buffered characters; the oldest entries are evicted. */
  private enforceGlobalCaps(keep: Entry): void {
    while (this.entries.size > WATCH_LIMITS.maxPendingKeys || this.pendingChars > WATCH_LIMITS.maxPendingChars) {
      // Only buffered (pending) batches are evicted; an in-flight publish is never cancelled here.
      let victim: Entry | undefined
      for (const e of this.entries.values()) {
        if (e === keep || !e.pending) continue
        if (!victim || e.pending.firstAt < victim.pending!.firstAt) victim = e
      }
      if (!victim || !victim.pending) break
      this.drop('overflow', victim.pending.triggers.length)
      this.pendingChars -= victim.pending.chars
      victim.pending = null
      if (victim.timer !== null) this.clock.clearTimeout(victim.timer)
      victim.timer = null
      if (!victim.inflight) this.removeEntry(victim)
    }
  }

  private abortEntry(entry: Entry): void {
    if (entry.timer !== null) this.clock.clearTimeout(entry.timer)
    entry.timer = null
    entry.abort?.abort()
    entry.abort = null
  }

  private removeEntry(entry: Entry): void {
    this.abortEntry(entry)
    if (entry.pending) this.pendingChars -= entry.pending.chars
    entry.pending = null
    entry.inflight = null
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
  }

  private setTimer(entry: Entry, at: number, now: number): void {
    if (entry.timer !== null) {
      if (entry.timerAt === at) return
      this.clock.clearTimeout(entry.timer)
    }
    entry.timerAt = at
    entry.timer = this.clock.setTimeout(() => {
      entry.timer = null
      this.tryFlush(entry)
    }, Math.max(0, at - now))
  }

  private cooldownFor(key: string, now: number): number {
    const until = this.cooldownUntil.get(key)
    if (until === undefined) return 0
    if (until <= now) {
      this.cooldownUntil.delete(key)
      return 0
    }
    return until
  }

  private pruneRing(now: number): void {
    while (this.detachRing.length > 0 && now - this.detachRing[0] >= WATCH_LIMITS.rollingWindowMs) this.detachRing.shift()
  }

  private schedule(entry: Entry, now: number): void {
    const p = entry.pending
    if (!p || entry.inflight) return
    const due = Math.min(p.lastAt + WATCH_LIMITS.quietMs, p.firstAt + WATCH_LIMITS.maxWaitMs)
    const at = Math.max(due, this.cooldownFor(entry.key, now))
    this.setTimer(entry, at, now)
  }

  private tryFlush(entry: Entry): void {
    if (this.disposed || this.entries.get(entry.key) !== entry) return
    const p = entry.pending
    if (!p || entry.inflight) return
    const now = this.clock.now()
    const due = Math.min(p.lastAt + WATCH_LIMITS.quietMs, p.firstAt + WATCH_LIMITS.maxWaitMs)
    if (now < due) return this.setTimer(entry, due, now)
    const cooldown = this.cooldownFor(entry.key, now)
    if (now < cooldown) return this.setTimer(entry, cooldown, now)
    this.pruneRing(now)
    if (this.detachRing.length >= WATCH_LIMITS.detachesPerHour) {
      // Rolling cap: wake exactly when the next slot frees.
      this.skip('rate_wait')
      return this.setTimer(entry, this.detachRing[0] + WATCH_LIMITS.rollingWindowMs, now)
    }
    // Synchronous immutable detach.
    const batch: Batch = Object.freeze({
      gen: p.gen,
      key: entry.key,
      chatId: p.chatId,
      threadId: p.threadId,
      rootId: p.rootId,
      triggers: Object.freeze(p.triggers.map((t) => Object.freeze({ ...t }))),
      overflow: p.overflow
    })
    this.pendingChars -= p.chars
    entry.pending = null
    entry.inflight = batch
    entry.abort = new AbortController()
    this.detachRing.push(now)
    const run = this.publishBatch(entry, batch, entry.abort.signal)
      .catch((err: unknown) => {
        // Both attempts failed: the batch is lost (its ids are deduped), so count it visibly.
        if (!(err instanceof PublishLost)) this.drop('publish_error', batch.triggers.length)
        this.fail(err)
      })
      .finally(() => {
        this.running.delete(run)
        this.complete(entry, batch)
      })
    this.running.add(run)
  }

  /** Publish fence: same entry, same generation, chat still watched, not disposed. */
  private fenceOk(entry: Entry, batch: Batch, signal: AbortSignal): boolean {
    if (this.disposed || signal.aborted) return false
    if (this.entries.get(entry.key) !== entry || entry.inflight !== batch) return false
    if (!this.watchSet.has(batch.chatId)) return false
    return this.currentGen(this.getOwnerState()) === batch.gen
  }

  private fail(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    // Never log message text; error messages here come from fs / history only.
    this.status.watchError = truncateRunes(message.replace(/\s+/g, ' '), 160)
    this.status.watchErrorAt = this.clock.now()
    this.log(`owner watch publish failed: ${this.status.watchError}`)
    this.onStatusChanged?.()
  }

  private complete(entry: Entry, batch: Batch): void {
    if (this.disposed || this.entries.get(entry.key) !== entry || entry.inflight !== batch) return
    const now = this.clock.now()
    entry.inflight = null
    entry.abort = null
    this.cooldownUntil.set(entry.key, now + WATCH_LIMITS.cooldownMs)
    this.pruneCooldowns(now)
    if (entry.pending) {
      this.schedule(entry, now)
    } else {
      // Idle cleanup: the entry goes, its cooldown record stays.
      this.removeEntry(entry)
    }
  }

  private pruneCooldowns(now: number): void {
    for (const [key, until] of this.cooldownUntil) if (until <= now) this.cooldownUntil.delete(key)
    if (this.cooldownUntil.size <= WATCH_LIMITS.maxCooldownKeys) return
    const byExpiry = [...this.cooldownUntil].sort((a, b) => a[1] - b[1])
    for (const [key] of byExpiry.slice(0, this.cooldownUntil.size - WATCH_LIMITS.maxCooldownKeys)) {
      this.cooldownUntil.delete(key)
    }
  }

  private async publishBatch(entry: Entry, batch: Batch, signal: AbortSignal): Promise<void> {
    const owner = this.getOwnerState()
    const ownerOpenId = owner.ownerOpenId ?? ''
    const container: LarkHistoryContainer = batch.threadId
      ? { type: 'thread', threadId: batch.threadId }
      : { type: 'chat', chatId: batch.chatId }
    const scope: WatchContextScope = batch.threadId ? 'thread' : batch.rootId ? 'reply_chain' : 'chat_recent'
    const labels = new SenderLabels(batch.chatId, ownerOpenId, this.names)
    let contextItems: LarkMessageItem[] = []
    let contextGap = false
    let triggerInContext = false
    let degraded: string | undefined
    const full = this.config.textMode === 'full'
    if (!full) {
      degraded = 'metadata_only'
    } else {
      const transport = this.getTransport()
      if (!transport) {
        degraded = 'no_transport'
        contextGap = true
      } else {
        const window = await fetchWatchWindow({
          transport,
          container,
          triggers: batch.triggers.map((t) => t.messageId),
          rootId: batch.rootId,
          limit: WATCH_LIMITS.contextLimit,
          timeoutMs: WATCH_LIMITS.historyTimeoutMs,
          signal
        })
        if (window.ok) {
          contextItems = window.items
          contextGap = window.contextGap
          triggerInContext = !window.contextGap
        } else {
          degraded = `history_${window.reason}`
          contextGap = true
        }
      }
    }
    if (!this.fenceOk(entry, batch, signal)) {
      this.drop('fenced', batch.triggers.length)
      return
    }
    const timeCounts = new Map<number, number>()
    for (const t of batch.triggers) timeCounts.set(t.createTimeMs, (timeCounts.get(t.createTimeMs) ?? 0) + 1)
    for (const c of contextItems) timeCounts.set(c.createTimeMs, (timeCounts.get(c.createTimeMs) ?? 0) + 1)
    const tie = (ms: number): { tie?: true } => ((timeCounts.get(ms) ?? 0) > 1 ? { tie: true } : {})
    const triggers: WatchTriggerRecord[] = batch.triggers.map((t) => ({
      message_id: t.messageId,
      create_time_ms: t.createTimeMs,
      sender_label: labels.label(t.senderOpenId, 'user'),
      msg_type: t.messageType,
      text: full ? sanitizeWatchText(t.text) : '',
      broadcast_also: t.broadcastAlso,
      ...tie(t.createTimeMs)
    }))
    const context: WatchContextRecord[] = contextItems.map((item) => ({
      message_id: item.messageId,
      create_time_ms: item.createTimeMs,
      sender_label: labels.label(item.senderId ?? '', item.senderType),
      msg_type: item.msgType,
      text: full ? sanitizeWatchText(itemText(item, WATCH_LIMITS.contextItemChars)) : '',
      ...tie(item.createTimeMs)
    }))
    const containerKey = batch.threadId ? `t:${batch.threadId}` : batch.rootId ? `r:${batch.rootId}` : 'main'
    const producedAt = this.clock.now()
    const envelopes = buildWatchEnvelopes({
      appId: this.config.appId,
      pairingEpoch: owner.pairingEpoch ?? '',
      producedAtMs: producedAt,
      containerKey,
      body: {
        chat_id: batch.chatId,
        // Group name and sender labels are metadata (the metadata_only digest shows them); only
        // message text is withheld in metadata_only.
        chat_name: sanitizeWatchText(truncateRunes(this.names?.chatName(batch.chatId) ?? '', 64)),
        container: container.type,
        context_scope: scope,
        ...(batch.threadId ? { thread_id: batch.threadId } : {}),
        ...(batch.rootId ? { root_id: batch.rootId } : {}),
        text_mode: this.config.textMode,
        triggers,
        context,
        chronology: 'create_time_best_effort',
        trigger_in_context: triggerInContext,
        context_gap: contextGap,
        ...(degraded ? { degraded_reason: degraded } : {}),
        overflow: batch.overflow
      }
    })
    if ((await countInbox(this.paths)) + envelopes.length > WATCH_LIMITS.inboxMaxFiles) {
      this.drop('inbox_full', batch.triggers.length)
      this.fail(new Error('inbox_full'))
      return
    }
    for (const [index, env] of envelopes.entries()) {
      let lastErr: unknown
      for (let attempt = 0; attempt < WATCH_LIMITS.publishAttempts; attempt++) {
        // Publish fence, rechecked before every write and every retry.
        if (!this.fenceOk(entry, batch, signal)) {
          this.drop('fenced', env.body.triggers.length)
          return
        }
        try {
          await publishEnvelope(this.paths, env, this.clock.now())
          lastErr = undefined
          break
        } catch (err) {
          lastErr = err
        }
      }
      if (lastErr !== undefined) {
        // Envelopes already renamed into the inbox are delivered; count only what is lost.
        const lost = envelopes.slice(index).reduce((n, e) => n + e.body.triggers.length, 0)
        this.drop('publish_error', lost)
        throw new PublishLost(lastErr)
      }
      this.status.watchPublished++
      this.status.watchPublishedAt = this.clock.now()
    }
    this.onStatusChanged?.()
  }
}

/** A publish that failed after its retries; the lost triggers are already counted. */
class PublishLost extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'publish_failed')
    this.name = 'PublishLost'
  }
}

function triggerText(msg: LarkIncomingMessage): string {
  const text = msg.text || describeMessageContent(msg.messageType, msg.rawContent)
  return replaceMentionKeys(text, msg.mentions)
}

/** Display labels without any open_id: Owner, Bot, cached member names, else stable `User N`. */
class SenderLabels {
  private readonly anon = new Map<string, string>()
  constructor(
    private readonly chatId: string,
    private readonly ownerOpenId: string,
    private readonly names?: WatchNameLookup
  ) {}

  label(openId: string, senderType: string | undefined): string {
    if (senderType && senderType !== 'user') return 'Bot'
    if (!openId) return 'Unknown'
    if (openId === this.ownerOpenId) return 'Owner'
    const cached = this.names?.memberName(this.chatId, openId)
    if (cached) return sanitizeWatchText(truncateRunes(cached, 32))
    let anon = this.anon.get(openId)
    if (!anon) {
      anon = `User ${this.anon.size + 1}`
      this.anon.set(openId, anon)
    }
    return anon
  }
}
