// Owner-only `@bot` in groups outside `allowedChatIds` (`allowOwnerInUnlistedGroups`): guard rules,
// leading `/ai` handling, `/<BotName>` routing (allowlisted vs unlisted), single-shot containment,
// owner-dm privacy, and permanent revocation. No real Feishu chat is ever contacted: every test runs
// on MockLarkTransport.
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import {
  evaluateIncomingMessage,
  groupAddress,
  stripLeadingAiCommand,
  unlistedOwnerGate,
  type GuardContext,
  type GuardDecision
} from './guard'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import type { BotRouteEntry, BridgeRequestRecord, OwnerPairingState } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const NOW = 1_795_666_800_000
const BOT = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'DemoBot' }]
const OWNER: OwnerPairingState = { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: NOW - 1000 }
const MEMBER = 'ou_alice_member'
const UNLISTED = 'oc_unlisted'
const ALLOWED = 'oc_grp\noc_other'

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: UNLISTED,
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    rawSenderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: '',
    mentions: [],
    createTimeMs: NOW,
    ...overrides
  }
}

/** `@bot <text>` from the paired Owner (in the unlisted group unless `chatId` says otherwise). */
function ownerAt(text: string, overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return msg({ text: `@_user_1 ${text}`, mentions: BOT, ...overrides })
}

const DEFAULT_ROUTE: BotRouteEntry = { name: 'DemoBot', webhookUrl: 'https://orca.local/webhook/demobot', isDefault: true }
const REVIEWBOT: BotRouteEntry = { name: 'ReviewBot', webhookUrl: 'https://orca.local/webhook/ReviewBot', isDefault: false }
const HELPERBOT: BotRouteEntry = { name: 'HelperBot', webhookUrl: 'https://orca.local/webhook/HelperBot', isDefault: false }

function guardCtx(overrides: Partial<GuardContext> = {}): GuardContext {
  return {
    ownerState: OWNER,
    allowedChatIds: ['oc_grp', 'oc_other'],
    defaultRoute: DEFAULT_ROUTE,
    routes: [DEFAULT_ROUTE, REVIEWBOT, HELPERBOT],
    botOpenId: 'ou_bot_demo',
    appId: 'cli_team_app',
    groupReplyMode: 'in-place',
    allowOwnerInUnlistedGroups: true,
    now: NOW,
    ...overrides
  }
}

function dispatchOf(decision: GuardDecision): Extract<GuardDecision, { action: 'dispatch' }> {
  assert.equal(decision.action, 'dispatch', JSON.stringify(decision))
  return decision as Extract<GuardDecision, { action: 'dispatch' }>
}

const APP_SECRET = 'unlisted-test-secret-value'

async function setup(options: {
  settings?: Record<string, string | number | boolean>
  host?: ReturnType<typeof mockHost>
  /** Runs inside every webhook dispatch (before it is accepted). */
  onDispatch?: () => Promise<void>
} = {}) {
  let fakeNow = NOW
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  let starts = 0
  const start = transport.start.bind(transport)
  transport.start = async (...args: Parameters<typeof start>) => {
    starts++
    return start(...args)
  }
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string; options?: BotDispatchOptions }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl, options: opts })
      await options.onDispatch?.()
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow,
    receiptPatchDelayMs: 0
  })
  const host =
    options.host ??
    mockHost({
      settings: {
        appId: 'cli_team_app',
        domain: 'https://open.feishu.cn',
        targetBot: 'DemoBot',
        webhookUrl: 'https://orca.local/webhook/demobot',
        botRoutes: 'ReviewBot=https://orca.local/webhook/ReviewBot\nHelperBot=https://orca.local/webhook/HelperBot',
        allowedChatIds: ALLOWED,
        groupMemberChatIds: 'oc_grp',
        groupRecentContextMessages: 0,
        requestTimeoutSec: 60,
        autoConnect: true,
        ...options.settings
      },
      secrets: { [SECRET_APP_SECRET]: APP_SECRET },
      storage: { 'bridge:owner:v1': OWNER as Record<string, string | number> }
    })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  const engine = controller.engine
  return {
    worker, host, transport, dispatched, engine,
    starts: () => starts,
    advance: (ms: number) => (fakeNow += ms),
    /** The persisted request record (revocation markers are not in the panel projection). */
    record: (requestId: string): BridgeRequestRecord | undefined => engine['store'].getRequest(requestId)
  }
}

/** Every Feishu write the mock recorded (replies, sends, patches, reactions, raw messages). */
function writes(transport: MockLarkTransport): number {
  return (
    transport.cardReplies.length +
    transport.cardSends.length +
    transport.cardPatches.length +
    transport.textReplies.length +
    transport.sentCards.length +
    transport.reactions.length +
    transport.rawMessages.length
  )
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

// ---------------------------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------------------------

test('guard: the paired Owner @bot in an unlisted group is a single-shot Owner request; /ai is dropped cleanly', () => {
  const cases: Array<[string, string, string]> = [
    // [message text after `@bot `, expected Bot, expected prompt]
    ['总结一下', 'DemoBot', '总结一下'],
    ['/ai 总结一下', 'DemoBot', '总结一下'],
    ['/AI\n总结一下', 'DemoBot', '总结一下'],
    ['/ai /HelperBot 部署', 'HelperBot', '部署'],
    ['/HelperBot 部署', 'HelperBot', '部署'],
    ['/ReviewBot 回滚', 'ReviewBot', '回滚'],
    ['/DemoBot 看下', 'DemoBot', '看下'],
    ['关于 /ai 的问题', 'DemoBot', '关于 /ai 的问题']
  ]
  for (const [text, bot, prompt] of cases) {
    const decision = dispatchOf(evaluateIncomingMessage(ownerAt(text), guardCtx()))
    assert.equal(decision.targetBot, bot, text)
    assert.equal(decision.promptText, prompt, text)
    assert.equal(decision.senderRole, 'owner')
    assert.equal(decision.unlistedGroup, true)
  }
  // `/ai @bot ...` (the mention after /ai) and two leading @bot placeholders.
  for (const text of ['/ai @_user_1 总结一下', '@_user_1 @_user_1 /ai 总结一下']) {
    const decision = dispatchOf(evaluateIncomingMessage(msg({ text, mentions: BOT }), guardCtx()))
    assert.equal(decision.promptText, '总结一下', text)
    assert.equal(decision.targetBot, 'DemoBot')
  }
  // `/air`, `/ai-tool`, `/ai:` are not `/ai`: they stay intact and behave exactly as in an
  // allowlisted group (an unknown `/<BotName>` gets the route hint, never another Bot).
  for (const token of ['air', 'ai-tool']) {
    const decision = evaluateIncomingMessage(ownerAt(`/${token} 是什么`), guardCtx())
    assert.equal(decision.action, 'reply_only', token)
    assert.equal(decision.action === 'reply_only' && decision.reason, 'route_missing')
    assert.ok(decision.action === 'reply_only' && decision.replyText.includes(`/${token}\``), token)
    const allowlisted = evaluateIncomingMessage(ownerAt(`/${token} 是什么`, { chatId: 'oc_grp' }), guardCtx())
    assert.deepEqual(decision, allowlisted, `same as an allowlisted group: ${token}`)
  }
  // Only `/ai` with nothing after it: the same empty-prompt hint as an empty `@bot`.
  assert.equal(evaluateIncomingMessage(ownerAt('/ai'), guardCtx()).action, 'reply_only')
  assert.deepEqual(evaluateIncomingMessage(ownerAt('/ai'), guardCtx()), evaluateIncomingMessage(ownerAt(''), guardCtx()))
  // A configured Bot literally named `ai` keeps its route.
  const aiRoute: BotRouteEntry = { name: 'ai', webhookUrl: 'https://orca.local/webhook/ai', isDefault: false }
  const routed = dispatchOf(evaluateIncomingMessage(ownerAt('/ai 总结'), guardCtx({ routes: [DEFAULT_ROUTE, aiRoute] })))
  assert.equal(routed.targetBot, 'ai')
  assert.equal(routed.promptText, '总结')
  // Other people's leading mentions are dropped exactly as in allowlisted groups.
  const withAlice = msg({
    text: '@_user_1 @_user_2 /ai 看下',
    mentions: [...BOT, { key: '@_user_2', openId: 'ou_alice', name: 'Alice' }]
  })
  assert.equal(dispatchOf(evaluateIncomingMessage(withAlice, guardCtx())).promptText, '看下')
})

test('guard: stripLeadingAiCommand only drops a standalone leading /ai token', () => {
  assert.equal(stripLeadingAiCommand('/ai 总结'), '总结')
  assert.equal(stripLeadingAiCommand('  /Ai\t总结 '), '总结')
  assert.equal(stripLeadingAiCommand('/ai'), '')
  for (const kept of ['/air 总结', '/ai-tool x', '/ai:x', '/aix', '/ReviewBot 部署', '/DemoBot 部署', '/HelperBot x', 'ai 总结', '说 /ai 一下']) {
    assert.equal(stripLeadingAiCommand(kept), kept.trim(), kept)
  }
})

test('guard negative 1+2: toggle off, unpaired Owner, another app pairing or the Owner DM chat all fail closed', () => {
  const m = ownerAt('/ai 总结')
  for (const ctx of [
    guardCtx({ allowOwnerInUnlistedGroups: false }),
    guardCtx({ allowOwnerInUnlistedGroups: undefined }),
    guardCtx({ ownerState: {} }),
    guardCtx({ ownerState: { ownerDmChatId: 'oc_owner_dm' } }),
    guardCtx({ ownerState: { ...OWNER, pairingAppId: 'cli_old_app' } }),
    guardCtx({ botOpenId: undefined })
  ]) {
    assert.deepEqual(evaluateIncomingMessage(m, ctx), { action: 'ignore', reason: 'group_not_allowed' })
  }
  assert.equal(unlistedOwnerGate(m, guardCtx({ allowOwnerInUnlistedGroups: false })), false)
  assert.equal(unlistedOwnerGate(m, guardCtx({ ownerState: {} })), false)
  assert.equal(unlistedOwnerGate(ownerAt('x', { chatId: 'oc_owner_dm' }), guardCtx()), false)
  assert.equal(unlistedOwnerGate(m, guardCtx({ ownerState: { ...OWNER, pairingAppId: 'cli_team_app' } })), true)
  // The gate never applies to an allowlisted group (normal rules) or to a DM.
  assert.equal(unlistedOwnerGate(ownerAt('x', { chatId: 'oc_grp' }), guardCtx()), false)
  assert.equal(unlistedOwnerGate(ownerAt('x', { chatType: 'p2p', chatId: 'oc_owner_dm' }), guardCtx()), false)
})

test('guard negative 3: non-Owner humans and bot/app senders in an unlisted group are always silent', () => {
  const ctx = guardCtx({ allowGroupPrefixWithoutMention: true })
  const texts = ['@_user_1 帮我看下', '@_user_1 /ai 帮我看下', '/ai @_user_1 帮我看下', '@_user_1 /HelperBot 部署', '/HelperBot 部署', '/ai 帮我看下']
  for (const text of texts) {
    const mentions = text.includes('@_user_1') ? BOT : []
    const member = evaluateIncomingMessage(msg({ senderOpenId: MEMBER, text, mentions }), ctx)
    assert.equal(member.action, 'ignore', `member: ${text}`)
    // Senders that are not a verified human, even when carrying the Owner's open_id.
    for (const variant of [
      { senderType: 'bot' as const, rawSenderType: 'bot' },
      { senderType: 'app' as const, rawSenderType: 'app' },
      { senderType: 'user' as const, rawSenderType: undefined },
      { senderType: 'user' as const, rawSenderType: 'app' },
      { senderType: 'user' as const, rawSenderType: 'USER' }
    ]) {
      const decision = evaluateIncomingMessage(msg({ text, mentions, ...variant }), ctx)
      assert.equal(decision.action, 'ignore', `${JSON.stringify(variant)} ${text}`)
      assert.equal(unlistedOwnerGate(msg({ text, mentions, ...variant }), ctx), false)
    }
  }
  // An empty sender open_id never equals a paired Owner.
  assert.equal(evaluateIncomingMessage(msg({ senderOpenId: '', text: '@_user_1 x', mentions: BOT }), ctx).action, 'ignore')
})

test('guard negative 4: the Owner without an explicit @bot is silent unless a configured /<BotName> prefix is opted in', () => {
  const silent: LarkIncomingMessage[] = [
    msg({ text: '今天吃什么' }),
    msg({ text: '/ai 总结一下' }),
    msg({ text: '/unknown 做点什么' }),
    msg({ text: '/air 总结一下' }),
    msg({ text: '接着上面说', parentId: 'om_owner_prev', rootId: 'om_owner_prev' }),
    // `@Alice` is not `@bot`.
    msg({ text: '@_user_1 /ai 总结', mentions: [{ key: '@_user_1', openId: 'ou_alice', name: 'Alice' }] })
  ]
  for (const prefixOptIn of [false, true]) {
    for (const m of silent) {
      assert.deepEqual(
        evaluateIncomingMessage(m, guardCtx({ allowGroupPrefixWithoutMention: prefixOptIn })),
        { action: 'ignore', reason: 'group_not_allowed' },
        `${prefixOptIn} ${m.text}`
      )
    }
  }
  // Bare `/HelperBot ...`: exactly like allowlisted groups, only with `allowGroupPrefixWithoutMention`.
  assert.equal(evaluateIncomingMessage(msg({ text: '/HelperBot 部署' }), guardCtx()).action, 'ignore')
  const direct = dispatchOf(evaluateIncomingMessage(msg({ text: '/HelperBot 部署' }), guardCtx({ allowGroupPrefixWithoutMention: true })))
  assert.equal(direct.targetBot, 'HelperBot')
  assert.equal(direct.webhookUrl, 'https://orca.local/webhook/HelperBot')
  assert.equal(direct.promptText, '部署')
  assert.equal(direct.unlistedGroup, true)
  // A thread the Bot once opened in this chat never makes plain replies sticky outside the allowlist.
  assert.equal(
    evaluateIncomingMessage(msg({ text: '继续', threadId: 'omt_old' }), guardCtx({ stickyThread: { targetBot: 'ReviewBot' } })).action,
    'ignore'
  )
})

test('guard: /HelperBot and @bot behave exactly as before in allowlisted groups, whatever the new toggle says', () => {
  const allowlisted: LarkIncomingMessage[] = [
    ownerAt('/HelperBot 部署', { chatId: 'oc_grp' }),
    ownerAt('总结', { chatId: 'oc_grp' }),
    ownerAt('/ai 总结', { chatId: 'oc_grp' }),
    ownerAt('/air 总结', { chatId: 'oc_grp' }),
    msg({ chatId: 'oc_grp', text: '/HelperBot 部署' }),
    msg({ chatId: 'oc_grp', text: '/ai 部署' }),
    msg({ chatId: 'oc_grp', text: '闲聊' }),
    msg({ chatId: 'oc_other', senderOpenId: MEMBER, text: '/HelperBot 部署' }),
    msg({ chatId: 'oc_other', senderOpenId: MEMBER, text: '@_user_1 /HelperBot 部署', mentions: BOT }),
    msg({ chatId: 'oc_grp', senderOpenId: MEMBER, text: '@_user_1 /HelperBot 部署', mentions: BOT }),
    msg({ chatId: 'oc_grp', senderType: 'bot', rawSenderType: 'bot', text: '/HelperBot 部署' })
  ]
  for (const prefixOptIn of [false, true]) {
    for (const m of allowlisted) {
      const base = { allowGroupPrefixWithoutMention: prefixOptIn, groupMemberChatIds: ['oc_grp'] }
      const on = evaluateIncomingMessage(m, guardCtx({ ...base, allowOwnerInUnlistedGroups: true }))
      const off = evaluateIncomingMessage(m, guardCtx({ ...base, allowOwnerInUnlistedGroups: false }))
      assert.deepEqual(on, off, `${prefixOptIn} ${m.chatId} ${m.text}`)
      assert.equal(on.action === 'dispatch' ? on.unlistedGroup : undefined, undefined, 'never marked unlisted')
    }
  }
  // Spot checks of the unchanged allowlisted /HelperBot behavior.
  assert.equal(dispatchOf(evaluateIncomingMessage(ownerAt('/HelperBot 部署', { chatId: 'oc_grp' }), guardCtx())).targetBot, 'HelperBot')
  assert.equal(evaluateIncomingMessage(msg({ chatId: 'oc_grp', text: '/HelperBot 部署' }), guardCtx()).action, 'ignore')
  assert.equal(
    dispatchOf(evaluateIncomingMessage(msg({ chatId: 'oc_grp', text: '/HelperBot 部署' }), guardCtx({ allowGroupPrefixWithoutMention: true }))).targetBot,
    'HelperBot'
  )
  // A non-Owner `@bot /HelperBot` in an allowlisted group that is not member-enabled keeps the old refusal.
  assert.equal(
    evaluateIncomingMessage(msg({ chatId: 'oc_other', senderOpenId: MEMBER, text: '@_user_1 /HelperBot 部署', mentions: BOT }), guardCtx()).action,
    'reply_only'
  )
  assert.equal(evaluateIncomingMessage(msg({ chatId: 'oc_grp', senderOpenId: MEMBER, text: '/HelperBot 部署' }), guardCtx()).action, 'ignore')
  // In allowlisted groups `/ai` is untouched (an unknown /<BotName> as before).
  assert.equal(evaluateIncomingMessage(ownerAt('/ai 总结', { chatId: 'oc_grp' }), guardCtx()).action, 'reply_only')
})

// ---------------------------------------------------------------------------------------------
// End to end (MockLarkTransport)
// ---------------------------------------------------------------------------------------------

test('e2e positive: default off is silent; the RPC enables it hot; Owner @bot (/ai) is answered in place without allowlisting', async () => {
  const { worker, host, transport, dispatched, engine, starts } = await setup()
  const initial = await worker.request('bridge.getSnapshot')
  assert.equal(initial.allowOwnerInUnlistedGroups, false, 'clean installs stay fail-closed')
  await transport.simulateIncoming(ownerAt('/ai 总结一下', { messageId: 'om_before' }))
  assert.equal(dispatched.length, 0)
  assert.equal(writes(transport), 0)
  const discovered = (await worker.request('bridge.getSnapshot')).discoveredGroups ?? []
  assert.deepEqual(discovered.map((g) => g.chatId), [UNLISTED], 'group discovery unchanged')

  const startsBefore = starts()
  const snap = await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  assert.equal(snap.allowOwnerInUnlistedGroups, true)
  assert.equal(host.data().settings.allowOwnerInUnlistedGroups, true)
  assert.equal(starts(), startsBefore, 'no WebSocket reconnect')
  assert.equal(snap.connection.state, 'connected')

  await transport.simulateIncoming(ownerAt('/ai 总结一下', { messageId: 'om_owner_q' }))
  assert.equal(dispatched.length, 1)
  const { payload, webhookUrl } = dispatched[0]
  assert.equal(webhookUrl, 'https://orca.local/webhook/demobot')
  assert.equal(payload.target_bot, 'DemoBot')
  assert.equal(payload.sender_role, 'owner')
  assert.equal(payload.is_owner, true)
  assert.equal(payload.text, '总结一下')
  assert.match(payload.conversation_key, /^unl_[0-9a-f]{32}$/)
  assert.equal(payload.thread_bound, undefined)
  const raw = JSON.stringify(payload)
  for (const id of ['ou_owner', UNLISTED, 'cli_team_app']) assert.equal(raw.includes(id), false, id)
  assert.deepEqual(transport.reactions.map((r) => [r.action, r.emojiType, r.messageId]), [['add', 'OnIt', 'om_owner_q']])

  // Inline progress + answer on the triggering message; a requested thread is downgraded.
  assert.equal((await engine.handleBotProgress({ requestId: payload.request_id, text: '读取中' })).ok, true)
  const done = await engine.handleBotComplete({ requestId: payload.request_id, answer: '这是总结', replyMode: 'thread' })
  assert.equal(done.ok, true, done.message)
  assert.equal(done.reply_mode, 'inline')
  assert.equal(done.conversation_key, undefined)
  const reply = transport.cardReplies.at(-1)!
  assert.equal(reply.targetMessageId, 'om_owner_q')
  assert.equal(reply.replyInThread, false)
  assert.match(JSON.stringify(reply.card), /这是总结/)

  // `@bot /HelperBot ...` routes to HelperBot, exactly as in an allowlisted group.
  await transport.simulateIncoming(ownerAt('/HelperBot 部署', { messageId: 'om_owner_HelperBot' }))
  assert.equal(dispatched[1].payload.target_bot, 'HelperBot')
  assert.equal(dispatched[1].webhookUrl, 'https://orca.local/webhook/HelperBot')
  assert.equal(dispatched[1].payload.text, '部署')

  // Zero auto-allowlisting / privilege expansion.
  const after = await worker.request('bridge.getSnapshot')
  assert.equal(host.data().settings.allowedChatIds, ALLOWED)
  assert.equal(host.data().settings.groupMemberChatIds, 'oc_grp')
  assert.deepEqual(after.allowedChatIds, ['oc_grp', 'oc_other'])
  assert.deepEqual(after.groupMemberChatIds, ['oc_grp'])
  assert.equal(after.threads?.length, 0)
  assert.deepEqual((after.discoveredGroups ?? []).map((g) => g.chatId), [UNLISTED], 'still listed for the panel')
  assert.ok((after.discoveredGroups ?? [])[0].mentions >= 2)
  assert.equal(engine['store'].getBinding(payload.conversation_key), undefined, 'the unl_ key is never bound')
})

test('e2e: bare /HelperBot in an unlisted group needs allowGroupPrefixWithoutMention, exactly like allowlisted groups', async () => {
  const { worker, transport, dispatched } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(msg({ text: '/HelperBot 部署', messageId: 'om_bare_off' }))
  await transport.simulateIncoming(msg({ chatId: 'oc_grp', text: '/HelperBot 部署', messageId: 'om_bare_off_grp' }))
  assert.equal(dispatched.length, 0)
  assert.equal(writes(transport), 0)

  await worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: true })
  await transport.simulateIncoming(msg({ text: '/HelperBot 部署', messageId: 'om_bare_on' }))
  await transport.simulateIncoming(msg({ chatId: 'oc_grp', text: '/HelperBot 部署', messageId: 'om_bare_on_grp' }))
  assert.deepEqual(dispatched.map((d) => [d.payload.target_bot, d.payload.text]), [['HelperBot', '部署'], ['HelperBot', '部署']])
  assert.match(dispatched[0].payload.conversation_key, /^unl_/)
  assert.equal(dispatched[1].payload.conversation_key.startsWith('unl_'), false)

  // Still silent: bare /ai, unknown /commands, plain text, replies, non-Owner /HelperBot, bot /HelperBot.
  const silent: LarkIncomingMessage[] = [
    msg({ text: '/ai 部署', messageId: 'om_s1' }),
    msg({ text: '/unknown 部署', messageId: 'om_s2' }),
    msg({ text: '好的', messageId: 'om_s3' }),
    msg({ text: '接着说', parentId: 'om_bare_on', rootId: 'om_bare_on', messageId: 'om_s4' }),
    msg({ senderOpenId: MEMBER, text: '/HelperBot 部署', messageId: 'om_s5' }),
    msg({ senderOpenId: MEMBER, text: '@_user_1 /HelperBot 部署', mentions: BOT, messageId: 'om_s6' }),
    msg({ senderType: 'bot', rawSenderType: 'bot', senderOpenId: 'ou_other_bot', text: '/HelperBot 部署', messageId: 'om_s7' }),
    msg({ senderType: 'user', rawSenderType: 'app', text: '@_user_1 /HelperBot 部署', mentions: BOT, messageId: 'om_s8' })
  ]
  const writesBefore = writes(transport)
  for (const m of silent) await transport.simulateIncoming(m)
  assert.equal(dispatched.length, 2)
  assert.equal(writes(transport), writesBefore, 'zero Feishu writes')
})

test('e2e negative 5: unlisted groups never become proactive / structural targets; active-request reads work', async () => {
  const { worker, transport, dispatched, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  transport.chatHistory.set(`chat:${UNLISTED}`, [{
    chatId: UNLISTED, messageId: 'om_hist', msgType: 'text', createTimeMs: NOW - 5000, senderId: 'ou_owner', senderType: 'user',
    content: JSON.stringify({ text: '之前的讨论' })
  }])
  await transport.simulateIncoming(ownerAt('看下历史', { messageId: 'om_owner_esc' }))
  const { request_id: requestId, conversation_key: key } = dispatched[0].payload
  const settings = { domain: 'https://open.feishu.cn', appId: 'cli_team_app', targetBot: 'DemoBot' }
  const groupKey = groupAddress(UNLISTED, settings).conversationKey
  const before = writes(transport)

  // Structural / proactive tools on the unl_ key (or its request_id): forbidden.
  const keyed = [
    await engine.handleBotOpenThread({ requestId, introMarkdown: 'x' }),
    await engine.handleBotOpenThread({ requestId, introMarkdown: 'x', itemCard: { title: 't', status: 'planned' } }),
    await engine.handleBotItemCard({ conversationKey: key, card: { title: 't', status: 'planned' } }),
    await engine.handleBotAsk({ conversationKey: key, args: { question: '?', options: ['a', 'b'] } }),
    await engine.handleBotNotify({ conversationKey: key, text: 'hi' }),
    await engine.handleBotSendImage({ conversationKey: key, imagePath: '/tmp/x.png' })
  ]
  for (const outcome of keyed) {
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'forbidden', outcome.message)
    assert.match(outcome.message ?? '', /outside allowedChatIds/)
  }
  // By chat_id: refused exactly like any group that is not allowlisted.
  for (const outcome of [
    await engine.handleBotNotify({ chatId: UNLISTED, text: 'hi' }),
    await engine.handleBotNotify({ chatId: UNLISTED, text: 'hi', mentions: [{ openId: 'all' }] }),
    await engine.handleBotGroupTargets({ chatId: UNLISTED }),
    await engine.handleBotGroupTargets({ chatId: UNLISTED, query: 'Alice' })
  ]) {
    assert.equal(outcome.code, 'forbidden', outcome.message)
  }
  // By `group_<digest>` or the unl_ key: there is no such address at all (never resolvable).
  for (const outcome of [
    await engine.handleBotNotify({ conversationKey: groupKey, text: 'hi' }),
    await engine.handleBotChatHistory({ conversationKey: groupKey }),
    await engine.handleBotGroupTargets({ conversationKey: groupKey }),
    await engine.handleBotChatHistory({ conversationKey: key }),
    await engine.handleBotGetImages({ conversationKey: key }),
    await engine.handleBotGroupTargets({ conversationKey: key })
  ]) {
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'not_found', outcome.message)
  }
  const listing = await engine.handleBotGroupTargets({})
  assert.equal(listing.ok, true)
  assert.equal(JSON.stringify(listing).includes(UNLISTED), false, 'never listed as a group target')
  assert.equal(writes(transport), before, 'no Feishu write')

  // Read-only context of the active request itself still works.
  const history = await engine.handleBotChatHistory({ requestId })
  assert.equal(history.ok, true, history.message)
  assert.match(String(history.text), /之前的讨论/)
  assert.equal(JSON.stringify(history).includes(UNLISTED), false)
  const images = await engine.handleBotGetImages({ requestId })
  assert.equal(images.ok, true, images.message)
  // Handles never shown in this request (e.g. another request's) are refused.
  for (const res of [
    await engine.handleBotGetImage({ requestId, image: 'img_abcd' }),
    await engine.handleBotGetImages({ requestId, images: ['img_abcd'] }),
    await engine.handleBotReadFile({ requestId, file: 'file_abcd' })
  ]) {
    assert.equal(res.code, 'forbidden', res.message)
    assert.match(res.message ?? '', /Only handles shown in this request/)
  }
  assert.equal((await engine.handleBotComplete({ requestId, answer: '好' })).ok, true)
  assert.equal((await worker.request('bridge.getSnapshot')).threads?.length, 0)
})

test('e2e negative 7: owner-dm mode answers privately (no group write, no priv_ handle), refusing public writes', async () => {
  const { worker, transport, dispatched, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true, groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(ownerAt('/ai 私下回答', { messageId: 'om_owner_dm_mode' }))
  assert.equal(dispatched.length, 1)
  const { request_id: requestId, conversation_key: key, text } = dispatched[0].payload
  assert.equal(text, '私下回答')
  assert.match(key, /^unl_/, 'single-shot key, not a reusable priv_ handle')
  assert.equal(engine['store'].getReplyHandle(key), undefined)

  assert.equal((await engine.handleBotProgress({ requestId, text: '进行中' })).ok, true)
  assert.equal((await engine.handleBotComplete({ requestId, answer: '私密答复' })).ok, true)
  assert.equal((await engine.handleBotOpenThread({ requestId, introMarkdown: 'x' })).code, 'forbidden')
  assert.equal((await engine.handleBotNotify({ conversationKey: key, text: 'x' })).code, 'forbidden')
  assert.equal((await engine.handleBotNotify({ chatId: UNLISTED, text: 'x' })).code, 'forbidden')

  // Nothing was written into the unlisted group: no reaction, no reply, no send.
  assert.equal(transport.reactions.length, 0)
  assert.equal(transport.textReplies.length, 0)
  assert.equal(transport.cardReplies.filter((r) => r.targetMessageId === 'om_owner_dm_mode').length, 0)
  assert.equal(transport.cardSends.filter((s) => s.chatId === UNLISTED).length, 0)
  const dmText = JSON.stringify([...transport.cardSends, ...transport.sentCards, ...transport.cardPatches])
  assert.match(dmText, /私密答复/, 'the answer went to the Owner DM')
  // An empty `@bot` hint also stays private.
  const repliesBefore = transport.textReplies.length
  await transport.simulateIncoming(ownerAt('', { messageId: 'om_owner_dm_empty' }))
  assert.equal(transport.textReplies.length, repliesBefore)
  assert.equal(transport.cardReplies.filter((r) => r.targetMessageId === 'om_owner_dm_empty').length, 0)
  void worker
})

test('e2e negative 6: turning the toggle off revokes in-flight requests for good (restart + re-enable cannot replay)', async () => {
  const { worker, host, transport, dispatched, engine, record } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('在飞行中', { messageId: 'om_inflight' }))
  await transport.simulateIncoming(ownerAt('已答完', { messageId: 'om_answered' }))
  await transport.simulateIncoming(ownerAt('答复会失败', { messageId: 'om_failing' }))
  const inflight = dispatched[0]
  const answered = dispatched[1].payload.request_id
  const failing = dispatched[2].payload.request_id
  assert.equal(typeof inflight.options?.canAttempt, 'function')
  assert.equal(inflight.options!.canAttempt!(), true)
  assert.equal((await engine.handleBotComplete({ requestId: answered, answer: '好' })).ok, true)
  transport.failReplyForMessageIds.add('om_failing')
  assert.equal((await engine.handleBotComplete({ requestId: failing, answer: '旧答复' })).code, 'delivery_failed')
  transport.failReplyForMessageIds.delete('om_failing')
  // Allowlisted Owner requests are never touched by this toggle.
  await transport.simulateIncoming(ownerAt('白名单群的请求', { chatId: 'oc_grp', messageId: 'om_listed' }))
  const listed = dispatched[3].payload.request_id

  const writesBefore = writes(transport)
  const off = await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
  assert.equal(off.allowOwnerInUnlistedGroups, false)
  assert.equal(host.data().settings.allowOwnerInUnlistedGroups, false)
  for (const id of [inflight.payload.request_id, answered, failing]) {
    assert.equal(record(id)?.unlistedRevoked, true, id)
  }
  assert.equal(inflight.options!.canAttempt!(), false, 'webhook retry cancelled')
  assert.equal((await engine.handleBotProgress({ requestId: inflight.payload.request_id, text: 'x' })).code, 'already_settled')
  assert.equal((await engine.handleBotComplete({ requestId: inflight.payload.request_id, answer: '晚到' })).code, 'already_settled')
  for (const id of [inflight.payload.request_id, answered]) {
    assert.equal((await engine.handleBotChatHistory({ requestId: id })).code, 'forbidden')
    assert.equal((await engine.handleBotGetImages({ requestId: id, images: ['img_abcd'] })).code, 'forbidden')
    assert.equal((await engine.handleBotReadFile({ requestId: id, file: 'file_abcd' })).code, 'forbidden')
  }
  const closed = (await worker.request('bridge.getSnapshot')).recentRequests.find((r) => r.requestId === inflight.payload.request_id)
  assert.equal(closed?.status, 'posted')
  assert.match(closed?.deliveryError ?? '', /revoked/)
  assert.deepEqual(await engine.flushPendingDeliveries(), [])
  assert.equal(writes(transport), writesBefore, 'nothing posted after revocation')
  await transport.simulateIncoming(ownerAt('关掉之后', { messageId: 'om_after_off' }))
  assert.equal(dispatched.length, 4, 'new triggers are rejected at once')
  assert.equal(writes(transport), writesBefore)
  // The allowlisted Owner request is unaffected.
  assert.equal(record(listed)?.unlistedRevoked, undefined)
  assert.equal((await engine.handleBotComplete({ requestId: listed, answer: '照常' })).ok, true)

  // Restart, then re-enable through Settings: revoked requests stay dead.
  await worker.deactivate()
  const restarted = await setup({ host })
  await restarted.worker.request('bridge.updateSettings', { allowOwnerInUnlistedGroups: true })
  assert.equal((await restarted.worker.request('bridge.getSnapshot')).allowOwnerInUnlistedGroups, true)
  assert.deepEqual(await restarted.engine.flushPendingDeliveries(), [])
  for (const id of [inflight.payload.request_id, answered, failing]) {
    assert.equal(restarted.record(id)?.unlistedRevoked, true)
    assert.notEqual((await restarted.engine.handleBotComplete({ requestId: id, answer: 'replay' })).ok, true)
    assert.equal((await restarted.engine.handleBotChatHistory({ requestId: id })).code, 'forbidden')
  }
  assert.equal(writes(restarted.transport), 0, 'no replay after restart + re-enable')
  // A new request after re-enable works normally.
  await restarted.transport.simulateIncoming(ownerAt('重新打开后', { messageId: 'om_reenabled' }))
  assert.equal(restarted.dispatched.length, 1)
  assert.equal(restarted.dispatched[0].options!.canAttempt!(), true)
  assert.notEqual((await restarted.engine.handleBotChatHistory({ requestId: restarted.dispatched[0].payload.request_id })).code, 'forbidden')
})

test('e2e negative 6: queued progress PATCH, PATCH fallback, late fallback and timeout replies stop once revoked mid-flight', async () => {
  const { worker, transport, dispatched, engine, advance } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  const revokeDuring = () => {
    // Revoke while a Feishu call is on the wire (the request lock is held: not awaited).
    void worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
    return (async () => {
      for (let i = 0; i < 200 && (await engine.getSnapshot()).allowOwnerInUnlistedGroups; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    })()
  }

  // Queued (coalesced) progress frame, then revoked: the flush never PATCHes.
  await transport.simulateIncoming(ownerAt('话题里的问题', { messageId: 'om_q_progress', threadId: 'omt_owner' }))
  const queued = dispatched.at(-1)!.payload.request_id
  assert.equal((await engine.handleBotProgress({ requestId: queued, text: '第一帧' })).ok, true)
  assert.equal((await engine.handleBotProgress({ requestId: queued, text: '第二帧（排队）' })).ok, true)
  const patches = transport.cardPatches.length
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
  advance(5000)
  await new Promise((resolve) => setTimeout(resolve, 2200))
  assert.equal(transport.cardPatches.length, patches, 'the queued frame is dropped')

  // Terminal PATCH fails while access is revoked: no fallback reply.
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('再问一个', { messageId: 'om_q_fallback', threadId: 'omt_owner2' }))
  const fallback = dispatched.at(-1)!.payload.request_id
  assert.equal((await engine.handleBotProgress({ requestId: fallback, text: '进行中' })).ok, true)
  const progressCard = transport.cardReplies.at(-1)!.replyMessageId
  const replies = transport.cardReplies.length
  const patchCard = transport.patchCard.bind(transport)
  transport.patchCard = async (messageId, card) => {
    if (messageId !== progressCard) return patchCard(messageId, card)
    await revokeDuring()
    throw new Error('patch failed')
  }
  const done = await engine.handleBotComplete({ requestId: fallback, answer: '答复' })
  transport.patchCard = patchCard
  assert.equal(done.code, 'forbidden')
  assert.equal(transport.cardReplies.length, replies, 'no fallback reply')

  // Timeout card, then a late result whose reply fails while revoking: no new-message fallback.
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('超时的问题', { messageId: 'om_q_late' }))
  const lateId = dispatched.at(-1)!.payload.request_id
  advance(61_000)
  assert.deepEqual(await engine.sweepTimeouts(), [lateId])
  const sends = transport.cardSends.length + transport.sentCards.length
  const repliesBeforeLate = transport.cardReplies.length
  const replyCard = transport.replyCard.bind(transport)
  transport.replyCard = async () => {
    await revokeDuring()
    throw new Error('anchor recalled')
  }
  const late = await engine.handleBotComplete({ requestId: lateId, answer: '晚到' })
  transport.replyCard = replyCard
  assert.equal(late.code, 'forbidden')
  assert.equal(transport.cardSends.length + transport.sentCards.length, sends, 'no new-message fallback')
  assert.equal(transport.cardReplies.length, repliesBeforeLate)

  // A request that times out after revocation gets no timeout card either.
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('会在关闭后超时', { messageId: 'om_q_timeout_off' }))
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
  const writesBefore = writes(transport)
  advance(61_000)
  await engine.sweepTimeouts()
  assert.equal(writes(transport), writesBefore)
})

test('e2e negative 6: an in-flight media read returns nothing once access is revoked after the download', async () => {
  const { worker, transport, dispatched, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('看图', { messageId: 'om_q_media' }))
  const requestId = dispatched[0].payload.request_id
  const media = engine['media'] as unknown as Record<'viewOne' | 'viewMany' | 'readFile', (...args: unknown[]) => Promise<unknown>>
  for (const method of ['viewOne', 'viewMany', 'readFile'] as const) {
    media[method] = async () => {
      await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
      return { ok: true, count: 1, images: [{ handle: 'img_abcd', data: 'SECRET-BYTES' }], text: 'SECRET-FILE' }
    }
  }
  const results = [
    await engine.handleBotGetImages({ requestId, images: ['img_abcd'] }),
    await engine.handleBotGetImage({ requestId, image: 'img_abcd' }),
    await engine.handleBotReadFile({ requestId, file: 'file_abcd' })
  ]
  for (const [i, res] of results.entries()) {
    assert.equal(res.code, 'forbidden', `call ${i}: ${JSON.stringify(res)}`)
    assert.equal(JSON.stringify(res).includes('SECRET-'), false)
    // Re-enabling never revives the request: later calls are refused upfront.
    await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  }
})

test('e2e negative 2+6: unpairing or replacing the Owner revokes unlisted requests and fails closed for new ones', async () => {
  const { worker, transport, dispatched, engine, record } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('换主人之前', { messageId: 'om_before_repair' }))
  const first = dispatched[0]

  // Owner replacement through a fresh pairing code.
  const { code } = await worker.request('bridge.generatePairingCode')
  await transport.simulateIncoming(msg({
    chatType: 'p2p', chatId: 'oc_new_owner_dm', senderOpenId: 'ou_new_owner', text: `/pair ${code}`, messageId: 'om_repair'
  }))
  assert.equal(record(first.payload.request_id)?.unlistedRevoked, true)
  assert.equal(first.options!.canAttempt!(), false)
  const writesBefore = writes(transport)
  assert.equal((await engine.handleBotComplete({ requestId: first.payload.request_id, answer: 'x' })).code, 'already_settled')
  assert.equal((await engine.handleBotChatHistory({ requestId: first.payload.request_id })).code, 'forbidden')
  // The previous Owner is now just someone else: silent.
  await transport.simulateIncoming(ownerAt('我还是主人吗', { messageId: 'om_old_owner' }))
  assert.equal(dispatched.length, 1)
  assert.equal(writes(transport), writesBefore)

  // The new Owner works, then unpairing revokes it and fails closed even with the toggle on.
  await transport.simulateIncoming(ownerAt('新主人', { messageId: 'om_new_owner', senderOpenId: 'ou_new_owner' }))
  assert.equal(dispatched.length, 2)
  const second = dispatched[1]
  await worker.request('bridge.revokePairing')
  assert.equal(record(second.payload.request_id)?.unlistedRevoked, true)
  assert.equal(second.options!.canAttempt!(), false)
  assert.equal((await worker.request('bridge.getSnapshot')).allowOwnerInUnlistedGroups, true)
  await transport.simulateIncoming(ownerAt('没人配对', { messageId: 'om_unpaired', senderOpenId: 'ou_new_owner' }))
  assert.equal(dispatched.length, 2)
})

test('e2e negative 7: RPC validation, offline toggles never connect, and a later allowlisting behaves normally', async () => {
  const { worker, host, transport, dispatched, engine, starts } = await setup({ settings: { autoConnect: false } })
  for (const input of [{ enabled: 'yes' }, { enabled: 1 }, {}, undefined]) {
    await assert.rejects(
      worker.request('bridge.setOwnerUnlistedGroupAccess', input as unknown as { enabled: boolean }),
      /enabled must be a boolean/
    )
  }
  await assert.rejects(
    worker.request('bridge.updateSettings', { allowOwnerInUnlistedGroups: 'true' as unknown as boolean }),
    /allowOwnerInUnlistedGroups/
  )
  assert.equal(host.data().settings.allowOwnerInUnlistedGroups, undefined)
  assert.equal(starts(), 0)
  const on = await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  assert.equal(on.allowOwnerInUnlistedGroups, true)
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
  await worker.request('bridge.updateSettings', { allowOwnerInUnlistedGroups: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(starts(), 0, 'transport never started')
  assert.notEqual((await worker.request('bridge.getSnapshot')).connection.state, 'connected')
  assert.equal(host.data().settings.allowedChatIds, ALLOWED)
  void transport
  void dispatched
  void engine
})

test('e2e: once the Owner allowlists a group explicitly, normal allowlisted behavior applies (threads, binding)', async () => {
  const { worker, host, transport, dispatched, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('先在非白名单群', { messageId: 'om_pre_listing' }))
  assert.match(dispatched[0].payload.conversation_key, /^unl_/)
  await worker.request('bridge.updateSettings', { allowedChatIds: `${ALLOWED}\n${UNLISTED}` })
  assert.equal(host.data().settings.allowedChatIds, `${ALLOWED}\n${UNLISTED}`)
  await transport.simulateIncoming(ownerAt('现在是白名单群', { messageId: 'om_post_listing' }))
  const listed = dispatched[1].payload
  assert.match(listed.conversation_key, /^conv_/)
  const opened = await engine.handleBotOpenThread({ requestId: listed.request_id, introMarkdown: '开话题' })
  assert.equal(opened.ok, true, opened.message)
  // Turning the toggle off later does not affect the now-allowlisted group.
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
  await transport.simulateIncoming(ownerAt('关掉开关后', { messageId: 'om_after_toggle' }))
  assert.equal(dispatched.length, 3)
  assert.match(dispatched[2].payload.conversation_key, /^conv_/)
})

// ---------------------------------------------------------------------------------------------
// Review round 1 (Codex): five boundary fixes
// ---------------------------------------------------------------------------------------------

test('review fix 1: a groupReplyMode switch (either way) or allowlisting the group revokes unl_ requests for good', async () => {
  const { worker, host, transport, dispatched, engine, record } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  // In-place request, then owner-dm: no public reply and no DM card either.
  await transport.simulateIncoming(ownerAt('原地请求', { messageId: 'om_mode_inplace' }))
  const inPlace = dispatched[0]
  const writesBefore = writes(transport)
  await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
  assert.equal(record(inPlace.payload.request_id)?.unlistedRevoked, true)
  assert.equal(inPlace.options!.canAttempt!(), false)
  assert.equal((await engine.handleBotComplete({ requestId: inPlace.payload.request_id, answer: '晚了' })).code, 'already_settled')
  assert.equal(writes(transport), writesBefore, 'nothing posted after switching to owner-dm')

  // Owner-dm request, then back to in-place: revoked as well.
  await transport.simulateIncoming(ownerAt('私密请求', { messageId: 'om_mode_dm' }))
  const dm = dispatched[1]
  assert.match(dm.payload.conversation_key, /^unl_/)
  const dmWrites = writes(transport)
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  assert.equal(record(dm.payload.request_id)?.unlistedRevoked, true)
  assert.equal((await engine.handleBotProgress({ requestId: dm.payload.request_id, text: 'x' })).code, 'already_settled')
  assert.equal(writes(transport), dmWrites)

  // Allowlisting the group revokes the old unl_ record; removing it again (and restarting) never revives it.
  await transport.simulateIncoming(ownerAt('列入白名单前', { messageId: 'om_pre_allow' }))
  const old = dispatched[2].payload.request_id
  await worker.request('bridge.updateSettings', { allowedChatIds: `${ALLOWED}\n${UNLISTED}` })
  assert.equal(record(old)?.unlistedRevoked, true)
  await worker.request('bridge.updateSettings', { allowedChatIds: ALLOWED })
  await worker.deactivate()
  const restarted = await setup({ host })
  assert.equal(restarted.record(old)?.unlistedRevoked, true)
  assert.notEqual((await restarted.engine.handleBotComplete({ requestId: old, answer: 'replay' })).ok, true)
  assert.equal((await restarted.engine.handleBotChatHistory({ requestId: old })).code, 'forbidden')
  assert.equal(writes(restarted.transport), 0)
})

test('review fix 2: a late unl_ result never falls back to a standalone top-level card when its message is gone', async () => {
  const { transport, dispatched, engine, advance } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('会超时（非白名单群）', { messageId: 'om_late_unl' }))
  await transport.simulateIncoming(ownerAt('会超时（白名单群）', { chatId: 'oc_grp', messageId: 'om_late_grp' }))
  const [unl, grp] = dispatched.map((d) => d.payload.request_id)
  advance(61_000)
  assert.deepEqual((await engine.sweepTimeouts()).sort(), [unl, grp].sort())
  // Both triggering messages were recalled after the timeout card.
  transport.failReplyForMessageIds.add('om_late_unl')
  transport.failReplyForMessageIds.add('om_late_grp')
  const sends = () => transport.sentCards.filter((c) => c.target.receiveId === UNLISTED).length +
    transport.cardSends.filter((c) => c.chatId === UNLISTED).length

  const late = await engine.handleBotComplete({ requestId: unl, answer: '迟到的答复' })
  assert.equal(late.ok, false)
  assert.equal(late.code, 'delivery_failed', late.message)
  assert.equal(sends(), 0, 'no top-level card in the unlisted group')
  // Control: an allowlisted Owner request keeps the existing new-message fallback.
  const before = transport.cardSends.length + transport.sentCards.length
  assert.equal((await engine.handleBotComplete({ requestId: grp, answer: '迟到的答复' })).ok, true)
  assert.ok(transport.cardSends.length + transport.sentCards.length > before)
})

test('review fix 3: unl_ reads need a live request, and handles never cross requests', async () => {
  const { transport, dispatched, engine, advance } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  await transport.simulateIncoming(ownerAt('第一个', { messageId: 'om_read_1' }))
  await transport.simulateIncoming(ownerAt('第二个', { messageId: 'om_read_2' }))
  const [first, second] = dispatched.map((d) => d.payload.request_id)
  // A handle shown in the first request's context only.
  const issue = engine['media'].issuer(UNLISTED, [`req:${first}`])
  assert.ok(issue)
  const handle = issue({ kind: 'image', messageId: 'om_read_1', key: 'img_key_1' } as Parameters<typeof issue>[0])!
  assert.notEqual((await engine.handleBotGetImage({ requestId: first, image: handle })).code, 'forbidden')
  const crossed = await engine.handleBotGetImage({ requestId: second, image: handle })
  assert.equal(crossed.code, 'forbidden', crossed.message)

  // Settled (answered): every read on it is refused.
  assert.equal((await engine.handleBotChatHistory({ requestId: first })).ok, true)
  assert.equal((await engine.handleBotComplete({ requestId: first, answer: '好' })).ok, true)
  for (const res of [
    await engine.handleBotChatHistory({ requestId: first }),
    await engine.handleBotGetImages({ requestId: first }),
    await engine.handleBotGetImage({ requestId: first, image: handle }),
    await engine.handleBotReadFile({ requestId: first, file: 'file_abcd' })
  ]) {
    assert.equal(res.code, 'forbidden', res.message)
  }
  // Timed out counts as settled too.
  advance(61_000)
  await engine.sweepTimeouts()
  assert.equal((await engine.handleBotChatHistory({ requestId: second })).code, 'forbidden')
  assert.match((await engine.handleBotGetImages({ requestId: second })).message ?? '', /already settled/)
})

test('review fix 4: a policy change while the unl_ record is being written revokes it before any Feishu write', async () => {
  const { worker, transport, dispatched, engine, record } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  const store = engine['store']
  const save = store.saveRequest.bind(store)
  let savedId = ''
  store.saveRequest = async (rec: BridgeRequestRecord) => {
    if (rec.unlistedGroup && !savedId) {
      savedId = rec.requestId
      // Off and on again before the record exists: the sweep cannot see it, the generation can.
      await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
      await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
    }
    return save(rec)
  }
  await transport.simulateIncoming(ownerAt('竞态', { messageId: 'om_race' }))
  assert.ok(savedId)
  assert.equal(dispatched.length, 0, 'the Bot is never woken')
  assert.equal(writes(transport), 0, 'no reaction, no card')
  assert.equal(record(savedId)?.unlistedRevoked, true)
  assert.equal(record(savedId)?.status, 'posted')
  assert.equal((await engine.handleBotComplete({ requestId: savedId, answer: 'x' })).code, 'already_settled')
  // The next message under the (unchanged) current policy works.
  await transport.simulateIncoming(ownerAt('之后', { messageId: 'om_after_race' }))
  assert.equal(dispatched.length, 1)
})

test('review fix 5: unlisted access is re-checked right before the open_id retry and follow-up reactions', async () => {
  const { worker, transport, dispatched, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true, groupReplyMode: 'owner-dm' } })
  const revokeDuring = () => {
    void worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false })
    return (async () => {
      for (let i = 0; i < 200 && (await engine.getSnapshot()).allowOwnerInUnlistedGroups; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    })()
  }
  // The received card's DM chat_id send fails while access is revoked: the open_id retry must not go out.
  const targets: string[] = []
  const sendCard = transport.sendCard.bind(transport)
  transport.sendCard = async (params) => {
    targets.push(params.target.receiveIdType)
    if (params.target.receiveIdType === 'chat_id') {
      await revokeDuring()
      throw new Error('chat_id rejected')
    }
    return sendCard(params)
  }
  await transport.simulateIncoming(ownerAt('私密进度', { messageId: 'om_dm_retry' }))
  transport.sendCard = sendCard
  assert.deepEqual(targets, ['chat_id'], 'no open_id retry after revocation')
  assert.equal(dispatched.length, 0, 'revoked before dispatch: the Bot is never woken')
  assert.equal(transport.sentCards.length, 0)

  // In place: the answer was on the wire when access was revoked -> no OnIt removal, no DONE.
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('原地答复', { messageId: 'om_inplace_react' }))
  const inPlace = dispatched[0].payload.request_id
  const reactionsBefore = transport.reactions.length
  const replyCard = transport.replyCard.bind(transport)
  transport.replyCard = async (params) => {
    const res = await replyCard(params)
    await revokeDuring()
    return res
  }
  await engine.handleBotComplete({ requestId: inPlace, answer: '答复' })
  transport.replyCard = replyCard
  assert.equal(transport.reactions.length, reactionsBefore, 'no reaction writes after revocation')
})

// ---------------------------------------------------------------------------------------------
// Review round 2 (G9): concurrent policy switches
// ---------------------------------------------------------------------------------------------

/** Fires `request` without awaiting it (its sweep may wait on a held request lock) and waits until `done()`. */
async function whileInFlight(request: () => Promise<unknown>, done: () => Promise<boolean>): Promise<void> {
  void request().catch(() => undefined)
  for (let i = 0; i < 300 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 1))
}

test('G9 fix 1: allowlisting a group (allowDiscoveredGroup) and removing it mid-flight still revokes the unl_ request', async () => {
  const { worker, transport, dispatched, engine, record } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  const listed = async () => (await engine.getSnapshot()).allowedChatIds.includes(UNLISTED)
  const addReaction = transport.addReaction.bind(transport)
  transport.addReaction = async (messageId, emojiType) => {
    if (emojiType === 'OnIt') {
      // While the OnIt reaction is on the wire (the request lock is held): allowlist, then de-list.
      await whileInFlight(() => worker.request('bridge.allowDiscoveredGroup', { chatId: UNLISTED }), listed)
      await whileInFlight(() => worker.request('bridge.updateSettings', { allowedChatIds: ALLOWED }), async () => !(await listed()))
    }
    return addReaction(messageId, emojiType)
  }
  await transport.simulateIncoming(ownerAt('飞行中被加入又移出白名单', { messageId: 'om_flip' }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  transport.addReaction = addReaction
  assert.equal(dispatched.length, 0, 'never dispatched after the transient allowlisting')
  const id = engine['store'].listAllRequests().find((r: BridgeRequestRecord) => r.messageId === 'om_flip')?.requestId
  assert.ok(id)
  assert.equal(record(id)?.unlistedRevoked, true)
  assert.equal((await engine.handleBotComplete({ requestId: id, answer: 'x' })).ok, false)
})

test('G9 fix 2: a route hint is never posted in an unlisted group after a mid-claim switch to owner-dm', async () => {
  const { worker, transport, engine } = await setup({ settings: { allowOwnerInUnlistedGroups: true } })
  // Control: without a switch the Owner gets the usual hint in place.
  await transport.simulateIncoming(ownerAt('/unknown 做点什么', { messageId: 'om_hint_ok' }))
  assert.equal(transport.textReplies.length, 1)

  const store = engine['store']
  const claim = store.claimMessageId.bind(store)
  store.claimMessageId = async (messageId: string, at: number) => {
    if (messageId === 'om_hint_switch') await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
    return claim(messageId, at)
  }
  await transport.simulateIncoming(ownerAt('/unknown 做点什么', { messageId: 'om_hint_switch' }))
  assert.equal(transport.textReplies.length, 1, 'no public hint')
  assert.equal(transport.sentCards.length, 0, 'no DM notice either')
})

test('G9 fix 3: processing, late timeout-card and DONE writes re-check access right before they go out', async () => {
  let revokeInDispatch = false
  const env = await setup({
    settings: { allowOwnerInUnlistedGroups: true, groupReplyMode: 'owner-dm' },
    onDispatch: async () => {
      if (!revokeInDispatch) return
      await whileInFlight(
        () => env.worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false }),
        async () => !(await env.engine.getSnapshot()).allowOwnerInUnlistedGroups
      )
    }
  })
  const { worker, transport, dispatched, engine, advance } = env
  const revoke = () => whileInFlight(
    () => worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: false }),
    async () => !(await engine.getSnapshot()).allowOwnerInUnlistedGroups
  )

  // (a) Owner DM "received" card exists; revoked during dispatch -> no "processing" PATCH.
  revokeInDispatch = true
  await transport.simulateIncoming(ownerAt('私密', { messageId: 'om_g9_dm' }))
  revokeInDispatch = false
  assert.equal(dispatched.length, 1)
  assert.equal(transport.sentCards.length, 1, 'the received card')
  assert.equal(transport.cardPatches.length, 0, 'no processing PATCH after revocation')

  // (b) Late in-place result: revoked after the DONE reaction -> the timeout card is not PATCHed.
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('会超时', { messageId: 'om_g9_late' }))
  const lateId = dispatched.at(-1)!.payload.request_id
  advance(61_000)
  assert.deepEqual(await engine.sweepTimeouts(), [lateId])
  const patches = transport.cardPatches.length
  const addReaction = transport.addReaction.bind(transport)
  transport.addReaction = async (messageId, emojiType) => {
    const res = await addReaction(messageId, emojiType)
    if (emojiType === 'DONE') await revoke()
    return res
  }
  await engine.handleBotComplete({ requestId: lateId, answer: '迟到' })
  transport.addReaction = addReaction
  assert.equal(transport.cardPatches.length, patches, 'no timeout-card PATCH after revocation')

  // (c) On-time answer: revoked while the OnIt reaction is removed -> no DONE reaction.
  await worker.request('bridge.setOwnerUnlistedGroupAccess', { enabled: true })
  await transport.simulateIncoming(ownerAt('按时', { messageId: 'om_g9_done' }))
  const doneId = dispatched.at(-1)!.payload.request_id
  const deleteReaction = transport.deleteReaction.bind(transport)
  transport.deleteReaction = async (messageId, reactionId) => {
    await deleteReaction(messageId, reactionId)
    await revoke()
  }
  await engine.handleBotComplete({ requestId: doneId, answer: '答复' })
  transport.deleteReaction = deleteReaction
  assert.equal(transport.reactions.some((r) => r.messageId === 'om_g9_done' && r.emojiType === 'DONE'), false)
})
