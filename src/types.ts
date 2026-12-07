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

export type BridgeRequestStatus =
  | 'received'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'posted'

export type BridgeRequestOutcome = 'completed' | 'failed' | 'timeout'

/**
 * `request`: a Feishu message that woke an Orca Bot (bound to `request_id`).
 * `notify`: a proactive Bot -> Feishu push via `lark_bridge_notify` (bound to `conversation_key` only).
 */
export type BridgeRecordKind = 'request' | 'notify'

export type FeishuChatType = 'p2p' | 'group'

export type TransportMode = 'auto' | 'direct' | 'node-sdk'

/** Where group-originated request cards go: direct quoted reply in the group (default; stays in thread only if already in one) or the Owner's private DM. */
export type GroupReplyMode = 'in-place' | 'owner-dm'

export function isGroupReplyMode(value: unknown): value is GroupReplyMode {
  return value === 'in-place' || value === 'owner-dm'
}

export type ConnectionState =
  | 'unconfigured'
  | 'offline'
  | 'connecting'
  | 'connected'
  | 'error'

export type BotInfoStatus = 'idle' | 'retrying' | 'ok' | 'error'

export interface BridgeAppConfig {
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  botRoutes: string
  allowedChatIds: string
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  enabled: boolean
  /** True for the primary app auto-migrated from legacy single-app settings. */
  legacyPrimary?: boolean
  label?: string
  createdAt: number
  updatedAt: number
}

export interface BridgeSettings {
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
}

export interface BotRouteEntry {
  name: string
  webhookUrl: string
  isDefault: boolean
}

export interface BotRouteSummary {
  name: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

export interface BridgeRequestRecord {
  requestId: string
  /** Owning Feishu App ID in multi-app deployments (absent on legacy records -> primary app). */
  appId?: string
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
  rawText: string
  promptText: string
  targetBot: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  progressMessageId?: string
  replyMessageId?: string
  repliedInThread?: boolean
  reactionId?: string
  /** Present when a group request is answered privately in the Owner DM (`groupReplyMode: owner-dm`). */
  ownerDm?: { chatId?: string; openId: string }
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set while a terminal result could not be delivered to Feishu yet (retried on reconnect). */
  deliveryError?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
}

export interface ConversationBinding {
  conversationKey: string
  appId?: string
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
  ownerUnionId?: string
  ownerName?: string
  pairedAt?: number
  pendingCode?: PendingPairingCode
  /**
   * open_id of the person who confirmed one-click app creation. It is NOT an Owner: it only
   * becomes `ownerOpenId` when the first DM sender of the same app is exactly this open_id.
   */
  expectedOwnerOpenId?: string
  /** Tenant-wide union_id reused from an already-paired app; verified on first DM. */
  expectedOwnerUnionId?: string
  /** App the expectation belongs to; ignored for any other configured app. */
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
  /** Last time a different account DMed the bot while the expectation was pending. */
  expectedOwnerMismatchAt?: number
  /** App ID from which the Owner expectation/identity was copied. */
  copiedFromAppId?: string
}

export type AppRegistrationState = 'idle' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** One-click Feishu app creation progress, shown in the panel. Never carries secrets. */
export interface AppRegistrationSnapshot {
  state: AppRegistrationState
  /** Workflow mode for this registration run (used by panel to place waiting/result callouts cleanly). */
  mode?: 'primary' | 'replace' | 'add'
  /** Link to open and confirm (only while waiting). */
  verificationUrl?: string
  startedAt?: number
  expiresAt?: number
  brand?: 'feishu' | 'lark'
  /** Created App ID (succeeded). */
  appId?: string
  /** Existing app being replaced when `replaceAppId` was requested. */
  targetAppId?: string
  /** Target Orca Bot associated with an add/replace registration attempt. */
  targetBot?: string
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
  /** Last time the Bot's MCP bridge reached the authenticated callback server. */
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
  botInfoStatus: BotInfoStatus
  botInfoError?: string
  botInfoLastAttemptAt?: number
  botInfoRetryCount: number
}

export interface RequestSummary {
  requestId: string
  appId?: string
  kind: BridgeRecordKind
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
  inFlight: number
  completed: number
  failedOrTimeout: number
  /** Proactive `lark_bridge_notify` pushes among the recent records. */
  notifications: number
  dedupedMessages: number
  bindingsCount: number
}

export interface BridgeAppSnapshot {
  appId: string
  label?: string
  domain: string
  targetBot: string
  enabled: boolean
  legacyPrimary?: boolean
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  connection: ConnectionSnapshot
  ownerPairing: OwnerPairingState
  stats: {
    totalRequests: number
    inFlight: number
    completed: number
    failedOrTimeout: number
    notifications: number
  }
}

export interface BridgeSnapshot {
  apps: BridgeAppSnapshot[]
  connection: ConnectionSnapshot
  targetBot: string
  appId: string
  domain: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  /** Masked list of all distinct bot routes configured across settings and configured apps. */
  discoveredBotRoutes?: BotRouteSummary[]
  allowedChatIds: string[]
  requestTimeoutSec: number
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  ownerPairing: OwnerPairingState
  recentRequests: RequestSummary[]
  stats: BridgeStats
  registration: AppRegistrationSnapshot
  setup: SetupSnapshot
}
