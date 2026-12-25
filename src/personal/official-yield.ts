import { createHash } from 'node:crypto'
import { extractBotRouteCommand } from '../guard'
import type { LarkIncomingMessage } from '../lark/types'
import { isValidBotName } from '../routes'
import type { FeishuChatType } from '../types'
import { PERSONAL_MAX_FUTURE_SKEW_MS, PERSONAL_MESSAGE_MAX_AGE_MS } from './guard'

/** As long as the personal guard still accepts the message. MAX_SKEW_MS, not this, limits collisions. */
const TTL_MS = PERSONAL_MESSAGE_MAX_AGE_MS + PERSONAL_MAX_FUTURE_SKEW_MS
const MAX_RECENT = 256
const MAX_SKEW_MS = 10_000

/** `matched`: the official channel took this message. `coalesced`: another frame of it is still waiting.
 * `cancelled`: the personal connection closed mid-wait. `none`: Personal Web should handle it. */
export type YieldOutcome = 'matched' | 'coalesced' | 'cancelled' | 'none'

interface Trigger {
  chatType: FeishuChatType
  targetBot: string
  promptText: string
  createTimeMs: number
}

interface Fingerprint {
  digest: string
  created: number
  arrived: number
  personalKey?: string
}

interface Waiter extends Fingerprint {
  personalKey: string
  finish: (outcome: YieldOutcome) => void
}

/** Personal Web strips verified @self tags and can have an extra prefix the DM
 * guard passed through as plain text. Only change the comparison, never the dispatch. */
export function officialPrompt(msg: LarkIncomingMessage, prompt: string, prefix?: string): string {
  if (prefix?.startsWith('/') && isValidBotName(prefix.slice(1)) && prompt === msg.text.trim()) {
    const alias = { name: prefix.slice(1), webhookUrl: '', isDefault: false }
    const parsed = extractBotRouteCommand(prompt, [alias], { stripMentions: false })
    if (parsed.matched) prompt = parsed.prompt
  }
  for (const mention of msg.mentions) {
    if (mention.openId === msg.senderOpenId && mention.key) prompt = prompt.replace(mention.key, ' ')
  }
  return prompt
}

function fingerprint(trigger: Trigger, arrived: number): Fingerprint {
  // Both guards already used extractBotRouteCommand. Never strip a second slash command.
  const prompt = trigger.promptText.trim().replace(/\s+/g, ' ')
  const digest = createHash('sha256')
    .update(JSON.stringify([trigger.chatType, trigger.targetBot.toLowerCase(), prompt])).digest('hex')
  const time = trigger.createTimeMs
  const created = !Number.isSafeInteger(time) || time <= 0 ? arrived
    : time >= 1_000_000_000 && time < 10_000_000_000 ? time * 1000 : time
  return { digest, created, arrived }
}

function closest<T extends Fingerprint>(source: Fingerprint, candidates: Iterable<T>): T | undefined {
  let best: T | undefined
  let distance = MAX_SKEW_MS + 1
  for (const candidate of candidates) {
    if (source.digest !== candidate.digest) continue
    const skew = Math.abs(source.created - candidate.created)
    if (skew < distance) {
      best = candidate
      distance = skew
    }
  }
  return best
}

/** A worker has one official transport and at most one active personal connection.
 * Match one acceptance to one personal delivery, never learn chat membership. */
export class OfficialYield {
  private readonly recent: Fingerprint[] = []
  private readonly waiting = new Map<string, Waiter>()

  constructor(
    readonly connected: () => boolean,
    private readonly now: () => number,
    private readonly yieldWindowMs = 650
  ) {}

  private prune(now: number): void {
    while (this.recent.length && now - this.recent[0].arrived >= TTL_MS) this.recent.shift()
  }

  record(trigger: Trigger): void {
    if (!this.connected()) return
    const entry = fingerprint(trigger, this.now())
    this.prune(entry.arrived)
    const waiter = closest(entry, this.waiting.values())
    if (waiter) {
      entry.personalKey = waiter.personalKey
      waiter.finish('matched')
    }
    this.recent.push(entry)
    if (this.recent.length > MAX_RECENT) this.recent.shift()
  }

  shouldYield(personalKey: string, trigger: Trigger): YieldOutcome | Promise<YieldOutcome> {
    if (this.waiting.has(personalKey)) return 'coalesced'
    if (!this.connected()) return 'none'
    const candidate = fingerprint(trigger, this.now())
    this.prune(candidate.arrived)
    if (this.recent.some(entry => entry.personalKey === personalKey)) return 'matched'
    const match = closest(candidate, this.recent.filter(entry => !entry.personalKey))
    if (match) {
      match.personalKey = personalKey
      return 'matched'
    }
    if (this.yieldWindowMs <= 0 || this.waiting.size >= 128) return 'none'
    return new Promise(resolve => {
      const timer = setTimeout(() => finish('none'), this.yieldWindowMs)
      const finish = (outcome: YieldOutcome) => {
        clearTimeout(timer)
        this.waiting.delete(personalKey)
        resolve(outcome)
      }
      this.waiting.set(personalKey, { ...candidate, personalKey, finish })
    })
  }

  cancelWaits(): void {
    for (const waiter of this.waiting.values()) waiter.finish('cancelled')
  }
}
