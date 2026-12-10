// Item card (top of a bound thread, patched in place) and decision card (lark_bridge_ask) builders,
// plus validation of the Bot-supplied inputs. Card JSON 2.0; buttons use `callback` behaviors whose
// values carry only opaque ids (conversation_key / question_id), never chat_id or open_id.
import {
  ITEM_STATUSES,
  type CardActionIssue,
  type CardReceiptStage,
  type ItemAction,
  type ItemCardSpec,
  type ItemLink,
  type ItemStatus,
  type QuestionOption,
  type QuestionRecord
} from '../types'
import type { BotTagColor } from '../routes'
import {
  botHeaderTag,
  cardSummary,
  collapsiblePanel,
  fitCardTexts,
  headline,
  jsonByteLength,
  markdownLead,
  MAX_CARD_BYTES,
  plainInline,
  privateGroupSourceElements,
  type PrivateGroupSource,
  SUMMARY_MAX_RUNES
} from './cards'
import { truncateRunes } from './message-content'

/** Marker + version on every callback value this plugin puts on a card. */
export const CARD_VALUE_MARK = 'lbb'
/** Form submit button name on multi-select decision cards (form buttons carry no callback value). */
export const ASK_SUBMIT_NAME = 'lbb_ask_submit'
/** Checker component name prefix on multi-select decision cards (`lbb_opt_<index>`). */
export const ASK_OPTION_PREFIX = 'lbb_opt_'

export const ITEM_LIMITS = {
  title: 100,
  doneMeans: 500,
  description: 500,
  question: 1000,
  links: 10,
  linkLabel: 60,
  linkUrl: 1000
} as const

export const ASK_LIMITS = {
  question: 2000,
  minOptions: 1,
  maxOptions: 10,
  label: 60,
  detail: 300
} as const

export const ITEM_STATUS_META: Record<ItemStatus, { label: string; template: string; color: string }> = {
  planned: { label: '计划中', template: 'grey', color: 'neutral' },
  in_progress: { label: '进行中', template: 'blue', color: 'blue' },
  needs_you: { label: '需要你', template: 'orange', color: 'orange' },
  waiting: { label: '等待中', template: 'wathet', color: 'wathet' },
  done: { label: '已完成', template: 'green', color: 'green' },
  canceled: { label: '已取消', template: 'grey', color: 'neutral' }
}

export const ITEM_ACTION_LABELS: Record<ItemAction, string> = {
  done: '完成',
  cancel: '取消',
  snooze: '暂缓',
  reopen: '重开'
}

export function isItemAction(value: unknown): value is ItemAction {
  return value === 'done' || value === 'cancel' || value === 'snooze' || value === 'reopen'
}

export function isClosedStatus(status: ItemStatus): boolean {
  return status === 'done' || status === 'canceled'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.trim()
  return clean ? truncateRunes(clean, max) : undefined
}

/** `in progress`, `In-Progress`, `cancelled` ... -> canonical status, or null. */
export function normalizeItemStatus(raw: unknown): ItemStatus | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  const canonical = key === 'cancelled' ? 'canceled' : key
  return (ITEM_STATUSES as readonly string[]).includes(canonical) ? (canonical as ItemStatus) : null
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string }

/** Validates the `card` argument of `lark_bridge_item_card` / `lark_bridge_open_thread`. */
export function normalizeItemCardSpec(raw: unknown): Result<ItemCardSpec> {
  if (!isRecord(raw)) return { ok: false, error: 'card must be an object with at least title and status' }
  const title = optText(raw.title, ITEM_LIMITS.title)
  if (!title) return { ok: false, error: 'card.title is required' }
  const status = normalizeItemStatus(raw.status)
  if (!status) {
    return { ok: false, error: `card.status must be one of: ${ITEM_STATUSES.join(', ')}` }
  }
  const links: ItemLink[] = []
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) return { ok: false, error: 'card.links must be an array of { label, url }' }
    for (const entry of raw.links.slice(0, ITEM_LIMITS.links)) {
      if (!isRecord(entry)) return { ok: false, error: 'card.links entries must be { label, url }' }
      const url = typeof entry.url === 'string' ? entry.url.trim() : ''
      if (!url || url.length > ITEM_LIMITS.linkUrl) {
        return { ok: false, error: 'card.links[].url is required (at most 1000 characters)' }
      }
      links.push({ label: optText(entry.label, ITEM_LIMITS.linkLabel) ?? url.slice(0, ITEM_LIMITS.linkLabel), url })
    }
  }
  const spec: ItemCardSpec = { title, status }
  const doneMeans = optText(raw.done_means ?? raw.doneMeans, ITEM_LIMITS.doneMeans)
  const description = optText(raw.description, ITEM_LIMITS.description)
  const question = optText(raw.question, ITEM_LIMITS.question)
  if (doneMeans) spec.doneMeans = doneMeans
  if (description) spec.description = description
  if (links.length > 0) spec.links = links
  if (question) spec.question = question
  return { ok: true, value: spec }
}

export interface AskInput {
  question: string
  options: QuestionOption[]
  recommendedIndex?: number
  multi: boolean
}

/** Validates `lark_bridge_ask` arguments (question, options[{label, detail?}], recommended_index?, multi?). */
export function normalizeAskInput(raw: Record<string, unknown>): Result<AskInput> {
  const question = optText(raw.question, ASK_LIMITS.question)
  if (!question) return { ok: false, error: 'Missing required string field: question' }
  if (!Array.isArray(raw.options) || raw.options.length < ASK_LIMITS.minOptions) {
    return { ok: false, error: 'options must be a non-empty array of { label, detail? }' }
  }
  if (raw.options.length > ASK_LIMITS.maxOptions) {
    return { ok: false, error: `options supports at most ${ASK_LIMITS.maxOptions} entries` }
  }
  const options: QuestionOption[] = []
  const seen = new Set<string>()
  for (const entry of raw.options as unknown[]) {
    const label = isRecord(entry) ? optText(entry.label, ASK_LIMITS.label) : optText(entry, ASK_LIMITS.label)
    if (!label) return { ok: false, error: 'every option needs a non-empty label' }
    if (seen.has(label)) return { ok: false, error: `duplicate option label: ${label}` }
    seen.add(label)
    const detail = isRecord(entry) ? optText(entry.detail, ASK_LIMITS.detail) : undefined
    options.push(detail ? { label, detail } : { label })
  }
  let recommendedIndex: number | undefined
  if (raw.recommended_index !== undefined && raw.recommended_index !== null) {
    const idx = raw.recommended_index
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= options.length) {
      return { ok: false, error: `recommended_index must be an integer between 0 and ${options.length - 1}` }
    }
    recommendedIndex = idx
  }
  if (raw.multi !== undefined && typeof raw.multi !== 'boolean') {
    return { ok: false, error: 'multi must be a boolean' }
  }
  return { ok: true, value: { question, options, recommendedIndex, multi: raw.multi === true } }
}

/** `MM-DD HH:mm` in the worker's local time zone (the Owner's machine). */
export function formatClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Feishu / Lark AppLink that opens a thread (`/client/thread/open`, the format lark-cli emits
 * for thread messages; both key spellings so desktop and mobile clients resolve it).
 */
export function buildThreadAppLink(domain: string, chatId: string, threadId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  const q = new URLSearchParams()
  q.set('openthreadid', threadId)
  q.set('openchatid', chatId)
  q.set('open_thread_id', threadId)
  q.set('open_chat_id', chatId)
  return `https://${host}/client/thread/open?${q.toString()}`
}

/** Link markdown: only http(s) URLs become clickable; anything else is shown as code. */
function linkLine(link: ItemLink): string {
  const label = link.label.replace(/[[\]]/g, (c) => (c === '[' ? '［' : '］'))
  if (/^https?:\/\/\S+$/i.test(link.url)) {
    const url = link.url.replace(/\(/g, '%28').replace(/\)/g, '%29')
    return `- [${label}](${url})`
  }
  return `- ${label}：\`${link.url.replace(/`/g, "'")}\``
}

function grey(text: string): Record<string, unknown> {
  return { tag: 'markdown', content: `<font color="grey">${text}</font>` }
}

function red(text: string): Record<string, unknown> {
  return { tag: 'markdown', content: `<font color="red">${text}</font>` }
}

/** Reason text safe inside a `<font>` line (one line, no markup). */
function reasonText(reason: string | undefined, fallback: string): string {
  return truncateRunes(plainInline(reason ?? '') || fallback, 60)
}

/** Red line for a press that never reached the Bot: the card is open again. */
export function dispatchIssueLine(botName: string, reason: string | undefined): string {
  return `⚠️ 没能交给 ${botName}（${reasonText(reason, '派发失败')}），请再点一次`
}

function callbackButton(
  text: string,
  type: string,
  value: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    // Primary actions are `medium` (36 px on mobile); secondary ones stay `small` (28 px).
    size: type === 'primary_filled' ? 'medium' : 'small',
    behaviors: [{ type: 'callback', value: { [CARD_VALUE_MARK]: 1, ...value } }],
    ...extra
  }
}

/** Buttons side by side (JSON 2.0 has no `action` module): one auto-width column per button. */
function buttonRow(buttons: Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((button) => ({ tag: 'column', width: 'auto', elements: [button] }))
  }
}

/** Decision options stack vertically (full-width, thumb friendly) beyond this many options... */
export const ASK_ROW_MAX_OPTIONS = 3
/** ...or when any option label is longer than this (runes). */
export const ASK_ROW_MAX_LABEL_RUNES = 6
/** Question lines shown on the first screen; the rest of the context is folded. */
export const ASK_VISIBLE_QUESTION_LINES = 3
/** First-screen question cap (runes) before the context is folded. */
export const ASK_VISIBLE_QUESTION_RUNES = 300
/** Item card: links shown on the first screen; the rest are folded. */
export const ITEM_VISIBLE_LINKS = 3
/** Item card: a description longer than this (runes, or more than one line) is folded. */
export const ITEM_INLINE_DESCRIPTION_RUNES = 60
/** Item card: done-means fits the header subtitle up to this many runes. */
const ITEM_SUBTITLE_RUNES = 40

export interface BuildItemCardParams {
  spec: ItemCardSpec
  botName: string
  pendingAction?: { action: ItemAction; at: number; stage?: CardReceiptStage }
  /** Red note for the last press that did not go through (cleared by the next press / Bot update). */
  actionIssue?: CardActionIssue
  /** Bot `text_tag` color (`botTagColor` in routes.ts); defaults to `indigo`. */
  botColor?: BotTagColor
}

/**
 * Item card: the open question first, then the first links, the 完成 / 暂缓 / 取消 buttons (only
 * 重开 once the item is done or canceled), and a folded panel for a long description and the
 * remaining links. Button values carry only the action: a press is matched to its thread by the
 * card's own message id (`context.open_message_id`).
 */
export function buildItemCard(params: BuildItemCardParams): Record<string, unknown> {
  const { spec } = params
  // 28 KB budget: free text gives way first (description, question, done-means); links, buttons and
  // callback values are never edited. Only if the links alone still overflow are the folded extra
  // links (beyond the first 3) left out.
  const texts = [spec.description ?? '', spec.question ?? '', spec.doneMeans ?? '']
  const render = (dropExtraLinks: boolean) => (t: string[]) =>
    renderItemCard(
      { ...params, spec: { ...spec, description: t[0] || undefined, question: t[1] || undefined, doneMeans: t[2] || undefined } },
      dropExtraLinks
    )
  const card = fitCardTexts(texts, render(false))
  return jsonByteLength(card) <= MAX_CARD_BYTES ? card : fitCardTexts(texts, render(true))
}

function renderItemCard(params: BuildItemCardParams, dropExtraLinks: boolean): Record<string, unknown> {
  const { spec } = params
  const botName = truncateRunes(params.botName, 64)
  const meta = ITEM_STATUS_META[spec.status]
  const closed = isClosedStatus(spec.status)
  const elements: Record<string, unknown>[] = []
  if (spec.question && !closed) elements.push({ tag: 'markdown', content: `**<font color="orange">等你回答</font>**：${spec.question}` })
  const doneMeansInSubtitle = spec.doneMeans && Array.from(spec.doneMeans).length <= ITEM_SUBTITLE_RUNES && !spec.doneMeans.includes('\n')
  if (spec.doneMeans && !doneMeansInSubtitle) elements.push({ tag: 'markdown', content: `**完成标准**：${spec.doneMeans}` })
  const links = spec.links ?? []
  const topLinks = links.slice(0, ITEM_VISIBLE_LINKS)
  const moreLinks = dropExtraLinks ? [] : links.slice(ITEM_VISIBLE_LINKS)
  if (topLinks.length > 0) {
    elements.push({ tag: 'markdown', content: `**链接**\n${topLinks.map(linkLine).join('\n')}` })
  }
  const longDescription =
    spec.description && (Array.from(spec.description).length > ITEM_INLINE_DESCRIPTION_RUNES || spec.description.includes('\n'))
  if (spec.description && !longDescription) elements.push(grey(spec.description))
  if (dropExtraLinks && links.length > ITEM_VISIBLE_LINKS) {
    elements.push(grey(`其余 ${links.length - ITEM_VISIBLE_LINKS} 个链接过长，卡片放不下`))
  }
  if (params.pendingAction) {
    const label = ITEM_ACTION_LABELS[params.pendingAction.action]
    // Honest receipt: "submitting" until the Bot's webhook accepted the press.
    elements.push(
      grey(
        params.pendingAction.stage === 'submitting'
          ? `⏳ 正在提交：${label}…`
          : `已交给 ${botName} 处理：${label}… · ${formatClock(params.pendingAction.at)}`
      )
    )
  } else if (params.actionIssue) {
    elements.push(red(itemIssueLine(params.actionIssue, botName)))
  }
  const folded: Record<string, unknown>[] = []
  if (longDescription) folded.push(grey(spec.description!))
  if (moreLinks.length > 0) folded.push({ tag: 'markdown', content: moreLinks.map(linkLine).join('\n') })
  if (folded.length > 0) {
    const title =
      longDescription && moreLinks.length > 0
        ? `背景与其余 ${moreLinks.length} 个链接`
        : longDescription
          ? '背景'
          : `其余 ${moreLinks.length} 个链接`
    elements.push(collapsiblePanel(title, folded))
  }
  elements.push({ tag: 'hr' })
  const value = (action: ItemAction) => ({ kind: 'item', action })
  if (closed) {
    elements.push(buttonRow([callbackButton(ITEM_ACTION_LABELS.reopen, 'default', value('reopen'))]))
  } else {
    elements.push(
      buttonRow([
        callbackButton(ITEM_ACTION_LABELS.done, 'primary_filled', value('done')),
        callbackButton(ITEM_ACTION_LABELS.snooze, 'default', value('snooze')),
        callbackButton(ITEM_ACTION_LABELS.cancel, 'danger', value('cancel'), {
          confirm: {
            title: { tag: 'plain_text', content: '取消这个事项？' },
            text: { tag: 'plain_text', content: `${botName} 会把事项标记为已取消；取消原因可以直接在话题里回复。` }
          }
        })
      ])
    )
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      summary: { content: itemSummary(meta.label, spec.title, botName) }
    },
    header: {
      template: meta.template,
      title: { tag: 'plain_text', content: spec.title },
      ...(doneMeansInSubtitle ? { subtitle: { tag: 'plain_text', content: `完成标准：${spec.doneMeans}` } } : {}),
      // At most 3 tags (Feishu hides the rest): Bot first, then the item status.
      text_tag_list: [
        botHeaderTag(botName, params.botColor),
        { tag: 'text_tag', text: { tag: 'plain_text', content: meta.label }, color: meta.color }
      ]
    },
    body: { elements }
  }
}

function itemIssueLine(issue: CardActionIssue, botName: string): string {
  const label = issue.action ? `「${ITEM_ACTION_LABELS[issue.action]}」` : '上一次操作'
  if (issue.kind === 'dispatch_failed') return dispatchIssueLine(botName, issue.reason)
  if (issue.kind === 'timeout') return `⚠️ ${label}还没等到 ${botName} 回复（已超时），原来那轮可能仍在跑；需要的话再点一次`
  return `⚠️ ${label}没处理成：${botName} 报告失败（${reasonText(issue.reason, '未知错误')}），可以再点一次`
}

/** `[<状态>] <标题> · <Bot>` within the summary cap: the title gives way first. */
function itemSummary(statusLabel: string, title: string, botName: string): string {
  const head = `[${statusLabel}] `
  const bot = plainInline(botName)
  const tail = bot ? ` · ${truncateRunes(bot, 12)}` : ''
  const room = Math.max(4, SUMMARY_MAX_RUNES - Array.from(head).length - Array.from(tail).length)
  const text = headline(title, room) || '事项'
  return truncateRunes(`${head}${text}${tail}`, SUMMARY_MAX_RUNES)
}

/**
 * Decision card for `lark_bridge_ask`; once answered it shows who chose what and when, without
 * buttons. Long question context is folded (the multi-select `form` always stays outside any
 * `collapsible_panel`: Feishu does not allow a form inside one).
 */
interface BuildQuestionCardParams {
  record: QuestionRecord
  botName: string
  /** Bot `text_tag` color (`botTagColor` in routes.ts); defaults to `indigo`. */
  botColor?: BotTagColor
  source?: PrivateGroupSource
}

export function buildQuestionCard(params: BuildQuestionCardParams): Record<string, unknown> {
  const { record } = params
  // 28 KB budget: the question text, then option details give way; labels, buttons and callback
  // values are never edited.
  const texts = [record.question, ...record.options.map((opt) => opt.detail ?? '')]
  return fitCardTexts(texts, ([question, ...details]) =>
    renderQuestionCard({
      ...params,
      record: {
        ...record,
        question,
        options: record.options.map((opt, i) => (details[i] ? { ...opt, detail: details[i] } : { label: opt.label }))
      }
    })
  )
}

function renderQuestionCard(params: BuildQuestionCardParams): Record<string, unknown> {
  const { record } = params
  const botName = truncateRunes(params.botName, 64)
  const elements = params.source ? privateGroupSourceElements(params.source) : []
  const foldQuestion =
    record.question.split('\n').length > ASK_VISIBLE_QUESTION_LINES ||
    Array.from(record.question).length > ASK_VISIBLE_QUESTION_RUNES
  if (foldQuestion) {
    // Same Markdown-safe preview as long answers: never inside a code block or a link.
    const { lead, cut } = markdownLead(record.question, {
      leadRunes: ASK_VISIBLE_QUESTION_RUNES,
      leadLines: ASK_VISIBLE_QUESTION_LINES
    })
    if (lead.trim()) elements.push({ tag: 'markdown', content: cut ? `${lead}…` : lead })
    elements.push(
      collapsiblePanel(`完整问题与背景（约 ${Array.from(record.question).length} 字）`, [
        { tag: 'markdown', content: record.question }
      ])
    )
  } else {
    elements.push({ tag: 'markdown', content: record.question })
  }
  const optionLines = record.options.map((opt, i) => {
    const mark = i === record.recommendedIndex ? '（推荐）' : ''
    return `**${i + 1}. ${opt.label}**${mark}${opt.detail ? `：${opt.detail}` : ''}`
  })
  if (record.options.some((opt) => opt.detail) || record.recommendedIndex !== undefined) {
    elements.push({ tag: 'markdown', content: optionLines.join('\n') })
  }
  // Honest receipts: while the choice is being handed to the Bot the card stays open with its
  // buttons disabled; it reads as answered only once the Bot's webhook accepted it.
  const submitting = record.answered?.stage === 'submitting' ? record.answered : undefined
  const answered = submitting ? undefined : record.answered
  const chosenIndexes = new Set(submitting?.indexes ?? [])
  const disabled = submitting ? { disabled: true, disabled_tips: { tag: 'plain_text', content: '正在提交，请稍候' } } : {}
  if (submitting) {
    elements.push(grey(`⏳ 正在交给 ${botName}…`))
  } else if (record.dispatchIssue && !answered) {
    elements.push(red(dispatchIssueLine(botName, record.dispatchIssue.reason)))
  }
  if (answered) {
    const chosen = answered.labels.map((label) => `**${label}**`).join('、')
    elements.push({ tag: 'markdown', content: `✅ Owner 于 ${formatClock(answered.at)} 选择了：${chosen}` })
    if (answered.stage === 'failed') {
      elements.push(red(`⚠️ ${botName} 没能处理完这个选择（${reasonText(answered.reason, '未知错误')}），可以直接回复文字补充`))
    } else if (answered.stage === 'timeout') {
      elements.push(grey(`还没等到 ${botName} 回复：原来那轮可能仍在跑，结果晚到会自动送达`))
    }
  } else if (record.multi) {
    elements.push({
      tag: 'form',
      name: 'lbb_ask_form',
      elements: [
        ...record.options.map((opt, i) => ({
          tag: 'checker',
          name: `${ASK_OPTION_PREFIX}${i}`,
          checked: chosenIndexes.has(i),
          ...(submitting ? { disabled: true } : {}),
          text: {
            tag: 'plain_text',
            content: `${opt.label}${i === record.recommendedIndex ? '（推荐）' : ''}`
          }
        })),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '提交选择' },
          type: 'primary_filled',
          size: 'medium',
          name: ASK_SUBMIT_NAME,
          form_action_type: 'submit',
          ...disabled
        }
      ]
    })
  } else {
    // While submitting, the chosen option is the highlighted one.
    const primary = (i: number) => (submitting ? chosenIndexes.has(i) : i === record.recommendedIndex)
    const optionButtons = record.options.map((opt, i) =>
      callbackButton(
        i === record.recommendedIndex ? `${opt.label}（推荐）` : opt.label,
        primary(i) ? 'primary_filled' : 'default',
        { kind: 'ask', q: record.questionId, i },
        disabled
      )
    )
    const stack =
      record.options.length > ASK_ROW_MAX_OPTIONS ||
      record.options.some((opt) => Array.from(opt.label).length > ASK_ROW_MAX_LABEL_RUNES)
    if (stack) {
      // One full-width button per row: long labels / many options stay easy to hit on a phone.
      elements.push(...optionButtons.map((button) => ({ ...button, width: 'fill' })))
    } else {
      elements.push(buttonRow(optionButtons))
    }
  }
  const questionHeadline = headline(record.question, 24) || '需要你决定'
  const head = questionCardHead(record, botName, questionHeadline)
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      summary: {
        content: cardSummary(`${head.summaryTag} ${truncateRunes(botName, 12)}：`, [record.question], '需要你决定')
      }
    },
    header: {
      template: head.template,
      title: { tag: 'plain_text', content: head.title },
      subtitle: { tag: 'plain_text', content: head.subtitle },
      text_tag_list: [botHeaderTag(botName, params.botColor)]
    },
    body: { elements }
  }
}

/** Decision card header per receipt stage (open, submitting, with the Bot, handled, failed, timed out). */
function questionCardHead(
  record: QuestionRecord,
  botName: string,
  questionHeadline: string
): { template: string; title: string; subtitle: string; summaryTag: string } {
  const answered = record.answered
  if (!answered) {
    return {
      template: 'orange',
      title: `需要你决定：${questionHeadline}`,
      subtitle: `${record.options.length} 个选项 · ${record.multi ? '可多选，选好后点「提交选择」' : '也可以直接回复文字'}`,
      summaryTag: '[需要你决定]'
    }
  }
  const choice = truncateRunes(plainInline(answered.labels.join('、')) || '已选择', 20)
  const clock = formatClock(answered.at)
  const bot = truncateRunes(botName, 12)
  switch (answered.stage) {
    case 'submitting':
      return { template: 'orange', title: `需要你决定：${questionHeadline}`, subtitle: `已选择：${choice} · 提交中`, summaryTag: '[提交中]' }
    case 'dispatched':
      return { template: 'wathet', title: `已交给 ${bot}：${choice}`, subtitle: `${clock} · ${bot} 处理中`, summaryTag: '[已提交]' }
    case 'handled':
      return { template: 'green', title: `已决定：${choice} · ${bot} 已处理`, subtitle: `${clock} 已回答`, summaryTag: '[已回答]' }
    case 'failed':
      return { template: 'red', title: `已选择：${choice} · ${bot} 处理失败`, subtitle: `${clock} 已回答`, summaryTag: '[处理失败]' }
    case 'timeout':
      return { template: 'yellow', title: `已交给 ${bot}：${choice}`, subtitle: `${clock} · 还没等到 ${bot} 回复`, summaryTag: '[已提交]' }
    default:
      // Records from older versions: answered without a receipt stage.
      return { template: 'green', title: `已回答：${questionHeadline}`, subtitle: `${clock} 已回答`, summaryTag: '[已回答]' }
  }
}

/** Parses a multi-select form submit (`lbb_opt_<i>` checkers) into sorted option indexes. */
export function selectedIndexesFromForm(formValue: Record<string, unknown> | undefined, optionCount: number): number[] {
  if (!formValue) return []
  const out: number[] = []
  for (let i = 0; i < optionCount; i++) {
    const v = formValue[`${ASK_OPTION_PREFIX}${i}`]
    if (v === true || v === 'true' || v === 1 || v === '1') out.push(i)
  }
  return out
}
