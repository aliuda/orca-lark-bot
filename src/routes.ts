import type { BotRouteEntry, BotRouteSummary } from './types'

const VALID_BOT_NAME_RE = /^[^\s/:：]+$/
const VALID_BOT_NAME_LOOSE_RE = /^[^/:：]+$/

/** Normalizes a bot name for whitespace- and case-insensitive matching across routes and apps. */
export function normalizeBotNameKey(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase()
}

/** Masks a webhook URL to protocol + host only so secrets/keys are never echoed. */
export function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}/…`
  } catch {
    return 'configured'
  }
}

function parseExtraRoutePairsWith(
  raw: string,
  nameRegex: RegExp
): Array<{ name: string; webhookUrl: string }> {
  const trimmed = raw.trim()
  if (!trimmed) return []

  // JSON object format: { "Coder": "https://...", "Reviewer": "https://..." }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const entries: Array<{ name: string; webhookUrl: string }> = []
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          const name = key.trim()
          const url = typeof val === 'string' ? val.trim() : ''
          if (name && nameRegex.test(name) && url) {
            entries.push({ name, webhookUrl: url })
          }
        }
        return entries
      }
    } catch {
      // Fall through to line-based parser if JSON is malformed.
    }
  }

  // Line-based format: `BotName=https://...` (supports `#` comments and blank lines).
  const entries: Array<{ name: string; webhookUrl: string }> = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const name = line.slice(0, eqIndex).trim()
    const webhookUrl = line.slice(eqIndex + 1).trim()
    if (name && nameRegex.test(name) && webhookUrl) {
      entries.push({ name, webhookUrl })
    }
  }
  return entries
}

function parseExtraRoutePairs(raw: string): Array<{ name: string; webhookUrl: string }> {
  return parseExtraRoutePairsWith(raw, VALID_BOT_NAME_RE)
}

/** Parses `botRoutes` permitting internal spaces in bot names for route lookup and discovery. */
export function parseBotRouteEntriesLoose(raw: string): Array<{ name: string; webhookUrl: string }> {
  return parseExtraRoutePairsWith(raw, VALID_BOT_NAME_LOOSE_RE)
}

export interface RouteConfigSource {
  targetBot?: string
  webhookUrl?: string
  botRoutes?: string
}

/**
 * Finds a configured Webhook URL for `candidateName` across ordered config sources,
 * matching whitespace- and case-insensitively (`botRoutes` entries first, then `targetBot`).
 */
export function lookupWebhookByBotName(
  sources: ReadonlyArray<RouteConfigSource>,
  candidateName: string
): string {
  const targetKey = normalizeBotNameKey(candidateName)
  if (!targetKey) return ''

  for (const src of sources) {
    if (src.botRoutes) {
      for (const entry of parseBotRouteEntriesLoose(src.botRoutes)) {
        if (normalizeBotNameKey(entry.name) === targetKey && entry.webhookUrl.trim()) {
          return entry.webhookUrl.trim()
        }
      }
    }
    const srcBot = src.targetBot?.trim() ?? ''
    const srcUrl = src.webhookUrl?.trim() ?? ''
    if (srcBot && srcUrl && normalizeBotNameKey(srcBot) === targetKey) {
      return srcUrl
    }
  }
  return ''
}

/** Collects deduplicated, masked bot route summaries across all configured sources. */
export function collectAllBotRouteSummaries(
  sources: ReadonlyArray<RouteConfigSource>
): BotRouteSummary[] {
  const byKey = new Map<string, BotRouteEntry>()
  const upsert = (rawName: string, rawUrl: string, isDefault: boolean): void => {
    const name = rawName.trim()
    const key = normalizeBotNameKey(name)
    if (!key) return
    const url = rawUrl.trim()
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { name, webhookUrl: url, isDefault })
      return
    }
    if (!existing.webhookUrl && url) {
      existing.webhookUrl = url
    }
    if (isDefault) {
      existing.isDefault = true
    }
  }

  for (const src of sources) {
    if (src.targetBot?.trim()) {
      upsert(src.targetBot, src.webhookUrl ?? '', true)
    }
    if (src.botRoutes) {
      for (const entry of parseBotRouteEntriesLoose(src.botRoutes)) {
        upsert(entry.name, entry.webhookUrl, false)
      }
    }
  }

  return summarizeBotRoutes(Array.from(byKey.values()))
}

/**
 * Builds the normalized multi-bot routing table from default `targetBot`/`webhookUrl`
 * plus optional `botRoutes`. Matching is case-insensitive while preserving canonical names.
 */
export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  botRoutes: string
}): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const defaultName = params.targetBot.trim() || 'MyBot'
  const defaultUrl = params.webhookUrl.trim()

  const byLower = new Map<string, BotRouteEntry>()
  const defaultRoute: BotRouteEntry = {
    name: defaultName,
    webhookUrl: defaultUrl,
    isDefault: true
  }
  byLower.set(defaultName.toLowerCase(), defaultRoute)

  for (const extra of parseExtraRoutePairs(params.botRoutes)) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) {
      // Allow botRoutes to fill in or override URL for the same bot while keeping default flag.
      existing.webhookUrl = extra.webhookUrl
    } else {
      byLower.set(key, {
        name: extra.name,
        webhookUrl: extra.webhookUrl,
        isDefault: false
      })
    }
  }

  return {
    defaultRoute,
    routes: Array.from(byLower.values())
  }
}

export function findBotRouteByName(
  routes: readonly BotRouteEntry[],
  candidateName: string
): BotRouteEntry | undefined {
  const target = candidateName.trim().toLowerCase()
  if (!target) return undefined
  return routes.find((r) => r.name.toLowerCase() === target)
}

export function summarizeBotRoutes(routes: readonly BotRouteEntry[]): BotRouteSummary[] {
  return routes.map((r) => ({
    name: r.name,
    webhookConfigured: r.webhookUrl.trim().length > 0,
    webhookUrlPreview: maskWebhookUrl(r.webhookUrl),
    isDefault: r.isDefault
  }))
}
