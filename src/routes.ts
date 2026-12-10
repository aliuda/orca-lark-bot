import type { BotRouteEntry, BotRouteSummary, RouteIssue, RouteIssueKind } from './types'

/**
 * A Bot name is the `/<BotName>` prefix and the left side of `BotName=URL`: no whitespace, `/`, `:`,
 * `=`, and no leading `#` (that line would read back as a comment), so every accepted name
 * round-trips through the line format.
 */
const VALID_BOT_NAME_RE = /^(?!#)[^\s/:：=]+$/

export const WEBHOOK_URL_HELP = '请粘贴 Orca 自动化卡片上 Copy URL 得到的 HTTP(S) 地址。'

export function isHttpWebhookUrl(raw: string): boolean {
  const url = raw.trim()
  if (!/^https?:\/\/[^/\s?#\\][^\s\\]*$/i.test(url)) return false
  try {
    return Boolean(new URL(url).hostname)
  } catch {
    return false
  }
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

/** Shown when a Bot name is refused (it is the `/<BotName>` prefix, so it cannot hold spaces). */
export const BOT_NAME_HELP = 'Bot 名不能为空，不能含空格、/、冒号或 =，也不能以 # 开头（它就是飞书里的 /<Bot名> 前缀）。'
const BOT_NAME_MAX_LENGTH = 64

export function isValidBotName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= BOT_NAME_MAX_LENGTH && VALID_BOT_NAME_RE.test(trimmed)
}

const PREVIEW_MAX_RUNES = 60

function clipRunes(text: string, max: number): string {
  const runes = Array.from(text)
  return runes.length <= max ? text : `${runes.slice(0, max - 1).join('')}…`
}

/**
 * Text taken from the setting that is safe to echo in the panel or in an error: a short plain name
 * (letters, digits, space, `_`, `.`, `-`), else `…`. Anything that could be part of a URL, a query
 * or a token (`/ : ? & = %`, long letter/digit runs) is never shown.
 */
export function safeLabel(text: unknown): string {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t || Array.from(t).length > 32) return '…'
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(t)) return '…'
  if (/[A-Za-z0-9]{20,}/.test(t)) return '…'
  return t
}

/** Masks a route value: an URL keeps protocol + host, anything else becomes `…` (it may be a secret). */
function maskRouteValue(value: string): string {
  const v = value.trim()
  if (!v) return ''
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? maskWebhookUrl(v) : '…'
}

/** Preview of a line without a `Name=` delimiter: nothing of it is shown (it may be a credential). */
export const UNPARSED_LINE_PREVIEW = '（未解析行）'

/**
 * A `botRoutes` line for display. The line itself is never echoed (it may be a pasted URL, query
 * or secret): a `Name=URL` line shows a safe name (`safeLabel`) and the URL's protocol + host; any
 * other line (no `=`, or `=` only inside a URL) shows the fixed `UNPARSED_LINE_PREVIEW`.
 */
export function maskRouteLine(rawLine: string): string {
  const line = rawLine.trim()
  const eq = line.indexOf('=')
  if (eq <= 0 || line.slice(0, eq).includes('://')) return UNPARSED_LINE_PREVIEW
  return clipRunes(`${safeLabel(line.slice(0, eq))}=${maskRouteValue(line.slice(eq + 1))}`, PREVIEW_MAX_RUNES)
}

/** One `botRoutes` entry as written: its 1-based line in the setting. */
interface ParsedRouteLine {
  name: string
  webhookUrl: string
  line: number
}

interface ParsedBotRoutes {
  entries: ParsedRouteLine[]
  issues: RouteIssue[]
  json: boolean
}

type LineIssueKind = Exclude<RouteIssueKind, 'duplicate' | 'overrides_default'>

const ISSUE_REASONS: Record<LineIssueKind, string> = {
  missing_eq: '缺少 =，应写成 Bot名=Webhook地址，这一行没生效',
  invalid_name: 'Bot 名不能含空格、/ 或冒号，这一行没生效',
  missing_url: '= 后面缺少 Webhook 地址，这一行没生效',
  invalid_url: '地址不是 HTTP(S)，这个 Bot 的派发会失败',
  json_fallback: 'JSON 格式有误，已改按逐行 Bot名=Webhook地址 解析'
}

/** Classifies one `Name=URL` pair: the issue that keeps it out of routing, or `invalid_url` (kept). */
function classifyPair(name: string, webhookUrl: string): 'invalid_name' | 'missing_url' | 'invalid_url' | undefined {
  if (!name || !VALID_BOT_NAME_RE.test(name)) return 'invalid_name'
  if (!webhookUrl) return 'missing_url'
  if (!isHttpWebhookUrl(webhookUrl)) return 'invalid_url'
  return undefined
}

function parseJsonRoutes(raw: string): Record<string, unknown> | undefined {
  if (!raw.trim().startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(raw.trim()) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Parses `botRoutes` (one `BotName=URL` per line, `#` comments and blank lines ignored, or a JSON
 * object) and reports every line that does not take effect as written. Line numbers are 1-based
 * in the setting as the person sees it.
 */
function parseBotRoutes(raw: string): ParsedBotRoutes {
  const lines = raw.split(/\r?\n/)
  const entries: ParsedRouteLine[] = []
  const issues: RouteIssue[] = []
  if (!raw.trim()) return { entries, issues, json: false }

  const json = parseJsonRoutes(raw)
  if (json) {
    const firstLine = lines.findIndex((l) => l.trim().startsWith('{')) + 1
    for (const [key, val] of Object.entries(json)) {
      const name = key.trim()
      const webhookUrl = typeof val === 'string' ? val.trim() : ''
      const at = lines.findIndex((l) => l.includes(JSON.stringify(key)))
      const line = at >= 0 ? at + 1 : firstLine
      const kind = classifyPair(name, webhookUrl)
      if (kind) {
        issues.push({ line, kind, preview: clipRunes(`"${safeLabel(key)}": ${maskRouteValue(webhookUrl)}`, PREVIEW_MAX_RUNES), reason: ISSUE_REASONS[kind] })
      }
      if (kind === undefined || kind === 'invalid_url') entries.push({ name, webhookUrl, line })
    }
    return { entries, issues, json: true }
  }

  if (raw.trim().startsWith('{')) {
    const line = lines.findIndex((l) => l.trim().startsWith('{')) + 1
    issues.push({ line, kind: 'json_fallback', preview: '{…', reason: ISSUE_REASONS.json_fallback })
  }
  lines.forEach((rawLine, index) => {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) return
    const issue = (kind: LineIssueKind) =>
      issues.push({ line: index + 1, kind, preview: maskRouteLine(line), reason: ISSUE_REASONS[kind] })
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) {
      issue('missing_eq')
      return
    }
    const name = line.slice(0, eqIndex).trim()
    const webhookUrl = line.slice(eqIndex + 1).trim()
    const kind = classifyPair(name, webhookUrl)
    if (kind) issue(kind)
    if (kind === undefined || kind === 'invalid_url') entries.push({ name, webhookUrl, line: index + 1 })
  })
  return { entries, issues, json: false }
}

/**
 * Builds the normalized multi-bot routing table from default `targetBot`/`webhookUrl`
 * plus optional `botRoutes`. Matching is case-insensitive while preserving canonical names.
 * `issues` lists the `botRoutes` lines that did not take effect as written (URLs masked).
 */
export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  botRoutes: string
}): {
  defaultRoute: BotRouteEntry
  routes: BotRouteEntry[]
  defaultRouteOverriddenByBotRoutes: boolean
  issues: RouteIssue[]
} {
  const defaultName = params.targetBot.trim() || 'MyBot'
  const defaultUrl = params.webhookUrl.trim()

  const byLower = new Map<string, BotRouteEntry>()
  const defaultRoute: BotRouteEntry = {
    name: defaultName,
    webhookUrl: defaultUrl,
    isDefault: true
  }
  byLower.set(defaultName.toLowerCase(), defaultRoute)
  let defaultRouteOverriddenByBotRoutes = false

  const parsed = parseBotRoutes(params.botRoutes ?? '')
  const issues = [...parsed.issues]
  const fromJson = parsed.json ? true : undefined
  for (const extra of parsed.entries) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) {
      // Allow botRoutes to fill in or override URL for the same bot while keeping default flag.
      issues.push({
        line: extra.line,
        kind: existing.isDefault ? 'overrides_default' : 'duplicate',
        preview: maskRouteLine(`${extra.name}=${extra.webhookUrl}`),
        reason: existing.isDefault
          ? `和默认 Bot ${safeLabel(existing.name)} 同名，已覆盖默认 webhookUrl`
          : `和第 ${existing.line} 行的 ${safeLabel(existing.name)} 重名，以本行为准`
      })
      existing.webhookUrl = extra.webhookUrl
      existing.line = extra.line
      existing.fromJson = fromJson
      if (existing.isDefault) defaultRouteOverriddenByBotRoutes = true
    } else {
      byLower.set(key, {
        name: extra.name,
        webhookUrl: extra.webhookUrl,
        isDefault: false,
        line: extra.line,
        fromJson
      })
    }
  }

  return {
    defaultRoute,
    defaultRouteOverriddenByBotRoutes,
    routes: Array.from(byLower.values()),
    issues: issues.sort((a, b) => a.line - b.line)
  }
}

/** Where a route comes from, for the panel's route table. */
export function routeProvenance(route: BotRouteEntry): string {
  const source =
    route.line === undefined ? undefined : `botRoutes ${route.fromJson ? 'JSON ' : ''}第 ${route.line} 行`
  if (route.isDefault) return source ? `${source}（覆盖默认）` : '默认'
  return source ?? 'botRoutes'
}

/** Lines as written back by the panel: comments kept, broken lines kept as `# 无效（...）：` comments. */
const INVALID_LINE_PREFIX = '# 无效'

const SHORT_REASONS: Partial<Record<RouteIssueKind, string>> = {
  missing_eq: '缺少 =',
  invalid_name: 'Bot 名含空格或非法字符',
  missing_url: '缺少 Webhook 地址'
}

/**
 * Rewrites `botRoutes` as one `BotName=URL` per line (a JSON object is converted). Blank lines
 * and `#` comments are kept as they are; a line that never took effect is kept as a
 * `# 无效（<原因>）：<原文>` comment, so nothing the person wrote is ever dropped silently. The
 * original text stays only in the setting itself: callers must never log it.
 */
function normalizeBotRoutesLines(raw: string): string[] {
  const json = parseJsonRoutes(raw)
  if (json) {
    return Object.entries(json).map(([key, val]) => {
      const name = key.trim()
      const webhookUrl = typeof val === 'string' ? val.trim() : ''
      const kind = classifyPair(name, webhookUrl)
      return kind && kind !== 'invalid_url'
        ? `${INVALID_LINE_PREFIX}（${SHORT_REASONS[kind]}）：${JSON.stringify(key)}: ${JSON.stringify(val)}`
        : `${name}=${webhookUrl}`
    })
  }
  return raw.split(/\r?\n/).map((rawLine) => {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) return line
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) return `${INVALID_LINE_PREFIX}（${SHORT_REASONS.missing_eq}）：${line}`
    const name = line.slice(0, eqIndex).trim()
    const webhookUrl = line.slice(eqIndex + 1).trim()
    const kind = classifyPair(name, webhookUrl)
    return kind && kind !== 'invalid_url' ? `${INVALID_LINE_PREFIX}（${SHORT_REASONS[kind]}）：${line}` : `${name}=${webhookUrl}`
  })
}

function routeLineName(line: string): string | undefined {
  if (!line || line.startsWith('#')) return undefined
  const eqIndex = line.indexOf('=')
  return eqIndex > 0 ? line.slice(0, eqIndex).trim().toLowerCase() : undefined
}

/**
 * Drops every route line named in `names` (case-insensitive) and puts `entry` where the first of
 * them was (appended when none was). Everything else is kept (see `normalizeBotRoutesLines`).
 */
export function rewriteBotRoutes(raw: string, names: readonly string[], entry?: string): string {
  const drop = new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))
  const out: string[] = []
  let placed = entry === undefined
  for (const line of normalizeBotRoutesLines(raw)) {
    const name = routeLineName(line)
    if (name !== undefined && drop.has(name)) {
      if (!placed) {
        out.push(entry!)
        placed = true
      }
      continue
    }
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (!placed) out.push(entry!)
  return out.join('\n')
}

export type RouteSettings = { targetBot: string; webhookUrl: string; botRoutes: string }
export type RouteSettingsPatch = Partial<RouteSettings>
/** A route edit planned against the current settings: the patch to write, or the field to flag. */
export type RouteEditPlan =
  | {
      ok: true
      patch: RouteSettingsPatch
      /**
       * `botRoutes` to write before anything else (set as default): the old default's line is added
       * while the new default's line is still there, so no URL is lost if a later write fails.
       */
      stagedBotRoutes?: string
    }
  | { ok: false; field: 'botName' | 'webhookUrl'; error: string }

/** Never echoes the requested name: it is unchecked panel input. */
const NOT_FOUND_HELP = '找不到这个 Bot，可能已被删除，请刷新后重试。'

function refuse(field: 'botName' | 'webhookUrl', error: string): RouteEditPlan {
  return { ok: false, field, error }
}

/** Only the keys that change. */
function changedOnly(settings: RouteSettings, next: RouteSettingsPatch): RouteSettingsPatch {
  const patch: RouteSettingsPatch = {}
  if (next.targetBot !== undefined && next.targetBot !== settings.targetBot.trim()) patch.targetBot = next.targetBot
  if (next.webhookUrl !== undefined && next.webhookUrl !== settings.webhookUrl.trim()) patch.webhookUrl = next.webhookUrl
  if (next.botRoutes !== undefined && next.botRoutes !== settings.botRoutes) patch.botRoutes = next.botRoutes
  return patch
}

/**
 * Adds a Bot (`originalName` absent: a URL is required) or edits one (rename and/or new URL; an
 * empty URL keeps the current one). Editing the default Bot writes `targetBot` / `webhookUrl` and
 * folds a same-name `botRoutes` override into `webhookUrl`.
 */
export function planUpsertRoute(
  settings: RouteSettings,
  input: { originalName?: string; botName: string; webhookUrl?: string }
): RouteEditPlan {
  const name = typeof input.botName === 'string' ? input.botName.trim() : ''
  if (!isValidBotName(name)) return refuse('botName', BOT_NAME_HELP)
  const url = typeof input.webhookUrl === 'string' ? input.webhookUrl.trim() : ''
  if (url && !isHttpWebhookUrl(url)) return refuse('webhookUrl', WEBHOOK_URL_HELP)

  const { defaultRoute, routes } = resolveBotRoutes(settings)
  const originalName = typeof input.originalName === 'string' ? input.originalName.trim() : ''
  const original = originalName ? findBotRouteByName(routes, originalName) : undefined
  if (originalName && !original) return refuse('botName', NOT_FOUND_HELP)
  const clash = findBotRouteByName(routes, name)
  if (clash && clash !== original) {
    return refuse('botName', clash.isDefault ? `${safeLabel(clash.name)} 是默认 Bot，请换一个名字。` : `已经有名为 ${safeLabel(clash.name)} 的 Bot。`)
  }

  if (original?.isDefault) {
    const nextUrl = url || defaultRoute.webhookUrl
    if (nextUrl && !isHttpWebhookUrl(nextUrl)) return refuse('webhookUrl', WEBHOOK_URL_HELP)
    return {
      ok: true,
      patch: changedOnly(settings, {
        targetBot: name,
        webhookUrl: nextUrl,
        // A same-name override now lives in webhookUrl (or is dropped with the old name).
        botRoutes: original.line !== undefined ? rewriteBotRoutes(settings.botRoutes, [original.name]) : undefined
      })
    }
  }

  const nextUrl = url || original?.webhookUrl || ''
  if (!nextUrl) return refuse('webhookUrl', '新 Bot 需要粘贴它的 Webhook 地址（Orca 自动化卡片上的 Copy URL）。')
  const names = original ? [original.name, name] : [name]
  return { ok: true, patch: changedOnly(settings, { botRoutes: rewriteBotRoutes(settings.botRoutes, names, `${name}=${nextUrl}`) }) }
}

/** Removes a `botRoutes` Bot. The default Bot cannot be removed (make another one default first). */
export function planRemoveRoute(settings: RouteSettings, botName: string): RouteEditPlan {
  const { routes } = resolveBotRoutes(settings)
  const route = typeof botName === 'string' ? findBotRouteByName(routes, botName) : undefined
  if (!route) return refuse('botName', NOT_FOUND_HELP)
  if (route.isDefault) return refuse('botName', '默认 Bot 不能删除：先把另一个 Bot 设为默认。')
  return { ok: true, patch: changedOnly(settings, { botRoutes: rewriteBotRoutes(settings.botRoutes, [route.name]) }) }
}

/**
 * Makes a `botRoutes` Bot the default in one patch: it moves into `targetBot` / `webhookUrl`, and
 * the previous default (with its effective URL) takes its line in `botRoutes`.
 */
export function planSetDefaultRoute(settings: RouteSettings, botName: string): RouteEditPlan {
  const { defaultRoute, routes } = resolveBotRoutes(settings)
  const target = typeof botName === 'string' ? findBotRouteByName(routes, botName) : undefined
  if (!target) return refuse('botName', NOT_FOUND_HELP)
  if (target.isDefault) return { ok: true, patch: {} }
  if (!isHttpWebhookUrl(target.webhookUrl)) {
    return refuse('webhookUrl', `${safeLabel(target.name)} 的地址不是 HTTP(S)，先粘贴正确的 Webhook 地址再设为默认。`)
  }
  const previous = defaultRoute.webhookUrl ? `${defaultRoute.name}=${defaultRoute.webhookUrl}` : undefined
  const staged = previous ? rewriteBotRoutes(settings.botRoutes, [defaultRoute.name], previous) : undefined
  return {
    ok: true,
    patch: changedOnly(settings, {
      targetBot: target.name,
      webhookUrl: target.webhookUrl,
      botRoutes: rewriteBotRoutes(settings.botRoutes, [target.name, defaultRoute.name], previous)
    }),
    ...(staged !== undefined && staged !== settings.botRoutes ? { stagedBotRoutes: staged } : {})
  }
}

/**
 * Feishu Card 2.0 `text_tag` colors used to tell Bots apart. None of them is a status color
 * (blue / wathet / green / red / yellow / orange carry request state on the card header).
 */
export const BOT_TAG_COLORS = ['indigo', 'violet', 'turquoise', 'lime'] as const
export type BotTagColor = (typeof BOT_TAG_COLORS)[number]

/**
 * Deterministic Bot tag color: the default Bot is always `indigo`; extra `botRoutes` entries take
 * `violet`, `turquoise`, `lime` in their configured order (cycling). Unknown names get `indigo`.
 */
export function botTagColor(routes: readonly BotRouteEntry[], botName: string): BotTagColor {
  const target = botName.trim().toLowerCase()
  const extras = routes.filter((r) => !r.isDefault)
  const index = extras.findIndex((r) => r.name.toLowerCase() === target)
  if (index < 0) return 'indigo'
  const palette = BOT_TAG_COLORS.slice(1)
  return palette[index % palette.length]
}

export function findBotRouteByName(
  routes: readonly BotRouteEntry[],
  candidateName: string
): BotRouteEntry | undefined {
  const target = candidateName.trim().toLowerCase()
  if (!target) return undefined
  return routes.find((r) => r.name.toLowerCase() === target)
}

/** One allowlisted Feishu group; `webhookUrl` (optional) replaces the default Bot's webhook for it. */
export interface AllowedGroupEntry {
  chatId: string
  webhookUrl?: string
}

/** A `scheme://…` run up to the next whitespace (commas and `;` inside a URL included). */
const URL_RUN_RE = /[a-z][a-z0-9+.-]*:\/\/\S*/gi
/** Characters no chat_id has but URLs, paths and their wrappers do (quotes, brackets, `:`, `/`). */
const NOT_CHAT_ID_RE = /[\s/\\:"'`<>()[\]{}“”‘’「」『』]/

/**
 * A chat_id candidate: anything shaped like a URL, a path, or a quoted/bracketed value is refused,
 * so a webhook pasted without `=` (bare, "quoted" or <bracketed>) is never shown or used as one.
 */
function isChatIdToken(token: string): boolean {
  return token.length > 0 && !NOT_CHAT_ID_RE.test(token)
}

/**
 * Parses `allowedChatIds`. Every line is either a list of chat_ids (`oc_a, oc_b` / `oc_a oc_b`,
 * the original format) or one `oc_xxx = https://<webhook url>` pair that sends that group's
 * default-Bot messages to its own Orca automation. `#` starts a comment line. The first `=` splits
 * a pair, so query strings in the URL are kept. Later lines win for a repeated chat_id; a plain id
 * never drops a URL given for the same group on another line.
 */
export function parseAllowedGroups(raw: string): AllowedGroupEntry[] {
  const byId = new Map<string, AllowedGroupEntry>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq > 0) {
      const chatId = line.slice(0, eq).trim()
      const webhookUrl = line.slice(eq + 1).trim()
      // A pair needs exactly one chat_id on the left; anything else is not a valid entry.
      if (!isChatIdToken(chatId) || /[,;]/.test(chatId)) continue
      byId.set(chatId, webhookUrl ? { chatId, webhookUrl } : { chatId, webhookUrl: byId.get(chatId)?.webhookUrl })
      continue
    }
    // A URL here is a webhook missing its `=`: drop it whole before splitting, so no fragment of it
    // (e.g. after a comma inside the URL) can become a chat_id either.
    for (const token of line.replace(URL_RUN_RE, ' ').split(/[\s,;]+/)) {
      const chatId = token.trim()
      if (!isChatIdToken(chatId)) continue
      if (!byId.has(chatId)) byId.set(chatId, { chatId })
    }
  }
  return Array.from(byId.values()).map((entry) => (entry.webhookUrl ? entry : { chatId: entry.chatId }))
}

/**
 * Routing table for one conversation: in a group with its own webhook, the default Bot (and only
 * the default Bot) is reached through that URL; `/<OtherBot>` routes keep their `botRoutes` URLs.
 */
export function routesForChat(
  base: { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] },
  groupWebhookUrl: string | undefined
): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const override = groupWebhookUrl?.trim()
  if (!override) return base
  const defaultRoute: BotRouteEntry = { ...base.defaultRoute, webhookUrl: override }
  return {
    defaultRoute,
    routes: base.routes.map((route) => (route.isDefault ? defaultRoute : route))
  }
}

/** Appends `chatId` to an `allowedChatIds` value as its own line (no-op when already listed). */
export function appendAllowedChatId(raw: string, chatId: string): string {
  const id = chatId.trim()
  if (!id || parseAllowedGroups(raw).some((g) => g.chatId === id)) return raw
  const base = raw.replace(/\s+$/, '')
  return base ? `${base}\n${id}` : id
}

export function summarizeBotRoutes(
  routes: readonly BotRouteEntry[],
  verifiedAt: (route: BotRouteEntry) => string | undefined = () => undefined
): BotRouteSummary[] {
  return routes.map((r) => {
    const url = r.webhookUrl.trim()
    const summary: BotRouteSummary = {
      name: r.name,
      webhookConfigured: url.length > 0,
      webhookUrlPreview: maskWebhookUrl(r.webhookUrl),
      isDefault: r.isDefault,
      provenance: routeProvenance(r)
    }
    if (url && !isHttpWebhookUrl(url)) summary.webhookInvalid = true
    const at = url ? verifiedAt(r) : undefined
    if (at) summary.verifiedAt = at
    return summary
  })
}
