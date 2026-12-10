// Pure helpers turning Feishu IM message payloads into readable plain text.
// Binary resources (image / file / audio / media) are described by metadata only: downloading
// them would need the extra `im:resource` scope plus temp-file lifecycle handling for the Bot.
import type { LarkChatMember, LarkHistoryContainer, LarkMention, LarkMessageItem } from './types'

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

function extractPostText(parsed: Record<string, unknown>): string {
  // Events / message GET return `{title, content}`; some payloads are locale-wrapped (`{zh_cn: {...}}`).
  let post = parsed
  if (!Array.isArray(post.content)) {
    const localized = Object.values(parsed).find((v) => isRecord(v) && Array.isArray(v.content))
    if (isRecord(localized)) post = localized
  }
  const chunks: string[] = []
  const title = str(post.title)
  if (title) chunks.push(title)
  for (const line of Array.isArray(post.content) ? post.content : []) {
    if (!Array.isArray(line)) continue
    const lineText: string[] = []
    for (const node of line) {
      if (!isRecord(node)) continue
      switch (node.tag) {
        case 'text':
        case 'a':
        case 'md':
        case 'code_block':
          lineText.push(str(node.text))
          break
        case 'at':
          lineText.push(atNodeText(node))
          break
        case 'img':
          lineText.push('[图片]')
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
 * as it was sent (default: a lossy "received" structure that does not match the original card).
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

/**
 * Collects human-readable strings (`title` / `text` / `content`) from a card payload, bounded.
 * Buttons (`完成 / 暂缓 / 取消`, option labels), generated grey metadata footers, panel header chrome
 * and the `config` block (whose `summary` repeats the header) are skipped; inline `<text_tag>`
 * markup becomes `[Name]`.
 */
function extractCardText(parsed: unknown): string {
  const parts: string[] = []
  const walk = (node: unknown, depth: number): void => {
    if (parts.length >= MAX_CARD_TEXT_PARTS || depth > 8) return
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
    for (const [key, val] of Object.entries(node)) {
      if (parts.length >= MAX_CARD_TEXT_PARTS) return
      if (depth === 0 && key === 'config') continue
      if (typeof val === 'string') {
        const text = val.trim()
        const grey = GREY_ONLY_RE.exec(text)?.[1].trim()
        const isMeta = grey !== undefined && (!grey || META_FOOTER_RE.test(grey))
        if ((key === 'title' || key === 'text' || key === 'content') && text && !isMeta) {
          parts.push(text.replace(/<text_tag[^>]*>([\s\S]*?)<\/text_tag>/gi, '[$1]'))
        }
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
export function describeMessageContent(messageType: string, rawContent: string): string {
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
      return extractPostText(parsed)
    case 'image':
      return '[图片]'
    case 'file':
      return str(parsed.file_name) ? `[文件: ${str(parsed.file_name)}]` : '[文件]'
    case 'audio':
      return '[语音]'
    case 'media':
      return str(parsed.file_name) ? `[视频: ${str(parsed.file_name)}]` : '[视频]'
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
  sender?: { id?: string; sender_type?: string }
  body?: { content?: string }
  mentions?: Array<{ key?: string; id?: string | { open_id?: string }; name?: string }>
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
export function historyQueryParams(params: {
  container: LarkHistoryContainer
  pageSize: number
  pageToken?: string
  endTimeSec?: number
}): Record<string, string> {
  const query: Record<string, string> = {
    container_id_type: params.container.type,
    container_id: params.container.type === 'chat' ? params.container.chatId : params.container.threadId,
    sort_type: 'ByCreateTimeDesc',
    page_size: String(Math.max(1, Math.min(50, Math.floor(params.pageSize)))),
    // Cards in the history come back as sent (see `CARD_MSG_CONTENT_TYPE`).
    card_msg_content_type: CARD_MSG_CONTENT_TYPE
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
