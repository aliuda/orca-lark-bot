import type { BotTagColor } from '../routes'
import type { ProgressEntry } from '../types'
import { clipMarkdown, headlineLines, layoutMarkdown, READING_POLICIES, startsBlock, trimBlankLines, type ReadingPolicy } from './card-markdown'
import { truncateRunes } from './message-content'

export { READING_POLICIES }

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
  ...READING_POLICIES.smart,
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

type Card = Record<string, unknown>

/** Count nested components too, including columns, their children and panel chrome. */
function elementCount(node: unknown): number {
  if (!node || typeof node !== 'object') return 0
  return Object.values(node).reduce<number>((n, child) => n + elementCount(child), 'tag' in node ? 1 : 0)
}

function fits(card: Card): boolean {
  return jsonByteLength(card) <= MAX_CARD_BYTES && elementCount(card) <= 200
}

function fitCard(text: string, render: (body: string, kpis: boolean) => Card): Card {
  const card = render(text, true)
  // Decorative columns must give way before any user content.
  return fits(card) ? card : fitCardTexts([text], ([body]) => render(body, false))
}

/** Shrink variable texts in priority order. Never shorten buttons, links or callback values. */
export function fitCardTexts(texts: readonly string[], render: (texts: string[]) => Card): Card {
  const current = [...texts]
  let card = render(current)
  for (let i = 0; i < current.length; i++) {
    while (true) {
      if (fits(card)) return card
      const bytes = encoder.encode(current[i]).length
      if (bytes <= 3) break
      const over = jsonByteLength(card) - MAX_CARD_BYTES
      // If only the element limit is exceeded, remove enough whole blocks to make progress.
      const budget = over > 0 ? bytes - over - 16 : Math.floor(bytes * 0.8)
      current[i] = clipMarkdown(current[i], budget, true)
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
  for (const rawLine of headlineLines(text)) {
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

function foldedMarkdown(text: string, kpis: boolean, reading: ReadingPolicy = READING_POLICIES.smart): Card[] {
  const { lead, rest } = layoutMarkdown(text, reading, { kpis })
  if (rest.length) lead.push(collapsiblePanel('更多细节', rest))
  return lead
}

/** Puts `prefix` on the first line of the first markdown element (own line before block syntax). */
function prependToFirstMarkdown(elements: Record<string, unknown>[], prefix: string): Record<string, unknown>[] {
  const first = elements[0]
  if (!first || first.tag !== 'markdown' || typeof first.content !== 'string') {
    return [{ tag: 'markdown', content: prefix }, ...elements]
  }
  const body = first.content
  const blockStart = startsBlock(body)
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
  reading?: ReadingPolicy
  /** Time since the request started (to now, or to completion): shown in diagnostics on completion. */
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
function appendDiagnostics(elements: Card[], lines: string[], tail?: Card): void {
  const details = { tag: 'markdown', content: `<font color="grey">${lines.join('\n')}</font>` }
  if (tail?.tag === 'collapsible_panel' && Array.isArray(tail.elements)) tail.elements.push(details)
  else elements.push(collapsiblePanel('运行详情', [details]))
}

function stageSubtitle(params: BuildProgressCardParams): string {
  const elapsed = params.elapsedMs !== undefined && Number.isFinite(params.elapsedMs) ? formatDuration(params.elapsedMs) : ''
  switch (params.stage) {
    case 'received':
    case 'completed':
      return ''
    case 'processing':
      return elapsed ? `已用 ${elapsed}` : ''
    case 'failed':
      return elapsed ? `用时 ${elapsed} · 已停止` : '已停止'
    case 'timeout':
      return `${elapsed ? `已等 ${elapsed} · ` : ''}原来那轮可能仍在跑`
  }
}

/**
 * Builds a Feishu Interactive Card (JSON 2.0) for each stage of the Bot request lifecycle.
 * Full cards keep the request subject, status color and Bot tag. Diagnostics share the folded
 * tail when present. Compact cards use an inline Bot tag and omit diagnostics.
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
  let renderMain: (text: string, kpis: boolean) => Card[]
  if (params.stage === 'received') {
    renderMain = () => {
      if (!prompt) return [{ tag: 'markdown', content: '正在派发…' }]
      if (runeCount(prompt) <= FOLD_LIMITS.quoteRunes || params.reading === null) return [{ tag: 'markdown', content: `> ${prompt}` }]
      return [collapsiblePanel(`原始请求（约 ${formatCount(runeCount(prompt))} 字）`, [{ tag: 'markdown', content: `> ${prompt}` }])]
    }
  } else if (params.stage === 'processing') {
    renderMain = () => {
      if (history.length === 0) {
        return [{ tag: 'markdown', content: '等待阶段汇报…' }]
      }
      const visible = history.slice(-FOLD_LIMITS.visibleSteps)
      const older = history.slice(0, history.length - visible.length)
      const elements: Record<string, unknown>[] = [
        { tag: 'markdown', content: visible.map((e) => stepLine(e, FOLD_LIMITS.stepRunes)).join('\n') }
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
  } else {
    if (params.stage === 'completed') {
      const answer = trimBlankLines(params.finalAnswer ?? '') || '（Bot 已完成处理，但未返回正文）'
      mainText = clipMarkdown(answer, CARD_TEXT_LIMITS.answer)
    } else {
      const fallback = params.stage === 'timeout'
        ? `等待 **${params.botName}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。`
        : '未知错误'
      mainText = clipMarkdown(trimBlankLines(params.errorMessage ?? '') || fallback, CARD_TEXT_LIMITS.error)
    }
    renderMain = (text, kpis) => foldedMarkdown(text, kpis, params.reading)
  }

  return fitCard(mainText, (text, kpis) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({ tag: 'markdown', content: `<font color="grey">${truncate(params.note, 300)}</font>` })
    }
    const main = renderMain(text, kpis)
    if (params.stage === 'failed') main.unshift({ tag: 'markdown', content: '**执行出错**' })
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
    const elapsed = params.stage === 'completed' && params.elapsedMs !== undefined && Number.isFinite(params.elapsedMs)
      ? ` · 用时 ${formatDuration(params.elapsedMs)}` : ''
    const status = `Bot: ${params.botName} · Request: \`${params.requestId}\` · Status: ${meta.badge}${elapsed}`
    appendDiagnostics(elements, [status, ...trace], mainText ? main.at(-1) : undefined)
    const subtitle = stageSubtitle(params)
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
  reading?: ReadingPolicy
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
  const elements: Card[] = []
  appendDiagnostics(elements, [`Bot: ${botName} · Request: \`${params.requestId}\` · Status: ${done ? 'DONE' : 'FAILED'} (LATE)`])
  if (params.source) elements.push(...privateGroupSourceElements(params.source))
  return {
    schema: '2.0',
    config,
    header: {
      template: done ? 'green' : 'red',
      title: { tag: 'plain_text', content: `${late} · ${status}${requestHeadline ? ` · ${requestHeadline}` : ''}` },
      subtitle: { tag: 'plain_text', content: pointer },
      text_tag_list: [botHeaderTag(botName, params.botColor)]
    },
    body: { elements }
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
  reading?: ReadingPolicy
  source?: PrivateGroupSource
}): Record<string, unknown> {
  const botName = truncate(params.botName, MAX_BOT_NAME_RUNES)
  const summary = cardSummary(`${summaryBotName(botName)}：`, [params.text], '新消息')
  const config = { update_multi: true, summary: { content: summary } }
  const text = clipMarkdown(trimBlankLines(params.text), CARD_TEXT_LIMITS.answer)
  return fitCard(text, (body, kpis) => {
    const elements = foldedMarkdown(body, kpis, params.reading)
    if (params.compact) {
      return {
        schema: '2.0', config,
        body: { elements: prependToFirstMarkdown(elements, botInlineTag(botName, params.botColor)) }
      }
    }
    appendDiagnostics(elements, [`Bot: ${botName} · Notify: \`${params.notifyId}\` · Status: NOTIFY`], elements.at(-1))
    if (params.source) elements.push(...privateGroupSourceElements(params.source))
    return {
      schema: '2.0',
      config,
      header: {
        template: 'default',
        title: { tag: 'plain_text', content: '消息' },
        text_tag_list: [botHeaderTag(botName, params.botColor)]
      },
      body: { elements }
    }
  })
}
