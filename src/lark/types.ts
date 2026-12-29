import type { ConnectionState, FeishuChatType } from '../types'

export interface LarkMention {
  key: string
  kind?: 'user' | 'bot'
  openId?: string
  name?: string
}

export interface LarkIncomingMessage {
  eventId?: string
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  senderOpenId: string
  senderType: string
  /**
   * `sender.sender_type` exactly as on the wire (`user`, `app`, ...), with no default. Only the
   * read-only @Owner watch uses it so it can fail closed; commands keep using `senderType`.
   */
  rawSenderType?: string
  /**
   * `message.chat_type` exactly as on the wire (`p2p`, `group`, `topic_group`, ...), with no
   * default. Only the read-only @Owner watch uses it; commands keep using `chatType`.
   */
  rawChatType?: string
  senderName?: string
  messageType: string
  rawContent: string
  text: string
  mentions: LarkMention[]
  createTimeMs: number
}

export interface LarkReplyResult {
  messageId: string
  threadId?: string
  repliedInThread: boolean
}

/**
 * One item returned by `GET /open-apis/im/v1/messages/:message_id`. For a `merge_forward`
 * message Feishu returns the message itself followed by its children (`upper_message_id`).
 */
export interface LarkMessageItem {
  messageId: string
  msgType: string
  content: string
  createTimeMs: number
  senderId?: string
  senderOpenId?: string
  senderName?: string
  senderType?: string
  upperMessageId?: string
  deleted?: boolean
  mentions?: LarkMention[]
  /** Chat the message belongs to (never shown to the Bot; used to verify history cursors). */
  chatId?: string
  /** Thread the message belongs to (a thread root and its replies all carry it). */
  threadId?: string
  /** Root of the reply tree (for a thread reply: the thread's root message). */
  rootId?: string
}

/** Container of `GET /open-apis/im/v1/messages`: a chat's main timeline, or one thread. */
export type LarkHistoryContainer = { type: 'chat'; chatId: string } | { type: 'thread'; threadId: string }

/** One page of chat history, newest first (`sort_type=ByCreateTimeDesc`). */
export interface HistoryParams {
  container: LarkHistoryContainer
  pageSize: number
  pageToken?: string
  startTimeSec?: number
  endTimeSec?: number
  sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc'
}

export interface LarkMessagePage {
  items: LarkMessageItem[]
  hasMore: boolean
  /** Opaque Feishu page token (may encode the chat; never handed to the Bot). */
  pageToken?: string
}

/** A human group member (`GET /open-apis/im/v1/chats/:chat_id/members`; bots are not returned). */
export interface LarkChatMember {
  openId: string
  name: string
}

export interface LarkChatMemberPage {
  members: LarkChatMember[]
  hasMore: boolean
  pageToken?: string
}

/** One downloaded message resource (bytes only in memory, never written anywhere). */
export interface LarkImageResource {
  bytes: Uint8Array
  /** Response `Content-Type` as Feishu sent it (the format is sniffed from the bytes anyway). */
  contentType?: string
}

/** Destination for a fresh (non-reply) message: a chat_id or a user's open_id. */
export interface LarkReceiveTarget {
  receiveIdType: 'chat_id' | 'open_id'
  receiveId: string
}

export interface LarkBotInfo {
  openId?: string
  appName?: string
}

export interface LarkTransportStatus {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  botOpenId?: string
  botName?: string
}

/** Reply idempotency uuid for the non-thread fallback attempt, kept within Feishu's 50-char cap. */
export function fallbackReplyUuid(uuid: string | undefined): string | undefined {
  return uuid ? `${uuid.slice(0, 47)}-fb` : undefined
}

/** Default deadline for one Feishu HTTP operation (auth, send, patch, lookup, bot info). */
export const FEISHU_HTTP_TIMEOUT_MS = 10_000
/** Tighter budget for the startup identity lookup (`bot/v3/info`) on both adapters. */
export const BOT_INFO_TIMEOUT_MS = 5_000

/**
 * Resolves once the event is durably accepted (Phase 1: guard, dedupe claim, request record; no
 * network I/O). Transports ACK the event only after that, and a rejection means "not accepted,
 * let Feishu redeliver". `completion` is the asynchronous Phase 2 (Feishu sends, context lookup,
 * Bot dispatch), which must not delay the ACK.
 */
export type LarkMessageHandler = (
  msg: LarkIncomingMessage
) => void | Promise<void | { completion?: Promise<unknown> }>
export type LarkStatusHandler = (status: LarkTransportStatus) => void

/**
 * One `card.action.trigger` callback (a button or form submit on a card the bot sent), normalized
 * from both the schema 2.0 envelope and the SDK's flattened shape. `token` (delayed-update token)
 * is never logged.
 */
export interface LarkCardAction {
  eventId?: string
  operatorOpenId: string
  /** `context.open_message_id`: the card message that was clicked. */
  messageId?: string
  /** `context.open_chat_id`. */
  chatId?: string
  tag?: string
  /** `action.name`: component name (form submit button). */
  name?: string
  /** `action.value` of a callback button (object form). */
  value: Record<string, unknown>
  /** `action.form_value` for a form submit, keyed by component name. */
  formValue?: Record<string, unknown>
}

/** Synchronous callback answer, returned within Feishu's 3 s window (base64 JSON in the WS ACK). */
export interface LarkCardActionResponse {
  toast?: { type: 'info' | 'success' | 'error' | 'warning'; content: string }
  card?: { type: 'raw'; data: Record<string, unknown> }
}

/**
 * Resolves with the response once the click is durably handled (no network I/O); `completion` is
 * the asynchronous follow-up (webhook dispatch) that must not delay the ACK.
 */
export type LarkCardActionHandler = (
  action: LarkCardAction
) => Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }>

export interface LarkTransport {
  readonly kind: 'direct' | 'node-sdk' | 'mock'
  start(
    onMessage: LarkMessageHandler,
    onStatus?: LarkStatusHandler,
    onCardAction?: LarkCardActionHandler
  ): Promise<void>
  stop(): Promise<void>
  getStatus(): LarkTransportStatus
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  /**
   * `strictThread`: with `replyInThread`, fail instead of falling back to a quoted reply when
   * Feishu refuses the thread (opening a thread must really open one).
   */
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
    strictThread?: boolean
  }): Promise<LarkReplyResult>
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>
  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult>
  /**
   * `GET /open-apis/im/v1/messages/:message_id`; throws on API / permission errors.
   * `signal` cancels the lookup (or refuses to start it) once the context deadline passes.
   */
  getMessage(messageId: string, signal?: AbortSignal): Promise<LarkMessageItem[]>
  /**
   * Group display name via `GET /open-apis/im/v1/chats/:chat_id` (needs `im:chat:readonly` or
   * broader). Resolves `undefined` when the group has no name; throws on API / permission errors.
   */
  getChatName?(chatId: string, signal?: AbortSignal): Promise<string | undefined>
  /**
   * One page of `GET /open-apis/im/v1/messages`, newest first. `chat` returns a normal group's main
   * timeline (a thread shows up only as its root message); `thread` returns one thread. Needs
   * `im:message` plus `im:message.group_msg` for groups; throws on API / permission errors.
   * `endTimeSec` (inclusive, seconds) is honoured by `chat` only: Feishu ignores time ranges for
   * `thread`, so callers filter by time themselves.
   */
  listMessages?(
    params: HistoryParams,
    signal?: AbortSignal
  ): Promise<LarkMessagePage>
  /**
   * One page of `GET /open-apis/im/v1/chats/:chat_id/members` (open_id + display name; needs
   * `im:chat:readonly`, `im:chat` or `im:chat.members:read`). Throws on API / permission errors.
   */
  listChatMembers?(
    params: { chatId: string; pageSize: number; pageToken?: string },
    signal?: AbortSignal
  ): Promise<LarkChatMemberPage>
  /**
   * One resource of a message: `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=`
   * `image` (an image message, or an image inside a post) or `file` (file / audio / video). Needs
   * `im:message`, `im:message:readonly` or `im:message.history:readonly`, and the bot must be in the
   * message's conversation; Feishu refuses merge_forward children and cards (234043) and stickers.
   * Throws `ImageTooLargeError` beyond `maxBytes` without keeping the body, and on API errors
   * (with `feishuCode`).
   */
  getMessageResource?(
    params: { messageId: string; fileKey: string; type: 'image' | 'file'; maxBytes: number },
    signal?: AbortSignal
  ): Promise<LarkImageResource>
  /**
   * Size in bytes of a message file without downloading it (`Range: bytes=0-0` on the same API;
   * the total comes from `Content-Range`, or `Content-Length` when the range is ignored). Undefined
   * when Feishu does not say; throws on API errors.
   */
  probeMessageFileSize?(params: { messageId: string; fileKey: string }, signal?: AbortSignal): Promise<number | undefined>
  /** `POST /open-apis/im/v1/messages?receive_id_type=...` with an interactive card. */
  sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }>
  /**
   * `POST /open-apis/im/v1/images` (multipart, `image_type=message`): uploads an image for sending
   * and returns its `image_key`. Needs `im:resource:upload` or `im:resource`; Feishu caps the file
   * at 10 MB. Throws on API errors (with `feishuCode`); never includes the token in the error.
   */
  uploadImage?(
    params: { bytes: Uint8Array; fileName: string; mimeType: string },
    signal?: AbortSignal
  ): Promise<{ imageKey: string }>
  /** `sendCard` for a non-card message (`content` is the JSON string Feishu expects for `msgType`). */
  sendMessage?(
    params: {
      target: LarkReceiveTarget
      msgType: LarkRawMessageType
      content: string
      uuid?: string
    },
    signal?: AbortSignal
  ): Promise<{ messageId: string }>
  /**
   * `replyCard` for a non-card message, but always exactly one reply call: no hidden quoted-reply
   * fallback, so the caller decides (and re-authorizes) any retry.
   */
  replyMessage?(
    params: {
      messageId: string
      msgType: LarkRawMessageType
      content: string
      replyInThread: boolean
      uuid?: string
      strictThread?: boolean
    },
    signal?: AbortSignal
  ): Promise<LarkReplyResult>
}

/** Non-card message types the bridge sends through `sendMessage` / `replyMessage`. */
export type LarkRawMessageType = 'image' | 'post' | 'text'

/**
 * Feishu reply rejections meaning the anchor message itself is gone, so the reply was certainly not
 * created and never will be: 230011 (message recalled) and 230110 (message deleted).
 */
const REPLY_TARGET_GONE_CODES: ReadonlySet<number> = new Set([230011, 230110])

/**
 * Whether a failed reply may be re-sent elsewhere (a new chat message, new uuid) without risking a
 * duplicate: only when Feishu said the anchor is gone. Everything else fails closed, including
 * 230049 (message still being sent), rate limits, timeouts, network errors, non-JSON bodies and
 * 5xx. Reads the direct transport's `feishuCode` / `httpStatus` and the SDK's Axios `response`.
 */
export function isReplyTargetGone(err: unknown): boolean {
  const e = err as {
    feishuCode?: unknown
    httpStatus?: unknown
    response?: { status?: unknown; data?: { code?: unknown } }
  } | null
  const code = typeof e?.feishuCode === 'number' ? e.feishuCode : e?.response?.data?.code
  const status = typeof e?.httpStatus === 'number' ? e.httpStatus : e?.response?.status
  return typeof code === 'number' && REPLY_TARGET_GONE_CODES.has(code) && !(typeof status === 'number' && status >= 500)
}
