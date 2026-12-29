import type { ImageFailure } from './lark/images'

/** Default seconds before an unanswered Bot request times out (10 minutes). */
export const DEFAULT_REQUEST_TIMEOUT_SEC = 600
export const MIN_REQUEST_TIMEOUT_SEC = 5
export const MAX_REQUEST_TIMEOUT_SEC = 3600

/**
 * Validates a request timeout coming from the panel / bridge.updateSettings.
 * Returns the integer seconds, or an error message when it is not an integer within range.
 */
export function validateRequestTimeoutSec(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return { ok: false, error: `requestTimeoutSec must be an integer between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC}` }
  }
  if (num < MIN_REQUEST_TIMEOUT_SEC || num > MAX_REQUEST_TIMEOUT_SEC) {
    return { ok: false, error: `requestTimeoutSec must be between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC} seconds (got ${num})` }
  }
  return { ok: true, value: num }
}

/** Default number of earlier group messages attached to a group request (`[Recent group chat]`). */
export const DEFAULT_GROUP_RECENT_CONTEXT_MESSAGES = 40
/** Upper bound of the setting (and of one `lark_bridge_chat_history` call). 0 turns the block off. */
export const MAX_GROUP_RECENT_CONTEXT_MESSAGES = 100

/** Validates `groupRecentContextMessages` (an integer in 0..100) from the panel / bridge.updateSettings. */
export function validateGroupRecentContextMessages(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 0 || num > MAX_GROUP_RECENT_CONTEXT_MESSAGES) {
    return {
      ok: false,
      error: `groupRecentContextMessages must be an integer between 0 and ${MAX_GROUP_RECENT_CONTEXT_MESSAGES} (0 turns it off)`
    }
  }
  return { ok: true, value: num }
}

/** Default number of context images the plugin fetches ahead and the Bot views per request. */
export const DEFAULT_CONTEXT_IMAGES = 10
/** Upper bound of `contextImages` (and of one `lark_bridge_get_images` call). 0 turns default viewing off. */
export const MAX_CONTEXT_IMAGES = 20

/** Validates `contextImages` (an integer in 0..20) from the panel / bridge.updateSettings. */
export function validateContextImages(value: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 0 || num > MAX_CONTEXT_IMAGES) {
    return { ok: false, error: `contextImages must be an integer between 0 and ${MAX_CONTEXT_IMAGES} (0 turns it off)` }
  }
  return { ok: true, value: num }
}

/**
 * Per-group overrides of `groupRecentContextMessages`: one `oc_xxx = 20` per line (`0` turns the
 * block off for that group); empty lines and `#` comments are ignored. `invalid` lists the lines
 * that are neither, so the panel can refuse them.
 */
export function parseRecentContextOverrides(raw: string): { overrides: Map<string, number>; invalid: string[] } {
  const overrides = new Map<string, number>()
  const invalid: string[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([^\s=,;#]+)\s*=\s*(\d+)$/.exec(line)
    const count = match ? Number(match[2]) : NaN
    if (!match || count > MAX_GROUP_RECENT_CONTEXT_MESSAGES) {
      invalid.push(line)
      continue
    }
    overrides.set(match[1], count)
  }
  return { overrides, invalid }
}

/** How many earlier messages to attach for a group: its override, else the global setting. */
export function recentContextLimitFor(
  settings: Pick<BridgeSettings, 'groupRecentContextMessages' | 'groupRecentContextOverrides'>,
  chatId: string
): number {
  const override = parseRecentContextOverrides(settings.groupRecentContextOverrides ?? '').overrides.get(chatId)
  return override ?? settings.groupRecentContextMessages
}

export type BridgeRequestStatus =
  | 'received'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'posted'

export type BridgeRequestOutcome = 'completed' | 'failed' | 'timeout'

/**
 * How the Bot answers a group request: `inline` replies to the original message in the group
 * (no thread), `thread` answers inside a Feishu thread under it (opened on demand and bound to a
 * `thread:<id>` conversation_key).
 */
export type ReplyMode = 'inline' | 'thread'

export function isReplyMode(value: unknown): value is ReplyMode {
  return value === 'inline' || value === 'thread'
}

/** Item card / button actions the Owner can trigger from Feishu. */
export type ItemAction = 'done' | 'cancel' | 'snooze' | 'reopen'
export type CardActionKind = 'answer' | ItemAction

/**
 * `request`: a Feishu message that woke an Orca Bot (bound to `request_id`).
 * `notify`: a proactive Bot -> Feishu push via `lark_bridge_notify` (bound to `conversation_key` only).
 */
export type BridgeRecordKind = 'request' | 'notify'

export type FeishuChatType = 'p2p' | 'group'

export type TransportMode = 'auto' | 'direct' | 'node-sdk'

/** Where group-originated request cards go: the group thread (default) or the Owner's private DM. */
export type GroupReplyMode = 'in-place' | 'owner-dm'

export function isGroupReplyMode(value: unknown): value is GroupReplyMode {
  return value === 'in-place' || value === 'owner-dm'
}

/** Global reading preference, independent of the route and group delivery style. */
export type CardReadingMode = 'smart' | 'compact' | 'expanded'

export function isCardReadingMode(value: unknown): value is CardReadingMode {
  return value === 'smart' || value === 'compact' || value === 'expanded'
}

export type ConnectionState =
  | 'unconfigured'
  | 'offline'
  | 'connecting'
  | 'connected'
  | 'error'

export interface BridgeSettings {
  /** Independent of autoConnect and the official app's credentials. */
  personalWebEnabled?: boolean
  chatSearchEnabled?: boolean
  personalWebUserReadEnabled?: boolean
  personalWebTriggerPrefix?: string
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  botRoutes: string
  allowedChatIds: string
  transportMode: TransportMode
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
  /** Owner may trigger `/<BotName>` in allowed groups without @bot (needs scope `im:message.group_msg`). */
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  cardReadingMode: CardReadingMode
  /** Earlier group messages attached to each group request (0 = off, max 100). */
  groupRecentContextMessages: number
  /** Per-group overrides, one `oc_xxx = 20` per line. */
  groupRecentContextOverrides: string
  /** Latest context images fetched ahead and viewed by default per request (0 = off, max 20). */
  contextImages: number
  /**
   * Read-only @Owner watch (P0.1 shadow pilot): groups (one `oc_xxx` per line) in which other
   * people's explicit @Owner mentions are published to the Triage Broker inbox. Empty = off.
   */
  watchChatIds?: string
  /** `metadata_only` publishes no message text at all. */
  watchTextMode?: WatchTextMode
  /** Root of `staging/` + `inbox/` (empty = `~/Library/Application Support/orca-lark-events`). */
  watchInboxDir?: string
  /**
   * Per-group opt-in (one `oc_xxx` per line, default empty = every group Owner-only): in these
   * groups other people's explicit `@bot` questions reach the default entry Bot as read-only
   * group-member requests. Only ids that are ALSO in `allowedChatIds` count (fail closed).
   */
  groupMemberChatIds?: string
  /**
   * Per-group, per-member opt-in (one `oc_xxx = ou_a, ou_b` line per group, default empty): in these
   * groups ONLY the listed members' explicit `@bot` questions reach the default entry Bot as
   * read-only group-member requests. Only groups ALSO in `allowedChatIds` count (fail closed); a
   * group in `groupMemberChatIds` admits every member whatever is listed here.
   */
  groupMemberAllowlist?: string
  /**
   * Default false. When true, the paired Owner's own explicit `@bot` (or, with
   * `allowGroupPrefixWithoutMention`, `/<BotName>`) in a group that is NOT in `allowedChatIds` is
   * accepted as a single-shot Owner request: answered in place (or privately in `owner-dm` mode),
   * never auto-allowlisted, never a notify / thread / card target.
   */
  allowOwnerInUnlistedGroups?: boolean
}

/** Only these fixed values may leave the personal channel via status RPC. */
export interface PersonalWebStatus {
  enabled: boolean
  state: 'disabled' | 'starting' | 'signed_out' | 'waiting_for_scan' | 'connected' | 'reconnecting' | 'error'
  error?: 'python' | 'install' | 'login' | 'connect' | 'sidecar' | 'logout' | 'callback'
}

/** The QR challenge is ephemeral and only returned to the requesting login client. */
export interface PersonalWebLogin extends PersonalWebStatus {
  qr?: string
}

/** Who a dispatched request came from: the paired Owner, or a non-Owner member of an opted-in group. */
export type SenderRole = 'owner' | 'group_member'

/** Valid Feishu group chat_id accepted by `bridge.setGroupMemberAccess`. */
export const GROUP_CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]+$/

/** Stored opt-in ids (`groupMemberChatIds`): one per line (commas / spaces also split), invalid entries dropped. */
export function parseGroupMemberChatIds(raw: string | undefined): string[] {
  const ids: string[] = []
  for (const token of (raw ?? '').split(/[\s,;]+/)) {
    const id = token.trim()
    if (id && GROUP_CHAT_ID_PATTERN.test(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Valid Feishu user open_id accepted in a per-group member allowlist (`bridge.setGroupMemberAllowlist`). */
export const MEMBER_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,128}$/
/** At most this many member open_ids per group (`groupMemberAllowlist`); longer RPC lists are refused. */
export const MAX_GROUP_MEMBER_ALLOWLIST = 500

/**
 * Canonical per-group member allowlist: allowlisted group `oc_...` -> sorted, deduplicated valid
 * `ou_...` open_ids. Groups with no member are omitted.
 */
export type GroupMemberAllowlist = Record<string, string[]>

/**
 * Stored per-member opt-ins (`groupMemberAllowlist`): one `oc_xxx = ou_a, ou_b` line per group
 * (commas / spaces / semicolons split ids; blank and `#` lines ignored). Fail closed: a line without
 * a valid `oc_` id before `=` is dropped whole, invalid ids are dropped, a group repeated on several
 * lines is merged, and each group keeps at most `MAX_GROUP_MEMBER_ALLOWLIST` ids (sorted first).
 */
export function parseGroupMemberAllowlist(raw: string | undefined): GroupMemberAllowlist {
  return parseGroupMemberAllowlistLines(raw).allowlist
}

/**
 * Same parse as `parseGroupMemberAllowlist`, plus the lines that did not take effect as written
 * (used to refuse a malformed `bridge.updateSettings` patch instead of silently narrowing it).
 */
export function parseGroupMemberAllowlistLines(raw: string | undefined): { allowlist: GroupMemberAllowlist; invalid: string[] } {
  const merged = new Map<string, Set<string>>()
  const invalid: string[] = []
  for (const rawLine of (typeof raw === 'string' ? raw : '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    const chatId = eq < 0 ? '' : line.slice(0, eq).trim()
    if (!GROUP_CHAT_ID_PATTERN.test(chatId)) {
      invalid.push(line)
      continue
    }
    const tokens = line.slice(eq + 1).split(/[\s,;]+/).filter(Boolean)
    const ids = merged.get(chatId) ?? new Set<string>()
    let bad = tokens.length === 0
    for (const token of tokens) {
      if (MEMBER_OPEN_ID_PATTERN.test(token)) ids.add(token)
      else bad = true
    }
    if (bad) invalid.push(line)
    merged.set(chatId, ids)
  }
  const allowlist: GroupMemberAllowlist = {}
  for (const chatId of [...merged.keys()].sort()) {
    const ids = [...merged.get(chatId)!].sort()
    if (ids.length > MAX_GROUP_MEMBER_ALLOWLIST) invalid.push(`${chatId} = (more than ${MAX_GROUP_MEMBER_ALLOWLIST} ids)`)
    if (ids.length > 0) allowlist[chatId] = ids.slice(0, MAX_GROUP_MEMBER_ALLOWLIST)
  }
  return { allowlist, invalid }
}

/** Writes the canonical form back: one `oc_xxx = ou_a, ou_b` line per group, groups sorted. */
export function serializeGroupMemberAllowlist(allowlist: GroupMemberAllowlist): string {
  return Object.keys(allowlist)
    .sort()
    .filter((chatId) => allowlist[chatId].length > 0)
    .map((chatId) => `${chatId} = ${allowlist[chatId].join(', ')}`)
    .join('\n')
}

export type WatchTextMode = 'full' | 'metadata_only'

/** Read-only watch status (memory only, this worker run). Never carries message text or ids. */
export interface WatchStatusSnapshot {
  enabled: boolean
  watchedChats: number
  textMode: WatchTextMode
  /** A message from a watched group arrived. */
  watchSeenAt?: number
  /** Someone else explicitly @-mentioned the Owner in a watched group. */
  watchMatchedAt?: number
  /** An envelope reached the Broker inbox. */
  watchPublishedAt?: number
  watchError?: string
  watchErrorAt?: number
  watchPublished: number
  watchDropped: number
  watchSkippedCounts: Partial<Record<string, number>>
  /** A revocation (inactive descriptor) has not landed yet; it is retried until it does. */
  revocationPending?: boolean
}

export interface BotRouteEntry {
  name: string
  webhookUrl: string
  isDefault: boolean
  /**
   * 1-based `botRoutes` line that set this route's URL (for the default Bot: a same-name line that
   * overrides `webhookUrl`). Absent when the URL comes from `webhookUrl` (default Bot).
   */
  line?: number
  /** `botRoutes` was a JSON object; `line` is then the line the key appears on. */
  fromJson?: boolean
}

export type RouteIssueKind =
  | 'missing_eq'
  | 'invalid_name'
  | 'missing_url'
  | 'invalid_url'
  | 'json_fallback'
  | 'duplicate'
  | 'overrides_default'

/**
 * One `botRoutes` line that did not take effect as written (or silently changed another route).
 * `preview` is the line with every URL masked to protocol + host: never the raw webhook URL.
 */
export interface RouteIssue {
  line: number
  kind: RouteIssueKind
  preview: string
  reason: string
}

export interface BotRouteSummary {
  name: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
  /** Where the route comes from: `默认`, `botRoutes 第 N 行`, `botRoutes 第 N 行（覆盖默认）`. */
  provenance: string
  /**
   * Latest delivered completed reply through this Bot's current URL under the current Feishu app
   * (ISO time); cleared on URL or app change. The effective default also counts the Owner-DM receipt.
   */
  verifiedAt?: string
  /** The URL is set but is not an HTTP(S) address (dispatch will fail). */
  webhookInvalid?: boolean
}

/** Owner-DM self-check card (`bridge.probeDm`): memory only, per worker run. */
export interface SelfCheckSnapshot {
  state: 'sent' | 'confirmed' | 'failed'
  sentAt: number
  confirmedAt?: number
  /** Card sent -> Owner tapped the button (ms). */
  latencyMs?: number
  error?: string
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

/** The effective DM route and Owner pairing under which the request was accepted. */
export interface DmProbeScope {
  revision: string
  pairingRevision: string
}

export interface DmProbeReceipt extends DmProbeScope {
  verifiedAt: string
  botName: string
}

/** One delivered Bot reply in the durable route index (`bridge:route-verified:v1`). */
export interface RouteVerification {
  /** SHA-256 of `[app scope, routeFingerprint(Bot, URL)]`: never shared across Feishu apps. */
  key: string
  /** When the reply was posted to Feishu (ISO). */
  verifiedAt: string
  botName?: string
}

export interface BridgeRequestRecord {
  requestId: string
  /** Absent on records persisted before proactive notify existed; treated as `request`. */
  kind?: BridgeRecordKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  conversationKey: string
  senderOpenId: string
  senderName?: string
  /**
   * `group_member`: a non-Owner's explicit `@bot` in an opted-in group (read-only: answered inline
   * by the default entry Bot only; no thread, item card, decision card or proactive push). Absent = Owner.
   */
  senderRole?: SenderRole
  /**
   * Set (and never cleared) once a group-member request lost its access: opt-out, allowlist
   * removal, `owner-dm`, or an Owner pairing change. Every later operation on it is refused, also
   * after a re-enable or a restart.
   */
  memberRevoked?: boolean
  /**
   * The paired Owner's request from a group outside `allowedChatIds` (`allowOwnerInUnlistedGroups`):
   * a per-message `unl_` key that is never bound, answered inline (or in the Owner DM) only.
   */
  unlistedGroup?: boolean
  /**
   * Set (and never cleared) once an unlisted-group request lost its access (toggle off, Owner
   * unpaired or replaced). Every later operation on it is refused, also after a re-enable or a restart.
   */
  unlistedRevoked?: boolean
  rawText: string
  promptText: string
  targetBot: string
  /** Only present on post-pairing Owner DMs addressed to the effective default Bot. */
  dmProbeScope?: DmProbeScope
  /** Fingerprint of the Bot name + webhook URL the request was dispatched with (`routeFingerprint`). */
  routeRevision?: string
  /** Feishu app scope (`buildAppScope`) the request was accepted under; absent on older records. */
  routeAppScope?: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  progressMessageId?: string
  replyMessageId?: string
  repliedInThread?: boolean
  reactionId?: string
  /** Present when a group request is answered privately in the Owner DM (`groupReplyMode: owner-dm`). */
  ownerDm?: { chatId?: string; openId: string; pairingRevision?: string }
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set while a terminal result could not be delivered to Feishu yet (retried on reconnect). */
  deliveryError?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  /**
   * Group request acknowledged with the OnIt reaction only (no initial progress card): the Bot
   * chooses `inline` or `thread` when it answers. Absent on records from older versions.
   */
  ackOnly?: boolean
  /** Reply mode chosen by the Bot (`lark_bridge_complete` / `lark_bridge_open_thread`). */
  replyMode?: ReplyMode
  /** conversation_key of the bound thread this request opened or came from. */
  threadKey?: string
  /** The message came from a thread the Bot opened (an item thread). */
  threadBound?: boolean
  /** Set for requests created by an Owner card button (decision card or item card). */
  cardAction?: { action: CardActionKind; questionId?: string; optionLabels?: string[] }
  /** Group display name (or the fixed DM label) sent to the Bot as `chat_name`. */
  chatName?: string
  /** Feishu create time of the triggering message (anchor of `lark_bridge_chat_history`). */
  messageCreatedAt?: number
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
  /**
   * Response window this request was dispatched with (ms). Later settings changes never alter the
   * window (or the timeout card's wording) of a request already in flight. Absent on older records.
   */
  timeoutMs?: number
}

export interface ConversationBinding {
  conversationKey: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

/** A private return address with an independent group or thread read scope. */
export interface ReplyHandleBinding {
  conversationKey: string
  visibility: 'owner-dm'
  sourceChatId: string
  sourceChatName?: string
  sourceThreadId?: string
  ownerOpenId: string
  ownerDmChatId?: string
  /** Opaque revision of the paired Owner and configured Feishu app. */
  pairingRevision: string
  targetBot: string
  lastMessageId: string
  updatedAt: number
}

export type ItemStatus = 'planned' | 'in_progress' | 'needs_you' | 'waiting' | 'done' | 'canceled'

export const ITEM_STATUSES: readonly ItemStatus[] = ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled']

export interface ItemLink {
  label: string
  url: string
}

/** Content of the item card pinned at the top of a bound thread (validated, bounded). */
export interface ItemCardSpec {
  title: string
  status: ItemStatus
  doneMeans?: string
  description?: string
  links?: ItemLink[]
  /** The open question the item is waiting on, if any. */
  question?: string
}

export interface ItemCardState {
  messageId: string
  spec: ItemCardSpec
  updatedAt: number
  /**
   * Last Owner button press not yet followed by a Bot card update (shown on the card). `stage` is
   * `submitting` until the Bot's webhook accepts it, then `dispatched` (absent on older records).
   */
  pendingAction?: { action: ItemAction; at: number; requestId?: string; stage?: CardReceiptStage }
  /** A press the Bot never got or did not finish (dispatch failed / request failed or timed out). */
  actionIssue?: CardActionIssue
  /** The last receipt PATCH of this card did not go through; retried on reconnect. */
  receiptPatchPending?: boolean
}

/** Honest button receipt: the press is being handed to the Bot, or the Bot has it. */
export type CardReceiptStage = 'submitting' | 'dispatched'

/** Why a button press did not go through, shown as a red line on its card until the next press. */
export interface CardActionIssue {
  kind: 'dispatch_failed' | 'failed' | 'timeout'
  at: number
  /** Short reason (already bounded). */
  reason?: string
  action?: ItemAction
  requestId?: string
}

/**
 * A Feishu thread the Bot opened under a group message (`lark_bridge_open_thread`). Every later
 * message in it maps to `conversationKey` (`thread:<threadId>` rule) and, for the paired Owner,
 * is dispatched to `targetBot` without @bot (thread stickiness).
 */
export interface ThreadBinding {
  conversationKey: string
  tenantAppScope: string
  chatId: string
  threadId: string
  /** Message the thread hangs under; replies to it with `reply_in_thread` land in the thread. */
  anchorMessageId: string
  targetBot: string
  openedByRequestId?: string
  itemCard?: ItemCardState
  createdAt: number
  updatedAt: number
}

export interface QuestionOption {
  label: string
  detail?: string
}

/** A decision card posted with `lark_bridge_ask`; answered at most once by the paired Owner. */
export interface QuestionRecord {
  questionId: string
  conversationKey: string
  tenantAppScope: string
  /** Unavailable for a private card sent via open_id; the callback is still bound to its message. */
  chatId?: string
  chatType: FeishuChatType
  /** The card message; a button press is only accepted from this message. */
  messageId: string
  targetBot: string
  question: string
  options: QuestionOption[]
  recommendedIndex?: number
  multi: boolean
  /**
   * The Owner's choice. `stage`: `submitting` (handing it to the Bot; the card stays open but its
   * buttons are disabled), `dispatched` (the Bot has it), `handled` (its request completed),
   * `failed` / `timeout` (its request did not finish). Absent on older records (shown as answered).
   */
  answered?: {
    at: number
    indexes: number[]
    labels: string[]
    requestId?: string
    stage?: CardReceiptStage | 'handled' | 'failed' | 'timeout'
    /** Short reason when `stage` is `failed`. */
    reason?: string
  }
  /** Last press whose hand-off to the Bot failed; the card is reopened with a red note. */
  dispatchIssue?: CardActionIssue
  /** The last receipt PATCH of this card did not go through; retried on reconnect. */
  receiptPatchPending?: boolean
  createdAt: number
  updatedAt: number
}

/** A group that @-mentioned the bot while not on the allowlist (panel only; never logged). */
export interface DiscoveredGroup {
  chatId: string
  name?: string
  firstSeenAt: number
  lastSeenAt: number
  mentions: number
  /** The latest mention came from the paired Owner. */
  ownerMentioned?: boolean
}

export interface PendingPairingCode {
  code: string
  createdAt: number
  expiresAt: number
  attempts: number
  maxAttempts: number
}

export interface OwnerPairingState {
  ownerOpenId?: string
  ownerDmChatId?: string
  pairedAt?: number
  /** Distinguishes separate pairings even when the account and timestamp match. */
  pairingId?: string
  pendingCode?: PendingPairingCode
  /**
   * open_id of the person who confirmed one-click app creation. It is NOT an Owner: it only
   * becomes `ownerOpenId` when the first DM sender of the same app is exactly this open_id.
   */
  expectedOwnerOpenId?: string
  /** App the expectation belongs to; ignored for any other configured app. */
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
  /** Last time a different account DMed the bot while the expectation was pending. */
  expectedOwnerMismatchAt?: number
  /**
   * Random UUID identifying this pairing (minted by the store on every pair / re-pair, dropped on
   * unpair). Read-only @Owner watch envelopes are bound to it, so work produced under an earlier
   * pairing can never be delivered under a later one.
   */
  pairingEpoch?: string
  /**
   * App ID the epoch was minted for. Feishu open_ids are app-scoped, so an App ID change
   * invalidates the app-scoped pairing: the watch requires this to equal the configured App ID.
   */
  pairingAppId?: string
}

export type AppRegistrationState = 'idle' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** One-click Feishu app creation progress, shown in the panel. Never carries secrets. */
export interface AppRegistrationSnapshot {
  state: AppRegistrationState
  /** Link to open and confirm (only while waiting). */
  verificationUrl?: string
  startedAt?: number
  expiresAt?: number
  brand?: 'feishu' | 'lark'
  /** Created App ID (succeeded). */
  appId?: string
  /** Whether the creator's open_id was returned and stored as the expected Owner. */
  ownerPrebound?: boolean
  /** Pre-filled link to add missing scopes/events to the created app. */
  followUpUrl?: string
  /** Developer console page of the created app. */
  consoleUrl?: string
  errorCode?: string
  error?: string
  finishedAt?: number
}

/** Facts the setup wizard needs from the worker runtime. */
export interface SetupSnapshot {
  /** Plugin folder as seen by the running worker, or null when it could not be verified. */
  pluginDir: string | null
  /** Absolute path of scripts/mcp-bridge.mjs, or null when unresolved. */
  mcpBridgePath: string | null
  pluginDirSource: 'module' | 'cwd' | 'unresolved'
  /** Last authenticated MCP activity, shared across all Bots. */
  mcpLastSeenAt?: number
}

/**
 * Masks a Feishu id (open_id / chat_id) for display surfaces such as the panel snapshot:
 * keeps the type prefix and last 4 characters (`ou_…f3a9`).
 */
export function maskFeishuId(id: string | undefined): string | undefined {
  if (!id) return id
  const prefix = /^[a-z]{2}_/i.test(id) ? id.slice(0, 3) : ''
  return `${prefix}…${id.slice(-4)}`
}

export interface ConnectionSnapshot {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  callbackUrl?: string
  runtimeFilePath?: string
  botOpenId?: string
  botName?: string
}

export interface RequestSummary {
  requestId: string
  kind: BridgeRecordKind
  replyMode?: ReplyMode
  threadBound?: boolean
  cardAction?: CardActionKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  conversationKey: string
  targetBot: string
  senderName?: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  repliedToOwnerDm?: boolean
  promptSummary: string
  answerPreview?: string
  errorMessage?: string
  deliveryError?: string
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
}

export interface BridgeStats {
  totalRequests: number
  /** Active requests over all stored records, not only the recent ones. */
  inFlight: number
  completed: number
  failedOrTimeout: number
  /** Proactive `lark_bridge_notify` pushes among the recent records. */
  notifications: number
  dedupedMessages: number
  bindingsCount: number
  /** Threads opened by the Bot (item threads). */
  threadsCount?: number
}

export interface AllowedGroupSummary {
  chatId: string
  name?: string
  /** This group's default-Bot messages go to its own webhook (`oc_xxx = https://...`). */
  ownWebhook: boolean
  webhookUrlPreview?: string
  /** Latest delivered completed reply through this group's own webhook (ISO time). */
  verifiedAt?: string
  /** The group's own URL is set but is not an HTTP(S) address (dispatch will fail). */
  webhookInvalid?: boolean
  /** Non-Owner members may `@bot` the default entry Bot here (read-only; `groupMemberChatIds`). */
  allowGroupMembers?: boolean
}

export interface ThreadSummary {
  conversationKey: string
  chatName?: string
  targetBot: string
  title?: string
  status?: ItemStatus
  pendingAction?: ItemAction
  createdAt: number
  updatedAt: number
}

/** Capability evidence seen by this worker run (the plugin cannot read the app's granted scopes). */
export interface FeishuSignals {
  /** A group message without @bot arrived: `im:message.group_msg` is granted. */
  groupMsgSeenAt?: number
  /** A card button callback arrived: the card callback subscription works. */
  cardActionSeenAt?: number
  /** A group name was read: `im:chat:readonly` (or broader) is granted. */
  chatNameReadAt?: number
  /** Reading a group name failed (likely missing `im:chat:readonly`). */
  chatNameErrorAt?: number
  /** Recent group chat was read (`im:message.group_msg` works for history). */
  recentChatReadAt?: number
  /** Reading recent group chat failed; `recentChatError` says why. */
  recentChatErrorAt?: number
  recentChatError?: 'permission' | 'not_in_chat' | 'timeout' | 'unsupported' | 'error'
  /** Group member names were read (any of `im:chat.members:read`, `im:chat:readonly`, `im:chat.group_info:readonly`, `im:chat`). */
  memberNamesReadAt?: number
  /** Reading group member names failed (senders fall back to `User N`). */
  memberNamesErrorAt?: number
  /** An image was downloaded for the Bot (`lark_bridge_get_image`; `im:message` covers it). */
  imageReadAt?: number
  /** Downloading an image for the Bot failed; `imageError` says why. */
  imageErrorAt?: number
  imageError?: ImageFailure
}

export interface BridgeSnapshot {
  connection: ConnectionSnapshot
  targetBot: string
  appId: string
  domain: string
  hasAppSecret: boolean
  /** Any Bot or group webhook is configured. */
  webhookConfigured: boolean
  defaultWebhookConfigured: boolean
  defaultRouteOverriddenByBotRoutes: boolean
  defaultRouteRevision: string
  dmProbeVerified: boolean
  dmProbeVerifiedAt?: string
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  /** `botRoutes` lines that did not take effect as written (URLs masked). */
  routeIssues: RouteIssue[]
  /** Latest Owner-DM self-check card of this worker run. */
  selfCheck?: SelfCheckSnapshot
  allowedChatIds: string[]
  /**
   * Allowlisted groups where non-Owner members' explicit `@bot` is accepted (read-only). Only ids
   * also in `allowedChatIds`: a stored id whose group left the allowlist is not listed (and not honored).
   */
  groupMemberChatIds?: string[]
  /**
   * Allowlisted groups where ONLY the listed members' explicit `@bot` is accepted (read-only):
   * `oc_...` -> sorted `ou_...` open_ids, groups outside `allowedChatIds` omitted (not honored).
   */
  groupMemberAllowlist?: GroupMemberAllowlist
  /**
   * The paired Owner's explicit `@bot` is accepted in groups outside `allowedChatIds` (single-shot).
   * Always set by the engine (optional only for older snapshot fixtures).
   */
  allowOwnerInUnlistedGroups?: boolean
  requestTimeoutSec: number
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  cardReadingMode: CardReadingMode
  groupRecentContextMessages: number
  groupRecentContextOverrides: string
  contextImages: number
  ownerPairing: OwnerPairingState
  recentRequests: RequestSummary[]
  stats: BridgeStats
  registration: AppRegistrationSnapshot
  setup: SetupSnapshot
  /** Allowlisted groups with display names (when known) and their routing. */
  allowedGroups?: AllowedGroupSummary[]
  /** Groups that @-mentioned the bot but are not allowlisted (newest first). */
  discoveredGroups?: DiscoveredGroup[]
  /** Recently active bot-opened threads (item threads). */
  threads?: ThreadSummary[]
  signals?: FeishuSignals
  /** Read-only @Owner watch settings and status (absent when the worker has no watch configured). */
  watch?: WatchStatusSnapshot & { inboxDir: string; invalidChatIds: number }
}
