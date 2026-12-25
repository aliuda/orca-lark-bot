import { createHash, randomInt } from 'node:crypto'
import type { LarkIncomingMessage } from './lark/types'
import { hasPersonalAiMarker } from './personal/ai-marker'
import { findBotRouteByName, parseAllowedGroups } from './routes'
import type {
  BotRouteEntry,
  ConversationBinding,
  FeishuChatType,
  GroupReplyMode,
  OwnerPairingState,
  PendingPairingCode,
  SenderRole
} from './types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export function generatePairingCode(now: number): PendingPairingCode {
  const code = String(randomInt(100000, 1000000))
  return {
    code,
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    maxAttempts: PAIRING_MAX_ATTEMPTS
  }
}

/** Allowlisted group chat_ids (the `= <webhook url>` part of a line is routing, see `parseAllowedGroups`). */
export function parseAllowedChatIds(raw: string): string[] {
  return parseAllowedGroups(raw).map((g) => g.chatId)
}

/** Strips leading Feishu @mention placeholders (`@_user_1` or `@Name`) from text. */
export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) {
    out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  }
  return out.trim()
}

/** Matches `/pair` command regardless of whether a code argument is attached. */
export function isPairCommand(text: string): boolean {
  return /^\/pair(?=$|[\s:：])/i.test(text.trim())
}

/** Matches exactly `/plan-usage` or `/plan-usage refresh` (any case). */
export function parsePlanUsageCommand(text: string): { forceRefresh: boolean } | null {
  const match = /^\/plan-usage(\s+refresh)?$/i.exec(text.trim())
  return match ? { forceRefresh: Boolean(match[1]) } : null
}

/** Matches `/pair 123456` or raw `123456` in a DM. */
export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  const cmdMatch = /^\/pair\s+(\d{6})$/i.exec(clean)
  if (cmdMatch) return cmdMatch[1]
  if (/^\d{6}$/.test(clean)) return clean
  return null
}

/**
 * Matches `/<BotName>` path-style prefix (case-insensitive exact token match against
 * configured bot routes, followed by whitespace, newline, colon, or end of text).
 * Does NOT false-match longer names (e.g. `/MyBot2` will not match `MyBot`).
 */
export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): { matched: true; route: BotRouteEntry; prompt: string } | { matched: false; prompt: string } {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  const match = /^\/([^\s/:：]+)(?:$|[\s:：])[:：]?\s*([\s\S]*)$/.exec(clean)
  if (!match) {
    return { matched: false, prompt: clean }
  }
  const route = findBotRouteByName(routes, match[1])
  if (!route) {
    return { matched: false, prompt: clean }
  }
  return { matched: true, route, prompt: match[2].trim() }
}

/** Case-insensitive Levenshtein distance (code points), early-exiting above `max`. */
export function editDistance(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
  const x = Array.from(a.toLowerCase())
  const y = Array.from(b.toLowerCase())
  if (Math.abs(x.length - y.length) > max) return max + 1
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j)
  for (let i = 1; i <= x.length; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
      rowMin = Math.min(rowMin, cur[j])
    }
    if (rowMin > max) return max + 1
    prev = cur
  }
  return prev[y.length]
}

/** Largest edit distance treated as a Bot-name typo. */
export const BOT_TYPO_MAX_DISTANCE = 2

/**
 * Closest configured Bot for a `/<token>` that matched no route, when it looks like a typo: edit
 * distance ≤ 2 and strictly below half the name length (distance 1 needs a 3+ letter name,
 * distance 2 a 5+ letter one, so `/ls` never "means" a 2-letter Bot like `OS`). Ties keep the
 * routing-table order (default Bot first).
 */
export function suggestBotRoute(token: string, routes: readonly BotRouteEntry[]): BotRouteEntry | undefined {
  let best: { route: BotRouteEntry; distance: number } | undefined
  for (const route of routes) {
    const limit = Math.min(BOT_TYPO_MAX_DISTANCE, Math.ceil(Array.from(route.name).length / 2) - 1)
    const distance = editDistance(token, route.name, limit)
    if (distance === 0 || distance > limit) continue
    if (!best || distance < best.distance) best = { route, distance }
  }
  return best?.route
}

/** `/<token>` at the start of `text` (a single path segment followed by whitespace, colon or end). */
function leadingSlashToken(text: string): string | undefined {
  return /^\/([^\s/:：]+)(?:$|[\s:：])/.exec(text)?.[1]
}

/** `<domain>|<appId>` prefix shared by every conversation of the currently configured Feishu app. */
export function buildAppScope(domain: string, appId: string): string {
  return `${domain.replace(/\/+$/, '')}|${appId || 'local-app'}`
}

/**
 * Derives the per-conversation binding scope and the opaque `conversation_key` handed to the Bot.
 * The key is a stable SHA-256 digest of `<app scope>|<bot>|<chat_id>|<thread/root>` so it survives
 * restarts while never exposing `chat_id` or `app_id` to the Bot, its automations, or logs.
 */
export function buildConversationKey(params: {
  domain: string
  appId: string
  targetBot?: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  rootId?: string
  messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const botScope = params.targetBot?.trim()
  const baseScope = buildAppScope(params.domain, params.appId)
  const tenantAppScope = botScope ? `${baseScope}|${botScope.toLowerCase()}` : baseScope
  const threadOrRootId = params.threadId
    ? `thread:${params.threadId}`
    : params.rootId
      ? `root:${params.rootId}`
      : params.chatType === 'p2p'
        ? `dm:${params.chatId}`
        : `msg:${params.messageId}`
  const digest = createHash('sha256')
    .update(`${tenantAppScope}|${params.chatId}|${threadOrRootId}`)
    .digest('hex')
    .slice(0, 32)
  return {
    tenantAppScope,
    threadOrRootId,
    conversationKey: `conv_${digest}`
  }
}

/** A stable main-stream address, separate from message, thread and private reply keys. */
export function groupAddress(chatId: string, settings: { domain: string; appId: string; targetBot: string }) {
  const targetBot = settings.targetBot.trim() || 'MyBot'
  const tenantAppScope = buildAppScope(settings.domain, settings.appId) + '|' + targetBot.toLowerCase()
  const digest = createHash('sha256').update(tenantAppScope + '|' + chatId).digest('hex').slice(0, 32)
  return {
    conversationKey: 'group_' + digest,
    chatId, chatType: 'group' as const, targetBot, tenantAppScope,
    threadOrRootId: '', lastMessageId: ''
  }
}

export function isGroupChatId(value: unknown): value is string {
  return typeof value === 'string' && /^oc_[\w-]{1,128}$/.test(value)
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/**
 * Re-checks, at send time, that a persisted conversation may still receive Bot-initiated messages
 * (`lark_bridge_notify` and late complete/fail): only the paired Owner's DM, or a group that is still
 * in `allowedChatIds`, under the currently configured Feishu app. Messages never echo `chat_id`.
 */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: { ownerState: OwnerPairingState; allowedChatIds: readonly string[]; appScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return {
      allowed: false,
      reason: 'owner_unpaired',
      message: 'No Owner is paired with this bridge; proactive messages are disabled until pairing is completed.'
    }
  }
  if (target.tenantAppScope !== ctx.appScope && !target.tenantAppScope.startsWith(`${ctx.appScope}|`)) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
    }
  }
  if (target.chatType === 'p2p') {
    if (!ctx.ownerState.ownerDmChatId || target.chatId !== ctx.ownerState.ownerDmChatId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: 'This direct-message conversation is not the paired Owner\'s DM (the Owner may have been re-paired or revoked).'
      }
    }
    return { allowed: true }
  }
  if (target.chatId === ctx.ownerState.ownerDmChatId || !ctx.allowedChatIds.includes(target.chatId)) {
    return {
      allowed: false,
      reason: 'group_not_allowed',
      message: 'This group conversation is no longer in the allowedChatIds allowlist.'
    }
  }
  return { allowed: true }
}

export type GuardDecision =
  | {
      action: 'dispatch'
      targetBot: string
      webhookUrl: string
      promptText: string
      replyInThreadPreferred: boolean
      /** `group_member`: a non-Owner's read-only `@bot` request (default entry Bot only). */
      senderRole: SenderRole
      /** The paired Owner's single-shot request from a group outside `allowedChatIds`. */
      unlistedGroup?: boolean
    }
  | {
      action: 'pair_success'
      nextOwnerState: OwnerPairingState
      replyText: string
      /** `code`: a valid `/pair` code; `prebound`: sender matched the one-click creator's open_id. */
      via: 'code' | 'prebound'
    }
  | {
      /** Answered by the plugin itself in the paired Owner's DM; never reaches a Bot. */
      action: 'plugin_command'
      command: 'plan_usage'
      forceRefresh: boolean
    }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason:
        | 'pairing_required'
        | 'pairing_invalid'
        | 'pairing_expired'
        | 'pairing_locked'
        | 'already_paired'
        | 'unauthorized_sender'
        | 'empty_prompt'
        | 'route_missing'
    }
  | {
      action: 'ignore'
      reason:
        | 'non_user_sender'
        | 'personal_ai_echo'
        | 'group_not_allowed'
        | 'group_missing_mention_or_prefix'
        /** A non-Owner `@bot` in an opted-in group that cannot be accepted (see `groupMemberGate`). */
        | 'group_member_not_allowed'
        | 'group_member_empty_prompt'
    }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  /** Lets the paired Owner trigger `/<BotName>` in allowed groups without @bot (opt-in). */
  allowGroupPrefixWithoutMention?: boolean
  /** Currently configured Feishu App ID; a pre-bound expected Owner only counts for this app. */
  appId?: string
  /**
   * Set when the group message belongs to a thread the Bot opened (`lark_bridge_open_thread`):
   * the paired Owner's plain replies there go to that thread's Bot without @bot (thread stickiness).
   */
  stickyThread?: { targetBot: string }
  /**
   * Groups opted in to non-Owner `@bot` (`groupMemberChatIds`). Honored only for chats that are also
   * in `allowedChatIds`; absent / empty keeps every group Owner-only.
   */
  groupMemberChatIds?: readonly string[]
  /**
   * Per-member opt-ins (`groupMemberAllowlist`): in these groups only the listed `ou_...` senders
   * count as group members. Honored only for chats also in `allowedChatIds`; absent / empty adds nobody.
   */
  groupMemberAllowlist?: Readonly<Record<string, readonly string[]>>
  /** Only an explicit `in-place` admits non-Owner requests; `owner-dm` or a missing mode refuses them. */
  groupReplyMode?: GroupReplyMode
  /** The paired Owner may `@bot` in groups outside `allowedChatIds` (see `unlistedOwnerGate`). Default off. */
  allowOwnerInUnlistedGroups?: boolean
  now: number
}

/**
 * Whether a group message outside `allowedChatIds` may be the paired Owner's single-shot request.
 * Every condition must hold: `allowOwnerInUnlistedGroups` on, a paired Owner (under the configured
 * app when the pairing records one), a wire `sender_type` of exactly `user`, the sender IS that
 * Owner, and never the Owner's DM chat. The explicit verified `@bot` (or the opt-in bare
 * `/<BotName>` prefix) is checked by the caller.
 */
export function unlistedOwnerGate(msg: LarkIncomingMessage, ctx: GuardContext): boolean {
  const { ownerState } = ctx
  if (ctx.allowOwnerInUnlistedGroups !== true || msg.chatType !== 'group' || !ownerState.ownerOpenId) return false
  if (ownerState.pairingAppId && ownerState.pairingAppId !== ctx.appId) return false
  if (msg.rawSenderType !== 'user' || msg.senderType !== 'user') return false
  if (msg.senderOpenId !== ownerState.ownerOpenId) return false
  return msg.chatId !== ownerState.ownerDmChatId && !ctx.allowedChatIds.includes(msg.chatId)
}

/** A leading standalone `/ai` (any case) followed by whitespace or end: `/air`, `/ai-tool`, `/ai:x` never match. */
const LEADING_AI_COMMAND = /^\/ai(?:\s+|$)/i

/** Drops a leading standalone `/ai` token (see `LEADING_AI_COMMAND`); other text is returned trimmed. */
export function stripLeadingAiCommand(text: string): string {
  return text.trim().replace(LEADING_AI_COMMAND, '').trim()
}

/**
 * Whether this sender is opted in as a group member of this chat: the whole group is opted in
 * (`groupMemberChatIds`), or the sender's own non-empty open_id is listed for it
 * (`groupMemberAllowlist`). Says nothing about the other gates (see `groupMemberGate`).
 */
export function groupMemberOptedIn(
  chatId: string,
  senderOpenId: string | undefined,
  ctx: Pick<GuardContext, 'groupMemberChatIds' | 'groupMemberAllowlist'>
): boolean {
  if ((ctx.groupMemberChatIds ?? []).includes(chatId)) return true
  const allowlist = ctx.groupMemberAllowlist
  if (!senderOpenId || !allowlist || !Object.prototype.hasOwnProperty.call(allowlist, chatId)) return false
  const listed = allowlist[chatId]
  return Array.isArray(listed) && listed.includes(senderOpenId)
}

/**
 * Whether a non-Owner group message may become a read-only group-member request. Every condition
 * must hold: a paired Owner (under the configured app when the pairing records one), the chat in
 * `allowedChatIds` and never the Owner's DM, the chat opted in as a whole (`groupMemberChatIds`) or
 * the sender listed for it (`groupMemberAllowlist`), a wire `sender_type` of exactly `user` (a
 * missing / unknown type never counts: no bot-to-bot loops), a real sender that is not the Owner,
 * and `groupReplyMode` exactly `in-place`. The explicit verified `@bot` is checked by the caller.
 */
export function groupMemberGate(msg: LarkIncomingMessage, ctx: GuardContext): boolean {
  const { ownerState } = ctx
  if (msg.chatType !== 'group' || !ownerState.ownerOpenId) return false
  if (ownerState.pairingAppId && ownerState.pairingAppId !== ctx.appId) return false
  if (msg.rawSenderType !== 'user' || msg.senderType !== 'user') return false
  if (!msg.senderOpenId || msg.senderOpenId === ownerState.ownerOpenId) return false
  if (msg.chatId === ownerState.ownerDmChatId) return false
  if (!ctx.allowedChatIds.includes(msg.chatId)) return false
  if (!groupMemberOptedIn(msg.chatId, msg.senderOpenId, ctx)) return false
  return ctx.groupReplyMode === 'in-place'
}

/**
 * True only for a verified self-mention. Without a known bot open_id (bot info lookup failed)
 * mention routing is disabled: Feishu permissions granted for other features (e.g.
 * `im:message.group_msg`) would otherwise let `@Alice` count as `@bot`.
 */
export function messageMentionsBot(msg: LarkIncomingMessage, botOpenId: string | undefined): boolean {
  if (!botOpenId || !msg.mentions || msg.mentions.length === 0) return false
  return msg.mentions.some((m) => m.openId === botOpenId)
}

function evaluatePairingVerification(
  msg: LarkIncomingMessage,
  ownerState: OwnerPairingState,
  now: number,
  defaultBotName: string
): GuardDecision {
  const attempt = extractPairingAttempt(msg.text)
  const pending = ownerState.pendingCode
  if (!attempt) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前 Orca Bot 尚未完成 Owner 认主。请在 Orca 右侧「Lark Bot」面板点击「生成配对码」，然后在本私聊发送 `/pair <6位配对码>` 完成绑定。'
    }
  }
  if (!pending) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前没有有效的配对码。请先在 Orca 右侧「Lark Bot」面板生成新的 6 位配对码后再发送。'
    }
  }
  if (now > pending.expiresAt) {
    return {
      action: 'reply_only',
      reason: 'pairing_expired',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: '该配对码已过期（有效期 10 分钟）。请在 Orca「Lark Bot」面板重新生成配对码。'
    }
  }
  if (attempt === pending.code) {
    return {
      action: 'pair_success',
      via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        pairedAt: now,
        pendingCode: undefined
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 \`@机器人 /${defaultBotName} <需求>\` 触发。`
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return {
      action: 'reply_only',
      reason: 'pairing_locked',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: `配对码错误次数已达上限（${pending.maxAttempts} 次），当前配对码已作废。请在 Orca 面板重新生成。`
    }
  }
  return {
    action: 'reply_only',
    reason: 'pairing_invalid',
    nextOwnerState: {
      ...ownerState,
      pendingCode: { ...pending, attempts: nextAttempts }
    },
    replyText: `配对码不正确（剩余 ${pending.maxAttempts - nextAttempts} 次机会）。`
  }
}

/**
 * DM while no Owner is paired. A one-click creator's open_id (`expectedOwnerOpenId`) is only a
 * hint: it becomes the Owner solely when this DM's authenticated sender is exactly that open_id
 * under the same configured app. Anyone else gets the normal `/pair` flow (and the mismatch is
 * recorded so the panel can tell the user to pair with a code); nobody is paired implicitly.
 */
function evaluateUnpairedDm(msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  const expected = ownerState.expectedOwnerOpenId
  const sameApp = Boolean(expected && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && msg.senderOpenId === expected) {
    return {
      action: 'pair_success',
      via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        pairedAt: now
      },
      replyText: '配对成功（本条仅用于认主）。现在请再发一条「测试」，验证端到端私聊闭环。'
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  if (sameApp && decision.action === 'reply_only') {
    return {
      ...decision,
      nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now }
    }
  }
  return decision
}

/**
 * `/plan-usage` discloses account data, so it re-checks the whole pairing instead of relying on the
 * caller's branch: the Owner, in the paired DM, under the paired app. A mismatch is refused here
 * and never falls through to a Bot.
 */
function evaluatePlanUsage(forceRefresh: boolean, msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerOpenId, ownerDmChatId, pairingAppId } = ctx.ownerState
  if (msg.rawSenderType !== undefined && msg.rawSenderType !== 'user') {
    return { action: 'ignore', reason: 'non_user_sender' }
  }
  if (msg.chatType !== 'p2p' || !ownerOpenId || msg.senderOpenId !== ownerOpenId ||
      (pairingAppId && pairingAppId !== ctx.appId) || (ownerDmChatId && ownerDmChatId !== msg.chatId)) {
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: '`/plan-usage` 只在已配对 Owner 的私聊中可用。当前私聊与配对记录不一致，请在 Orca 右侧「Lark Bot」面板重新配对。'
    }
  }
  return { action: 'plugin_command', command: 'plan_usage', forceRefresh }
}

/**
 * Evaluates access control, 6-digit DM owner pairing, already-paired `/pair` interception,
 * DM direct passthrough + `/<BotName>` multi-bot routing, and opt-in group allowlist rules:
 * Owner `@bot <request>` (default Bot, or the thread's Bot) and `@bot /<BotName> ...`, Owner-only
 * `/<BotName> ...` when `allowGroupPrefixWithoutMention`, and Owner replies without @bot inside a
 * thread the Bot opened (`stickyThread`).
 */
export function evaluateIncomingMessage(
  msg: LarkIncomingMessage,
  ctx: GuardContext
): GuardDecision {
  // Never process bot/app self-messages to avoid echo loops.
  if (msg.senderType && msg.senderType !== 'user') {
    return { action: 'ignore', reason: 'non_user_sender' }
  }
  // A personal Web reply arrives here as a user message, even after the sidecar stops.
  if (hasPersonalAiMarker(msg.text)) {
    return { action: 'ignore', reason: 'personal_ai_echo' }
  }

  const { ownerState, now, defaultRoute, routes } = ctx

  if (msg.chatType === 'p2p') {
    // Unpaired state: only accept 6-digit pairing code in DM; never wake Bot.
    if (!ownerState.ownerOpenId) {
      return evaluateUnpairedDm(msg, ctx)
    }

    // Already paired: non-owner DM either validates an active pairing code (if generated) or is rejected.
    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      if (isPairCommand(msg.text) && ownerState.pendingCode) {
        return evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
      }
      return {
        action: 'reply_only',
        reason: 'unauthorized_sender',
        replyText: '抱歉，本机 Orca Bot 已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。'
      }
    }

    // Paired Owner sending `/pair` (with or without code): intercept directly without waking Bot.
    if (isPairCommand(msg.text)) {
      return {
        action: 'reply_only',
        reason: 'already_paired',
        replyText:
          '你的飞书账号已完成 Owner 配对，直接发消息即可与机器人对话；如需换绑请在 Orca 右侧「Lark Bot」面板撤销配对。'
      }
    }

    const planUsage = parsePlanUsageCommand(msg.text)
    if (planUsage) return evaluatePlanUsage(planUsage.forceRefresh, msg, ctx)

    // Paired Owner DM: match `/<BotName>` route if present, otherwise route to default `targetBot`.
    const routeMatch = extractBotRouteCommand(msg.text, routes)
    if (!routeMatch.matched) {
      // `/DemBot hi` for `/DemoBot`: point at the likely Bot instead of handing the typo to the default
      // Bot. File paths (`/Users/...`) and slash text far from every Bot name still pass through.
      const token = leadingSlashToken(routeMatch.prompt)
      const suggestion = token ? suggestBotRoute(token, routes) : undefined
      if (token && suggestion) {
        return {
          action: 'reply_only',
          reason: 'route_missing',
          replyText: `没有 /${token}。你是不是想找 /${suggestion.name}？可用：${routes.map((r) => `/${r.name}`).join(' ')}`
        }
      }
    }
    const selectedRoute = routeMatch.matched ? routeMatch.route : defaultRoute
    const promptText = routeMatch.matched ? routeMatch.prompt : msg.text.trim()
    if (!promptText) {
      return {
        action: 'reply_only',
        reason: 'empty_prompt',
        replyText: routeMatch.matched
          ? `请在 \`/${selectedRoute.name}\` 后附带具体任务内容。`
          : '请输入具体需求内容后再发送给 Orca Bot。'
      }
    }
    return {
      action: 'dispatch',
      targetBot: selectedRoute.name,
      webhookUrl: selectedRoute.webhookUrl,
      promptText,
      replyInThreadPreferred: Boolean(msg.threadId || msg.rootId),
      senderRole: 'owner'
    }
  }

  // Group chat: opt-in allowlist, then (verified @bot | Owner `/<BotName>` prefix opt-in | Owner reply
  // inside a thread the Bot opened) and the owner check.
  if (!ctx.allowedChatIds.includes(msg.chatId)) {
    // Outside the allowlist only the paired Owner's own explicit request may pass (opt-in);
    // everyone and everything else stays silent.
    if (!unlistedOwnerGate(msg, ctx)) return { action: 'ignore', reason: 'group_not_allowed' }
    return evaluateUnlistedOwnerMessage(msg, ctx)
  }

  const mentioned = messageMentionsBot(msg, ctx.botOpenId)
  const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
  // Bare-prefix routing needs the original text itself to start with `/<BotName>`: stripping
  // other people's leading mentions would turn `@Alice /DemoBot ...` into a bot command.
  const routeMatch = extractBotRouteCommand(msg.text, routes, { stripMentions: mentioned })
  const sticky = ctx.stickyThread

  if (!mentioned) {
    // Without @bot only the paired Owner may trigger; everyone else is ignored silently so the bot
    // never replies to ordinary group chatter (delivered only with `im:message.group_msg`).
    if (!isOwner) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    if (routeMatch.matched) {
      // `/<BotName> ...`: opt-in prefix mode, or an explicit route inside a thread the Bot opened.
      if (!ctx.allowGroupPrefixWithoutMention && !sticky) {
        return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      }
      return dispatchToRoute(routeMatch.route, routeMatch.prompt, msg, ctx, false)
    }
    if (sticky) {
      // Thread stickiness: a plain Owner reply in a thread the Bot opened is a comment for that Bot.
      const route = findBotRouteByName(routes, sticky.targetBot)
      if (!route) return stickyRouteMissing(sticky.targetBot)
      const prompt = cleanGroupPrompt(msg.text, msg, ctx.botOpenId)
      if (!prompt) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      return dispatchToRoute(route, prompt, msg, ctx, false)
    }
    return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  }

  if (!isOwner) {
    // Opted-in group (allowlisted AND in `groupMemberChatIds`) or an opted-in sender (listed for
    // this group in `groupMemberAllowlist`): a non-Owner's explicit @bot is a read-only group-member
    // request when every gate holds; anything else there stays silent (no refusal reply, so other
    // bots and owner-dm mode never get a Feishu write). An unlisted member of a per-member group is
    // handled exactly like a member of a group that is not opted in at all.
    if (groupMemberOptedIn(msg.chatId, msg.senderOpenId, ctx)) {
      if (!groupMemberGate(msg, ctx)) return { action: 'ignore', reason: 'group_member_not_allowed' }
      return evaluateGroupMemberRequest(msg, ctx)
    }
    // Explicit `@bot /<BotName>` from someone else gets a clear refusal; plain `@bot` chatter from
    // anyone but the Owner stays silent.
    if (!routeMatch.matched) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: `仅已配对的本机 Owner 可在白名单群内通过 \`@机器人 /${routeMatch.route.name}\` 唤醒 Orca Bot。`
    }
  }

  return evaluateOwnerMention(routeMatch, msg, ctx, sticky)
}

/**
 * The paired Owner's explicit `@bot`: `@bot /<BotName> ...` goes to that Bot, an unknown
 * `/<BotName>` gets a hint (never another Bot), and a plain `@bot <request>` goes to the thread's
 * Bot inside a thread it opened, otherwise the default Bot (in a group with its own webhook, that
 * group's automation).
 */
function evaluateOwnerMention(
  routeMatch: ReturnType<typeof extractBotRouteCommand>,
  msg: LarkIncomingMessage,
  ctx: GuardContext,
  sticky: GuardContext['stickyThread']
): GuardDecision {
  const { defaultRoute, routes } = ctx
  if (routeMatch.matched) {
    return dispatchToRoute(routeMatch.route, routeMatch.prompt, msg, ctx, true)
  }
  // `@bot /Unknown ...`: a `/<BotName>` that matches no route is never sent to another Bot.
  const unknownCommand = leadingSlashToken(routeMatch.prompt)
  if (unknownCommand) {
    const suggestion = suggestBotRoute(unknownCommand, routes)
    return {
      action: 'reply_only',
      reason: 'route_missing',
      replyText: `没有名为 \`/${unknownCommand}\` 的 Orca Bot。${suggestion ? `你是不是想找 \`/${suggestion.name}\`？` : ''}可用：${routes.map((r) => `\`/${r.name}\``).join('、')}；直接 \`@机器人 <需求>\` 会交给 ${defaultRoute.name}。`
    }
  }
  let route = defaultRoute
  if (sticky) {
    const stickyRoute = findBotRouteByName(routes, sticky.targetBot)
    if (!stickyRoute) return stickyRouteMissing(sticky.targetBot)
    route = stickyRoute
  }
  return dispatchToRoute(route, routeMatch.prompt, msg, ctx, true, true)
}

/**
 * The paired Owner in a group outside `allowedChatIds` (`unlistedOwnerGate` already passed): the
 * same `@bot` handling as in an allowlisted group, with no thread stickiness, plus a leading `/ai`
 * dropped once the bot's own @mention placeholders are removed (`@bot /ai x`, `/ai @bot x`; a Bot
 * route named `ai` still wins). Without `@bot` only an opt-in bare `/<BotName>` prefix
 * (`allowGroupPrefixWithoutMention`, exactly as in allowlisted groups) passes; plain text, bare
 * `/ai` and unknown `/commands` stay silent.
 */
function evaluateUnlistedOwnerMessage(msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  let decision: GuardDecision
  if (messageMentionsBot(msg, ctx.botOpenId)) {
    const body = stripLeadingMentions(cleanGroupPrompt(msg.text, msg, ctx.botOpenId))
    let routeMatch = extractBotRouteCommand(body, ctx.routes, { stripMentions: false })
    if (!routeMatch.matched && LEADING_AI_COMMAND.test(body)) {
      routeMatch = extractBotRouteCommand(stripLeadingAiCommand(body), ctx.routes, { stripMentions: false })
    }
    decision = evaluateOwnerMention(routeMatch, msg, ctx, undefined)
  } else {
    const routeMatch = extractBotRouteCommand(msg.text, ctx.routes, { stripMentions: false })
    if (!routeMatch.matched || !ctx.allowGroupPrefixWithoutMention) return { action: 'ignore', reason: 'group_not_allowed' }
    decision = dispatchToRoute(routeMatch.route, routeMatch.prompt, msg, ctx, false)
  }
  return decision.action === 'dispatch' ? { ...decision, unlistedGroup: true } : decision
}

/**
 * A non-Owner's explicit `@bot` in an opted-in group: ALWAYS the default entry Bot (the group's own
 * webhook when it has one). `/<BotName>` is never a route for them (no other Bot, no typo hint, no
 * thread Bot even inside a bound thread): the literal text stays in the prompt, which the bridge
 * frames as a NON-OWNER, READ-ONLY group-member request. Empty prompts are dropped silently.
 */
function evaluateGroupMemberRequest(msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  const promptText = cleanGroupPrompt(stripLeadingMentions(msg.text), msg, ctx.botOpenId)
  if (!promptText) return { action: 'ignore', reason: 'group_member_empty_prompt' }
  return {
    action: 'dispatch',
    targetBot: ctx.defaultRoute.name,
    webhookUrl: ctx.defaultRoute.webhookUrl,
    promptText,
    replyInThreadPreferred: true,
    senderRole: 'group_member'
  }
}

/** Group prompt: the bot's own @mention placeholders removed; other mentions are kept as-is. */
function cleanGroupPrompt(text: string, msg: LarkIncomingMessage, botOpenId: string | undefined): string {
  const botKeys = new Set(
    (msg.mentions ?? []).filter((m) => botOpenId && m.openId === botOpenId && m.key).map((m) => m.key)
  )
  if (botKeys.size === 0) return text.trim()
  return text
    .replace(/@_user_\d+/g, (key) => (botKeys.has(key) ? '' : key))
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function stickyRouteMissing(botName: string): GuardDecision {
  return {
    action: 'reply_only',
    reason: 'route_missing',
    replyText: `这个话题绑定的 Orca Bot「${botName}」已不在插件路由里（targetBot / botRoutes），请用 \`@机器人 /<BotName> <需求>\` 指定 Bot。`
  }
}

function dispatchToRoute(
  route: BotRouteEntry,
  rawPrompt: string,
  msg: LarkIncomingMessage,
  ctx: GuardContext,
  mentioned: boolean,
  plainMention = false
): GuardDecision {
  const promptText = cleanGroupPrompt(rawPrompt, msg, ctx.botOpenId)
  if (!promptText) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: plainMention
        ? '请在 `@机器人` 后附带具体需求，例如：`@机器人 帮我看下当前分支改动`。'
        : `请在 \`/${route.name}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${route.name} 帮我看下当前分支改动\`。`
    }
  }
  return {
    action: 'dispatch',
    targetBot: route.name,
    webhookUrl: route.webhookUrl,
    promptText,
    replyInThreadPreferred: true,
    senderRole: 'owner'
  }
}
