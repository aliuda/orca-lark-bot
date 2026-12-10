import type { BotTagColor } from '../routes'
import type { ProgressEntry } from '../types'
import { truncateRunes } from './message-content'

/**
 * Upper bound for the whole serialized card (UTF-8 bytes). Feishu rejects card content above
 * 30 KB on send / reply / patch; the margin covers request envelope differences.
 */
export const MAX_CARD_BYTES = 28 * 1024
/** Display cap for the (user-configurable) bot name on cards. */
export const MAX_BOT_NAME_RUNES = 64
export const CARD_TEXT_LIMITS = {
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const

/** `config.summary.content` cap: the chat-list / notification preview line (plugin rule). */
export const SUMMARY_MAX_RUNES = 40
/** Bot color for cards whose caller does not resolve one (matches the default Bot's color). */
export const DEFAULT_BOT_COLOR: BotTagColor = 'indigo'

/** One-screen reading thresholds; everything beyond them goes into a collapsed `collapsible_panel`. */
export const FOLD_LIMITS = {
  /** Body longer than this (runes) or `bodyLines` shows only its lead paragraph first. */
  bodyRunes: 600,
  bodyLines: 12,
  /** Lead paragraph cap (runes); never cut inside a fenced code block. */
  leadRunes: 300,
  /** A fenced code block longer than this never appears on the first screen. */
  codeBlockLines: 15,
  /** Progress steps on the first screen (latest first-screen steps; older ones are folded). */
  visibleSteps: 3,
  /** Per-step cap on the first screen. */
  stepRunes: 80,
  /** Per-step cap inside the folded "older steps" panel. */
  foldedStepRunes: 300,
  /** Quoted original request longer than this is folded. */
  quoteRunes: 60,
  /** Request / answer headline in a card header title. */
  titleRunes: 24
} as const

const encoder = new TextEncoder()

/** UTF-8 byte length of the JSON-serialized value. */
export function jsonByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including the `…` marker) on code-point boundaries. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (encoder.encode(text).length <= maxBytes) return text
  const budget = Math.max(0, maxBytes - 3) // `…` is 3 bytes
  let used = 0
  let out = ''
  for (const rune of text) {
    const size = encoder.encode(rune).length
    if (used + size > budget) break
    used += size
    out += rune
  }
  return `${out}…`
}

/**
 * Renders a card around one variable-size body text and shrinks only that text until the whole
 * serialized card (header, source block, footer, AppLink included) fits `MAX_CARD_BYTES`.
 */
function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  let body = text
  let card = render(body)
  for (let i = 0; i < 4; i++) {
    const over = jsonByteLength(card) - MAX_CARD_BYTES
    if (over <= 0) break
    // Each removed source byte removes at least one serialized byte (JSON never shrinks text).
    // A cut inside a fenced block is closed again so the folded rest still renders as code.
    body = closeOpenFence(truncateUtf8(body, Math.max(0, encoder.encode(body).length - over - 16)))
    card = render(body)
  }
  return card
}

/**
 * Renders a card from several variable texts and, while it is over `MAX_CARD_BYTES`, shortens them
 * in the given priority order (each by the remaining overflow). Everything else (buttons, links,
 * callback values) is rendered unchanged.
 */
export function fitCardTexts(texts: readonly string[], render: (texts: string[]) => Record<string, unknown>): Record<string, unknown> {
  const current = [...texts]
  let card = render(current)
  for (let i = 0; i < current.length; i++) {
    for (let pass = 0; pass < 4; pass++) {
      const over = jsonByteLength(card) - MAX_CARD_BYTES
      if (over <= 0) return card
      const bytes = encoder.encode(current[i]).length
      if (bytes <= 3) break
      current[i] = closeOpenFence(truncateUtf8(current[i], Math.max(0, bytes - over - 16)))
      card = render(current)
    }
  }
  return card
}

function runeCount(text: string): number {
  return Array.from(text).length
}

/** Code-point safe (never splits a surrogate pair). */
function truncate(text: string, maxRunes: number): string {
  return truncateRunes(text.trim(), maxRunes)
}

/** `truncate` for a markdown body: a code block cut open by the limit is closed again. */
function truncateMarkdown(text: string, maxRunes: number): string {
  return closeOpenFence(truncate(text, maxRunes))
}

// ---- Summary / headline helpers --------------------------------------------------------------

/** Feishu ids and plugin ids that must never reach a summary or a header title. */
const ID_RE = /\b(?:req|ntf|ou|on|oc|om|omt)_[\w-]+/g
const URL_RE = /https?:\/\/\S+/gi

/** Inline text with markup, URLs and ids removed (one line, whitespace collapsed). */
export function plainInline(text: string): string {
  return text
    .replace(/<text_tag[^>]*>([\s\S]*?)<\/text_tag>/gi, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(URL_RE, ' ')
    .replace(ID_RE, ' ')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Human-readable headline of a markdown text: the first sentence of the first prose line (code
 * blocks, markup, URLs and Feishu / request ids removed), at most `maxRunes`.
 */
export function headline(text: string, maxRunes: number): string {
  let open: Fence = null
  for (const rawLine of text.split(/\r?\n/)) {
    // Code blocks are never a headline.
    const wasOpen = open
    open = nextFence(open, rawLine)
    if (wasOpen || open) continue
    let line = plainInline(rawLine.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, ''))
    const end = line.search(/[。！？!?]|\.(?:\s|$)/)
    if (end > 0) line = line.slice(0, end)
    line = line.replace(/[\s:：,，;；、-]+$/, '').trim()
    if (line) return truncateRunes(line, maxRunes)
  }
  return ''
}

/**
 * `config.summary.content`: `<head><headline>` capped at `SUMMARY_MAX_RUNES`, never carrying a
 * request id, URL or open_id. `head` is e.g. `[已完成] Rotta：`; the headline is the first
 * candidate with prose left after sanitizing, else the constant `label`.
 */
export function cardSummary(head: string, candidates: readonly string[], label: string): string {
  const cleanHead = plainInline(head).replace(/：\s+$/, '：')
  const room = Math.max(4, SUMMARY_MAX_RUNES - runeCount(cleanHead))
  // A constant label when no candidate has prose left: raw text could carry a URL or id.
  let text = label
  for (const candidate of candidates) {
    const line = headline(candidate, room)
    if (line) {
      text = line
      break
    }
  }
  return truncateRunes(`${cleanHead}${text}`, SUMMARY_MAX_RUNES)
}

/** Bot name as shown in summaries (short; markup and ids stripped). */
function summaryBotName(botName: string): string {
  return truncateRunes(plainInline(botName), 12)
}

// ---- Shared card building blocks ------------------------------------------------------------

/** Header `text_tag` with the Bot name in its route color (`header.text_tag_list` entry). */
export function botHeaderTag(botName: string, color: BotTagColor | undefined): Record<string, unknown> {
  return {
    tag: 'text_tag',
    text: { tag: 'plain_text', content: truncate(botName, MAX_BOT_NAME_RUNES) },
    color: color ?? DEFAULT_BOT_COLOR
  }
}

/** Inline markdown Bot tag for header-less (compact) cards: `<text_tag color='violet'>Rotta</text_tag>`. */
export function botInlineTag(botName: string, color: BotTagColor | undefined): string {
  const name = truncate(botName, MAX_BOT_NAME_RUNES).replace(/[<>]/g, (c) => (c === '<' ? '‹' : '›'))
  return `<text_tag color='${color ?? DEFAULT_BOT_COLOR}'>${name}</text_tag>`
}

/** Collapsed `collapsible_panel` (Card JSON 2.0). Never put a `form` inside it (Feishu rule). */
export function collapsiblePanel(title: string, elements: Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'markdown', content: `<font color="grey">${title}</font>` },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180
    },
    elements
  }
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

/** `3 分 12 秒`, `45 秒`, `1 小时 5 分`. */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec < 60) return `${totalSec} 秒`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec ? `${min} 分 ${sec} 秒` : `${min} 分钟`
  const hours = Math.floor(min / 60)
  const restMin = min % 60
  return restMin ? `${hours} 小时 ${restMin} 分` : `${hours} 小时`
}

type Fence = { char: string; len: number } | null

/**
 * Fence state after `line` (CommonMark-lite): a run of 3+ backticks / tildes opens a block; only
 * the same character, at least as long and without an info string, closes it.
 */
function nextFence(open: Fence, line: string): Fence {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, '')) // CRLF text: `.` never matches `\r`
  if (!m) return open
  if (!open) return { char: m[1][0], len: m[1].length }
  return m[1][0] === open.char && m[1].length >= open.len && !m[2].trim() ? null : open
}

/** Closes a fenced code block left open at the end of `text` (e.g. after byte truncation). */
export function closeOpenFence(text: string): string {
  let open: Fence = null
  for (const line of text.split('\n')) open = nextFence(open, line)
  return open ? `${text}\n${open.char.repeat(open.len)}` : text
}

const LINK_RE = /!?\[[^\]\n]*\]\([^)\n]*\)/g

/** Moves a cut position out of a `[label](url)` link (to the link start) so links never split. */
function linkSafeCut(text: string, cut: number): number {
  for (const m of text.matchAll(LINK_RE)) {
    if (m.index < cut && cut < m.index + m[0].length) return m.index
  }
  return cut
}

/**
 * Prefix of `text` with at most `maxRunes`, preferring a sentence end and never inside a link;
 * `cut` = a mid-sentence cut. An empty lead means no safe break fits (the text folds intact).
 */
function cutProse(text: string, maxRunes: number): { lead: string; cut: boolean } {
  const runes = Array.from(text)
  if (runes.length <= maxRunes) return { lead: text, cut: false }
  const candidate = runes.slice(0, maxRunes).join('')
  let best = -1
  const re = /[。！？!?\n]|\.(?=\s)/g
  for (let m = re.exec(candidate); m; m = re.exec(candidate)) best = m.index + m[0].length
  const sentence = best >= Math.floor(candidate.length / 3)
  const end = linkSafeCut(text, sentence ? best : candidate.length)
  return { lead: text.slice(0, end), cut: !(sentence && end === best) }
}

/**
 * First-screen lead of a markdown text: the first paragraph (blank-line separated, at most
 * `leadLines` lines when given, ≤ `leadRunes`). It never ends inside a fenced code block or a link;
 * a code block that is open, longer than `codeBlockLines`, or over the cap keeps only the prose
 * before it. The lead is always a prefix of `text`.
 */
export function markdownLead(text: string, limits: { leadRunes: number; leadLines?: number }): { lead: string; cut: boolean } {
  let offset = 0
  let open: Fence = null
  let firstFenceAt = -1
  let fenceLines = 0
  let longFence = false
  let end = text.length
  let count = 0
  for (const line of text.split('\n')) {
    const wasOpen = open
    open = nextFence(open, line)
    if (!wasOpen && open) {
      if (firstFenceAt < 0) firstFenceAt = offset
      fenceLines = 0
    } else if (wasOpen && open) {
      if (++fenceLines > FOLD_LIMITS.codeBlockLines) longFence = true
    } else if (!wasOpen && !line.trim() && text.slice(0, offset).trim()) {
      end = offset
      break
    }
    offset += line.length + 1
    if (limits.leadLines && ++count >= limits.leadLines) {
      end = Math.min(text.length, offset - 1)
      break
    }
  }
  let lead = text.slice(0, end)
  if (firstFenceAt >= 0 && firstFenceAt < lead.length && (open || longFence || runeCount(lead) > limits.leadRunes)) {
    // Keep only the prose before the code block; the block itself is folded whole.
    lead = text.slice(0, firstFenceAt)
  }
  let cut = false
  if (runeCount(lead) > limits.leadRunes) ({ lead, cut } = cutProse(lead, limits.leadRunes))
  return { lead: lead.trimEnd(), cut: cut && lead.trim().length > 0 }
}

/**
 * Splits a long body into a first-screen lead and the folded rest (see `markdownLead`). Returns
 * null when the body fits one screen.
 */
export function splitLead(
  text: string,
  limits: { bodyRunes: number; bodyLines: number; leadRunes: number } = FOLD_LIMITS
): { lead: string; rest: string; cut: boolean } | null {
  if (runeCount(text) <= limits.bodyRunes && text.split('\n').length <= limits.bodyLines) return null
  const { lead, cut } = markdownLead(text, limits)
  const rest = text.slice(lead.length).trim()
  if (!rest) return null
  return { lead, rest, cut }
}

/** Markdown body with the one-screen fold applied (`展开全文（约 N 字）`). */
export function foldedMarkdown(text: string, panelTitle?: (totalRunes: number) => string): Record<string, unknown>[] {
  const split = splitLead(text)
  if (!split) return [{ tag: 'markdown', content: text }]
  const title = (panelTitle ?? ((n: number) => `展开全文（约 ${formatCount(n)} 字）`))(runeCount(text))
  const elements: Record<string, unknown>[] = []
  if (split.lead.trim()) elements.push({ tag: 'markdown', content: split.cut ? `${split.lead}…` : split.lead })
  elements.push(collapsiblePanel(title, [{ tag: 'markdown', content: split.rest }]))
  return elements
}

/** Puts `prefix` on the first line of the first markdown element (own line before block syntax). */
function prependToFirstMarkdown(elements: Record<string, unknown>[], prefix: string): Record<string, unknown>[] {
  const first = elements[0]
  if (!first || first.tag !== 'markdown' || typeof first.content !== 'string') {
    return [{ tag: 'markdown', content: prefix }, ...elements]
  }
  const body = first.content
  const blockStart = /^\s*(?:```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/.test(body)
  return [{ ...first, content: `${prefix}${blockStart ? '\n' : ' '}${body}` }, ...elements.slice(1)]
}

export type CardStage = 'received' | 'processing' | 'completed' | 'failed' | 'timeout'

export interface PrivateGroupSource {
  chatId: string
  chatName?: string
  domain: string
}

export interface BuildProgressCardParams {
  stage: CardStage
  botName: string
  requestId: string
  promptPreview: string
  progressHistory?: readonly ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Optional grey note shown above the body (e.g. late delivery after timeout). */
  note?: string
  /** Set for group requests answered in the Owner DM: adds a source note + jump-back button. */
  source?: PrivateGroupSource
  /**
   * Compact reply (no header): used for group answers chosen by the Bot (inline quick answers and
   * replies inside a thread), so they read like ordinary messages rather than status cards.
   */
  compact?: boolean
  /** Bot `text_tag` color (`botTagColor` in routes.ts); defaults to `indigo`. */
  botColor?: BotTagColor
  /** Time since the request started (to now, or to completion): shown in the header subtitle. */
  elapsedMs?: number
}

/**
 * Feishu / Lark AppLink (`/client/chat/open?openChatId=`) that opens a chat by `chat_id`
 * in the desktop or mobile client.
 */
export function buildChatAppLink(domain: string, chatId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
}

/** `template` carries request state only (never a Bot color); `label` leads the header title. */
const STAGE_META: Record<CardStage, { label: string; template: string; badge: string; summaryTag: string }> = {
  received: { label: '已收到', template: 'wathet', badge: 'QUEUED', summaryTag: '[处理中]' },
  processing: { label: '处理中', template: 'blue', badge: 'WORKING', summaryTag: '[处理中]' },
  completed: { label: '已完成', template: 'green', badge: 'DONE', summaryTag: '[已完成]' },
  failed: { label: '失败', template: 'red', badge: 'FAILED', summaryTag: '[失败]' },
  timeout: { label: '还没等到回复', template: 'yellow', badge: 'TIMEOUT', summaryTag: '[超时]' }
}

/** Source note + AppLink jump-back button shown on cards delivered privately to the Owner DM. */
export function privateGroupSourceElements(source: PrivateGroupSource): Record<string, unknown>[] {
  const name = truncate(source.chatName?.replace(/\s+/g, ' ').trim() || '白名单群聊', 120)
  return [
    {
      tag: 'div',
      text: { tag: 'plain_text', content: `来源：${name} · 私密回复，仅在 Owner 私聊中可见` }
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '回到来源群聊' },
      type: 'default',
      size: 'small',
      behaviors: [{ type: 'open_url', default_url: buildChatAppLink(source.domain, source.chatId) }]
    }
  ]
}

/** Minimal card for a private guard notice (e.g. empty prompt) sent to the Owner DM. */
export function buildNoticeCard(text: string, source: PrivateGroupSource): Record<string, unknown> {
  // Plugin system notices never impersonate a Bot: no Bot tag, summary attributed to the assistant.
  const summary = cardSummary('Orca 助手：', [text], '提示')
  return fitCard(truncate(text, 2000), (content) => ({
    schema: '2.0',
    config: { update_multi: true, summary: { content: summary } },
    body: { elements: [{ tag: 'markdown', content }, ...privateGroupSourceElements(source)] }
  }))
}

function stepLine(entry: ProgressEntry, maxRunes: number): string {
  const stage = entry.stage?.trim() ? truncate(entry.stage, CARD_TEXT_LIMITS.progressStage) : ''
  const text = truncate(entry.text, maxRunes)
  return stage ? `- **${stage}**：${text}` : `- ${text}`
}

/** Grey run-details lines (request id + progress trace): kept out of the first screen. */
function runDetailsPanel(lines: string[]): Record<string, unknown> {
  return collapsiblePanel('运行详情', [{ tag: 'markdown', content: `<font color="grey">${lines.join('\n')}</font>` }])
}

function stageSubtitle(params: BuildProgressCardParams, history: readonly ProgressEntry[]): string {
  const elapsed = params.elapsedMs !== undefined && Number.isFinite(params.elapsedMs) ? formatDuration(params.elapsedMs) : ''
  switch (params.stage) {
    case 'received':
      return '已派发，等待开工'
    case 'processing': {
      const latest = history.at(-1)?.stage?.trim()
      return [elapsed && `已用 ${elapsed}`, latest && truncate(latest, 20)].filter(Boolean).join(' · ')
    }
    case 'completed':
      return elapsed ? `用时 ${elapsed}` : ''
    case 'failed':
      return elapsed ? `用时 ${elapsed} · 已停止` : '已停止'
    case 'timeout':
      return `${elapsed ? `已等 ${elapsed} · ` : ''}原来那轮可能仍在跑`
  }
}

/**
 * Builds a Feishu Interactive Card (JSON 2.0) for each stage of the Bot request lifecycle.
 * Full cards: conclusion-first title, meta subtitle, Bot `text_tag`, status color; request id and
 * trace live in a collapsed 运行详情 panel. Compact cards: an inline Bot tag on the first line.
 */
export function buildStageCard(input: BuildProgressCardParams): Record<string, unknown> {
  // Bound configurable metadata before fitting the body: the bot name repeats in header, summary
  // and run details, and must not be able to exhaust the card byte budget on its own.
  const params = { ...input, botName: truncate(input.botName, MAX_BOT_NAME_RUNES) }
  const meta = STAGE_META[params.stage]
  const history = (params.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries)
  const bot = summaryBotName(params.botName)
  const requestHeadline = headline(params.promptPreview, FOLD_LIMITS.titleRunes)
  const prompt = truncate(params.promptPreview, CARD_TEXT_LIMITS.prompt)

  let summary: string
  if (params.stage === 'completed') {
    const answer = params.finalAnswer ?? ''
    summary = params.compact
      ? cardSummary(`${bot}：`, [answer, params.promptPreview], '处理完成')
      : cardSummary(`${meta.summaryTag} ${bot}：`, [answer, params.promptPreview], '处理完成')
  } else if (params.stage === 'timeout') {
    summary = cardSummary(`${meta.summaryTag} ${bot} 还没回复：`, [params.promptPreview], '你的请求')
  } else {
    summary = cardSummary(`${meta.summaryTag} ${bot}：`, [params.promptPreview], meta.label)
  }

  // The one variable-size text that `fitCard` may shrink, plus how to render it.
  let mainText = ''
  let renderMain: (text: string) => Record<string, unknown>[]
  if (params.stage === 'received') {
    renderMain = () => {
      const intro = { tag: 'markdown', content: '已接收请求，正在派发处理…' }
      if (!prompt) return [intro]
      if (runeCount(prompt) <= FOLD_LIMITS.quoteRunes) return [{ ...intro, content: `${intro.content}\n> ${prompt}` }]
      return [intro, collapsiblePanel(`原始请求（约 ${formatCount(runeCount(prompt))} 字）`, [{ tag: 'markdown', content: `> ${prompt}` }])]
    }
  } else if (params.stage === 'processing') {
    renderMain = () => {
      if (history.length === 0) {
        return [{ tag: 'markdown', content: `**当前进展**\n- 已交由 **${params.botName}** 推进中，等待阶段汇报…` }]
      }
      const visible = history.slice(-FOLD_LIMITS.visibleSteps)
      const older = history.slice(0, history.length - visible.length)
      const elements: Record<string, unknown>[] = [
        { tag: 'markdown', content: `**当前进展**\n${visible.map((e) => stepLine(e, FOLD_LIMITS.stepRunes)).join('\n')}` }
      ]
      if (older.length > 0) {
        elements.push(
          collapsiblePanel(`更早的 ${older.length} 步`, [
            { tag: 'markdown', content: older.map((e) => stepLine(e, FOLD_LIMITS.foldedStepRunes)).join('\n') }
          ])
        )
      }
      return elements
    }
  } else if (params.stage === 'completed') {
    mainText = truncateMarkdown(params.finalAnswer?.trim() || '（Bot 已完成处理，但未返回正文）', CARD_TEXT_LIMITS.answer)
    renderMain = (text) => foldedMarkdown(text)
  } else if (params.stage === 'timeout') {
    mainText = truncateMarkdown(
      params.errorMessage?.trim() ||
        `等待 **${params.botName}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。`,
      CARD_TEXT_LIMITS.error
    )
    renderMain = (text) => foldedMarkdown(text, (n) => `完整说明（约 ${formatCount(n)} 字）`)
  } else {
    mainText = `**执行出错**：${truncateMarkdown(params.errorMessage?.trim() || '未知错误', CARD_TEXT_LIMITS.error)}`
    renderMain = (text) => foldedMarkdown(text, (n) => `完整错误（约 ${formatCount(n)} 字）`)
  }

  return fitCard(mainText, (text) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({ tag: 'markdown', content: `<font color="grey">${truncate(params.note, 300)}</font>` })
    }
    const main = renderMain(text)
    if (params.compact) {
      // Header-less reply: the Bot tag leads the first line; no request id noise.
      const status = params.stage === 'completed' ? '' : ` <font color="grey">${meta.label}</font>`
      elements.push(...prependToFirstMarkdown(main, `${botInlineTag(params.botName, params.botColor)}${status}`))
    } else {
      elements.push(...main)
    }
    if (params.source) {
      elements.push(...privateGroupSourceElements(params.source))
    }
    const config = { update_multi: true, summary: { content: summary } }
    if (params.compact) {
      return { schema: '2.0', config, body: { elements } }
    }
    const trace = params.stage === 'processing' ? [] : history.map((e) => stepLine(e, FOLD_LIMITS.stepRunes))
    elements.push(
      runDetailsPanel([`Bot: ${params.botName} · Request: \`${params.requestId}\` · Status: ${meta.badge}`, ...trace])
    )
    const subtitle = stageSubtitle(params, history)
    return {
      schema: '2.0',
      config,
      header: {
        template: meta.template,
        title: { tag: 'plain_text', content: requestHeadline ? `${meta.label} · ${requestHeadline}` : meta.label },
        ...(subtitle ? { subtitle: { tag: 'plain_text', content: subtitle } } : {}),
        text_tag_list: [botHeaderTag(params.botName, params.botColor)]
      },
      body: { elements }
    }
  })
}

/**
 * The timeout card, settled in place once a late result arrived (posted as the next message): a
 * short pointer instead of a stale 「还没等到回复」 above a 「已完成」 card.
 */
export function buildLateSettledCard(params: {
  outcome: 'completed' | 'failed'
  botName: string
  requestId: string
  promptPreview: string
  /** How long after the timeout the result arrived. */
  lateByMs?: number
  compact?: boolean
  botColor?: BotTagColor
  source?: PrivateGroupSource
}): Record<string, unknown> {
  const botName = truncate(params.botName, MAX_BOT_NAME_RUNES)
  const done = params.outcome === 'completed'
  const status = done ? '已完成' : '处理失败'
  const pointer = done ? '结果见下一条 ↓' : '详情见下一条 ↓'
  const late = params.lateByMs !== undefined && params.lateByMs >= 1000 ? `晚到 ${formatDuration(params.lateByMs)}` : '晚到'
  const summary = cardSummary(`[${done ? '已完成' : '失败'}] ${summaryBotName(botName)}：`, [params.promptPreview], status)
  const config = { update_multi: true, summary: { content: summary } }
  if (params.compact) {
    return {
      schema: '2.0',
      config,
      body: {
        elements: [{ tag: 'markdown', content: `${botInlineTag(botName, params.botColor)} <font color="grey">${late} · ${status}，${pointer}</font>` }]
      }
    }
  }
  const requestHeadline = headline(params.promptPreview, FOLD_LIMITS.titleRunes)
  return {
    schema: '2.0',
    config,
    header: {
      template: done ? 'green' : 'red',
      title: { tag: 'plain_text', content: `${late} · ${status}${requestHeadline ? ` · ${requestHeadline}` : ''}` },
      subtitle: { tag: 'plain_text', content: pointer },
      text_tag_list: [botHeaderTag(botName, params.botColor)]
    },
    body: {
      elements: [
        { tag: 'markdown', content: `${late} · ${status}，${pointer}` },
        runDetailsPanel([`Bot: ${botName} · Request: \`${params.requestId}\` · Status: ${done ? 'DONE' : 'FAILED'} (LATE)`]),
        ...(params.source ? privateGroupSourceElements(params.source) : [])
      ]
    }
  }
}

/**
 * Builds the card for a proactive Bot -> Feishu push (`lark_bridge_notify`), styled like the
 * final-answer card so async results read the same as synchronous ones.
 */
export function buildNotifyCard(params: {
  botName: string
  notifyId: string
  text: string
  /** No header: a message inside a thread (e.g. the thread intro). */
  compact?: boolean
  /** Bot `text_tag` color (`botTagColor` in routes.ts); defaults to `indigo`. */
  botColor?: BotTagColor
  source?: PrivateGroupSource
}): Record<string, unknown> {
  const botName = truncate(params.botName, MAX_BOT_NAME_RUNES)
  const summary = cardSummary(`${summaryBotName(botName)}：`, [params.text], '新消息')
  const config = { update_multi: true, summary: { content: summary } }
  const text = truncateMarkdown(params.text, CARD_TEXT_LIMITS.answer)
  if (params.compact) {
    return fitCard(text, (body) => ({
      schema: '2.0',
      config,
      body: { elements: prependToFirstMarkdown(foldedMarkdown(body), botInlineTag(botName, params.botColor)) }
    }))
  }
  const title = headline(params.text, FOLD_LIMITS.titleRunes) || `${botName} 的消息`
  return fitCard(text, (body) => ({
    schema: '2.0',
    config,
    header: {
      // Notify is not a status: neutral template, the Bot color lives in the tag.
      template: 'default',
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: '主动推送' },
      text_tag_list: [botHeaderTag(botName, params.botColor)]
    },
    body: {
      elements: [
        ...foldedMarkdown(body),
        runDetailsPanel([`Bot: ${botName} · Notify: \`${params.notifyId}\` · Status: NOTIFY`]),
        ...(params.source ? privateGroupSourceElements(params.source) : [])
      ]
    }
  }))
}
