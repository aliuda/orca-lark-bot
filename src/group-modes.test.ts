import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { LarkIncomingMessage, LarkMessageItem } from './lark/types'
import { evaluateIncomingMessage } from './guard'
import {
  BARE_FORWARD_TASK,
  OWNER_REQUEST_HEADER,
  UNTRUSTED_CONTEXT_CLOSE,
  UNTRUSTED_CONTEXT_OPEN
} from './lark/message-context'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import { MockLarkTransport } from './mock-transport'
import type { OwnerPairingState } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const BOT_MENTION = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'DemoBot' }]
const APPLINK = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_grp'
const ASK_ARGS = { question: '要继续吗？', options: [{ label: '继续' }, { label: '停止' }] }

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: 'oc_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: '{}',
    text: '',
    mentions: [],
    createTimeMs: 1_795_666_800_000,
    ...overrides
  }
}

/** Expected Bot prompt: third-party context fenced as untrusted data, then the Owner's task. */
function framed(blocks: string[], task: string): string {
  return [UNTRUSTED_CONTEXT_OPEN, ...blocks, UNTRUSTED_CONTEXT_CLOSE, '', OWNER_REQUEST_HEADER, task].join('\n')
}

function textItem(messageId: string, body: string, extra: Partial<LarkMessageItem> = {}): LarkMessageItem {
  return { messageId, msgType: 'text', content: JSON.stringify({ text: body }), createTimeMs: 0, senderType: 'user', ...extra }
}

async function setup(options: {
  settings?: Record<string, string | number | boolean>
  owner?: OwnerPairingState
  host?: ReturnType<typeof mockHost>
  transport?: MockLarkTransport
}) {
  let fakeNow = 1_795_666_800_000
  const transport = options.transport ?? new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl })
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })
  const host = options.host ?? mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'DemoBot',
      webhookUrl: 'https://orca.local/webhook/demobot',
      botRoutes: 'ReviewBot=https://orca.local/webhook/ReviewBot',
      allowedChatIds: 'oc_grp',
      requestTimeoutSec: 30,
      autoConnect: true,
      ...options.settings
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': (options.owner ?? {
        ownerOpenId: 'ou_owner',
        ownerDmChatId: 'oc_owner_dm',
        pairedAt: fakeNow - 1000
      }) as Record<string, string | number>
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  return { worker, host, transport, dispatched, controller, advance: (ms: number) => (fakeNow += ms) }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('allowGroupPrefixWithoutMention: Owner /<BotName> works without @bot; everyone else stays silently ignored', async () => {
  const { worker, host, transport, dispatched } = await setup({})

  // Default (off): Owner prefix without @bot is ignored, and ignored chatter never touches dedupe storage.
  const before = (await worker.request('bridge.getSnapshot')).stats.dedupedMessages
  await transport.simulateIncoming(msg({ messageId: 'om_off', text: '/DemoBot 看下构建' }))
  assert.equal(dispatched.length, 0)
  assert.equal(transport.textReplies.length + transport.cardReplies.length, 0)
  assert.equal((await worker.request('bridge.getSnapshot')).stats.dedupedMessages, before)

  // Invalid values are rejected without persisting.
  await assert.rejects(worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: 'yes' as unknown as boolean }))
  await assert.rejects(worker.request('bridge.updateSettings', { groupReplyMode: 'loud' as unknown as 'owner-dm' }))
  assert.equal(host.data().settings.allowGroupPrefixWithoutMention, undefined)

  const snap = await worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: true })
  assert.equal(snap.allowGroupPrefixWithoutMention, true)
  assert.equal(host.data().settings.allowGroupPrefixWithoutMention, true)

  // Owner, no @bot: default bot and botRoutes entries, case-insensitive.
  await transport.simulateIncoming(msg({ messageId: 'om_demobot', text: '/demobot 看下构建' }))
  await transport.simulateIncoming(msg({ messageId: 'om_ReviewBot', text: '/REVIEWBOT: 修一下 flaky test' }))
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[0].payload.target_bot, 'DemoBot')
  assert.equal(dispatched[0].payload.text, '看下构建')
  assert.equal(dispatched[1].payload.target_bot, 'ReviewBot')
  assert.equal(dispatched[1].webhookUrl, 'https://orca.local/webhook/ReviewBot')
  // In-place group requests are acknowledged with the OnIt reaction only; the Bot picks inline / thread.
  assert.equal(transport.cardReplies.length, 0, 'no progress card in the group before the Bot answers')
  assert.deepEqual(
    transport.reactions.filter((r) => r.action === 'add').map((r) => [r.messageId, r.emojiType]),
    [
      ['om_demobot', 'OnIt'],
      ['om_ReviewBot', 'OnIt']
    ]
  )

  // Owner, no @bot, but not a configured route / no prefix / unlisted group -> silently ignored.
  await transport.simulateIncoming(msg({ messageId: 'om_prefix_collision', text: '/DemoBotbot 不误匹配' }))
  await transport.simulateIncoming(msg({ messageId: 'om_plain', text: '大家好' }))
  await transport.simulateIncoming(msg({ messageId: 'om_pair', text: '/pair 123456' }))
  await transport.simulateIncoming(msg({ messageId: 'om_unlisted', chatId: 'oc_other', text: '/DemoBot hi' }))
  // Non-owner without @bot -> silently ignored (no reply, no dispatch).
  await transport.simulateIncoming(msg({ messageId: 'om_stranger', senderOpenId: 'ou_stranger', text: '/DemoBot 删库' }))
  assert.equal(dispatched.length, 2)
  assert.equal(transport.textReplies.length, 0)

  // Non-owner WITH @bot keeps the existing explicit rejection.
  await transport.simulateIncoming(
    msg({ messageId: 'om_stranger_at', senderOpenId: 'ou_stranger', text: '@_user_1 /DemoBot 删库', mentions: BOT_MENTION })
  )
  assert.match(transport.textReplies.at(-1)?.text ?? '', /仅已配对的本机 Owner/)

  // Owner prefix-only with empty prompt gets a hint without the @bot example.
  await transport.simulateIncoming(msg({ messageId: 'om_empty', text: '/DemoBot' }))
  assert.match(transport.textReplies.at(-1)?.text ?? '', /例如：`\/DemoBot 帮我看下/)
  assert.equal(dispatched.length, 2)
  assert.deepEqual(worker.refusals, [])
})

test('groupReplyMode owner-dm: cards go to the Owner DM with AppLink; the group sees no card or reaction', async () => {
  const { worker, transport, dispatched, controller, advance } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  assert.equal((await worker.request('bridge.getSnapshot')).groupReplyMode, 'owner-dm')

  // Request 1 quotes a merge_forward message in the group.
  transport.messageLookup.set('om_fw', [
    { messageId: 'om_fw', msgType: 'merge_forward', content: '{}', createTimeMs: 0, senderId: 'ou_peer', senderType: 'user' },
    textItem('om_fw_1', '线上 500 了', { createTimeMs: 1, senderId: 'ou_peer', upperMessageId: 'om_fw' }),
    textItem('om_fw_2', '我先回滚', { createTimeMs: 2, senderId: 'ou_owner', upperMessageId: 'om_fw' })
  ])
  await transport.simulateIncoming(
    msg({ messageId: 'om_req_1', parentId: 'om_fw', rootId: 'om_fw', text: '@_user_1 /DemoBot 总结一下', mentions: BOT_MENTION })
  )
  assert.equal(dispatched.length, 1)
  assert.equal(
    dispatched[0].payload.text,
    framed(['[Quoted message]\nUser 1: [合并转发聊天记录]\n  User 1: 线上 500 了\n  Owner: 我先回滚'], '总结一下')
  )
  assert.equal(transport.cardReplies.length, 0, 'nothing is posted into the group')
  assert.equal(transport.reactions.length, 0, 'no OnIt reaction in silent mode')
  assert.equal(transport.sentCards.length, 1)
  const dmCard = transport.sentCards[0]
  assert.deepEqual(dmCard.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(dmCard.card), new RegExp(APPLINK.replace(/[?.]/g, '\\$&')))
  assert.match(JSON.stringify(dmCard.card), /总结一下/)
  assert.equal(/线上 500/.test(JSON.stringify(dmCard.card)), false, 'card preview shows only the user prompt')

  const req1 = dispatched[0].payload.request_id
  advance(1000)
  assert.equal((await controller.engine.handleBotProgress({ requestId: req1, stage: 'Reading', text: '阅读记录' })).ok, true)
  assert.equal((await controller.engine.handleBotComplete({ requestId: req1, answer: 'FINAL_1' })).ok, true)
  const patches = transport.cardPatches.filter((p) => p.messageId === dmCard.messageId)
  assert.ok(patches.length >= 3, 'processing + progress + final patches target the DM card')
  for (const p of patches) assert.match(JSON.stringify(p.card), /applink\.feishu\.cn/)
  assert.match(JSON.stringify(patches.at(-1)!.card), /FINAL_1/)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.textReplies.length, 0)
  assert.equal(transport.reactions.length, 0, 'no DONE reaction in silent mode')
  assert.equal(controller.store.getRequest(req1)?.status, 'posted')

  // Request 2: DM card patch fails on terminal -> a fresh DM card, never a group reply.
  await transport.simulateIncoming(msg({ messageId: 'om_req_2', text: '@_user_1 /ReviewBot 跑测试', mentions: BOT_MENTION }))
  const req2 = dispatched[1].payload.request_id
  const req2Card = transport.sentCards.at(-1)!
  transport.failPatchForMessageIds.add(req2Card.messageId)
  await controller.engine.handleBotFail({ requestId: req2, error: 'BOOM' })
  const fallback = transport.sentCards.at(-1)!
  assert.notEqual(fallback.messageId, req2Card.messageId)
  assert.deepEqual(fallback.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(fallback.card), /BOOM/)
  assert.equal(controller.store.getRequest(req2)?.replyMessageId, fallback.messageId)

  // Request 3: timeout is patched onto its DM card.
  await transport.simulateIncoming(msg({ messageId: 'om_req_3', text: '@_user_1 /DemoBot 慢任务', mentions: BOT_MENTION }))
  const req3Card = transport.sentCards.at(-1)!
  advance(31_000)
  const { timedOutIds } = await worker.request('bridge.sweepTimeouts')
  assert.deepEqual(timedOutIds, [dispatched[2].payload.request_id])
  assert.match(JSON.stringify(transport.cardPatches.filter((p) => p.messageId === req3Card.messageId).at(-1)!.card), /TIMEOUT/)

  // Owner guard hints (empty prompt) also stay private: DM notice card, nothing in the group.
  const textRepliesBefore = transport.textReplies.length
  await transport.simulateIncoming(msg({ messageId: 'om_empty_dm_mode', text: '@_user_1 /DemoBot', mentions: BOT_MENTION }))
  assert.equal(transport.textReplies.length, textRepliesBefore)
  assert.match(JSON.stringify(transport.sentCards.at(-1)!.card), /附带具体任务内容/)
  assert.match(JSON.stringify(transport.sentCards.at(-1)!.card), /applink\.feishu\.cn/)
  // ...and a non-owner's explicit @bot attempt is dropped silently: private mode never replies in the group.
  const cardsBefore = transport.sentCards.length
  await transport.simulateIncoming(
    msg({ messageId: 'om_stranger_dm_mode', senderOpenId: 'ou_stranger', text: '@_user_1 /DemoBot x', mentions: BOT_MENTION })
  )
  assert.equal(transport.textReplies.length, textRepliesBefore)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.sentCards.length, cardsBefore)

  // DM-originated requests are unaffected by owner-dm mode (still a reply to the DM message).
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
  assert.equal(transport.cardReplies.at(-1)?.targetMessageId, 'om_dm')
  assert.equal(transport.cardReplies.length, 1)

  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.recentRequests.find((r) => r.messageId === 'om_req_1')?.repliedToOwnerDm, true)
  assert.equal(snap.recentRequests.find((r) => r.messageId === 'om_dm')?.repliedToOwnerDm, undefined)
  assert.deepEqual(worker.refusals, [])
})

test('owner-dm falls back to open_id when ownerDmChatId is missing (legacy state) or rejected', async () => {
  // Legacy owner state without ownerDmChatId.
  const legacy = await setup({ settings: { groupReplyMode: 'owner-dm' }, owner: { ownerOpenId: 'ou_owner', pairedAt: 1 } })
  await legacy.transport.simulateIncoming(msg({ messageId: 'om_l1', text: '@_user_1 /DemoBot hi', mentions: BOT_MENTION }))
  assert.deepEqual(legacy.transport.sentCards[0].target, { receiveIdType: 'open_id', receiveId: 'ou_owner' })
  assert.equal(legacy.transport.cardReplies.length, 0)
  await main.deactivate()

  // chat_id rejected -> retried via open_id with a distinct idempotency uuid.
  const rejected = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  rejected.transport.failSendCardForReceiveIds.add('oc_owner_dm')
  await rejected.transport.simulateIncoming(msg({ messageId: 'om_r1', text: '@_user_1 /DemoBot hi', mentions: BOT_MENTION }))
  const sent = rejected.transport.sentCards[0]
  const reqId = rejected.dispatched[0].payload.request_id
  assert.deepEqual(sent.target, { receiveIdType: 'open_id', receiveId: 'ou_owner' })
  assert.equal(sent.uuid, reqId, 'same idempotency uuid so a delivered-but-timed-out chat_id send cannot duplicate')
  assert.equal(rejected.controller.store.getRequest(reqId)?.progressMessageId, sent.messageId)
  assert.equal(rejected.transport.cardReplies.length, 0)
})

test('DM merge_forward is expanded into the Bot prompt; lookup failure still dispatches with a note', async () => {
  const { transport, dispatched } = await setup({})
  transport.messageLookup.set('om_mf_dm', [
    { messageId: 'om_mf_dm', msgType: 'merge_forward', content: '{}', createTimeMs: 0, senderType: 'user' },
    textItem('om_a', 'A 说', { createTimeMs: 1, senderId: 'ou_a', upperMessageId: 'om_mf_dm' }),
    { messageId: 'om_b', msgType: 'file', content: '{"file_name":"log.txt"}', createTimeMs: 2, senderId: 'ou_b', senderType: 'user', upperMessageId: 'om_mf_dm' }
  ])
  const forward = (id: string) =>
    msg({
      messageId: id,
      chatId: 'oc_owner_dm',
      chatType: 'p2p',
      messageType: 'merge_forward',
      rawContent: '{"content":"Merged and Forwarded Message"}',
      text: '[合并转发聊天记录]'
    })

  await transport.simulateIncoming(forward('om_mf_dm'))
  // A bare forward is reference data with a fixed read-only task, never the Owner's instruction.
  assert.equal(dispatched[0].payload.text, framed(['[Forwarded chat history]\nUser 1: A 说\nUser 2: [文件: log.txt]'], BARE_FORWARD_TASK))
  assert.equal(dispatched[0].payload.sender_name, 'Owner')
  assert.match(JSON.stringify(transport.cardReplies[0].card), /合并转发聊天记录/)

  // Missing scope / API failure: dispatch is not blocked.
  transport.messageLookup.set('om_mf_denied', new Error('code=230027'))
  await transport.simulateIncoming(forward('om_mf_denied'))
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1].payload.text, framed(['[Forwarded chat history]\n(无法展开合并转发内容)'], BARE_FORWARD_TASK))
})

test('group routing requires a verified @bot mention and a raw /<BotName> prefix (no wrong-person wake-ups)', () => {
  const base = {
    ownerState: { ownerOpenId: 'ou_owner' },
    allowedChatIds: ['oc_grp'],
    defaultRoute: { name: 'DemoBot', webhookUrl: 'https://w/r', isDefault: true },
    routes: [{ name: 'DemoBot', webhookUrl: 'https://w/r', isDefault: true }],
    botOpenId: undefined as string | undefined,
    now: 0
  }
  const atAlice = msg({ text: '@_user_1 /DemoBot hi', mentions: [{ key: '@_user_1', openId: 'ou_alice', name: 'Alice' }] })
  const atBot = msg({ text: '@_user_1 /DemoBot hi', mentions: BOT_MENTION })
  const opted = { ...base, allowGroupPrefixWithoutMention: true }
  const known = { ...base, botOpenId: 'ou_bot_demo' }
  const knownOpted = { ...known, allowGroupPrefixWithoutMention: true }
  const ignored = { action: 'ignore', reason: 'group_missing_mention_or_prefix' }

  // Unknown bot open_id: no mention ever counts as @bot (no legacy any-mention fallback).
  assert.deepEqual(evaluateIncomingMessage(atAlice, base), ignored)
  assert.deepEqual(evaluateIncomingMessage(atBot, base), ignored)
  // Known bot id: only the verified self-mention routes.
  assert.equal(evaluateIncomingMessage(atBot, known).action, 'dispatch')
  assert.deepEqual(evaluateIncomingMessage(atAlice, known), ignored)
  // Prefix-only: `@Alice /DemoBot hi` is addressed to Alice, so it is not a bare command, even for the Owner.
  assert.deepEqual(evaluateIncomingMessage(atAlice, opted), ignored)
  assert.deepEqual(evaluateIncomingMessage(atAlice, knownOpted), ignored)
  assert.deepEqual(evaluateIncomingMessage({ ...atAlice, senderOpenId: 'ou_stranger' }, knownOpted), ignored)
  // ...while the raw prefix still works, and mentions inside the Owner's request are fine.
  const bare = msg({ text: '/DemoBot 问下 @_user_1 的意见', mentions: [{ key: '@_user_1', openId: 'ou_alice', name: 'Alice' }] })
  const decision = evaluateIncomingMessage(bare, opted)
  assert.equal(decision.action, 'dispatch')
  assert.equal(decision.action === 'dispatch' && decision.promptText, '问下 @_user_1 的意见')
})

test('concurrent wrong /pair attempts are serialized so the 5-attempt lockout cannot be bypassed', async () => {
  const { worker, transport } = await setup({ owner: {} })
  await worker.request('bridge.generatePairingCode')
  await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      transport.simulateIncoming(
        msg({ messageId: `om_race_${i}`, chatId: 'oc_dm_x', chatType: 'p2p', senderOpenId: 'ou_attacker', text: `/pair 00000${i}` })
      )
    )
  )
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.ownerPairing.pendingCode, undefined, 'code is invalidated after 5 concurrent failures')
  assert.equal(snap.ownerPairing.ownerOpenId, undefined)
  assert.ok(transport.textReplies.some((r) => /已达上限/.test(r.text)))
})

test('ignored group chatter does not rebuild / broadcast the panel snapshot per message; state changes still push', async () => {
  const { worker, transport, dispatched } = await setup({})
  const snapshots = () => worker.posts.filter((p) => p.event === 'bridge.snapshot').length
  const before = snapshots()
  for (let i = 0; i < 20; i++) {
    await transport.simulateIncoming(msg({ messageId: `om_noise_${i}`, senderOpenId: 'ou_peer', text: `闲聊 ${i}` }))
  }
  assert.equal(dispatched.length, 0)
  assert.equal(snapshots(), before, 'lastEventAt-only status churn is coalesced')
  await transport.stop()
  assert.equal(snapshots(), before + 1, 'connection-state changes are pushed immediately')
})

test('R2-P1-2: a transport-managed reconnect (error -> connected) flushes undelivered answers once', async () => {
  const { transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_rc', text: '@_user_1 /DemoBot hi', mentions: BOT_MENTION }))
  const reqId = dispatched[0].payload.request_id
  transport.failPatchForMessageIds.add(transport.sentCards[0].messageId)
  transport.failSendCardForReceiveIds.add('oc_owner_dm')
  transport.failSendCardForReceiveIds.add('ou_owner')
  transport.simulateStatus('error', 'WebSocket connection closed')
  assert.equal((await controller.engine.handleBotComplete({ requestId: reqId, answer: 'FINAL_RC' })).code, 'delivery_failed')
  assert.equal(controller.store.getRequest(reqId)?.status, 'completed')

  transport.failPatchForMessageIds.clear()
  transport.failSendCardForReceiveIds.clear()
  const patchesBefore = transport.cardPatches.length
  transport.simulateStatus('connected') // internal reconnect: no explicit transport.start()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(controller.store.getRequest(reqId)?.status, 'posted')
  assert.equal(transport.cardPatches.length, patchesBefore + 1)
  assert.match(JSON.stringify(transport.cardPatches.at(-1)?.card), /FINAL_RC/)
})

test('R3-P1-2: SDK publishes connected only at the real handshake (onReady), which flushes pending answers', async () => {
  const replies: string[] = []
  let ws: { onReady?: () => void; onReconnecting?: () => void; onReconnected?: () => void } = {}
  class Client {
    request = async (req: { method: string; url: string }) => {
      if (req.url === '/open-apis/bot/v3/info') return { code: 0, bot: { open_id: 'ou_bot_demo', app_name: 'DemoBot' } }
      if (req.url.endsWith('/reply')) {
        replies.push(req.url)
        return { code: 0, data: { message_id: `om_reply_${replies.length}` } }
      }
      return { code: 0, data: {} }
    }
  }
  class EventDispatcher {
    register() {
      return this
    }
  }
  class WSClient {
    constructor(opts: typeof ws) {
      ws = opts
    }
    async start() {} // SDK 1.77.0: launches reConnect(true) and returns before any handshake
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client, EventDispatcher, WSClient } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_team_app', appSecret: 'sec_test_123', domain: 'https://open.feishu.cn' }
  )
  const now = 1_795_666_800_000
  setWorkerTestOverrides({
    createTransport: async () => sdk,
    createDispatcher: () => ({ dispatch: async () => ({ accepted: true, statusCode: 200, attempts: 1 }) }),
    startCallbackServer: false,
    now: () => now
  })
  const pending = (id: string, createdAt: number) => ({
    requestId: id,
    messageId: `om_${id}`,
    chatId: 'oc_owner_dm',
    chatType: 'p2p',
    conversationKey: 'k',
    senderOpenId: 'ou_owner',
    rawText: 'x',
    promptText: 'x',
    targetBot: 'DemoBot',
    status: 'completed',
    outcome: 'completed',
    finalAnswer: 'PENDING_ANSWER',
    deliveryError: 'offline',
    progressHistory: [],
    createdAt,
    updatedAt: createdAt,
    deadlineAt: now + 60_000
  })
  const host = mockHost({
    settings: { appId: 'cli_team_app', domain: 'https://open.feishu.cn', targetBot: 'DemoBot', webhookUrl: 'https://orca.local/webhook/demobot', autoConnect: true },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: now - 1000 },
      'bridge:requests:v1': [pending('req_a', now - 2)] as never
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  const settle = () => new Promise((r) => setTimeout(r, 10))
  await settle()
  assert.equal((await worker.request('bridge.getSnapshot')).connection.state, 'connecting', 'start() returning is not a handshake')
  assert.equal(replies.length, 0, 'no delivery attempt before the handshake')

  ws.onReady?.() // first successful handshake (possibly after failed startup attempts)
  await settle()
  assert.equal((await worker.request('bridge.getSnapshot')).connection.state, 'connected')
  assert.equal(replies.length, 1)
  assert.equal(controller.store.getRequest('req_a')?.status, 'posted')

  // Later disconnect / recovery flushes again.
  await controller.store.saveRequest(pending('req_b', now - 1) as never)
  ws.onReconnecting?.()
  ws.onReconnected?.()
  await settle()
  assert.equal(replies.length, 2)
  assert.equal(controller.store.getRequest('req_b')?.status, 'posted')
})

test('sync: owner-dm late results stay in the Owner DM and clear a pending timeout delivery', async () => {
  const { worker, transport, dispatched, controller, advance } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_late', text: '@_user_1 /DemoBot 慢任务', mentions: BOT_MENTION }))
  const reqId = dispatched[0].payload.request_id

  // Timeout while Feishu is unreachable: the outcome is durable, delivery is pending.
  transport.failPatchForMessageIds.add(transport.sentCards[0].messageId)
  transport.failSendCardForReceiveIds.add('oc_owner_dm')
  transport.failSendCardForReceiveIds.add('ou_owner')
  advance(31_000)
  assert.deepEqual((await worker.request('bridge.sweepTimeouts')).timedOutIds, [reqId])
  assert.equal(controller.store.getRequest(reqId)?.status, 'timeout')
  assert.ok(controller.store.getRequest(reqId)?.deliveryError)
  transport.failPatchForMessageIds.clear()
  transport.failSendCardForReceiveIds.clear()

  // Late complete: one new card in the Owner DM (with jump-back link), nothing in the group.
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  const late = await controller.engine.handleBotComplete({ requestId: reqId, answer: 'FINAL_LATE' })
  assert.equal(late.ok, true)
  assert.equal(late.delivery, 'new_message')
  const lateCard = transport.sentCards.at(-1)!
  assert.deepEqual(lateCard.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(lateCard.card), /FINAL_LATE/)
  assert.match(JSON.stringify(lateCard.card), /applink\.feishu\.cn/)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.textReplies.length, 0)
  assert.equal(transport.cardSends.filter((s) => s.chatId === 'oc_grp').length, 0)
  assert.equal(transport.reactions.length, 0)
  const settled = controller.store.getRequest(reqId)
  assert.equal(settled?.status, 'posted')
  assert.equal(settled?.deliveredLate, true)
  assert.equal(settled?.deliveryError, undefined)
  // Delivered once; the pending timeout card is no longer flushed.
  assert.equal((await controller.engine.handleBotComplete({ requestId: reqId, answer: 'AGAIN' })).code, 'already_settled')
  assert.deepEqual(await controller.engine.flushPendingDeliveries(), [])
})

test('owner-dm refuses proactive sends to group messages and threads with no Feishu writes', async () => {
  const { worker, transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'in-place' } })
  await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 慢任务', mentions: BOT_MENTION }))
  await transport.simulateIncoming(
    msg({ messageId: 'om_thread', threadId: 'omt_existing', text: '@_user_1 /DemoBot 跟进', mentions: BOT_MENTION })
  )
  assert.equal(dispatched.length, 2)
  assert.ok(dispatched.every(({ payload }) => payload.conversation_key.startsWith('conv_')))
  const publicReactionCount = transport.reactions.length
  await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
  const sends = transport.sentCards.length
  const patches = transport.cardPatches.length
  const { engine } = controller
  for (const { payload } of dispatched) {
    const conversationKey = payload.conversation_key
    const notify = await engine.handleBotNotify({ conversationKey, text: 'PRIVATE_RESULT' })
    const ask = await engine.handleBotAsk({ conversationKey, args: ASK_ARGS })
    const item = await engine.handleBotItemCard({ conversationKey, card: { title: '私密事项', status: 'done' } })
    for (const refused of [notify, ask, item]) {
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'forbidden')
      assert.match(refused.message ?? '', /groupReplyMode is currently owner-dm/)
      assert.match(refused.message ?? '', /private conversation_key from an owner-dm webhook/)
    }
  }
  assert.equal(transport.sentCards.length, sends)
  assert.equal(transport.cardPatches.length, patches)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.textReplies.length, 0)
  assert.equal(transport.reactions.length, publicReactionCount)
})

test('private conversation keys are stable per group, thread and Bot and survive restart and mode changes', async () => {
  const seededTransport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  seededTransport.chatNames.set('oc_grp', '构建发布群')
  const initial = await setup({
    settings: { groupReplyMode: 'owner-dm', allowedChatIds: 'oc_grp\noc_other', groupRecentContextMessages: 0 },
    transport: seededTransport
  })
  const { host, transport, dispatched, controller, worker } = initial
  const send = (messageId: string, extra: Partial<LarkIncomingMessage> = {}) =>
    transport.simulateIncoming(msg({ messageId, text: '@_user_1 /DemoBot 测试', mentions: BOT_MENTION, ...extra }))
  await send('om_main_1')
  await send('om_main_2', { rootId: 'om_unrelated_quote' })
  await send('om_thread_1', { threadId: 'omt_a' })
  await send('om_thread_2', { threadId: 'omt_a', rootId: 'om_thread_1' })
  await send('om_thread_3', { threadId: 'omt_b' })
  await send('om_other', { chatId: 'oc_other' })
  await send('om_other_bot', { text: '@_user_1 /ReviewBot 测试' })
  const [key, main2, thread, thread2, otherThread, otherGroup, otherBot] =
    dispatched.map(({ payload }) => payload.conversation_key)
  for (const id of [key, main2, thread, thread2, otherThread, otherGroup, otherBot]) {
    assert.match(id, /^priv_[0-9a-f]{32}$/)
  }
  assert.equal(key, main2)
  assert.equal(thread, thread2)
  assert.equal(new Set([key, thread, otherThread, otherGroup, otherBot]).size, 5)
  const binding = controller.store.getReplyHandle(key)!
  assert.equal(binding.sourceChatName, '构建发布群')
  assert.equal(binding.visibility, 'owner-dm')
  assert.equal(binding.ownerOpenId, 'ou_owner')
  assert.equal(binding.ownerDmChatId, 'oc_owner_dm')
  assert.equal(controller.store.getReplyHandle(thread)?.sourceThreadId, 'omt_a')
  assert.equal(/https?:\/\//.test(JSON.stringify(binding)), false)
  assert.match(JSON.stringify(transport.sentCards[0]?.card), /构建发布群 · 私密回复，仅在 Owner 私聊中可见/)
  const req = dispatched[0].payload.request_id
  assert.equal((await controller.engine.handleBotComplete({ requestId: req, answer: '已开工' })).ok, true)
  assert.equal((await controller.engine.handleBotNotify({ conversationKey: key, text: 'FIRST' })).ok, true)
  assert.match(JSON.stringify(transport.sentCards.at(-1)?.card), /FIRST/)
  assert.ok(transport.sentCards.every(({ target }) => target.receiveId === 'oc_owner_dm'))
  assert.equal(transport.cardReplies.length + transport.textReplies.length + transport.reactions.length, 0)
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  await main.deactivate()

  const restarted = await setup({ host })
  assert.equal((await restarted.worker.request('bridge.getSnapshot')).groupReplyMode, 'in-place')
  const result = await restarted.controller.engine.handleBotNotify({ conversationKey: key, text: 'AFTER_RESTART' })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(restarted.transport.sentCards[0]?.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(restarted.transport.sentCards[0]?.card), /构建发布群/)
  assert.equal(restarted.transport.cardReplies.length + restarted.transport.textReplies.length + restarted.transport.reactions.length, 0)
  assert.equal(restarted.transport.cardSends.filter((sent) => sent.chatId === 'oc_grp').length, 0)
})

test('a private reply handle reads only its source history and expires with the pairing', async () => {
  const { worker, transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  const { engine, store } = controller
  const trigger = (messageId: string, extra: Partial<LarkIncomingMessage> = {}) =>
    transport.simulateIncoming(msg({ messageId, text: '@_user_1 /DemoBot 查历史', mentions: BOT_MENTION, ...extra }))
  await trigger('om_main')
  await trigger('om_thread', { threadId: 'omt_private' })
  const [group, thread] = dispatched.map(({ payload }) => payload)
  transport.chatHistory.set('chat:oc_grp', [textItem('om_group_history', 'GROUP_REFERENCE', { chatId: 'oc_grp' })])
  transport.chatHistory.set('thread:omt_private', [textItem('om_thread_history', 'THREAD_REFERENCE', { chatId: 'oc_grp', threadId: 'omt_private' })])
  const groupHistory = await engine.handleBotChatHistory({ conversationKey: group.conversation_key })
  assert.equal(groupHistory.conversation, 'group')
  assert.match(groupHistory.text ?? '', /GROUP_REFERENCE/)
  const threadHistory = await engine.handleBotChatHistory({ conversationKey: thread.conversation_key })
  assert.equal(threadHistory.conversation, 'thread')
  assert.match(threadHistory.text ?? '', /THREAD_REFERENCE/)
  assert.equal((threadHistory.text ?? '').includes('GROUP_REFERENCE'), false)
  assert.deepEqual(transport.listMessagesCalls.slice(-2).map((call) => call.container), [
    { type: 'chat', chatId: 'oc_grp' }, { type: 'thread', threadId: 'omt_private' }
  ])
  const reads = transport.listMessagesCalls.length
  // The image / file tools resolve the same private handle (no images were shown here).
  assert.equal((await engine.handleBotGetImages({ conversationKey: group.conversation_key })).ok, true)
  await worker.request('bridge.updateSettings', { allowedChatIds: '' })
  assert.equal((await engine.handleBotChatHistory({ conversationKey: group.conversation_key })).code, 'forbidden')
  assert.equal((await engine.handleBotChatHistory({ requestId: group.request_id })).code, 'forbidden')
  assert.equal((await engine.handleBotNotify({ conversationKey: group.conversation_key, text: 'PRIVATE_AFTER_REMOVAL' })).ok, true)
  assert.equal(transport.sentCards.at(-1)?.target.receiveId, 'oc_owner_dm')
  await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_grp' })

  const assertRevoked = async () => {
    assert.equal((await engine.handleBotNotify({ conversationKey: group.conversation_key, text: 'NOPE' })).code, 'forbidden')
    assert.equal((await engine.handleBotAsk({ conversationKey: group.conversation_key, args: ASK_ARGS })).code, 'forbidden')
    assert.equal((await engine.handleBotChatHistory({ conversationKey: group.conversation_key })).code, 'forbidden')
    assert.equal((await engine.handleBotChatHistory({ requestId: group.request_id })).code, 'forbidden')
    assert.equal((await engine.handleBotProgress({ requestId: thread.request_id, text: 'NOPE' })).code, 'forbidden')
    // Image and file reads through the old handle (or its request) are refused the same way.
    assert.equal((await engine.handleBotGetImages({ conversationKey: group.conversation_key })).code, 'forbidden')
    assert.equal((await engine.handleBotGetImages({ requestId: group.request_id })).code, 'forbidden')
    assert.equal((await engine.handleBotGetImage({ conversationKey: thread.conversation_key, image: 'img_ab12' })).code, 'forbidden')
    assert.equal((await engine.handleBotReadFile({ conversationKey: group.conversation_key, file: 'file_ab12' })).code, 'forbidden')
    assert.equal(transport.listMessagesCalls.length, reads)
  }
  await worker.request('bridge.updateSettings', { appId: 'cli_different_app' })
  await assertRevoked()
  await worker.request('bridge.updateSettings', { appId: 'cli_team_app' })
  await engine.revokeOwnerPairing()
  await assertRevoked()
  const pairAgain = async (openId: string, chatId: string, messageId: string) => {
    const { code } = await engine.createPairingCode()
    await transport.simulateIncoming(msg({ messageId, chatId, chatType: 'p2p', senderOpenId: openId, text: `/pair ${code}` }))
    assert.equal(store.getOwnerState().ownerOpenId, openId)
  }
  await pairAgain('ou_new_owner', 'oc_new_owner_dm', 'om_new_owner')
  await assertRevoked()
  await engine.revokeOwnerPairing()
  await pairAgain('ou_owner', 'oc_owner_dm', 'om_original_owner')
  await assertRevoked()
  assert.equal((await engine.handleBotComplete({ requestId: thread.request_id, answer: 'NOPE' })).code, 'forbidden')
  await trigger('om_new_handle')
  assert.notEqual(dispatched.at(-1)?.payload.conversation_key, group.conversation_key)
  assert.equal(transport.cardReplies.length + transport.reactions.length, 0)
  assert.ok(transport.sentCards.every(({ target }) => target.receiveId === 'oc_owner_dm'))
})

test('evicting a private handle refuses proactive sends and preserves in-flight private delivery', async () => {
  const { worker, transport, controller, dispatched } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_evict', text: '@_user_1 /DemoBot 测试', mentions: BOT_MENTION }))
  const { request_id: requestId, conversation_key: conversationKey } = dispatched[0].payload
  const { store, engine } = controller
  const original = store.getReplyHandle(conversationKey)!
  for (let i = 1; i <= 500; i++) {
    await store.upsertReplyHandle({
      ...original,
      conversationKey: `priv_${i.toString(16).padStart(32, '0')}`,
      sourceThreadId: `omt_${i}`,
      updatedAt: original.updatedAt + i
    })
  }
  assert.equal(store.getReplyHandle(conversationKey), undefined)
  await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
  assert.equal((await engine.handleBotNotify({ conversationKey, text: 'NOPE' })).code, 'not_found')
  assert.equal((await engine.handleBotAsk({ conversationKey, args: ASK_ARGS })).code, 'not_found')
  assert.equal((await engine.handleBotComplete({ requestId, answer: '仍然私发' })).ok, true)
  assert.equal(transport.sentCards.length, 1)
  assert.match(JSON.stringify(transport.cardPatches.at(-1)?.card), /仍然私发/)
  assert.equal(transport.cardReplies.length + transport.reactions.length, 0)
})

test('owner-dm still allows notify and ask to the paired Owner DM key', async () => {
  const { transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
  const conversationKey = dispatched[0].payload.conversation_key
  const sendsBefore = transport.sentCards.length
  const repliesBefore = transport.cardReplies.length

  const notify = await controller.engine.handleBotNotify({ conversationKey, text: 'NOTIFY_DM' })
  assert.equal(notify.ok, true)
  assert.equal(notify.delivery, 'new_message')
  const ask = await controller.engine.handleBotAsk({ conversationKey, args: ASK_ARGS })
  assert.equal(ask.ok, true)
  assert.ok(ask.question_id)

  const [notification, question] = transport.sentCards.slice(sendsBefore)
  assert.equal(transport.sentCards.length, sendsBefore + 2)
  for (const sent of [notification, question]) {
    assert.deepEqual(sent.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  }
  assert.match(JSON.stringify(notification.card), /NOTIFY_DM/)
  assert.equal(question.messageId, ask.message_id)
  assert.match(JSON.stringify(question.card), /要继续吗/)
  assert.equal(transport.cardReplies.length, repliesBefore)
})

test('in-place allows public group notify and ask and keeps the recalled-anchor fallback', async () => {
  const { worker, transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'in-place' } })
  await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 慢任务', mentions: BOT_MENTION }))
  const convKey = dispatched[0].payload.conversation_key
  await controller.engine.handleBotComplete({ requestId: dispatched[0].payload.request_id, answer: '已开工' })

  const pushed = await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOTIFY_GROUP' })
  assert.equal(pushed.ok, true)
  const groupReply = transport.cardReplies.at(-1)!
  assert.equal(groupReply.targetMessageId, 'om_group')
  assert.equal(groupReply.replyInThread, true)
  assert.match(JSON.stringify(groupReply.card), /NOTIFY_GROUP/)
  assert.equal(/applink\.feishu\.cn/.test(JSON.stringify(groupReply.card)), false, 'no jump-back link in the group')
  const asked = await controller.engine.handleBotAsk({ conversationKey: convKey, args: ASK_ARGS })
  assert.equal(asked.ok, true)
  const question = transport.cardReplies.at(-1)!
  assert.equal(question.targetMessageId, 'om_group')
  assert.equal(question.replyInThread, true)
  assert.equal(question.replyMessageId, asked.message_id)
  assert.match(JSON.stringify(question.card), /要继续吗/)
  assert.equal(transport.sentCards.length, 0)

  // Anchor recalled: falls back to a plain message in the same group chat (still not the DM).
  transport.failReplyForMessageIds.add('om_group')
  assert.equal((await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOTIFY_FALLBACK' })).ok, true)
  assert.equal(transport.cardSends.at(-1)?.chatId, 'oc_grp')
  assert.match(JSON.stringify(transport.cardSends.at(-1)?.card), /NOTIFY_FALLBACK/)
  transport.failReplyForMessageIds.clear()

  await worker.request('bridge.updateSettings', { allowedChatIds: '' })
  const refused = await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOPE' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'forbidden')
  assert.match(refused.message ?? '', /no longer in the allowedChatIds allowlist/)
  assert.deepEqual(worker.refusals, [])
})
