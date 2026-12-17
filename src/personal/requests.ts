import { createHash, randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bot/callback-server'
import type { BotDispatcher } from '../bot/webhook-dispatcher'
import { findBotRouteByName, isHttpWebhookUrl, isValidBotName, resolveBotRoutes } from '../routes'
import type { BridgeSettings, FeishuChatType } from '../types'
import { evaluatePersonalIncoming, formatPersonalAiReply } from './guard'
import type { PersonalDeliveryLedger } from './ledger'
import type { OfficialYield } from './official-yield'
import type { Frame } from './sidecar-process'

const PREFIX = 'pweb_'
export function isPersonalKey(key?: string): boolean {
  return Boolean(key?.startsWith(PREFIX))
}

export function personalRefusal(): CallbackOutcome {
  return { ok: false, code: 'forbidden', message: 'Personal Web only supports one inline text answer via complete.' }
}

export function personalUnavailable(): CallbackOutcome {
  return { ok: false, code: 'unavailable', message: 'Personal Web sidecar is not connected.' }
}

export interface PersonalCallbacks {
  complete(id: string, answer: string): Promise<CallbackOutcome>
  progress(id: string): CallbackOutcome
  fail(id: string): CallbackOutcome
}

interface RequestOptions {
  officialYield: OfficialYield
  settings: () => BridgeSettings
  ownerDmChatId: () => string | undefined
  dispatcher: BotDispatcher
  now: () => number
  self: string
  ledger: PersonalDeliveryLedger
  send: (params: Frame) => Promise<void>
}

interface Target {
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
    const { self, ledger, dispatcher, now, officialYield } = this.options
    let candidate = this.evaluate(event)
    if (!candidate) return
    const key = createHash('sha256').update(JSON.stringify([self, candidate.parent])).digest('hex')
    if (ledger.isLocked(key)) return
    const yieldResult = officialYield.shouldYield(key, candidate)
    if (yieldResult === true) return
    if (yieldResult !== false) {
      if (await yieldResult) return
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
      key, chat, parent,
      root: validId(event.root_id) && event.root_id !== '0' ? event.root_id : parent,
      deadline: now() + ttl,
      timer: setTimeout(() => this.pending.delete(id), ttl)
    }
    this.pending.set(id, target)
    try {
      const result = await dispatcher.dispatch({
        request_id: id, conversation_key: PREFIX + randomUUID(),
        source: 'message', chat_type: chatType, chat_name: 'Personal Web',
        sender_role: 'owner', sender_name: 'Owner', is_owner: true,
        target_bot: targetBot, message_id: id, received_at: new Date(now()).toISOString(),
        text: '[Personal Web · 只用 lark_bridge_complete 一次性回复纯文本，原会话内所有人可见]\n' + promptText
      }, { webhookUrl, canAttempt: () => false })
      if (!result.accepted) this.target(id, 'take')
    } catch {
      this.target(id, 'take')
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
    } catch {
      // If persistence fails (or the connection closed), the original pending lock still stands.
      try { if (!this.closed) this.options.ledger.markUncertain(target.key, 'send_failed') } catch {}
      return { ok: false, code: 'unavailable', message: 'Personal delivery uncertain. Do not retry.' }
    }
    try { if (!this.closed) this.options.ledger.markSent(target.key) } catch {}
    return { ok: true, reply_mode: 'inline' }
  }
}
