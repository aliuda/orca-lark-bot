import type { LarkMessageItem } from './types'
import { redactSecrets } from './redact'

export interface GroupSelector {
  chatId?: string
  conversationKey?: string
}

export interface NotifyMention {
  openId: string
  name?: string
}

export interface NotifyInput extends GroupSelector {
  text: string
  mentions?: NotifyMention[]
}

export interface GroupTarget {
  kind: 'user' | 'bot' | 'unknown'
  name?: string
  openId?: string
  appId?: string
  mentionable: boolean
}

const OPEN_ID = /^ou_[\w-]{1,128}$/
const APP_ID = /^cli_[\w-]{1,128}$/

export function validMentions(value: unknown): value is NotifyMention[] {
  return Array.isArray(value) && value.length <= 20 && value.every((m) =>
    m && typeof m === 'object' && !Array.isArray(m) &&
    typeof m.openId === 'string' && (m.openId === 'all' || OPEN_ID.test(m.openId)) &&
    (m.name === undefined || (typeof m.name === 'string' && m.name.length <= 128)) &&
    Object.keys(m).every((k) => k === 'openId' || k === 'name')
  )
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Feishu text syntax, distinct from the <at id=...> markup used in card Markdown. */
export function mentionContent(text: string, mentions: NotifyMention[]): string {
  const tags = mentions.map(({ openId, name }) => {
    const label = openId === 'all' ? '' : (name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
    return '<at user_id="' + openId + '">' + escapeText(label) + '</at>'
  })
  return JSON.stringify({ text: [...tags, escapeText(text)].join(' ') })
}

/** App IDs are public identifiers only in structured sender fields. */
export function groupSanitizer(secrets: readonly string[]) {
  return (value: string, appId = false) => {
    if (appId && APP_ID.test(value) && !secrets.some((s) => value.includes(s))) return value
    return redactSecrets(value, secrets)
  }
}

type Sanitize = ReturnType<typeof groupSanitizer>

/** Project only usable identifiers. Feishu can identify app senders solely by app_id. */
export function historyIdentity(item: LarkMessageItem, sanitize: Sanitize) {
  const valid = (id: string | undefined, pattern: RegExp) =>
    typeof id === 'string' && pattern.test(id) && sanitize(id, pattern === APP_ID) === id ? id : undefined
  const senderOpenId = valid(item.senderOpenId, OPEN_ID) ?? valid(item.senderId, OPEN_ID)
  const senderAppId = valid(item.senderId, APP_ID)
  const senderType = item.senderType && ['user', 'bot', 'app', 'anonymous'].includes(item.senderType)
    ? item.senderType : 'unknown'
  const nameOf = (name?: string) => name && sanitize(name).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 128)
  const mentions = (item.mentions ?? []).slice(0, 20).flatMap((m) => {
    const openId = valid(m.openId, OPEN_ID)
    return openId ? [{ openId, name: nameOf(m.name), kind: m.kind }] : []
  })
  return { messageId: sanitize(item.messageId), senderType, senderOpenId, senderAppId, senderName: nameOf(item.senderName), mentions }
}

/** Join by explicit identifiers only. A mention alone does not prove the entity is a bot. */
export function groupTargets(
  members: ReadonlyMap<string, string>,
  recent: readonly LarkMessageItem[],
  query: string,
  sanitize: Sanitize
): GroupTarget[] {
  const results = new Map<string, GroupTarget>()
  const identities = recent.map((item) => historyIdentity(item, sanitize))
  const botIds = new Map<string, string>()
  for (const { senderAppId, senderOpenId } of identities) {
    if (senderAppId && senderOpenId) botIds.set(senderAppId, senderOpenId)
  }
  function add(kind: GroupTarget['kind'], openId?: string, name?: string, appId?: string) {
    const key = openId ?? appId
    if (!key) return
    const old = results.get(key)
    results.set(key, {
      kind: old && old.kind !== 'unknown' ? old.kind : kind,
      name: old?.name || name || undefined,
      openId,
      appId: old?.appId ?? appId,
      mentionable: Boolean(openId)
    })
  }
  // Keep recent speakers and mentions visible when the group exceeds the output cap.
  for (const { senderType, senderOpenId, senderAppId, senderName, mentions } of identities) {
    const bot = senderType === 'app' || senderType === 'bot' || senderAppId
    add(bot ? 'bot' : senderType === 'user' ? 'user' : 'unknown',
      senderOpenId ?? (senderAppId && botIds.get(senderAppId)), senderName, senderAppId)
    for (const m of mentions) add(m.kind ?? 'unknown', m.openId, m.name)
  }
  for (const [id, name] of members) {
    if (OPEN_ID.test(id) && sanitize(id) === id) {
      results.set(id, { kind: 'user', openId: id, name: sanitize(name).slice(0, 128), mentionable: true })
    }
  }
  const needle = query.trim().toLowerCase()
  return [...results.values()].filter((t) =>
    [t.name, t.openId, t.appId].some((s) => s?.toLowerCase().includes(needle))
  )
}
