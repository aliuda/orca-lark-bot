/**
 * Standalone personal-channel ingress guard.
 *
 * This module is deliberately pure: no Feishu client, clock timer, storage or plugin runtime is
 * imported. Callers must pass the authenticated sender and the event's verified mention metadata.
 */

export const PERSONAL_AI_MARKER = '[AI回复]'
export const PERSONAL_AI_REPLY_MARKER = PERSONAL_AI_MARKER
export const AI_REPLY_MARKER = PERSONAL_AI_MARKER

export const PERSONAL_MESSAGE_MAX_AGE_MS = 10 * 60 * 1000
/** Small clock-skew allowance; a timestamp further in the future is not real-time traffic. */
export const PERSONAL_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

export interface PersonalBotRoute {
  name: string
  isDefault?: boolean
  webhookUrl?: string
}

export interface PersonalIncomingEvent {
  messageId?: string
  senderId: string
  /** When present, only `user` may pass. Older callers may omit it; sender identity is still checked. */
  senderType?: string
  isBackfill?: boolean
  createTimeMs: number
  text: string
  /** True ONLY for a verified rich-text @self mention, never for literal "@name" text. */
  atSelf?: boolean
  /** Optional injected observation time for deterministic tests. */
  nowMs?: number
  /** Keys belonging to the self mention, when the transport supplies mention metadata. */
  selfMentionKeys?: readonly string[]
  atSelfKey?: string
}

export interface PersonalGuardConfig {
  enabled?: boolean
  selfUserId: string
  routes?: readonly PersonalBotRoute[]
  /** Default entry Bot. Accepts a name or a route-like object for easy composition. */
  defaultBot?: string | PersonalBotRoute
  defaultBotName?: string
  defaultRoute?: PersonalBotRoute
  /** Additional explicit trigger(s), conventionally `/ai`; matched like Bot routes. */
  triggerPrefix?: string | readonly string[]
  nowMs?: number
  now?: number
  maxMessageAgeMs?: number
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

interface ParsedPrefix {
  token: string
  promptText: string
}

/** Matches src/guard.ts: exact slash token, then whitespace, colon, newline or end-of-text. */
function parsePrefix(text: string): ParsedPrefix | undefined {
  const match = /^\/([^\s/:：]+)(?:$|[\s:：])[:：]?\s*([\s\S]*)$/.exec(text)
  if (!match) return undefined
  return { token: match[1].trim().toLowerCase(), promptText: (match[2] ?? '').trim() }
}

function routeName(route: string | PersonalBotRoute): string {
  return (typeof route === 'string' ? route : route.name).trim()
}

function findRoute(routes: readonly PersonalBotRoute[], token: string): PersonalBotRoute | undefined {
  const target = token.trim().toLowerCase()
  if (!target) return undefined
  return routes.find((route) => route.name.trim().toLowerCase() === target)
}

function defaultRouteName(config: PersonalGuardConfig, routes: readonly PersonalBotRoute[]): string | undefined {
  const configured = config.defaultBot ?? config.defaultBotName ?? config.defaultRoute
  if (configured !== undefined) {
    const name = routeName(configured)
    if (name) return name
  }
  const explicitDefault = routes.find((route) => route.isDefault === true)
  return (explicitDefault ?? routes[0])?.name.trim() || undefined
}

function observationTime(event: PersonalIncomingEvent, config: PersonalGuardConfig): number {
  for (const candidate of [event.nowMs, config.nowMs, config.now]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return Date.now()
}

/** True for the fixed tag and whitespace/zero-width variants produced by Feishu rendering. */
export function hasPersonalAiMarker(text: string): boolean {
  if (typeof text !== 'string' || !text) return false
  const normalized = text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
  return normalized.includes('[AI回复]') || normalized.includes('[AI]') || normalized.includes('—AI助手回复')
}

/** Appends the tag once. Text already carrying any supported marker is returned unchanged. */
export function formatPersonalAiReply(text: string): string {
  if (hasPersonalAiMarker(text)) return text.trimEnd()
  const body = text.trimEnd()
  return body ? `${body}\n\n${PERSONAL_AI_MARKER}` : PERSONAL_AI_MARKER
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripVerifiedSelfMention(text: string, event: PersonalIncomingEvent): string {
  let output = text.trim()
  const keys = new Set(
    [...(event.selfMentionKeys ?? []), event.atSelfKey].filter((key): key is string => Boolean(key))
  )
  if (keys.size > 0) {
    for (const key of keys) {
      output = output.replace(new RegExp(escapeRegExp(key), 'g'), ' ')
    }
  } else {
    // The transport verified atSelf but supplied no key. Feishu placeholders are safe to remove;
    // a leading display-name mention is also removed because atSelf establishes that this message
    // contains a real mention, rather than a user merely typing "@self".
    output = output.replace(/@_user_\d+/g, ' ')
    output = output.replace(/^@[^\s]+(?:\s+|$)/, '')
  }
  return output.replace(/[ \t]{2,}/g, ' ').trim()
}

/**
 * Evaluates one personal-channel message. Every uncertain or unauthorized case is rejected.
 * Checks are ordered so reconnect replay, old traffic and AI echoes never reach trigger parsing.
 */
export function evaluatePersonalIncoming(
  event: PersonalIncomingEvent,
  config: PersonalGuardConfig,
  explicitNowMs?: number
): PersonalGuardDecision {
  if (config.enabled !== true) return { accepted: false, reason: 'not_enabled' }
  const selfUserId = config.selfUserId?.trim() ?? ''
  if (!selfUserId) return { accepted: false, reason: 'not_logged_in' }

  if (!event || event.senderId !== selfUserId || (event.senderType !== undefined && event.senderType !== 'user')) {
    return { accepted: false, reason: 'not_self' }
  }
  if (event.isBackfill === true) return { accepted: false, reason: 'backfill_ignored' }

  const nowMs = typeof explicitNowMs === 'number' && Number.isFinite(explicitNowMs)
    ? explicitNowMs
    : observationTime(event, config)
  const createdAt = event.createTimeMs
  const maxAge = config.maxMessageAgeMs ?? PERSONAL_MESSAGE_MAX_AGE_MS
  if (
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    !Number.isFinite(nowMs) ||
    nowMs - createdAt > maxAge ||
    createdAt - nowMs > PERSONAL_MAX_FUTURE_SKEW_MS
  ) {
    return { accepted: false, reason: 'too_old' }
  }

  if (hasPersonalAiMarker(event.text)) return { accepted: false, reason: 'ai_echo' }
  if (typeof event.text !== 'string') return { accepted: false, reason: 'no_trigger' }

  const routes = config.routes ?? []
  const parsed = parsePrefix(event.text.trim())
  if (parsed) {
    const route = findRoute(routes, parsed.token)
    if (route) {
      if (!parsed.promptText) return { accepted: false, reason: 'empty_prompt' }
      return {
        accepted: true,
        targetBot: route.name.trim(),
        promptText: parsed.promptText,
        triggerKind: 'prefix'
      }
    }

    const customPrefixes = (Array.isArray(config.triggerPrefix) ? config.triggerPrefix : [config.triggerPrefix])
      .filter((prefix): prefix is string => typeof prefix === 'string' && prefix.trim().length > 0)
      .map((prefix) => prefix.trim().replace(/^\/+/, '').toLowerCase())
    if (customPrefixes.includes(parsed.token)) {
      if (!parsed.promptText) return { accepted: false, reason: 'empty_prompt' }
      const targetBot = defaultRouteName(config, routes)
      if (!targetBot) return { accepted: false, reason: 'route_missing' }
      return { accepted: true, targetBot, promptText: parsed.promptText, triggerKind: 'prefix' }
    }

    // A slash command that is not explicitly configured is never silently sent to the default Bot.
    return { accepted: false, reason: 'no_trigger' }
  }

  if (event.atSelf === true) {
    const promptText = stripVerifiedSelfMention(event.text, event)
    if (!promptText) return { accepted: false, reason: 'empty_prompt' }
    const targetBot = defaultRouteName(config, routes)
    if (!targetBot) return { accepted: false, reason: 'route_missing' }
    return { accepted: true, targetBot, promptText, triggerKind: 'at_self' }
  }

  return { accepted: false, reason: 'no_trigger' }
}

function redactUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    const sensitivePath = /(?:webhook|\/hook(?:s)?\/|token|session|secret|password|passwd|api[-_]?key)/i.test(
      `${parsed.pathname}${parsed.search}`
    )
    parsed.username = ''
    parsed.password = ''
    if (sensitivePath) return `${parsed.protocol}//${parsed.host}/…`
    for (const key of [...(parsed.searchParams as unknown as { keys(): string[] }).keys()]) {
      if (/(?:token|secret|session|cookie|signature|sign|key|password|passwd|auth)/i.test(key)) {
        parsed.searchParams.set(key, '[redacted]')
      }
    }
    return parsed.toString()
  } catch {
    return '[redacted-url]'
  }
}

/** Masks cookies, authorization/session values and webhook capabilities in log text. */
export function redactPersonalLog(text: string): string {
  if (typeof text !== 'string') return ''
  let output = text.replace(/https?:\/\/[^\s"'`<>]+/gi, redactUrl)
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
