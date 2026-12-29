import type { UserReadBroker } from '../lark/user-read-broker'
import type { PersonalWebChatBindingRegistry, Observation } from './chat-binding'
import { createHash, randomUUID } from 'node:crypto'
import type { CallbackOutcome, ChatHistoryInput } from '../bot/callback-server'
import type { BotDispatcher } from '../bot/webhook-dispatcher'
import { truncateRunes } from '../lark/message-content'
import {
  composePromptWithContext, formatMessageTime, HISTORY_HEADER, neutralizeReferenceText,
  QUOTED_HEADER, RECENT_HEADER, sanitizeGroupMemberName, UNTRUSTED_CONTEXT_CLOSE, UNTRUSTED_CONTEXT_OPEN,
  type MessageContext
} from '../lark/message-context'
import { findBotRouteByName, isHttpWebhookUrl, isValidBotName, resolveBotRoutes } from '../routes'
import type { BridgeSettings, FeishuChatType } from '../types'
import { evaluatePersonalIncoming, formatPersonalAiReply } from './guard'
import type { PersonalDeliveryLedger } from './ledger'
import type { OfficialYield } from './official-yield'
import { isFrame, SidecarError, type Frame } from './sidecar-process'
import type { YieldTombstones } from './yield-tombstones'

const PREFIX = 'pweb_'
const HISTORY_BUDGET = 1000
const LIMIT_NOTE = 'Personal Web history limit reached (1,000 messages per request).'
export function isPersonalKey(key?: string): boolean {
  return Boolean(key?.startsWith(PREFIX))
}

export function personalRefusal(): CallbackOutcome {
  return { ok: false, code: 'forbidden', message: 'Personal Web allows current-group reads, optional Owner binding and one inline answer via complete.' }
}

export function personalUnavailable(): CallbackOutcome {
  return { ok: false, code: 'unavailable', message: 'Personal Web sidecar is not connected.' }
}

export interface PersonalCallbacks {
  bindings?: PersonalWebChatBindingRegistry
  readTarget?(id: string): { account: string; chat: string; trigger: number; deadline: number } | undefined
  history(input: ChatHistoryInput, signal?: AbortSignal): Promise<CallbackOutcome>
  complete(id: string, answer: string): Promise<CallbackOutcome>
  progress(id: string): CallbackOutcome
  fail(id: string): CallbackOutcome
}

interface RequestOptions {
  bindings?: PersonalWebChatBindingRegistry
  userReadBroker?: UserReadBroker
  officialYield: OfficialYield
  settings: () => BridgeSettings
  ownerDmChatId: () => string | undefined
  dispatcher: BotDispatcher
  now: () => number
  self: string
  ledger: PersonalDeliveryLedger
  tombstones: YieldTombstones
  read: (params: Frame) => Promise<Frame>
  historyRedactor: () => (text: string) => string
  send: (params: Frame) => Promise<void>
}

interface Target {
  conversationKey: string
  trigger: number
  triggerPosition?: number
  historyBudgetUsed: number
  reading: boolean
  key: string
  chat: string
  parent: string
  root: string
  deadline: number
  timer: ReturnType<typeof setTimeout>
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !/\s/.test(id)
}

function position(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function transcript(page: Frame, target: Target, before: number, limit: number, redact: (s: string) => string, parentId?: string) {
  if (!Array.isArray(page.messages)) throw new Error('Invalid history page')
  const lines = new Map<number, string>()
  const clean = (text: string) => redact(text).replace(/https?:\/\/[^\s"'<>]*(?:webhook|\/hook\/)[^\s"'<>]*/gi, '[redacted-url]')
  function line(row: unknown): string | undefined {
    if (!isFrame(row) || !position(row.position) || row.position >= before || row.msg_id === target.parent ||
        row.chat_id !== target.chat || typeof row.content !== 'string') return
    const created = Number(row.create_time)
    const stamp = formatMessageTime(created > 1e12 ? created : created * 1000)
    const sender = sanitizeGroupMemberName(typeof row.sender === 'string' ? clean(row.sender) : undefined)
    return `[${stamp || '?'}] ${sender}: ${truncateRunes(clean(row.content).replace(/\s+/g, ' '), 400)}`
  }
  let quote = parentId && isFrame(page.quoted) && page.quoted.msg_id === parentId ? line(page.quoted) : undefined
  for (const row of page.messages) {
    const text = line(row)
    if (!text) continue
    if (parentId && row.msg_id === parentId) quote = text
    else lines.set(row.position, text)
  }
  const sorted = [...lines.keys()].sort((a, b) => a - b).slice(-limit)
  return { lines: sorted.map(p => lines.get(p)!), oldest: sorted[0], quote }
}

/** Per authenticated connection. No personal identities, prompts or answers enter BridgeStore. */
export class PersonalRequests implements PersonalCallbacks {
  private readonly pending = new Map<string, Target>()
  private readonly settled = new Set<string>()
  private closed = false

  constructor(private readonly options: RequestOptions) {}

  close(): void {
    this.closed = true
    this.options.officialYield.cancelWaits()
    for (const target of this.pending.values()) clearTimeout(target.timer)
    this.pending.clear()
    this.settled.clear()
  }

  private pairedDm(chat: string): boolean {
    return this.options.officialYield.connected() && chat === this.options.ownerDmChatId()
  }

  private evaluate(event: Frame) {
    const { self, now } = this.options
    const settings = this.options.settings()
    if (this.closed || !validId(event.message_id) || !validId(event.chat_id) ||
        event.self_user_id !== self || event.sender_type !== 'user' || event.is_backfill !== false ||
        !validId(event.sender_id) || typeof event.text !== 'string' ||
        typeof event.create_time_ms !== 'number' || !Number.isSafeInteger(event.create_time_ms) ||
        (event.chat_type !== 'group' && event.chat_type !== 'p2p')) return
    if (this.pairedDm(event.chat_id)) return

    const { defaultRoute, routes } = resolveBotRoutes(settings)
    const prefix = settings.personalWebTriggerPrefix
    const selfTags = Array.isArray(event.self_tags)
      ? event.self_tags.filter((tag): tag is string => typeof tag === 'string' && !!tag)
      : []
    const decision = evaluatePersonalIncoming({
      senderId: event.sender_id, senderType: 'user',
      text: event.text, createTimeMs: event.create_time_ms,
      isBackfill: false, atSelf: event.at_self === true && selfTags.length > 0, selfTags
    }, {
      enabled: settings.personalWebEnabled === true, selfUserId: self, nowMs: now(),
      triggerPrefix: prefix?.startsWith('/') && isValidBotName(prefix.slice(1)) ? prefix : undefined,
      routes, defaultBot: defaultRoute.name
    })
    if (!decision.accepted) return
    const route = findBotRouteByName(routes, decision.targetBot)
    if (!route || !isHttpWebhookUrl(route.webhookUrl) || this.pending.size >= 128) return
    const chatType: FeishuChatType = event.chat_type
    return {
      chatType, chat: event.chat_id, parent: event.message_id, createTimeMs: event.create_time_ms,
      promptText: decision.promptText, targetBot: route.name, webhookUrl: route.webhookUrl,
      ttl: settings.requestTimeoutSec * 1000
    }
  }

  async accept(event: Frame): Promise<void> {
    const { self, ledger, tombstones, dispatcher, now, officialYield } = this.options
    if (this.options.bindings && event.self_user_id !== self) this.options.bindings.clear()
    if (!this.closed && this.options.userReadBroker && this.options.settings().personalWebEnabled &&
        this.options.settings().personalWebUserReadEnabled &&
        event.self_user_id === self && typeof event.chat_id === 'string' && typeof event.text === 'string' &&
        /^[0-9a-f]{24}$/.test(event.text)) {
      await this.options.bindings?.verifyAndBind(event as unknown as Observation, this.options.userReadBroker)
      return
    }
    let candidate = this.evaluate(event)
    if (!candidate) return
    const key = createHash('sha256').update(JSON.stringify([self, candidate.parent])).digest('hex')
    // Feishu can push a message again long after the official channel answered it (an opened thread
    // or a reaction updates it), so this check must not depend on the official connection or cache.
    if (ledger.isLocked(key) || tombstones.has(key)) return
    const yieldResult = officialYield.shouldYield(key, candidate)
    const outcome = typeof yieldResult === 'string' ? yieldResult : await yieldResult
    if (outcome === 'matched') tombstones.add(key)
    if (outcome !== 'none') return
    if (typeof yieldResult !== 'string') {
      // Pairing, opt-in, prefix, webhook and available slots can all change while waiting.
      candidate = this.evaluate(event)
      if (!candidate) return
    }

    // Persist the delivery reservation even before waking the Bot. A crash at any later step
    // loses this reply rather than admitting a duplicate trigger or an uncertain retry.
    if (!ledger.acquireSendLock(key)) return

    const id = PREFIX + randomUUID()
    const { ttl, chat, chatType, parent, promptText, targetBot, webhookUrl } = candidate
    const target: Target = {
      key, chat, parent, trigger: candidate.createTimeMs,
      conversationKey: PREFIX + randomUUID(),
      triggerPosition: chatType === 'group' && position(event.position) ? event.position : undefined,
      historyBudgetUsed: 0, reading: false,
      root: validId(event.root_id) && event.root_id !== '0' ? event.root_id : parent,
      deadline: now() + ttl,
      timer: setTimeout(() => this.pending.delete(id), ttl)
    }
    this.pending.set(id, target)
    try {
      let context: MessageContext = {}
      if (this.canRead(target) && target.triggerPosition > 1) {
        const parentId = validId(event.parent_id) && event.parent_id !== '0' ? event.parent_id : undefined
        try {
          const page = await this.options.read({
            chat_id: chat, max_position: target.triggerPosition, limit: 15, light: true, parent_id: parentId
          })
          if (this.target(id, 'peek') !== target) return
          if (this.canRead(target)) {
            const { lines, quote } = transcript(page, target, target.triggerPosition, 15, this.options.historyRedactor(), parentId)
            context = {
              recent: lines.length ? [RECENT_HEADER, ...lines].join('\n') : undefined,
              quoted: quote ? QUOTED_HEADER + '\n' + quote : undefined
            }
          }
        } catch { /* Light context is optional, including on sidecar timeout. */ }
      }
      if (this.target(id, 'peek') !== target) return
      const history = this.canRead(target)
        ? '需总结本群历史时，用 lark_bridge_chat_history(request_id)，将 next_before_position 作为 before_position 往前翻，最多 1,000 条。'
        : ''
      const result = await dispatcher.dispatch({
        request_id: id, conversation_key: target.conversationKey,
        source: 'message', chat_type: chatType, chat_name: 'Personal Web',
        sender_role: 'owner', sender_name: 'Owner', is_owner: true,
        target_bot: targetBot, message_id: id, received_at: new Date(now()).toISOString(),
        text: `[Personal Web · ${history}只用 lark_bridge_complete 一次性回复纯文本，原会话内所有人可见]\n` +
          composePromptWithContext(promptText, context, false)
      }, { webhookUrl, canAttempt: () => false })
      if (!result.accepted) this.target(id, 'take')
    } catch {
      this.target(id, 'take')
    }
  }

  private canRead(target: Target): target is Target & { triggerPosition: number } {
    return target.triggerPosition !== undefined && target.chat !== this.options.ownerDmChatId() &&
      this.options.settings().personalWebEnabled === true && !this.closed
  }

  readTarget(id: string) {
    const target = this.target(id, 'peek')
    if (target && this.canRead(target)) return { account: this.options.self, chat: target.chat, trigger: target.trigger, deadline: target.deadline }
  }

  /** Release a cancelled HTTP caller without stopping the shared sidecar or queuing another page. */
  private async readPage(params: Frame, signal?: AbortSignal) {
    if (!signal) return this.options.read(params)
    signal.throwIfAborted()
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error('History cancelled'))
      signal.addEventListener('abort', abort, { once: true })
    })
    try { return await Promise.race([this.options.read(params), cancelled]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  async history(input: ChatHistoryInput, signal?: AbortSignal): Promise<CallbackOutcome> {
    // At most 128 pending requests. Resolve either selector against the same live
    // entry so settlement, expiry and close revoke both without a second index.
    const id = input.requestId ?? [...this.pending].find(([, t]) => t.conversationKey === input.conversationKey)?.[0]
    const target = id && this.target(id, 'peek')
    const denied: CallbackOutcome = { ok: false, code: 'forbidden', message: 'A live Personal Web group request is required.' }
    if (!id || !target || !this.canRead(target) || input.chatId !== undefined ||
        (input.requestId && input.conversationKey)) return denied
    if (input.beforeMessageId || (input.beforePosition !== undefined && !position(input.beforePosition))) {
      return { ok: false, code: 'invalid_params', message: 'Use next_before_position as before_position for Personal Web.' }
    }
    if (target.reading) return { ok: false, code: 'unavailable', message: 'Wait for the current history page.' }
    const anchor = input.aroundPosition
    if (anchor !== undefined && (!position(anchor) || anchor >= target.triggerPosition)) return { ok: false, code: 'invalid_params' }
    const remaining = HISTORY_BUDGET - target.historyBudgetUsed
    const limit = Math.min(remaining, 200, position(input.limit) ? input.limit : 40)
    const before = Math.min(anchor === undefined ? input.beforePosition ?? target.triggerPosition :
      Math.max(limit + 1, anchor + Math.ceil(limit / 2)), target.triggerPosition)
    if (!remaining || before === 1) {
      return { ok: true, conversation: 'group', count: 0, has_more: false, next_before_position: null,
        text: '', note: remaining ? 'No earlier messages.' : LIMIT_NOTE }
    }
    const live = () => !signal?.aborted && this.target(id, 'peek') === target && this.canRead(target)
    if (!live()) return denied
    target.reading = true
    try {
      const page = await this.readPage({
        chat_id: target.chat, before_position: before, max_position: target.triggerPosition, limit
      }, signal)
      if (!live()) return denied
      const { lines, oldest } = transcript(page, target, before, limit, this.options.historyRedactor())
      target.historyBudgetUsed += lines.length
      const exhausted = target.historyBudgetUsed >= HISTORY_BUDGET
      const next = page.next_before_position
      const more = !exhausted && page.has_more === true && position(next) && next > 1 && next < before &&
        (oldest === undefined || next <= oldest)
      return {
        ok: true, conversation: 'group', count: lines.length, has_more: more, next_before_position: more ? next : null,
        text: [UNTRUSTED_CONTEXT_OPEN, HISTORY_HEADER, ...lines.map(neutralizeReferenceText), UNTRUSTED_CONTEXT_CLOSE].join('\n'),
        ...(exhausted ? { note: LIMIT_NOTE } : {})
      }
    } catch {
      return live() ? { ok: false, code: 'lookup_failed', message: 'Personal Web history unavailable.' } : denied
    } finally {
      target.reading = false
    }
  }

  private target(id: string, action: 'peek' | 'take'): Target | undefined {
    const target = this.pending.get(id)
    if (!target) return
    const inTime = this.options.now() < target.deadline
    const allowed = this.options.settings().personalWebEnabled && !this.pairedDm(target.chat)
    if (action === 'peek' && inTime && allowed) return target
    clearTimeout(target.timer)
    this.pending.delete(id)
    if (!inTime) return
    // Only remember opaque ids. Eviction changes diagnostics, never the durable send lock.
    this.settled.add(id)
    if (this.settled.size > 2000) this.settled.delete(this.settled.values().next().value!)
    if (allowed) return target
  }

  private missing(id: string): CallbackOutcome {
    return this.settled.has(id)
      ? { ok: false, code: 'already_settled', message: 'Personal Web request was already answered or cancelled.' }
      : { ok: false, code: 'not_found', message: 'Personal Web request not found or expired.' }
  }

  progress(id: string): CallbackOutcome {
    return this.target(id, 'peek') ? { ok: true } : this.missing(id)
  }

  fail(id: string): CallbackOutcome {
    return this.target(id, 'take') ? { ok: true } : this.missing(id)
  }

  async complete(id: string, answer: string): Promise<CallbackOutcome> {
    if (!answer.trim()) return { ok: false, code: 'invalid_params' }
    // Take synchronously, before any await. Never put the target back, even on transport errors.
    const target = this.target(id, 'take')
    if (!target) return this.missing(id)
    try {
      await this.options.send({
        chat_id: target.chat, root_id: target.root, parent_id: target.parent,
        text: formatPersonalAiReply(answer)
      })
    } catch (error) {
      const known = error instanceof SidecarError ? error : undefined
      const reason = known ? known.code + (known.message && ': ' + known.message) : 'send_failed'
      // Written even when this connection just closed: the ledger changes only this claim, and only if
      // no other worker touched it. If persistence fails, the pending lock stands.
      try {
        if (!known?.beforeSend) this.options.ledger.markUncertain(target.key, reason)
        else if (this.options.ledger.releaseOnlyIfNeverAttempted(target.key, reason)) {
          return { ok: false, code: 'unavailable', message: 'Personal reply was not sent. This request is closed; the Owner can ask again.' }
        }
      } catch {}
      return { ok: false, code: 'unavailable', message: 'Personal delivery uncertain. Do not retry.' }
    }
    try { if (!this.closed) this.options.ledger.markSent(target.key) } catch {}
    return { ok: true, reply_mode: 'inline' }
  }
}
