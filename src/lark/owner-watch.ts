// Read-only @Owner watch (Item 232, P0.1 shadow pilot).
//
// Observes group messages in which SOMEONE ELSE explicitly @-mentions the paired Owner, batches
// them per conversation, reads one bounded page of history for context, sanitizes / redacts the
// text locally, and atomically publishes a byte-capped envelope into the Triage Broker's inbox.
//
// Hard rules:
// - `observe` is synchronous, O(mentions), never awaits, never parses or expands message text, and
//   never writes to storage or Feishu. Expansion and sanitization run after the ACK, at flush.
// - It never replies, reacts, notifies, or changes any command / guard decision.
// - Text neutralization is local (`sanitizeWatchText`); the shared `neutralizeReferenceText` used
//   by Owner commands is not touched.
// - Fail closed: missing wire metadata, an unpaired Owner or a missing pairing epoch never match.

import { createHash, randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OwnerPairingState, WatchStatusSnapshot, WatchTextMode } from '../types'

export type { WatchTextMode }
import { describeMessageContent, replaceMentionKeys, truncateRunes } from './message-content'
import { fetchWatchWindow, itemText, type WatchContextScope } from './message-context'
import type { LarkHistoryContainer, LarkIncomingMessage, LarkMention, LarkMessageItem, LarkTransport } from './types'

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
  /** UTF-8 bytes retained across every pending and in-flight batch (design §1.1: 200 KB). */
  maxPendingBytes: 200_000,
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
  /** ... or this many bytes (design inbox row: 2,000 files or 20 MB). */
  inboxMaxBytes: 20 * 1024 * 1024,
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
  | 'stale_transport'
  | 'bad_metadata'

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

/**
 * `@_all` as a standalone token (after start, whitespace, or any Unicode punctuation / symbol such
 * as `，。：！？`), or the send-side `<at user_id="all">` element. Plain "@all" prose is not.
 */
const TEXT_AT_ALL = /(?:^|[\s\p{P}\p{S}])@_all(?![\p{L}\p{N}_])|<at\s+user_id\s*=\s*["']all["']/u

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

const FORBIDDEN_KEYS = new Set(['open_id', 'sender_open_id', 'request_id', 'conversation_key', 'thread_link'])

/** Inspects actual object keys (never text values: a message may literally say "open_id"). */
function hasForbiddenKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenKey)
  if (!isRecord(value)) return false
  return Object.entries(value).some(([k, v]) => FORBIDDEN_KEYS.has(k) || hasForbiddenKey(v))
}

/** The exact bytes to stage, or null when the final serialization exceeds the 16 KB cap. */
export function encodeWithinCap(env: WatchEnvelope, maxBytes: number = WATCH_LIMITS.envelopeMaxBytes): string | null {
  const json = JSON.stringify(env)
  return utf8Bytes(json) <= maxBytes ? json : null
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
  if (hasForbiddenKey(body)) errors.push('body carries a forbidden field')
  if (utf8Bytes(JSON.stringify(value)) > WATCH_LIMITS.envelopeMaxBytes) errors.push('too large')
  return errors
}

// ---------------------------------------------------------------------------------------------
// Filesystem boundary: physical root, no-follow leaves, identity-based exclusions
// ---------------------------------------------------------------------------------------------

export class WatchPathError extends Error {
  constructor(readonly reason: string) {
    super(`watch inbox root rejected: ${reason}`)
    this.name = 'WatchPathError'
  }
}

/** Trees a shadow pilot must never write into. Compared by filesystem identity, never by spelling. */
export function defaultProtectedDirs(home: string = homedir()): string[] {
  return ['.orca', '.orca-lark-bot-bridge', '.dsh', '.dsh-tui', '.lark-cli', '.ssh', '.claude', '.codex', join('Library', 'Keychains')].map(
    (p) => join(home, p)
  )
}

interface FileId {
  dev: number
  ino: number
}

function sameId(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function errCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err.code === 'string' ? err.code : undefined
}

async function idOf(p: string): Promise<FileId | null> {
  try {
    const st = await stat(p)
    return { dev: st.dev, ino: st.ino }
  } catch {
    return null
  }
}

/**
 * Resolves the configured root to a physical path BEFORE anything is created. The deepest existing
 * ancestor is canonicalized with realpath (system links such as `/var` are fine). That ancestor and
 * every parent up to `/` must not be a protected tree, compared by `(dev, ino)`, so case variants
 * on APFS and aliases cannot slip past. Components below it do not exist yet.
 */
export async function resolvePhysicalRoot(configured: string, protectedDirs: readonly string[]): Promise<string> {
  if (!configured.startsWith('/') || configured.split('/').includes('..')) throw new WatchPathError('not_absolute')
  const parts = configured.split('/').filter((p) => p && p !== '.')
  let existing = '/'
  let i = 0
  for (; i < parts.length; i++) {
    const next = join(existing, parts[i])
    try {
      await lstat(next)
    } catch (err) {
      if (errCode(err) === 'ENOENT') break
      throw err
    }
    existing = next
  }
  const base = await realpath(existing)
  const protectedIds = (await Promise.all(protectedDirs.map(idOf))).filter((x): x is FileId => x !== null)
  for (let cur = base; ; cur = dirname(cur)) {
    const id = await idOf(cur)
    if (id && protectedIds.some((p) => sameId(p, id))) throw new WatchPathError('protected_location')
    if (dirname(cur) === cur) break
  }
  return parts.length > i ? join(base, ...parts.slice(i)) : base
}

/** One level, never recursive: the directory must end up a real directory (never a link). */
async function ensureRealDir(dir: string, privateMode: boolean): Promise<FileId> {
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (err) {
    if (errCode(err) !== 'EEXIST') throw err
  }
  const st = await lstat(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new WatchPathError('not_a_real_directory')
  if (privateMode && (st.mode & 0o777) !== 0o700) await chmod(dir, 0o700)
  return { dev: st.dev, ino: st.ino }
}

export interface PublishPaths {
  root: string
  stagingDir: string
  inboxDir: string
}

export interface PreparedPaths extends PublishPaths {
  ids: { root: FileId; staging: FileId; inbox: FileId }
}

export function watchPaths(root: string): PublishPaths {
  return { root, stagingDir: join(root, 'staging', 'plugin'), inboxDir: join(root, 'inbox', 'plugin') }
}

/**
 * Creates (parents first) and verifies root → staging → staging/plugin → inbox → inbox/plugin
 * beneath an already-resolved physical root. Every existing component is checked with lstat.
 */
export async function preparePaths(physicalRoot: string): Promise<PreparedPaths> {
  let cur = '/'
  for (const part of physicalRoot.split('/').filter(Boolean).slice(0, -1)) {
    cur = join(cur, part)
    await ensureRealDir(cur, false)
  }
  const p = watchPaths(physicalRoot)
  const root = await ensureRealDir(physicalRoot, true)
  await ensureRealDir(join(physicalRoot, 'staging'), true)
  const staging = await ensureRealDir(p.stagingDir, true)
  await ensureRealDir(join(physicalRoot, 'inbox'), true)
  const inbox = await ensureRealDir(p.inboxDir, true)
  return { ...p, ids: { root, staging, inbox } }
}

/** Re-verifies (no-follow) that the prepared directories are still the very same directories. */
async function pathsIntact(p: PreparedPaths): Promise<boolean> {
  const checks: Array<[string, FileId]> = [
    [p.root, p.ids.root],
    [p.stagingDir, p.ids.staging],
    [p.inboxDir, p.ids.inbox]
  ]
  for (const [dir, id] of checks) {
    try {
      const st = await lstat(dir)
      if (st.isSymbolicLink() || !st.isDirectory() || !sameId(st, id)) return false
    } catch {
      return false
    }
  }
  return true
}

// ---------------------------------------------------------------------------------------------
// Atomic publisher
// ---------------------------------------------------------------------------------------------

/** Only names this producer creates are ever cleaned up. */
const STAGING_NAME = /^wch_[0-9a-f]{24}\.[0-9a-f]{12}\.tmp$/
const BINDING_TMP_NAME = /^\.watch-binding\.[0-9a-f]{12}\.tmp$/
export const WATCH_BINDING_FILE = 'watch-binding.json'

function token12(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12)
}

async function fsyncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r')
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

export interface PublishHooks {
  /** Synchronous final fence. The rename runs in the same tick, and only when this returns true. */
  commit: () => boolean
  /** Test seam: runs after the staging file is written, fsynced and closed, before the final fence. */
  afterStage?: () => Promise<void>
}

/**
 * Stages with `O_CREAT|O_EXCL` (mode 0600) and fsync in the unwatched `staging/plugin`. Then, in
 * ONE synchronous step, the final fence runs and the file is renamed into `inbox/plugin`: no
 * revocation, disposal or config change can interleave, as they all run on this event loop. A
 * refused or failed commit removes the staging file. Returns the inbox name, or null when fenced.
 */
export async function publishEnvelope(
  paths: PublishPaths,
  json: string,
  deliveryId: string,
  nowMs: number,
  hooks: PublishHooks
): Promise<string | null> {
  const tmp = join(paths.stagingDir, `${deliveryId}.${token12()}.tmp`)
  const name = `${nowMs}-${deliveryId}.json`
  const fh = await open(tmp, 'wx', 0o600)
  try {
    await fh.writeFile(json, { encoding: 'utf8' })
    await fh.sync()
  } finally {
    await fh.close()
  }
  let committed = false
  try {
    await hooks.afterStage?.()
    if (hooks.commit()) {
      renameSync(tmp, join(paths.inboxDir, name))
      committed = true
    }
  } finally {
    if (!committed) await unlink(tmp).catch(() => undefined)
  }
  if (!committed) return null
  await fsyncDir(paths.inboxDir)
  return name
}

/** Removes this producer's own leftovers older than an hour. Anything else is never touched. */
export async function cleanupStaging(paths: PublishPaths, nowMs: number): Promise<number> {
  let removed = 0
  for (const [dir, pattern] of [
    [paths.stagingDir, STAGING_NAME],
    [paths.root, BINDING_TMP_NAME]
  ] as const) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!pattern.test(name)) continue
      const p = join(dir, name)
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
  }
  return removed
}

/** Files and bytes in the inbox leaf. Unreadable = error (the caller fails closed). */
async function inboxUsage(dir: string): Promise<{ files: number; bytes: number }> {
  const names = await readdir(dir)
  let bytes = 0
  for (const name of names) {
    try {
      const st = await lstat(join(dir, name))
      if (st.isFile()) bytes += st.size
    } catch {
      // Consumed meanwhile.
    }
  }
  return { files: names.length, bytes }
}

/**
 * Local, non-secret record of the CURRENT binding and privacy mode for the Broker (P0.1). The Broker
 * holds work while it is missing, releases only work whose scope matches it, and resolves full-text
 * work locally once it says `metadata_only`.
 */
export interface WatchBindingDescriptor {
  schema_version: 1
  kind: 'watch_binding'
  active: boolean
  app_id: string
  paired: boolean
  pairing_epoch: string | null
  watch_text_mode: WatchTextMode
  updated_at_ms: number
}

export async function writeBindingDescriptor(root: string, d: WatchBindingDescriptor): Promise<void> {
  const tmp = join(root, `.watch-binding.${token12()}.tmp`)
  const fh = await open(tmp, 'wx', 0o600)
  try {
    await fh.writeFile(JSON.stringify(d), { encoding: 'utf8' })
    await fh.sync()
  } finally {
    await fh.close()
  }
  try {
    await rename(tmp, join(root, WATCH_BINDING_FILE))
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
  await fsyncDir(root)
}

/**
 * The descriptor currently on disk (regular file, bounded, strictly shaped), or null. Used to
 * deactivate the LAST VALID identity when the current configuration has none of its own.
 */
export async function readBindingDescriptor(root: string): Promise<WatchBindingDescriptor | null> {
  const path = join(root, WATCH_BINDING_FILE)
  const before = await lstat(path).catch(() => null)
  if (!before || !before.isFile() || before.size > 4096) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
  const after = await lstat(path).catch(() => null)
  if (!after || after.ino !== before.ino || after.dev !== before.dev) return null
  if (!isRecord(parsed) || parsed.schema_version !== 1 || parsed.kind !== 'watch_binding') return null
  if (typeof parsed.active !== 'boolean' || typeof parsed.app_id !== 'string' || !APP_ID_RE.test(parsed.app_id)) return null
  if (typeof parsed.paired !== 'boolean' || (parsed.pairing_epoch !== null && typeof parsed.pairing_epoch !== 'string')) return null
  if (parsed.watch_text_mode !== 'full' && parsed.watch_text_mode !== 'metadata_only') return null
  return {
    schema_version: 1,
    kind: 'watch_binding',
    active: parsed.active,
    app_id: parsed.app_id,
    paired: parsed.paired,
    pairing_epoch: parsed.pairing_epoch as string | null,
    watch_text_mode: parsed.watch_text_mode,
    updated_at_ms: typeof parsed.updated_at_ms === 'number' ? parsed.updated_at_ms : 0
  }
}

/** Whether a watch configuration has an identity it can publish (a valid App ID). */
export function watchIdentityValid(config: Pick<WatchConfig, 'appId'>): boolean {
  return APP_ID_RE.test(config.appId)
}

/** Revocation retry backoff: 1 s, 2 s, 4 s ... capped at 60 s, until the write lands. */
const REVOKE_RETRY_MAX_MS = 60_000

function revokeBackoffMs(attempt: number): number {
  return Math.min(REVOKE_RETRY_MAX_MS, 1_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 6))
}

/**
 * One deactivation of whatever descriptor is on a configured root, WITHOUT creating anything: a
 * root (or descriptor) that does not exist has nothing to revoke. An active descriptor is
 * rewritten inactive under its own (last valid) identity. Throws when it could not be done.
 */
export async function deactivateRoot(configured: string, protectedDirs: readonly string[], now: number): Promise<void> {
  const physical = await resolvePhysicalRoot(configured, protectedDirs)
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(physical)
  } catch (err) {
    if (errCode(err) === 'ENOENT') return
    throw err
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new WatchPathError('not_a_real_directory')
  const d = await readBindingDescriptor(physical)
  if (!d || !d.active) return
  await writeBindingDescriptor(physical, { ...d, active: false, updated_at_ms: now })
}

/**
 * Cold-path revocations (restart, watch disabled while stopped, App ID cleared): each root is
 * retried with backoff until its deactivation durably succeeds; `revoke()` resolves only then
 * (or when the worker stops, leaving the persisted root for the next start).
 */
export class BindingRevoker {
  private readonly pending = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  private readonly timers = new Set<unknown>()
  private stopped = false

  constructor(
    private readonly options: {
      clock?: WatchClock
      protectedDirs?: readonly string[]
      log?: (msg: string) => void
      onRevoked?: (root: string) => void
    } = {}
  ) {}

  revoke(root: string): Promise<void> {
    const existing = this.pending.get(root)
    if (existing) return existing.promise
    const clock = this.options.clock ?? realClock
    const protectedDirs = this.options.protectedDirs ?? defaultProtectedDirs()
    let resolve!: () => void
    const promise = new Promise<void>((r) => (resolve = r))
    this.pending.set(root, { promise, resolve })
    let attempt = 0
    const tryOnce = (): void => {
      if (this.stopped) return
      deactivateRoot(root, protectedDirs, clock.now()).then(
        () => {
          this.pending.delete(root)
          this.options.onRevoked?.(root)
          resolve()
        },
        (err: unknown) => {
          attempt++
          const message = err instanceof Error ? err.message : String(err)
          this.options.log?.(`owner watch: revocation of a previous inbox root failed (retrying): ${truncateRunes(message, 120)}`)
          const timer = clock.setTimeout(() => {
            this.timers.delete(timer)
            tryOnce()
          }, revokeBackoffMs(attempt))
          this.timers.add(timer)
        }
      )
    }
    tryOnce()
    return promise
  }

  /** Roots whose revocation has not landed yet. */
  outstanding(): string[] {
    return [...this.pending.keys()]
  }

  dispose(): void {
    this.stopped = true
    const clock = this.options.clock ?? realClock
    for (const t of this.timers) clock.clearTimeout(t)
    this.timers.clear()
    for (const p of this.pending.values()) p.resolve()
    this.pending.clear()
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

/**
 * Identity of the transport that delivered an event. The watch accepts only events from the live
 * transport authenticated for its own App ID, so a stopping transport can never relabel traffic.
 */
export interface WatchEventOrigin {
  appId: string
  live: () => boolean
}

export type WatchStatus = WatchStatusSnapshot

/** The message fields a trigger needs after the ACK (never the whole incoming message). */
interface TriggerBody {
  /** Normalized text; always '' in metadata_only (never retained there). */
  readonly text: string
  readonly rawContent: string
  readonly mentions: LarkMention[]
}

/**
 * A bounded projection retained before the ACK. Expansion and sanitization happen after it.
 * `bytes` charges every retained field conservatively (3 bytes per UTF-16 unit, computed from
 * `.length` only). In metadata_only the body is dropped by deferred compaction, keeping only
 * `broadcast`, and `bytes` shrinks to the remaining fields.
 */
interface BufferedTrigger {
  readonly messageId: string
  readonly createTimeMs: number
  readonly senderOpenId: string
  readonly messageType: string
  body: TriggerBody | null
  broadcast: boolean | null
  bytes: number
  readonly chars: number
}

/** Fixed per-record overhead charged for a trigger and for each retained mention. */
const TRIGGER_BASE_BYTES = 256
const MENTION_BASE_BYTES = 64

/** Conservative UTF-8 upper bound in O(1): a UTF-16 unit never encodes to more than 3 bytes. */
function bound(s: string | undefined): number {
  return (s?.length ?? 0) * 3
}

function headBytes(t: Pick<BufferedTrigger, 'messageId' | 'senderOpenId' | 'messageType'>): number {
  return TRIGGER_BASE_BYTES + bound(t.messageId) + bound(t.senderOpenId) + bound(t.messageType)
}

function bodyBytes(body: TriggerBody): number {
  let n = bound(body.text) + bound(body.rawContent)
  for (const m of body.mentions) n += MENTION_BASE_BYTES + bound(m.key) + bound(m.openId) + bound(m.name)
  return n
}

interface Batch {
  readonly gen: string
  readonly key: string
  readonly chatId: string
  readonly threadId?: string
  readonly rootId?: string
  readonly triggers: readonly BufferedTrigger[]
  readonly overflow: number
  readonly bytes: number
  readonly firstAt: number
}

interface PendingBatch {
  gen: string
  chatId: string
  threadId?: string
  rootId?: string
  triggers: BufferedTrigger[]
  chars: number
  bytes: number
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
  /** Asked (fire and forget) when the pairing has no epoch for this App ID yet. */
  onEpochNeeded?: () => void
  log?: (msg: string) => void
  /** Defaults to {@link defaultProtectedDirs}; tests pass temporary stand-ins. */
  protectedDirs?: readonly string[]
  /**
   * Binding-descriptor writes of the instance this one replaces (including its deactivation of a
   * previous inbox root). This instance publishes nothing before they have settled.
   */
  predecessor?: Promise<void>
  /**
   * Durable bookkeeping of roots that may hold an ACTIVE descriptor: awaited BEFORE an active
   * descriptor is written (a failure means nothing is activated), and told after a deactivation
   * durably landed. Lets a restart revoke a root this instance was switched away from.
   */
  beforeActivate?: (root: string) => Promise<void>
  afterDeactivate?: (root: string) => void
  /** Test seams only. */
  testHooks?: { afterStage?: () => Promise<void>; afterPrepare?: () => Promise<void> }
}

/** `(chat_id, thread_id | root_id | main)`. */
export function watchKey(msg: Pick<LarkIncomingMessage, 'chatId' | 'threadId' | 'rootId'>): string {
  if (msg.threadId) return `${msg.chatId}|t:${msg.threadId}`
  if (msg.rootId) return `${msg.chatId}|r:${msg.rootId}`
  return `${msg.chatId}|main`
}

const APP_ID_RE = /^cli_[A-Za-z0-9_]{1,64}$/
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,96}$/
const THREAD_ID_RE = /^omt_[A-Za-z0-9_-]{1,96}$/
const MSG_TYPE_RE = /^[a-z_]{1,32}$/
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,96}$/

/** Ingress bounds on the metadata that reaches an envelope (all O(1) length / pattern checks). */
function metadataOk(msg: LarkIncomingMessage): boolean {
  return (
    MESSAGE_ID_RE.test(msg.messageId) &&
    MSG_TYPE_RE.test(msg.messageType) &&
    OPEN_ID_RE.test(msg.senderOpenId) &&
    Number.isSafeInteger(msg.createTimeMs) &&
    msg.createTimeMs > 0 &&
    (!msg.threadId || THREAD_ID_RE.test(msg.threadId)) &&
    (!msg.rootId || MESSAGE_ID_RE.test(msg.rootId))
  )
}

type DropReason = 'fenced' | 'overflow' | 'inbox_full' | 'publish_error' | 'oversize'

export class OwnerMentionWatch {
  private readonly config: WatchConfig
  private readonly configError: string | null
  private readonly watchSet: ReadonlySet<string>
  private readonly canonicalChats: string
  private readonly getTransport: () => LarkTransport | null
  private readonly getOwnerState: () => OwnerPairingState
  private readonly names?: WatchNameLookup
  private readonly clock: WatchClock
  private readonly onStatusChanged?: () => void
  private readonly onEpochNeeded?: () => void
  private readonly log: (msg: string) => void
  private readonly protectedDirs: readonly string[]
  private readonly testHooks: { afterStage?: () => Promise<void>; afterPrepare?: () => Promise<void> }
  /** Plugin start generation of this instance (part of `gen`). */
  private readonly instanceId = randomUUID()

  private readonly entries = new Map<string, Entry>()
  /** Independent of entries: survives entry deletion, cleaned lazily after expiry. */
  private readonly cooldownUntil = new Map<string, number>()
  private readonly detachRing: number[] = []
  private readonly dedupe = new Map<string, number>()
  /** UTF-8 bytes retained by pending AND in-flight batches. */
  private retainedBytes = 0
  private compactTimer: unknown = null
  private revokeTimer: unknown = null
  private readonly beforeActivate?: (root: string) => Promise<void>
  private readonly afterDeactivate?: (root: string) => void
  private disposed = false
  private readonly status: WatchStatus
  private readonly running = new Set<Promise<void>>()
  /** Batches whose loss is already counted, and how many of their triggers were published. */
  private readonly accounted = new WeakSet<Batch>()
  private readonly publishedTriggers = new WeakMap<Batch, number>()
  private prepared: PreparedPaths | null = null
  private preparing: Promise<PreparedPaths> | null = null
  /** Serializes inbox budget reservation and publication (one publisher at a time). */
  private inboxChain: Promise<void> = Promise.resolve()
  private bindingChain: Promise<void> = Promise.resolve()
  private lastBindingKey = ''

  constructor(options: OwnerMentionWatchOptions) {
    this.config = options.config
    const { ids } = parseWatchChatIds(options.config.watchChatIdsRaw)
    this.watchSet = new Set(ids)
    this.canonicalChats = [...ids].sort().join(',')
    this.configError = APP_ID_RE.test(options.config.appId) ? null : 'invalid_app_id'
    this.getTransport = options.getTransport
    this.getOwnerState = options.getOwnerState
    this.names = options.names
    this.clock = options.clock ?? realClock
    this.onStatusChanged = options.onStatusChanged
    this.onEpochNeeded = options.onEpochNeeded
    this.log = options.log ?? (() => undefined)
    this.protectedDirs = options.protectedDirs ?? defaultProtectedDirs()
    this.testHooks = options.testHooks ?? {}
    this.beforeActivate = options.beforeActivate
    this.afterDeactivate = options.afterDeactivate
    if (options.predecessor) this.bindingChain = options.predecessor.catch(() => undefined)
    this.status = {
      enabled: this.watchSet.size > 0 && !this.configError,
      watchedChats: this.watchSet.size,
      textMode: options.config.textMode,
      watchPublished: 0,
      watchDropped: 0,
      watchSkippedCounts: {},
      ...(this.configError ? { watchError: this.configError } : {})
    }
  }

  get enabled(): boolean {
    return this.watchSet.size > 0 && !this.disposed && !this.configError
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

  get inboxRoot(): string {
    return this.config.inboxRoot
  }

  /** Resolves once every binding-descriptor write queued so far (incl. a revocation) settled. */
  bindingSettled(): Promise<void> {
    return this.bindingChain
  }

  getStatus(): WatchStatus {
    return JSON.parse(JSON.stringify(this.status)) as WatchStatus
  }

  /** Test / shutdown helper: resolves once every in-flight publish and binding write settled. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running])
    await this.bindingChain
  }

  /** Physical root and leaves, validated before the first mutation and re-verified before each use. */
  private async preparedPaths(): Promise<PreparedPaths> {
    if (this.prepared && (await pathsIntact(this.prepared))) return this.prepared
    this.prepared = null
    if (!this.preparing) {
      this.preparing = (async () => {
        const physical = await resolvePhysicalRoot(this.config.inboxRoot, this.protectedDirs)
        return preparePaths(physical)
      })().finally(() => {
        this.preparing = null
      })
    }
    const prepared = await this.preparing
    this.prepared = prepared
    return prepared
  }

  /** Validates and prepares the tree, removes this producer's own debris, publishes the binding. */
  async startMaintenance(): Promise<number> {
    if (this.configError && this.watchSet.size > 0 && !this.disposed) {
      // No valid identity of its own (e.g. App ID cleared while chats stay watched): the
      // descriptor a valid predecessor (or an earlier run) left active on this root is revoked.
      this.deactivateStale()
      await this.bindingChain
      return 0
    }
    if (!this.enabled) return 0
    try {
      const paths = await this.preparedPaths()
      const removed = await cleanupStaging(paths, this.clock.now())
      this.syncBinding()
      await this.bindingChain
      return removed
    } catch (err) {
      this.fail(err)
      return 0
    }
  }

  /** Current binding for the Broker; written only when it changed (atomic, 0600, no secrets). */
  private bindingDescriptor(active: boolean): WatchBindingDescriptor {
    const owner = this.getOwnerState()
    const paired = Boolean(owner.ownerOpenId && owner.pairingEpoch && owner.pairingAppId === this.config.appId)
    return {
      schema_version: 1,
      kind: 'watch_binding',
      active,
      app_id: this.config.appId,
      paired,
      pairing_epoch: paired ? (owner.pairingEpoch ?? null) : null,
      watch_text_mode: this.config.textMode,
      updated_at_ms: this.clock.now()
    }
  }

  /** Re-publishes the binding descriptor if pairing, App ID or privacy mode changed. Never throws. */
  syncBinding(options: { active?: boolean } = {}): void {
    if (this.configError) return
    const active = options.active ?? !this.disposed
    if (active && this.disposed) return
    const d = this.bindingDescriptor(active)
    const key = JSON.stringify({ ...d, updated_at_ms: 0 })
    if (key === this.lastBindingKey) return
    this.lastBindingKey = key
    this.bindingChain = this.bindingChain
      .then(() => this.writeDescriptor(d))
      .catch((err: unknown) => {
        this.lastBindingKey = ''
        this.fail(err)
      })
  }

  /** One descriptor write under the physical-root checks (also for a root never prepared before). */
  private async writeDescriptor(d: WatchBindingDescriptor): Promise<void> {
    const paths = this.prepared && (await pathsIntact(this.prepared)) ? this.prepared : await this.preparedPaths()
    if (!(await pathsIntact(paths))) throw new WatchPathError('root_changed')
    if (d.active) await this.beforeActivate?.(this.config.inboxRoot)
    await writeBindingDescriptor(paths.root, d)
    if (!d.active) this.afterDeactivate?.(this.config.inboxRoot)
  }

  /**
   * Revocation is never swallowed: an inactive descriptor for this instance's (last valid)
   * identity is retried with backoff until it lands. `bindingSettled()` resolves only then, so a
   * successor publishes nothing until its predecessor's root is deactivated.
   */
  private revoke(): void {
    if (this.configError) return // no identity was ever published by this instance
    const d = this.bindingDescriptor(false)
    this.lastBindingKey = JSON.stringify({ ...d, updated_at_ms: 0 })
    this.status.revocationPending = true
    this.bindingChain = this.bindingChain.then(
      () =>
        new Promise<void>((resolve) => {
          let attempt = 0
          const tryOnce = (): void => {
            this.revokeTimer = null
            this.writeDescriptor({ ...d, updated_at_ms: this.clock.now() }).then(
              () => {
                delete this.status.revocationPending
                this.onStatusChanged?.()
                resolve()
              },
              (err: unknown) => {
                this.fail(err)
                attempt++
                this.revokeTimer = this.clock.setTimeout(tryOnce, revokeBackoffMs(attempt))
              }
            )
          }
          tryOnce()
        })
    )
  }

  /** Deactivates the descriptor left on this root by the last valid identity (if still active). */
  private deactivateStale(): void {
    this.bindingChain = this.bindingChain
      .then(async () => {
        const paths = await this.preparedPaths()
        const existing = await readBindingDescriptor(paths.root)
        if (!existing || !existing.active) return
        await this.writeDescriptor({ ...existing, active: false, updated_at_ms: this.clock.now() })
      })
      .catch((err: unknown) => this.fail(err))
  }

  /**
   * Stops the instance. `revoke` additionally publishes an inactive binding (retried until it
   * lands), so the Broker holds this instance's work (switch-off, root move, invalid successor).
   */
  dispose(options: { revoke?: boolean } = {}): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.abortEntry(entry)
    this.entries.clear()
    this.retainedBytes = 0
    if (this.compactTimer !== null) this.clock.clearTimeout(this.compactTimer)
    this.compactTimer = null
    this.status.enabled = false
    if (options.revoke) this.revoke()
  }

  /**
   * `gen = hash(appId, ownerOpenId, pairingEpoch, canonical watchChatIds, instance)`. The epoch must
   * have been minted for THIS App ID (an App ID change invalidates the app-scoped pairing).
   */
  private currentGen(owner: OwnerPairingState): string | null {
    if (!owner.ownerOpenId || !owner.pairingEpoch || owner.pairingAppId !== this.config.appId) return null
    return sha256Hex(
      [this.config.appId, owner.ownerOpenId, owner.pairingEpoch, this.canonicalChats, this.instanceId].join('|')
    ).slice(0, 32)
  }

  private skip(reason: WatchSkipReason | 'rate_wait'): void {
    this.status.watchSkippedCounts[reason] = (this.status.watchSkippedCounts[reason] ?? 0) + 1
  }

  private drop(reason: DropReason, n = 1): void {
    if (n <= 0) return
    this.status.watchDropped += n
    this.status.watchSkippedCounts[reason] = (this.status.watchSkippedCounts[reason] ?? 0) + n
  }

  /** Counts a detached batch's unpublished triggers exactly once. */
  private lose(batch: Batch, reason: DropReason): void {
    if (this.accounted.has(batch)) return
    this.accounted.add(batch)
    this.drop(reason, batch.triggers.length - (this.publishedTriggers.get(batch) ?? 0))
  }

  /**
   * Synchronous and O(mentions) before the transport ACK: no await, no storage or Feishu writes,
   * no parsing, no text expansion. Only a bounded reference to the normalized event is retained.
   */
  observe(
    msg: LarkIncomingMessage,
    ownerState: OwnerPairingState,
    settings: { appId: string; watchChatIds: string },
    origin?: WatchEventOrigin
  ): void {
    if (this.disposed) return
    if (this.watchSet.size === 0) return
    if (this.configError) {
      this.skip('disabled')
      return
    }
    if (settings.appId !== this.config.appId || settings.watchChatIds !== this.config.watchChatIdsRaw) {
      this.skip('config_stale')
      return
    }
    if (origin && (origin.appId !== this.config.appId || !origin.live())) {
      this.skip('stale_transport')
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
      this.onEpochNeeded?.()
      return
    }
    if (!metadataOk(msg)) {
      this.skip('bad_metadata')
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
    // Bounded projection, charged in O(1) per field; metadata_only never retains message text.
    const full = this.config.textMode === 'full'
    const body: TriggerBody = { text: full ? msg.text : '', rawContent: msg.rawContent, mentions: msg.mentions }
    const head = { messageId: msg.messageId, senderOpenId: msg.senderOpenId, messageType: msg.messageType }
    const trigger: BufferedTrigger = {
      ...head,
      createTimeMs: msg.createTimeMs,
      body,
      broadcast: null,
      bytes: headBytes(head) + bodyBytes(body),
      chars: full ? (msg.text || msg.rawContent).length : 0
    }
    // A single item larger than the whole budget is rejected BEFORE anything else is evicted.
    if (trigger.bytes > WATCH_LIMITS.maxPendingBytes) {
      this.drop('oversize')
      return
    }
    let entry = this.entries.get(key)
    // Enqueue fence: an entry from another generation is aborted and replaced (new entryId).
    if (entry && entry.gen !== gen) {
      this.evict(entry, 'fenced')
      entry = undefined
    }
    if (!entry) {
      entry = { entryId: randomUUID(), gen, key, pending: null, inflight: null, abort: null, timer: null, timerAt: 0 }
      this.entries.set(key, entry)
    }
    if (!entry.pending) {
      entry.pending = {
        gen,
        chatId: msg.chatId,
        threadId: msg.threadId,
        rootId: msg.threadId ? undefined : msg.rootId,
        triggers: [],
        chars: 0,
        bytes: 0,
        overflow: 0,
        firstAt: now,
        lastAt: now
      }
    }
    const p = entry.pending
    p.triggers.push(trigger)
    p.chars += trigger.chars
    p.bytes += trigger.bytes
    this.retainedBytes += trigger.bytes
    p.lastAt = now
    // Per-key raw caps: drop the oldest triggers.
    while (p.triggers.length > WATCH_LIMITS.maxTriggersPerKey || (p.chars > WATCH_LIMITS.maxCharsPerKey && p.triggers.length > 1)) {
      const dropped = p.triggers.shift()!
      p.chars -= dropped.chars
      p.bytes -= dropped.bytes
      this.retainedBytes -= dropped.bytes
      p.overflow++
      this.drop('overflow')
    }
    this.enforceGlobalCaps()
    if (this.entries.get(key) === entry) {
      this.schedule(entry, now)
      if (!full) this.scheduleCompaction()
    }
  }

  /** Post-ACK (deferred) metadata_only compaction: keep `broadcast`, drop the body. */
  private scheduleCompaction(): void {
    if (this.compactTimer !== null) return
    this.compactTimer = this.clock.setTimeout(() => {
      this.compactTimer = null
      if (this.disposed) return
      for (const entry of this.entries.values()) if (entry.pending) this.compact(entry.pending)
    }, 0)
  }

  private compact(p: PendingBatch): void {
    if (this.config.textMode === 'full') return
    for (const t of p.triggers) {
      if (!t.body) continue
      t.broadcast = detectBroadcast({ mentions: t.body.mentions, messageType: t.messageType, rawContent: t.body.rawContent })
      t.body = null
      const bytes = headBytes(t)
      p.bytes -= t.bytes - bytes
      this.retainedBytes -= t.bytes - bytes
      t.bytes = bytes
    }
  }

  private entryAge(e: Entry): number {
    return Math.min(e.inflight?.firstAt ?? Infinity, e.pending?.firstAt ?? Infinity)
  }

  /**
   * Design §1.1 global caps: at most 50 keys and 200 KB retained. The OLDEST entry (the one just
   * appended to included) is evicted: aborted first (its in-flight publish is fenced), then
   * cleared; counted as overflow. A single over-budget item never gets here (rejected earlier).
   */
  private enforceGlobalCaps(): void {
    while (this.entries.size > WATCH_LIMITS.maxPendingKeys || this.retainedBytes > WATCH_LIMITS.maxPendingBytes) {
      let victim: Entry | undefined
      for (const e of this.entries.values()) if (!victim || this.entryAge(e) < this.entryAge(victim)) victim = e
      if (!victim) break
      this.evict(victim, 'overflow')
    }
  }

  private evict(entry: Entry, reason: DropReason): void {
    if (entry.pending) this.drop(reason, entry.pending.triggers.length)
    if (entry.inflight) this.lose(entry.inflight, reason)
    this.removeEntry(entry)
  }

  private abortEntry(entry: Entry): void {
    if (entry.timer !== null) this.clock.clearTimeout(entry.timer)
    entry.timer = null
    entry.abort?.abort()
    entry.abort = null
  }

  private removeEntry(entry: Entry): void {
    this.abortEntry(entry)
    if (entry.pending) this.retainedBytes -= entry.pending.bytes
    if (entry.inflight) this.retainedBytes -= entry.inflight.bytes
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
    // Synchronous immutable detach (the retained bytes move with it); this runs post-ACK.
    this.compact(p)
    const batch: Batch = Object.freeze({
      gen: p.gen,
      key: entry.key,
      chatId: p.chatId,
      threadId: p.threadId,
      rootId: p.rootId,
      triggers: Object.freeze([...p.triggers]),
      overflow: p.overflow,
      bytes: p.bytes,
      firstAt: p.firstAt
    })
    entry.pending = null
    entry.inflight = batch
    entry.abort = new AbortController()
    this.detachRing.push(now)
    const run = this.publishBatch(entry, batch, entry.abort.signal)
      .catch((err: unknown) => {
        this.lose(batch, err instanceof WatchPathError ? 'fenced' : 'publish_error')
        this.fail(err)
      })
      .finally(() => {
        this.running.delete(run)
        this.complete(entry, batch)
      })
    this.running.add(run)
  }

  /** Publish fence: same entry, same generation, chat still watched, not disposed. Synchronous. */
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
    this.retainedBytes -= batch.bytes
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

  private withInboxLock(fn: () => Promise<void>): Promise<void> {
    const run = this.inboxChain.then(fn, fn)
    this.inboxChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async publishBatch(entry: Entry, batch: Batch, signal: AbortSignal): Promise<void> {
    // A batch revoked before its timer fired never starts a history read.
    if (!this.fenceOk(entry, batch, signal)) return this.lose(batch, 'fenced')
    const paths = await this.preparedPaths()
    if (this.testHooks.afterPrepare) await this.testHooks.afterPrepare()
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
        // Re-checked IMMEDIATELY before history I/O: an unpair or epoch change during the
        // asynchronous path preparation must not start a Feishu history read.
        if (!this.fenceOk(entry, batch, signal)) return this.lose(batch, 'fenced')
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
    if (!this.fenceOk(entry, batch, signal)) return this.lose(batch, 'fenced')
    const timeCounts = new Map<number, number>()
    for (const t of batch.triggers) timeCounts.set(t.createTimeMs, (timeCounts.get(t.createTimeMs) ?? 0) + 1)
    for (const c of contextItems) timeCounts.set(c.createTimeMs, (timeCounts.get(c.createTimeMs) ?? 0) + 1)
    const tie = (ms: number): { tie?: true } => ((timeCounts.get(ms) ?? 0) > 1 ? { tie: true } : {})
    // Post-ACK: mention expansion, rich-post traversal and sanitization happen only here.
    const triggers: WatchTriggerRecord[] = batch.triggers.map((t) => ({
      message_id: t.messageId,
      create_time_ms: t.createTimeMs,
      sender_label: labels.label(t.senderOpenId, 'user'),
      msg_type: t.messageType,
      text: full && t.body ? sanitizeWatchText(truncateRunes(triggerText(t.messageType, t.body), WATCH_LIMITS.maxCharsPerKey)) : '',
      broadcast_also:
        t.broadcast ??
        (t.body ? detectBroadcast({ mentions: t.body.mentions, messageType: t.messageType, rawContent: t.body.rawContent }) : false),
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
    const envelopes = buildWatchEnvelopes({
      appId: this.config.appId,
      pairingEpoch: owner.pairingEpoch ?? '',
      producedAtMs: this.clock.now(),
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
    // Exact final bytes, checked before any staging file is opened. An unrepresentable part is
    // dropped and counted, never written.
    const parts: Array<{ env: WatchEnvelope; json: string }> = []
    for (const env of envelopes) {
      const json = encodeWithinCap(env)
      if (json === null) {
        this.drop('oversize', env.body.triggers.length)
        this.publishedTriggers.set(batch, (this.publishedTriggers.get(batch) ?? 0) + env.body.triggers.length)
      } else {
        parts.push({ env, json })
      }
    }
    await this.withInboxLock(async () => {
      if (!(await pathsIntact(paths))) throw new WatchPathError('root_changed')
      // Reservation and publication are serialized, so two publishers never take the same slot.
      const usage = await inboxUsage(paths.inboxDir)
      const bytes = parts.reduce((n, p) => n + utf8Bytes(p.json), 0)
      if (
        usage.files + parts.length > WATCH_LIMITS.inboxMaxFiles ||
        usage.bytes + bytes > WATCH_LIMITS.inboxMaxBytes
      ) {
        this.lose(batch, 'inbox_full')
        this.fail(new Error('inbox_full'))
        return
      }
      for (const { env, json } of parts) {
        let lastErr: unknown
        let done = false
        for (let attempt = 0; attempt < WATCH_LIMITS.publishAttempts && !done; attempt++) {
          if (!this.fenceOk(entry, batch, signal)) return this.lose(batch, 'fenced')
          try {
            const name = await publishEnvelope(paths, json, env.delivery_id, this.clock.now(), {
              commit: () => this.fenceOk(entry, batch, signal),
              afterStage: this.testHooks.afterStage
            })
            // Refused at the final fence: the staging file is already gone.
            if (name === null) return this.lose(batch, 'fenced')
            done = true
          } catch (err) {
            lastErr = err
          }
        }
        if (!done) throw lastErr
        this.publishedTriggers.set(batch, (this.publishedTriggers.get(batch) ?? 0) + env.body.triggers.length)
        this.status.watchPublished++
        this.status.watchPublishedAt = this.clock.now()
      }
    })
    this.onStatusChanged?.()
  }
}

function triggerText(messageType: string, body: TriggerBody): string {
  const text = body.text || describeMessageContent(messageType, body.rawContent)
  return replaceMentionKeys(text, body.mentions)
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
