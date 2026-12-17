import { extractBotRouteCommand } from '../guard'
import type { BotRouteEntry } from '../types'

export const PERSONAL_AI_MARKER = '[AI回复]'
export const PERSONAL_MESSAGE_MAX_AGE_MS = 10 * 60 * 1000
export const PERSONAL_MAX_FUTURE_SKEW_MS = 30_000

export interface PersonalIncomingEvent {
  senderId: string
  senderType: string
  isBackfill: boolean
  createTimeMs: number
  text: string
  /** Verified by the adapter against a structured rich-text mention and the authenticated account. */
  atSelf?: boolean
  selfTags?: readonly string[]
}

export interface PersonalGuardConfig {
  enabled?: boolean
  selfUserId: string
  routes: readonly BotRouteEntry[]
  defaultBot?: string
  triggerPrefix?: string
  nowMs: number
}

export type PersonalTriggerKind = 'prefix' | 'at_self'

export type PersonalRejectReason =
  | 'not_enabled'
  | 'not_logged_in'
  | 'not_self'
  | 'backfill_ignored'
  | 'too_old'
  | 'ai_echo'
  | 'no_trigger'
  | 'empty_prompt'
  | 'route_missing'

export type PersonalGuardDecision =
  | {
      accepted: true
      targetBot: string
      promptText: string
      triggerKind: PersonalTriggerKind
    }
  | { accepted: false; reason: PersonalRejectReason }

/** True for the fixed tag and whitespace/zero-width variants produced by Feishu rendering. */
export function hasPersonalAiMarker(text: string): boolean {
  if (typeof text !== 'string' || !text) return false
  const normalized = text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
  return normalized.includes('[AI回复]') || normalized.includes('[AI]') || normalized.includes('—AI助手回复')
}

// Detection is deliberately broad, but output always ends with the exact canonical tag.
export function formatPersonalAiReply(text: string): string {
  const body = text.trimEnd()
  if (body.endsWith(PERSONAL_AI_MARKER)) return body
  return body ? body + '\n\n' + PERSONAL_AI_MARKER : PERSONAL_AI_MARKER
}

export function evaluatePersonalIncoming(event: PersonalIncomingEvent, config: PersonalGuardConfig): PersonalGuardDecision {
  if (config.enabled !== true) return { accepted: false, reason: 'not_enabled' }
  if (!config.selfUserId?.trim()) return { accepted: false, reason: 'not_logged_in' }
  if (!event || event.senderId !== config.selfUserId || event.senderType !== 'user') {
    return { accepted: false, reason: 'not_self' }
  }
  if (event.isBackfill !== false) return { accepted: false, reason: 'backfill_ignored' }
  const age = config.nowMs - event.createTimeMs
  if (!Number.isSafeInteger(event.createTimeMs) || !Number.isFinite(age) ||
      age > PERSONAL_MESSAGE_MAX_AGE_MS || age < -PERSONAL_MAX_FUTURE_SKEW_MS) {
    return { accepted: false, reason: 'too_old' }
  }
  if (typeof event.text !== 'string') return { accepted: false, reason: 'no_trigger' }
  if (hasPersonalAiMarker(event.text)) return { accepted: false, reason: 'ai_echo' }

  const alias = config.triggerPrefix?.replace(/^\//, '')
  const aliasRoute = { name: alias ?? '', isDefault: false, webhookUrl: '' }
  const routes = alias ? [...config.routes, aliasRoute] : config.routes
  const parsed = extractBotRouteCommand(event.text, routes, { stripMentions: false })
  const triggerKind = parsed.matched ? 'prefix' : 'at_self'
  const tags = event.atSelf === true ? event.selfTags?.filter(tag => tag && event.text.includes(tag)) : undefined
  if (!parsed.matched && !tags?.length) return { accepted: false, reason: 'no_trigger' }
  const targetBot = parsed.matched && parsed.route !== aliasRoute ? parsed.route.name : config.defaultBot
  if (!targetBot) return { accepted: false, reason: 'route_missing' }
  let promptText = parsed.prompt
  if (tags?.length) {
    for (const tag of tags) promptText = promptText.replace(tag, ' ')
    promptText = promptText.replace(/[ \t]{2,}/g, ' ').trim()
  }
  if (!promptText) return { accepted: false, reason: 'empty_prompt' }
  return { accepted: true, targetBot, promptText, triggerKind }
}

/** Masks cookies, authorization/session values and webhook capabilities in log text. */
export function redactPersonalLog(text: string): string {
  if (typeof text !== 'string') return ''
  let output = text.replace(/https?:\/\/[^\s"'`<>]+/gi, '[redacted-url]')
  output = output
    .replace(/\b(?:cookie|set-cookie|authorization)\s*:\s*[^\r\n]*/gi, (match) => `${match.split(':', 1)[0]}: [redacted]`)
    .replace(/\bcookie\s*=\s*[^;\r\n]*(?:;\s*[^;\r\n]+)*/gi, 'cookie=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(
      /((?:access[-_]?token|refresh[-_]?token|session[-_]?(?:token|id)?|cookie|token|secret|password|passwd|api[-_]?key|authorization|signature)\b["']?\s*[:=]\s*["']?)([^"'\s,;&}]+)/gi,
      '$1[redacted]'
    )
  return output
}
