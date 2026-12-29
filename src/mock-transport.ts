import { ImageTooLargeError } from './lark/images'
import type {
  LarkCardAction,
  LarkCardActionHandler,
  LarkCardActionResponse,
  LarkChatMember,
  LarkChatMemberPage,
  HistoryParams,
  LarkImageResource,
  LarkIncomingMessage,
  LarkMessageHandler,
  LarkMessageItem,
  LarkMessagePage,
  LarkRawMessageType,
  LarkReceiveTarget,
  LarkReplyResult,
  LarkStatusHandler,
  LarkTransport,
  LarkTransportStatus
} from './lark/types'

export interface RecordedCardReply {
  replyMessageId: string
  targetMessageId: string
  card: Record<string, unknown>
  replyInThread: boolean
  threadId?: string
  uuid?: string
}

export interface RecordedCardSend {
  sentMessageId: string
  chatId: string
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedCardPatch {
  messageId: string
  card: Record<string, unknown>
}

export interface RecordedTextReply {
  replyMessageId: string
  targetMessageId: string
  text: string
  replyInThread: boolean
  uuid?: string
}

export interface RecordedSentCard {
  messageId: string
  target: LarkReceiveTarget
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedImageUpload {
  imageKey: string
  bytes: Uint8Array
  fileName: string
  mimeType: string
}

/** A non-card message, sent (`targetMessageId` unset) or replied (`target` unset). */
export interface RecordedRawMessage {
  messageId: string
  msgType: LarkRawMessageType
  content: string
  target?: LarkReceiveTarget
  targetMessageId?: string
  replyInThread?: boolean
  strictThread?: boolean
  uuid?: string
}

export interface RecordedReaction {
  action: 'add' | 'delete'
  messageId: string
  emojiType?: string
  reactionId?: string
}

/**
 * Deterministic in-memory Feishu transport for offline unit and integration tests.
 */
export class MockLarkTransport implements LarkTransport {
  readonly kind = 'mock' as const
  readonly cardReplies: RecordedCardReply[] = []
  readonly cardSends: RecordedCardSend[] = []
  readonly cardPatches: RecordedCardPatch[] = []
  readonly textReplies: RecordedTextReply[] = []
  readonly reactions: RecordedReaction[] = []
  readonly failThreadReplyForMessageIds = new Set<string>()
  readonly failPatchForMessageIds = new Set<string>()
  readonly sentCards: RecordedSentCard[] = []
  readonly getMessageCalls: string[] = []
  /** Scripted `getMessage` results keyed by message_id; an `Error` value is thrown. Missing ids throw. */
  readonly messageLookup = new Map<string, LarkMessageItem[] | Error>()
  /** Receive ids (chat_id / open_id) whose `sendCard` should fail. */
  readonly failSendCardForReceiveIds = new Set<string>()
  readonly failReplyForMessageIds = new Set<string>()
  /** Group names returned by `getChatName`; an `Error` value is thrown, missing ids resolve undefined. */
  readonly chatNames = new Map<string, string | Error>()
  readonly getChatNameCalls: string[] = []
  /** When false, `replyCard` with `replyInThread` returns no `threadId` (thread id not reported). */
  reportThreadIds = true
  /**
   * Scripted chat history for `listMessages`, keyed by `chat:<chat_id>` or `thread:<thread_id>`
   * (any order; served newest first). An `Error` value is thrown; a missing key serves no messages.
   */
  readonly chatHistory = new Map<string, LarkMessageItem[] | Error>()
  readonly listMessagesCalls: Array<HistoryParams> = []
  /** Delay before `listMessages` answers (honours the abort signal), to exercise deadlines. */
  listMessagesDelayMs = 0
  /** Scripted members for `listChatMembers` keyed by chat_id; an `Error` value is thrown, missing serves none. */
  readonly chatMembers = new Map<string, LarkChatMember[] | Error>()
  readonly listChatMembersCalls: string[] = []
  /** Page size the mock really uses for members (Feishu may return fewer than asked). */
  memberPageSize = 100
  /**
   * Scripted resources for `getMessageResource`, keyed `<message_id>/<image_key or file_key>`; an
   * `Error` value is thrown, a missing key throws Feishu's "file not in message" (234003).
   */
  readonly messageImages = new Map<string, LarkImageResource | Error>()
  readonly getMessageResourceCalls: Array<{ messageId: string; fileKey: string; type: 'image' | 'file'; maxBytes: number }> = []
  /** Delay before `getMessageResource` answers (honours the abort signal), to exercise deadlines. */
  imageDelayMs = 0
  /** `probeMessageFileSize` answers (a missing key: the size of a scripted resource, else undefined). */
  readonly fileSizes = new Map<string, number | Error>()
  readonly probeCalls: string[] = []
  readonly imageUploads: RecordedImageUpload[] = []
  /** When set, `uploadImage` throws it (simulated Feishu API error). */
  uploadImageError: Error | undefined
  /** Runs inside `uploadImage` before it answers (simulates changes while an upload is in flight). */
  onUploadImage: (() => void | Promise<void>) | undefined
  readonly rawMessages: RecordedRawMessage[] = []
  /** Message ids whose raw `replyMessage` fails ambiguously (timeout, no Feishu code). */
  readonly ambiguousReplyFailForMessageIds = new Set<string>()
  /** Scripted errors for raw `replyMessage`, by anchor message id (e.g. a Feishu 230049). */
  readonly replyMessageErrors = new Map<string, Error>()
  /** Runs inside raw `replyMessage` before it answers (simulates changes while the reply is in flight). */
  onReplyMessage: (() => void | Promise<void>) | undefined

  private onMessage?: LarkMessageHandler
  private onStatus?: LarkStatusHandler
  private onCardAction?: LarkCardActionHandler
  private seq = 0
  private status: LarkTransportStatus

  constructor(options?: { botOpenId?: string; botName?: string }) {
    this.status = {
      state: 'offline',
      since: Date.now(),
      transportKind: 'mock',
      botOpenId: options?.botOpenId ?? 'ou_bot_demo',
      botName: options?.botName ?? 'MyBot'
    }
  }

  getStatus(): LarkTransportStatus {
    return { ...this.status }
  }

  async start(
    onMessage: LarkMessageHandler,
    onStatus?: LarkStatusHandler,
    onCardAction?: LarkCardActionHandler
  ): Promise<void> {
    this.onMessage = onMessage
    this.onStatus = onStatus
    this.onCardAction = onCardAction
    this.status = {
      ...this.status,
      state: 'connected',
      since: Date.now(),
      error: undefined
    }
    this.onStatus?.(this.getStatus())
  }

  async stop(): Promise<void> {
    this.status = {
      ...this.status,
      state: 'offline',
      since: Date.now()
    }
    this.onStatus?.(this.getStatus())
  }

  /** Emits a transport-managed connection state change (e.g. an internal reconnect). */
  simulateStatus(state: LarkTransportStatus['state'], error?: string): void {
    this.status = { ...this.status, state, since: Date.now(), error }
    this.onStatus?.(this.getStatus())
  }

  async simulateIncoming(msg: LarkIncomingMessage): Promise<void> {
    this.status = { ...this.status, lastEventAt: Date.now() }
    this.onStatus?.(this.getStatus())
    if (!this.onMessage) {
      throw new Error('MockLarkTransport has not been started')
    }
    // Tests observe the whole pipeline: wait for Phase 2 as well.
    const accepted = await this.onMessage(msg)
    await accepted?.completion
  }

  /**
   * Delivers a card button callback like the long connection does and returns the synchronous
   * answer (toast / card) Feishu would show; waits for the asynchronous follow-up as well.
   */
  async simulateCardAction(action: LarkCardAction): Promise<LarkCardActionResponse> {
    if (!this.onCardAction) {
      throw new Error('MockLarkTransport was started without a card action handler')
    }
    const handled = await this.onCardAction(action)
    await handled.completion
    return handled.response
  }

  async getChatName(chatId: string): Promise<string | undefined> {
    this.getChatNameCalls.push(chatId)
    const scripted = this.chatNames.get(chatId)
    if (scripted instanceof Error) throw scripted
    return scripted
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    const reactionId = `rx_${++this.seq}`
    this.reactions.push({ action: 'add', messageId, emojiType, reactionId })
    return reactionId
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    this.reactions.push({ action: 'delete', messageId, reactionId })
  }

  async replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
    strictThread?: boolean
  }): Promise<LarkReplyResult> {
    if (this.failReplyForMessageIds.has(params.messageId)) {
      throw new Error(`Simulated replyCard failure (message recalled) for ${params.messageId}`)
    }
    const shouldFallback =
      params.replyInThread && this.failThreadReplyForMessageIds.has(params.messageId)
    if (shouldFallback && params.strictThread) {
      throw new Error(`Simulated reply_in_thread rejection for ${params.messageId}`)
    }
    const replyMessageId = `om_card_${++this.seq}`
    const repliedInThread = params.replyInThread && !shouldFallback
    const threadId = repliedInThread && this.reportThreadIds ? `omt_reply_${params.messageId}` : undefined
    this.cardReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      card: structuredClone(params.card),
      replyInThread: repliedInThread,
      threadId,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, threadId, repliedInThread }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (this.failPatchForMessageIds.has(messageId)) {
      throw new Error(`Simulated patchCard failure for ${messageId}`)
    }
    this.cardPatches.push({ messageId, card: structuredClone(card) })
  }

  async replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    const replyMessageId = `om_text_${++this.seq}`
    this.textReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      text: params.text,
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, repliedInThread: params.replyInThread }
  }

  async getMessage(messageId: string): Promise<LarkMessageItem[]> {
    this.getMessageCalls.push(messageId)
    const scripted = this.messageLookup.get(messageId)
    if (scripted instanceof Error) throw scripted
    if (!scripted) throw new Error(`Simulated getMessage 404 for ${messageId}`)
    return structuredClone(scripted)
  }

  async listMessages(
    params: HistoryParams,
    signal?: AbortSignal
  ): Promise<LarkMessagePage> {
    this.listMessagesCalls.push(structuredClone(params))
    if (this.listMessagesDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.listMessagesDelayMs)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        })
      })
    }
    signal?.throwIfAborted()
    const key = params.container.type === 'chat' ? `chat:${params.container.chatId}` : `thread:${params.container.threadId}`
    const scripted = this.chatHistory.get(key)
    if (scripted instanceof Error) throw scripted
    let items = [...(scripted ?? [])].sort((a, b) => b.createTimeMs - a.createTimeMs)
    // Like Feishu: the inclusive second-granular end_time applies to the chat container only.
    if (params.container.type === 'chat' && params.endTimeSec !== undefined) {
      const endMs = params.endTimeSec * 1000 + 999
      items = items.filter((i) => i.createTimeMs <= endMs)
    }
    if (params.container.type === 'chat' && params.startTimeSec !== undefined) {
      const startMs = params.startTimeSec * 1000
      items = items.filter(i => i.createTimeMs >= startMs)
    }
    if (params.sortType === 'ByCreateTimeAsc') items.reverse()
    const offset = params.pageToken ? Number(params.pageToken.replace(/^page:/, '')) : 0
    const size = Math.max(1, Math.min(50, params.pageSize))
    const page = items.slice(offset, offset + size)
    const hasMore = offset + size < items.length
    return { items: structuredClone(page), hasMore, pageToken: hasMore ? `page:${offset + size}` : undefined }
  }

  async listChatMembers(params: { chatId: string; pageSize: number; pageToken?: string }): Promise<LarkChatMemberPage> {
    this.listChatMembersCalls.push(params.chatId)
    const scripted = this.chatMembers.get(params.chatId)
    if (scripted instanceof Error) throw scripted
    const all = scripted ?? []
    const offset = params.pageToken ? Number(params.pageToken.replace(/^page:/, '')) : 0
    const size = Math.max(1, Math.min(this.memberPageSize, params.pageSize))
    const hasMore = offset + size < all.length
    return {
      members: structuredClone(all.slice(offset, offset + size)),
      hasMore,
      pageToken: hasMore ? `page:${offset + size}` : undefined
    }
  }

  async probeMessageFileSize(params: { messageId: string; fileKey: string }): Promise<number | undefined> {
    const key = `${params.messageId}/${params.fileKey}`
    this.probeCalls.push(key)
    const scripted = this.fileSizes.get(key)
    if (scripted instanceof Error) throw scripted
    if (scripted !== undefined) return scripted
    const resource = this.messageImages.get(key)
    return resource && !(resource instanceof Error) ? resource.bytes.length : undefined
  }

  async getMessageResource(
    params: { messageId: string; fileKey: string; type: 'image' | 'file'; maxBytes: number },
    signal?: AbortSignal
  ): Promise<LarkImageResource> {
    this.getMessageResourceCalls.push({ ...params })
    if (this.imageDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.imageDelayMs)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        })
      })
    }
    signal?.throwIfAborted()
    const scripted = this.messageImages.get(`${params.messageId}/${params.fileKey}`)
    if (scripted instanceof Error) throw scripted
    if (!scripted) throw Object.assign(new Error('File not in message.'), { feishuCode: 234003 })
    if (scripted.bytes.length > params.maxBytes) throw new ImageTooLargeError(scripted.bytes.length, params.maxBytes)
    return { bytes: new Uint8Array(scripted.bytes), contentType: scripted.contentType }
  }

  async sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    if (this.failSendCardForReceiveIds.has(params.target.receiveId)) {
      throw new Error(`Simulated sendCard failure for ${params.target.receiveIdType}`)
    }
    const messageId = `om_dm_${++this.seq}`
    this.sentCards.push({ messageId, target: { ...params.target }, card: structuredClone(params.card), uuid: params.uuid })
    if (params.target.receiveIdType === 'chat_id') {
      // chat_id view of the same sends (proactive notify / late-result fallbacks).
      this.cardSends.push({
        sentMessageId: messageId,
        chatId: params.target.receiveId,
        card: structuredClone(params.card),
        uuid: params.uuid
      })
    }
    return { messageId }
  }

  async uploadImage(params: { bytes: Uint8Array; fileName: string; mimeType: string }, signal?: AbortSignal): Promise<{ imageKey: string }> {
    signal?.throwIfAborted()
    await this.onUploadImage?.()
    if (this.uploadImageError) throw this.uploadImageError
    const imageKey = `img_v3_mock_${++this.seq}`
    this.imageUploads.push({ imageKey, bytes: new Uint8Array(params.bytes), fileName: params.fileName, mimeType: params.mimeType })
    return { imageKey }
  }

  /** Same failure switches as `sendCard`. */
  async sendMessage(
    params: {
      target: LarkReceiveTarget
      msgType: LarkRawMessageType
      content: string
      uuid?: string
    },
    signal?: AbortSignal
  ): Promise<{ messageId: string }> {
    signal?.throwIfAborted()
    if (this.failSendCardForReceiveIds.has(params.target.receiveId)) {
      throw new Error(`Simulated sendMessage failure for ${params.target.receiveIdType}`)
    }
    const messageId = `om_raw_${++this.seq}`
    this.rawMessages.push({ messageId, msgType: params.msgType, content: params.content, target: { ...params.target }, uuid: params.uuid })
    return { messageId }
  }

  /**
   * Like the real transports: exactly one reply call, no internal quoted-reply fallback. A recalled
   * anchor is Feishu's 230011, a refused thread reply a Feishu rejection (230071), and
   * `ambiguousReplyFailForMessageIds` a timeout without a Feishu answer.
   */
  async replyMessage(
    params: {
      messageId: string
      msgType: LarkRawMessageType
      content: string
      replyInThread: boolean
      uuid?: string
      strictThread?: boolean
    },
    signal?: AbortSignal
  ): Promise<LarkReplyResult> {
    signal?.throwIfAborted()
    await this.onReplyMessage?.()
    const scripted = this.replyMessageErrors.get(params.messageId)
    if (scripted) throw scripted
    if (this.ambiguousReplyFailForMessageIds.has(params.messageId)) {
      throw new Error(`Simulated replyMessage timeout for ${params.messageId}`)
    }
    if (this.failReplyForMessageIds.has(params.messageId)) {
      throw Object.assign(new Error(`Simulated replyMessage failure (message recalled) for ${params.messageId}`), {
        feishuCode: 230011,
        httpStatus: 400
      })
    }
    if (params.replyInThread && this.failThreadReplyForMessageIds.has(params.messageId)) {
      throw Object.assign(new Error(`Simulated reply_in_thread rejection for ${params.messageId}`), {
        feishuCode: 230071,
        httpStatus: 400
      })
    }
    const replyMessageId = `om_raw_${++this.seq}`
    const repliedInThread = params.replyInThread
    this.rawMessages.push({
      messageId: replyMessageId,
      msgType: params.msgType,
      content: params.content,
      targetMessageId: params.messageId,
      replyInThread: repliedInThread,
      strictThread: params.strictThread,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, repliedInThread }
  }
}
