// Pure helpers turning Feishu IM message payloads into readable plain text.
// Images become `[图片]`, or `[图片 img_xxxx]` when the caller hands out a handle the Bot can view
// with `lark_bridge_get_images`; text-like files `[文件 file_xxxx: notes.md, 3 KB]` (readable with
// `lark_bridge_read_file`); other files, voice and video show name / size / duration. Feishu's
// image_key / file_key never reach the Bot.
import { formatBytes } from './images'
import type { LarkChatMember, HistoryParams, LarkMention, LarkMessageItem } from './types'

const MAX_CARD_TEXT_PARTS = 40

/** Truncates by Unicode code points (not UTF-16 units) so CJK / emoji never split mid-rune. */
export function truncateRunes(text: string, maxRunes: number): string {
  const runes = Array.from(text)
  if (runes.length <= maxRunes) return text
  return `${runes.slice(0, Math.max(0, maxRunes - 1)).join('')}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Text for an `at` node in post / card content. Received payloads often carry an empty
 * `user_name` plus the mention sequence key (`@_user_1`) in `user_id`; the key is kept so
 * `replaceMentionKeys` can resolve it against the message's `mentions` afterwards.
 */
function atNodeText(node: Record<string, unknown>): string {
  const name = str(node.user_name) || str(node.userName)
  if (name) return `@${name}`
  const id = str(node.user_id) || str(node.userId)
  if (/^@_user_\d+$/.test(id)) return id
  if (id === 'all') return '@所有人'
  return '@user'
}

/**
 * Optional rendering hooks. `imageHandle` returns the handle shown for an image (`[图片 <handle>]`),
 * or undefined for a plain `[图片]`; `fileHandle` the same for a readable file; `fileSize` a file's
 * size when it was probed.
 */
export interface DescribeOptions {
  imageHandle?: (imageKey: string) => string | undefined
  fileHandle?: (fileKey: string, fileName: string) => string | undefined
  fileSize?: (fileKey: string) => number | undefined
}

/** Extensions `lark_bridge_read_file` reads as UTF-8 text (plain text, data and source code). */
const TEXT_FILE_EXTENSIONS = new Set(
  (
    'txt text md markdown rst log csv tsv json jsonl ndjson yaml yml toml ini cfg conf env properties xml html htm css scss less ' +
    'svg sql sh bash zsh ps1 bat py rb php pl lua r js mjs cjs jsx ts tsx vue svelte go rs java kt kts scala swift m mm c h cc ' +
    'cpp hpp cs fs dart groovy gradle proto graphql diff patch tex srt vtt'
  ).split(' ')
)

/** Whether `lark_bridge_read_file` can read this file name as text. */
export function isTextFileName(name: string): boolean {
  const base = name.trim().toLowerCase()
  if (/^(dockerfile|makefile|readme|license|changelog)$/.test(base)) return true
  const dot = base.lastIndexOf('.')
  return dot > 0 && TEXT_FILE_EXTENSIONS.has(base.slice(dot + 1))
}

/** `12秒`, `1分05秒`, `1小时02分` from milliseconds. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}小时${String(m).padStart(2, '0')}分`
  if (m > 0) return `${m}分${String(s).padStart(2, '0')}秒`
  return `${s}秒`
}

function fileText(parsed: Record<string, unknown>, opts: DescribeOptions | undefined): string {
  const name = str(parsed.file_name)
  const key = str(parsed.file_key)
  const handle = key && name ? opts?.fileHandle?.(key, name) : undefined
  const size = key ? opts?.fileSize?.(key) : undefined
  const facts = [name, size !== undefined ? formatBytes(size) : ''].filter(Boolean).join(', ')
  return `[文件${handle ? ` ${handle}` : ''}${facts ? `: ${facts}` : ''}]`
}

function durationOf(parsed: Record<string, unknown>): string {
  const ms = Number(parsed.duration)
  return Number.isFinite(ms) && ms > 0 ? formatDuration(ms) : ''
}

/** The plain image descriptor (also what an image without a handle shows). */
export const IMAGE_PLACEHOLDER = '[图片]'

/** `[图片]`, or `[图片 <handle>]` when the caller issued one for this image_key. */
function imageText(imageKey: string, opts: DescribeOptions | undefined): string {
  const handle = imageKey ? opts?.imageHandle?.(imageKey) : undefined
  return handle ? `[图片 ${handle}]` : IMAGE_PLACEHOLDER
}

/** Events / message GET return `{title, content}`; some payloads are locale-wrapped (`{zh_cn: {...}}`). */
function unwrapPost(parsed: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(parsed.content)) return parsed
  const localized = Object.values(parsed).find((v) => isRecord(v) && Array.isArray(v.content))
  return isRecord(localized) ? localized : parsed
}

/**
 * The post's lines: `content_v2` when Feishu sent it (it keeps the original markdown in `md` nodes,
 * which `content` flattens), otherwise `content`.
 */
function postLines(post: Record<string, unknown>): unknown[] {
  if (Array.isArray(post.content_v2)) return post.content_v2
  return Array.isArray(post.content) ? post.content : []
}

function extractPostText(parsed: Record<string, unknown>, opts?: DescribeOptions): string {
  const post = unwrapPost(parsed)
  const chunks: string[] = []
  const title = str(post.title)
  if (title) chunks.push(title)
  for (const line of postLines(post)) {
    if (!Array.isArray(line)) continue
    const lineText: string[] = []
    for (const node of line) {
      if (!isRecord(node)) continue
      switch (node.tag) {
        case 'text':
        case 'md':
        case 'code_block':
          lineText.push(str(node.text))
          break
        case 'a': {
          // Keep the link itself: a doc / PR link is often the whole point of the message.
          const text = str(node.text)
          const href = str(node.href)
          lineText.push(href && href !== text ? (text ? `${text} (${href})` : href) : text)
          break
        }
        case 'emotion':
          lineText.push(str(node.emoji_type) ? `[${str(node.emoji_type)}]` : '[表情]')
          break
        case 'hr':
          lineText.push('---')
          break
        case 'at':
          lineText.push(atNodeText(node))
          break
        case 'img':
          lineText.push(imageText(str(node.image_key), opts))
          break
        case 'media':
          lineText.push('[视频]')
          break
        default:
          break
      }
    }
    const joined = lineText.join('')
    if (joined.trim()) chunks.push(joined)
  }
  return chunks.join('\n').trim()
}

/**
 * Feishu `card_msg_content_type` value that makes `GET /im/v1/messages[/:id]` return the card JSON
 * as it was sent (default: a lossy "received" structure that, for most schema 2.0 cards, is only
 * "请升级至最新版本客户端，以查看内容").
 */
export const CARD_MSG_CONTENT_TYPE = 'user_card_content'

/** Inner text of a whole-string grey line (`<font color="grey">…</font>`), else null. */
const GREY_ONLY_RE = /^<font\s+color\s*=\s*["']?gr[ae]y["']?\s*>([\s\S]*)<\/font>$/i
/**
 * Metadata this plugin writes in grey (current and older card versions): run details / footers
 * (`Bot: … · Request:` / `Notify:`), `事项卡 · …`, `运行详情`, the Owner-DM source note, and any
 * line ending in a request / notify / question id. Other grey text (an item description, a late
 * delivery note) is prose and is kept.
 */
const META_FOOTER_RE = /^(?:Bot: [^\n]*·\s*(?:Request|Notify):|事项卡 · |运行详情\s*(?:·|$)|来源：白名单群聊)|·\s*`?(?:req|ntf|q)_[\w-]+`?\s*$/

/** Card keys that hold no reader-facing text (button payloads, links, dialogs, input hints, config). */
const CARD_SKIPPED_KEYS = new Set(['value', 'behaviors', 'config', 'placeholder', 'confirm', 'alt', 'multi_url', 'card_link', 'url'])

/** What Feishu shows instead of a card it cannot render in the requested format. */
const CARD_UPGRADE_PLACEHOLDER = /请升级至最新版本客户端[，,]?\s*以查看内容/g

/**
 * Card markdown as Bot-readable text: inline `<text_tag>` becomes `[Name]`, `<at>` / `<person>` become
 * `@名字` (their ids dropped), `<br>` becomes a newline, and any id that is still left (open_id,
 * chat_id, union_id, app_id) is masked, so raw card JSON never hands a Feishu id to the Bot. Other
 * markup (`<font>` …) is kept as written.
 */
function cleanCardText(text: string): string {
  return text
    .replace(/<text_tag[^>]*>([\s\S]*?)<\/text_tag>/gi, '[$1]')
    .replace(/<(at|person)\b[^>]*>([^<]*)<\/\1>/gi, (_m, _tag: string, inner: string) => `@${inner.trim() || '某人'}`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\b(?:ou|oc|on|cli)_[A-Za-z0-9]{6,}/g, '[id]')
    .replace(CARD_UPGRADE_PLACEHOLDER, '')
    .trim()
}

/**
 * Collects human-readable strings (`title` / `text` / `content`) from a card payload, bounded. Works
 * on both what Feishu returns by default (the receive-event card structure) and the card JSON as it
 * was sent (`card_msg_content_type=user_card_content`, schema 1.0 or 2.0: header, elements, body).
 * Buttons (`完成 / 暂缓 / 取消`, option labels), generated grey metadata footers, panel header chrome,
 * link / payload keys, localized duplicates and the `config` block (whose `summary` repeats the
 * header) are skipped.
 */
function extractCardText(parsed: unknown): string {
  const parts: string[] = []
  const walk = (node: unknown, depth: number): void => {
    if (parts.length >= MAX_CARD_TEXT_PARTS || depth > 12) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1)
      return
    }
    if (!isRecord(node)) return
    if (node.tag === 'button') return
    // Panel headers are chrome (`展开全文（约 N 字）`); their folded elements are content.
    if (node.tag === 'collapsible_panel') {
      walk(node.elements, depth + 1)
      return
    }
    if (node.tag === 'at') {
      parts.push(atNodeText(node))
      return
    }
    // Localized copies of the same card would repeat every line: read them only when nothing else exists.
    const hasDefault = 'elements' in node || 'body' in node || 'header' in node
    for (const [key, val] of Object.entries(node)) {
      if (parts.length >= MAX_CARD_TEXT_PARTS) return
      if (CARD_SKIPPED_KEYS.has(key) || (hasDefault && key.startsWith('i18n'))) continue
      if (typeof val === 'string') {
        if (key !== 'title' && key !== 'text' && key !== 'content') continue
        const text = val.trim()
        const grey = GREY_ONLY_RE.exec(text)?.[1].trim()
        if (grey !== undefined && (!grey || META_FOOTER_RE.test(grey))) continue
        const clean = cleanCardText(text)
        if (clean) parts.push(clean)
      } else {
        walk(val, depth + 1)
      }
    }
  }
  walk(parsed, 0)
  return parts.join('\n')
}

/**
 * Converts a Feishu message `content` JSON string into readable text for routing and Bot prompts.
 * Non-text messages become concise bracketed descriptors (e.g. `[文件: report.pdf]`).
 */
export function describeMessageContent(messageType: string, rawContent: string, opts?: DescribeOptions): string {
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(rawContent) as unknown
    if (!isRecord(value)) throw new Error('not an object')
    parsed = value
  } catch {
    // Plain text payloads may arrive unwrapped; never echo raw JSON for other types.
    return messageType === 'text' ? rawContent : `[${messageType}]`
  }

  switch (messageType) {
    case 'text':
      return str(parsed.text)
    case 'post':
      return extractPostText(parsed, opts)
    case 'image':
      return imageText(str(parsed.image_key), opts)
    case 'file':
      return fileText(parsed, opts)
    case 'folder':
      return str(parsed.file_name) ? `[文件夹: ${str(parsed.file_name)}]` : '[文件夹]'
    case 'audio': {
      const duration = durationOf(parsed)
      return duration ? `[语音 ${duration}]` : '[语音]'
    }
    case 'media': {
      const facts = [str(parsed.file_name), durationOf(parsed)].filter(Boolean).join(', ')
      return facts ? `[视频: ${facts}]` : '[视频]'
    }
    case 'sticker':
      return '[表情]'
    case 'interactive': {
      const text = extractCardText(parsed)
      return text ? `[卡片]\n${text}` : '[卡片]'
    }
    case 'merge_forward':
      return '[合并转发聊天记录]'
    case 'share_chat':
      return '[群名片]'
    case 'share_user':
      return '[个人名片]'
    case 'location':
      return str(parsed.name) ? `[位置: ${str(parsed.name)}]` : '[位置]'
    case 'system':
      return '[系统消息]'
    default:
      return `[${messageType}]`
  }
}

/**
 * image_keys a message carries, in reading order: an `image` message's own image, or the `img`
 * nodes of a `post` (rich text). Stickers, card images and video covers are not included.
 */
export function extractImageKeys(messageType: string, rawContent: string): string[] {
  if (messageType !== 'image' && messageType !== 'post') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []
  if (messageType === 'image') return str(parsed.image_key) ? [str(parsed.image_key)] : []
  const keys: string[] = []
  const post = unwrapPost(parsed)
  for (const line of postLines(post)) {
    if (!Array.isArray(line)) continue
    for (const node of line) {
      if (isRecord(node) && node.tag === 'img' && str(node.image_key)) keys.push(str(node.image_key))
    }
  }
  return keys
}

/** Replaces Feishu mention placeholders (`@_user_1`) with `@DisplayName`. */
export function replaceMentionKeys(text: string, mentions: readonly LarkMention[] | undefined): string {
  if (!mentions || mentions.length === 0) return text
  const names = new Map(mentions.filter((m) => m.key && m.name).map((m) => [m.key, m.name!]))
  // Exact-token lookup so `@_user_1` never rewrites the prefix of `@_user_10`.
  return text.replace(/@_user_\d+/g, (key) => (names.has(key) ? `@${names.get(key)}` : key))
}

interface RawMessageItem {
  message_id?: string
  msg_type?: string
  create_time?: string
  deleted?: boolean
  upper_message_id?: string
  chat_id?: string
  thread_id?: string
  root_id?: string
  sender?: { id?: string; sender_type?: string; sender_name?: string; name?: string; open_bot_id?: string }
  body?: { content?: string }
  mentions?: Array<{ key?: string; id?: string | { open_id?: string }; name?: string; mentioned_type?: string }>
}

/**
 * Normalizes the `data.items` array of `GET /open-apis/im/v1/messages/:message_id` and of
 * `GET /open-apis/im/v1/messages` (chat history).
 */
export function parseRawMessageItems(rawItems: unknown): LarkMessageItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: LarkMessageItem[] = []
  for (const entry of rawItems as unknown[]) {
    if (!isRecord(entry)) continue
    const raw = entry as RawMessageItem
    if (!raw.message_id) continue
    const created = Number(raw.create_time)
    items.push({
      messageId: raw.message_id,
      msgType: raw.msg_type ?? 'text',
      content: raw.body?.content ?? '',
      createTimeMs: Number.isFinite(created) ? created : 0,
      senderId: raw.sender?.id || undefined,
      ...(raw.sender?.open_bot_id ? { senderOpenId: raw.sender.open_bot_id } : {}),
      ...(raw.sender?.sender_name || raw.sender?.name ? { senderName: raw.sender.sender_name || raw.sender.name } : {}),
      senderType: raw.sender?.sender_type || undefined,
      upperMessageId: raw.upper_message_id || undefined,
      deleted: raw.deleted === true || undefined,
      // Only present when Feishu sent them (merge_forward children carry none of these).
      ...(raw.chat_id ? { chatId: raw.chat_id } : {}),
      ...(raw.thread_id ? { threadId: raw.thread_id } : {}),
      ...(raw.root_id ? { rootId: raw.root_id } : {}),
      mentions: (raw.mentions ?? []).map((m) => ({
        key: m.key ?? '',
        openId: typeof m.id === 'string' ? m.id : m.id?.open_id,
        ...(m.mentioned_type === 'user' || m.mentioned_type === 'bot' ? { kind: m.mentioned_type } : {}),
        name: m.name
      }))
    })
  }
  return items
}

/**
 * Query string of `GET /open-apis/im/v1/messages` (newest first). `end_time` is sent for the chat
 * container only: Feishu does not support time ranges for `thread`.
 */
export function historyQueryParams(params: HistoryParams): Record<string, string> {
  const query: Record<string, string> = {
    container_id_type: params.container.type,
    container_id: params.container.type === 'chat' ? params.container.chatId : params.container.threadId,
    sort_type: params.sortType ?? 'ByCreateTimeDesc',
    page_size: String(Math.max(1, Math.min(50, Math.floor(params.pageSize)))),
    // Cards in the history come back as sent (see `CARD_MSG_CONTENT_TYPE`).
    card_msg_content_type: CARD_MSG_CONTENT_TYPE
  }
  if (params.container.type === 'chat' && params.startTimeSec !== undefined && Number.isFinite(params.startTimeSec)) {
    query.start_time = String(Math.floor(params.startTimeSec))
  }
  if (params.container.type === 'chat' && params.endTimeSec !== undefined && Number.isFinite(params.endTimeSec)) {
    query.end_time = String(Math.floor(params.endTimeSec))
  }
  if (params.pageToken) query.page_token = params.pageToken
  return query
}

/** `historyQueryParams` as a query string. */
export function buildHistoryQuery(params: Parameters<typeof historyQueryParams>[0]): string {
  return new URLSearchParams(historyQueryParams(params)).toString()
}

/** Normalizes `data.items` of `GET /open-apis/im/v1/chats/:chat_id/members` (open_id members only). */
export function parseChatMembers(rawItems: unknown): LarkChatMember[] {
  if (!Array.isArray(rawItems)) return []
  const members: LarkChatMember[] = []
  for (const entry of rawItems as unknown[]) {
    if (!isRecord(entry)) continue
    const id = str(entry.member_id)
    const name = str(entry.name).trim()
    const idType = str(entry.member_id_type)
    if (!id || !name || (idType && idType !== 'open_id')) continue
    members.push({ openId: id, name })
  }
  return members
}
