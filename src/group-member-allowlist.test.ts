// Per-group, per-member read-only allowlist (`groupMemberAllowlist`, `bridge.setGroupMemberAllowlist`):
// guard rules, fail-closed Settings parsing, RPC validation, atomic narrowing from whole-group access,
// per-(chat, sender) revocation, the claim-vs-revoke race and unchanged `mem_` containment. No real
// Feishu chat is ever contacted: every test runs on MockLarkTransport.
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { effectiveGroupMemberAllowlist } from './bridge-engine'
import { evaluateIncomingMessage, groupMemberGate, groupMemberOptedIn, type GuardContext } from './guard'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import {
  MAX_GROUP_MEMBER_ALLOWLIST,
  maskFeishuId,
  parseGroupMemberAllowlist,
  parseGroupMemberAllowlistLines,
  serializeGroupMemberAllowlist,
  type BotRouteEntry,
  type BridgeRequestRecord,
  type OwnerPairingState
} from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const NOW = 1_795_666_800_000
const BOT = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'DemoBot' }]
const OWNER: OwnerPairingState = { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: NOW - 1000 }
// Distinct last 4 characters: the masked snapshot form (`ou_…1111`) still tells them apart.
const ALICE = 'ou_alice_1111'
const BOB = 'ou_bob_2222'

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: 'oc_grp',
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

/** `@bot <text>` from a non-Owner human (Alice unless `senderOpenId` says otherwise). */
function memberAt(text: string, overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return msg({ senderOpenId: ALICE, text: `@_user_1 ${text}`, mentions: BOT, ...overrides })
}

const DEFAULT_ROUTE: BotRouteEntry = { name: 'DemoBot', webhookUrl: 'https://orca.local/webhook/demobot', isDefault: true }
const REVIEWBOT: BotRouteEntry = { name: 'ReviewBot', webhookUrl: 'https://orca.local/webhook/ReviewBot', isDefault: false }

function guardCtx(overrides: Partial<GuardContext> = {}): GuardContext {
  return {
    ownerState: OWNER,
    allowedChatIds: ['oc_grp', 'oc_other'],
    defaultRoute: DEFAULT_ROUTE,
    routes: [DEFAULT_ROUTE, REVIEWBOT],
    botOpenId: 'ou_bot_demo',
    appId: 'cli_team_app',
    groupMemberChatIds: [],
    groupMemberAllowlist: { oc_grp: [ALICE] },
    groupReplyMode: 'in-place',
    now: NOW,
    ...overrides
  }
}

const APP_SECRET = 'member-test-app-secret-0123456789abcd'

async function setup(options: { settings?: Record<string, string | number | boolean>; host?: ReturnType<typeof mockHost> } = {}) {
  let fakeNow = NOW
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  transport.chatMembers.set('oc_grp', [
    { openId: ALICE, name: 'Alice' },
    { openId: BOB, name: 'Bob' }
  ])
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string; options?: BotDispatchOptions }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl, options: opts })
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
        botRoutes: 'ReviewBot=https://orca.local/webhook/ReviewBot',
        allowedChatIds: 'oc_grp\noc_other',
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
  return {
    worker, host, transport, dispatched, controller, engine: controller.engine,
    advance: (ms: number) => (fakeNow += ms)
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

function isInvalidParams(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 'invalid_params'
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 2))
  assert.ok(check(), label)
}

/** Asserts that a member request is permanently closed: no posting, no reads, no retries. */
async function assertRevoked(
  ctx: Awaited<ReturnType<typeof setup>>,
  entry: { payload: BotDispatchPayload; options?: BotDispatchOptions }
): Promise<void> {
  const requestId = entry.payload.request_id
  const before = writes(ctx.transport)
  assert.equal(entry.options?.canAttempt?.(), false, 'webhook retry cancelled')
  assert.notEqual((await ctx.engine.handleBotProgress({ requestId, text: 'x' })).ok, true, 'progress refused')
  assert.notEqual((await ctx.engine.handleBotComplete({ requestId, answer: 'x' })).ok, true, 'complete refused')
  assert.equal((await ctx.engine.handleBotChatHistory({ requestId })).code, 'forbidden', 'history refused')
  assert.equal(writes(ctx.transport), before, 'no Feishu write')
  const rec = (await ctx.worker.request('bridge.getSnapshot')).recentRequests.find((r) => r.requestId === requestId)
  assert.equal(rec?.status, 'posted')
  assert.match(rec?.deliveryError ?? '', /revoked/)
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('settings: the stored allowlist parses fail closed into sorted, deduplicated, bounded groups', () => {
  assert.deepEqual(parseGroupMemberAllowlist(undefined), {})
  assert.deepEqual(parseGroupMemberAllowlist(''), {})
  const raw = [
    '# comment = ou_commented',
    'oc_b = ou_z, ou_a ou_a;ou_m',
    'oc_a = ou_x',
    'oc_a = ou_y, not-an-id, on_union1234, oc_group, ou_bad!id',
    'ou_x = ou_y', // not a group
    '__proto__ = ou_proto',
    'constructor = ou_ctor',
    'oc_empty =',
    'oc_only_bad = garbage',
    'no equals sign ou_q',
    '  ',
    'oc_c=ou_c1,ou_c2'
  ].join('\n')
  const parsed = parseGroupMemberAllowlist(raw)
  assert.deepEqual(parsed, {
    oc_a: ['ou_x', 'ou_y'],
    oc_b: ['ou_a', 'ou_m', 'ou_z'],
    oc_c: ['ou_c1', 'ou_c2']
  })
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false)
  // Every line that did not take effect exactly as written is reported (valid ids still merge).
  assert.equal(parseGroupMemberAllowlistLines(raw).invalid.length, 7)
  assert.equal(serializeGroupMemberAllowlist(parsed), 'oc_a = ou_x, ou_y\noc_b = ou_a, ou_m, ou_z\noc_c = ou_c1, ou_c2')
  assert.deepEqual(parseGroupMemberAllowlist(serializeGroupMemberAllowlist(parsed)), parsed)

  const many = Array.from({ length: MAX_GROUP_MEMBER_ALLOWLIST + 20 }, (_, i) => `ou_m${String(i).padStart(4, '0')}`)
  const bounded = parseGroupMemberAllowlistLines(`oc_big = ${many.join(', ')}`)
  assert.equal(bounded.allowlist.oc_big.length, MAX_GROUP_MEMBER_ALLOWLIST)
  assert.equal(bounded.invalid.length, 1, 'an oversized group is reported')

  // Only allowlisted groups are honored.
  assert.deepEqual(
    effectiveGroupMemberAllowlist({ allowedChatIds: 'oc_a\noc_zzz', groupMemberAllowlist: 'oc_a = ou_x\noc_b = ou_y' }),
    { oc_a: ['ou_x'] }
  )
})

test('guard: whole-group groupMemberChatIds behaves exactly as before; per-member admits only listed humans', () => {
  // Whole group (backward compatibility): every human member, with or without an allowlist entry.
  const shapes: Array<GuardContext['groupMemberAllowlist']> = [undefined, {}, { oc_grp: [ALICE] }]
  for (const groupMemberAllowlist of shapes) {
    const ctx = guardCtx({ groupMemberChatIds: ['oc_grp'], groupMemberAllowlist })
    for (const sender of [ALICE, BOB]) {
      const d = evaluateIncomingMessage(memberAt('帮我看下', { senderOpenId: sender }), ctx)
      assert.equal(d.action === 'dispatch' && d.senderRole, 'group_member', `${sender} ${JSON.stringify(groupMemberAllowlist)}`)
    }
  }

  const ctx = guardCtx()
  assert.deepEqual(evaluateIncomingMessage(memberAt('帮我看下 CI'), ctx), {
    action: 'dispatch',
    targetBot: 'DemoBot',
    webhookUrl: 'https://orca.local/webhook/demobot',
    promptText: '帮我看下 CI',
    replyInThreadPreferred: true,
    senderRole: 'group_member'
  })
  // A listed member never routes by /<BotName>: the default entry Bot only.
  const routed = evaluateIncomingMessage(memberAt('/ReviewBot 部署'), ctx)
  assert.equal(routed.action === 'dispatch' && routed.targetBot, 'DemoBot')

  // An unlisted human is treated exactly like a member of a group that is not opted in.
  assert.deepEqual(evaluateIncomingMessage(memberAt('帮我看下', { senderOpenId: BOB }), ctx), {
    action: 'ignore', reason: 'group_missing_mention_or_prefix'
  })
  assert.equal(evaluateIncomingMessage(memberAt('/DemoBot 帮我看下', { senderOpenId: BOB }), ctx).action, 'reply_only')
  assert.equal(groupMemberGate(memberAt('x', { senderOpenId: BOB }), ctx), false)
  // Another group's list never leaks across groups.
  assert.equal(evaluateIncomingMessage(memberAt('帮我看下', { chatId: 'oc_other' }), ctx).action, 'ignore')
  // No sender id: fail closed (never matches any entry).
  for (const senderOpenId of [undefined, '']) {
    assert.equal(groupMemberOptedIn('oc_grp', senderOpenId, ctx), false)
    assert.equal(evaluateIncomingMessage(memberAt('x', { senderOpenId: senderOpenId as string }), ctx).action, 'ignore')
  }
  // Malformed runtime shapes never throw or admit anyone.
  assert.equal(groupMemberOptedIn('oc_grp', ALICE, { groupMemberAllowlist: { oc_grp: ALICE as unknown as string[] } }), false)
  assert.equal(groupMemberOptedIn('toString', ALICE, { groupMemberAllowlist: {} }), false)
})

test('guard: bots / apps / unknown sender types are refused even when their open_id is listed', () => {
  const ctx = guardCtx({ groupMemberAllowlist: { oc_grp: [ALICE, 'ou_other_bot'] } })
  const variants: Array<Partial<LarkIncomingMessage>> = [
    { senderType: 'app', rawSenderType: 'app' },
    { senderType: 'bot', rawSenderType: 'bot' },
    { senderType: 'user', rawSenderType: undefined },
    { senderType: 'user', rawSenderType: '' },
    { senderType: 'user', rawSenderType: 'USER' }
  ]
  for (const variant of variants) {
    for (const sender of [ALICE, 'ou_other_bot']) {
      const decision = evaluateIncomingMessage(memberAt('帮我看下', { senderOpenId: sender, ...variant }), ctx)
      assert.equal(decision.action, 'ignore', `${sender} ${JSON.stringify(variant)}`)
    }
  }
  // Other gates: unpaired, wrong app, owner-dm / missing mode, de-listed group, no @bot, Owner DM.
  const listed = memberAt('x')
  assert.equal(groupMemberGate(listed, guardCtx({ ownerState: { ...OWNER, ownerOpenId: undefined } })), false)
  assert.equal(groupMemberGate(listed, guardCtx({ ownerState: { ...OWNER, pairingAppId: 'cli_other' } })), false)
  assert.equal(groupMemberGate(listed, guardCtx({ groupReplyMode: 'owner-dm' })), false)
  assert.equal(groupMemberGate(listed, guardCtx({ groupReplyMode: undefined })), false)
  assert.equal(groupMemberGate(listed, guardCtx({ allowedChatIds: ['oc_other'] })), false)
  assert.equal(groupMemberGate(memberAt('x', { chatId: 'oc_owner_dm' }), guardCtx({
    allowedChatIds: ['oc_grp', 'oc_owner_dm'], groupMemberAllowlist: { oc_owner_dm: [ALICE] }
  })), false)
  assert.equal(evaluateIncomingMessage(msg({ senderOpenId: ALICE, text: '帮我看下' }), ctx).action, 'ignore')
  assert.equal(groupMemberGate(listed, guardCtx()), true)
})

test('guard: the paired Owner is never downgraded to a member, even when listed', () => {
  const ctx = guardCtx({ groupMemberAllowlist: { oc_grp: ['ou_owner', ALICE] } })
  const owner = evaluateIncomingMessage(msg({ text: '@_user_1 /ReviewBot 部署', mentions: BOT }), ctx)
  assert.equal(owner.action === 'dispatch' && owner.senderRole, 'owner')
  assert.equal(owner.action === 'dispatch' && owner.targetBot, 'ReviewBot')
  assert.equal(groupMemberGate(msg({ text: '@_user_1 x', mentions: BOT }), ctx), false)
})

test('rpc: setGroupMemberAllowlist validates every input with invalid_params and writes nothing', async () => {
  const { worker, host } = await setup({ settings: { allowedChatIds: 'oc_grp\noc_other\noc_owner_dm' } })
  const bad: unknown[] = [
    undefined,
    {},
    { chatId: 'oc grp', openIds: [ALICE] },
    { chatId: 'ou_x', openIds: [ALICE] },
    { chatId: 42, openIds: [ALICE] },
    { chatId: 'oc_not_listed', openIds: [ALICE] },
    { chatId: 'oc_owner_dm', openIds: [ALICE] },
    { chatId: 'oc_grp' },
    { chatId: 'oc_grp', openIds: ALICE },
    { chatId: 'oc_grp', openIds: { 0: ALICE } },
    { chatId: 'oc_grp', openIds: [42] },
    { chatId: 'oc_grp', openIds: [null] },
    { chatId: 'oc_grp', openIds: [''] },
    { chatId: 'oc_grp', openIds: ['   '] },
    { chatId: 'oc_grp', openIds: [ALICE, 'ou_bad id'] },
    { chatId: 'oc_grp', openIds: ['on_union1234'] },
    { chatId: 'oc_grp', openIds: ['oc_grp'] },
    { chatId: 'oc_grp', openIds: ['ou_'] },
    { chatId: 'oc_grp', openIds: [`ou_${'x'.repeat(129)}`] },
    { chatId: 'oc_grp', openIds: Array.from({ length: MAX_GROUP_MEMBER_ALLOWLIST + 1 }, (_, i) => `ou_m${i}`) }
  ]
  for (const input of bad) {
    let error: unknown
    await worker.request('bridge.setGroupMemberAllowlist', input as { chatId: string; openIds: string[] }).catch((err) => {
      error = err
    })
    assert.ok(isInvalidParams(error), `${JSON.stringify(input)?.slice(0, 80)} -> ${String(error)}`)
  }
  assert.equal(host.data().settings.groupMemberAllowlist, undefined, 'nothing written')
  assert.equal(host.data().settings.groupMemberChatIds, undefined)
  // Raw Settings patch: malformed lines are refused instead of silently narrowed.
  await assert.rejects(worker.request('bridge.updateSettings', { groupMemberAllowlist: 'oc_grp = ou_ok, bad' }), /groupMemberAllowlist/)
  await assert.rejects(worker.request('bridge.updateSettings', { groupMemberAllowlist: 'ou_x = ou_ok' }), /groupMemberAllowlist/)
  await assert.rejects(
    worker.request('bridge.updateSettings', { groupMemberAllowlist: 7 as unknown as string }),
    /groupMemberAllowlist/
  )
  assert.equal(host.data().settings.groupMemberAllowlist, undefined)

  // The full bound is accepted; ids are trimmed, deduplicated and sorted.
  const max = Array.from({ length: MAX_GROUP_MEMBER_ALLOWLIST }, (_, i) => `ou_m${String(i).padStart(4, '0')}`)
  const snap = await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [...max].reverse() })
  assert.equal(snap.groupMemberAllowlist?.oc_grp.length, MAX_GROUP_MEMBER_ALLOWLIST)
  const trimmed = await worker.request('bridge.setGroupMemberAllowlist', {
    chatId: ' oc_grp ', openIds: [` ${BOB} `, ALICE, BOB, ALICE]
  })
  assert.equal(host.data().settings.groupMemberAllowlist, `oc_grp = ${ALICE}, ${BOB}`)
  // The snapshot masks member open_ids like every other open_id the panel receives.
  assert.deepEqual(trimmed.groupMemberAllowlist, { oc_grp: [maskFeishuId(ALICE), maskFeishuId(BOB)] })
  assert.equal(JSON.stringify(trimmed).includes(ALICE), false)
  assert.equal(host.data().settings.allowedChatIds, 'oc_grp\noc_other\noc_owner_dm', 'allowlist untouched')
})

test('e2e: narrowing whole-group -> [Alice] is atomic and revokes only Bob in flight, also across restart and re-enable', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched, engine, advance } = ctx
  await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
  // Threaded requests: the first progress frame posts a progress card, the next one within the
  // throttle window is queued as a PATCH of that card.
  await transport.simulateIncoming(memberAt('Alice 的问题', { messageId: 'om_alice', threadId: 'omt_alice' }))
  await transport.simulateIncoming(memberAt('Bob 的问题', { messageId: 'om_bob', senderOpenId: BOB, threadId: 'omt_bob' }))
  const [alice, bob] = dispatched
  assert.equal(bob.payload.sender_role, 'group_member')
  const progressCard = async (requestId: string, label: string) => {
    const replies = transport.cardReplies.length
    assert.equal((await engine.handleBotProgress({ requestId, text: `${label} 第一帧` })).ok, true)
    assert.equal(transport.cardReplies.length, replies + 1, `${label}: a progress card was posted`)
    const card = transport.cardReplies.at(-1)!.replyMessageId
    const patches = transport.cardPatches.length
    assert.equal((await engine.handleBotProgress({ requestId, text: `${label} 第二帧（排队）` })).ok, true)
    assert.equal(transport.cardPatches.length, patches, `${label}: the second frame is queued, not sent yet`)
    return card
  }
  const aliceCard = await progressCard(alice.payload.request_id, 'Alice')
  const bobCard = await progressCard(bob.payload.request_id, 'Bob')
  assert.notEqual(aliceCard, bobCard)

  const snap = await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
  assert.deepEqual(snap.groupMemberChatIds, [], 'whole-group access removed')
  assert.deepEqual(snap.groupMemberAllowlist, { oc_grp: [maskFeishuId(ALICE)] })
  assert.notDeepEqual(snap.groupMemberAllowlist, { oc_grp: [maskFeishuId(BOB)] }, 'masked ids still distinguish members')
  assert.equal(host.data().settings.groupMemberChatIds, '')
  assert.equal(host.data().settings.groupMemberAllowlist, `oc_grp = ${ALICE}`)
  assert.equal(host.data().settings.allowedChatIds, 'oc_grp\noc_other')
  assert.equal(snap.connection.state, 'connected', 'no reconnect')

  advance(5000)
  await new Promise((resolve) => setTimeout(resolve, 2200))
  const patched = transport.cardPatches.map((p) => p.messageId)
  assert.ok(patched.includes(aliceCard), "control: Alice's queued PATCH is flushed")
  assert.equal(patched.includes(bobCard), false, "Bob's queued PATCH is blocked")
  await assertRevoked(ctx, bob)

  // Alice keeps working.
  assert.equal(alice.options!.canAttempt!(), true)
  assert.notEqual((await engine.handleBotChatHistory({ requestId: alice.payload.request_id })).code, 'forbidden')
  assert.equal((await engine.handleBotProgress({ requestId: alice.payload.request_id, text: '查看中' })).ok, true)
  const done = await engine.handleBotComplete({ requestId: alice.payload.request_id, answer: '给 Alice 的答复' })
  assert.equal(done.ok, true, done.message)
  // Answered inside Alice's own thread; no thread is bound and no conversation_key comes back.
  assert.equal(done.reply_mode, 'thread')
  assert.equal(done.conversation_key, undefined)
  assert.ok(
    JSON.stringify(transport.cardPatches.filter((p) => p.messageId === aliceCard)).includes('给 Alice 的答复'),
    "the answer lands on Alice's own progress card"
  )
  assert.equal(JSON.stringify(transport.cardPatches.filter((p) => p.messageId === bobCard)).includes('Bob'), false)
  // New messages: Alice in, Bob silent.
  await transport.simulateIncoming(memberAt('Alice 再问', { messageId: 'om_alice2' }))
  await transport.simulateIncoming(memberAt('Bob 再问', { messageId: 'om_bob2', senderOpenId: BOB }))
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2].payload.sender_role, 'group_member')

  // Re-enable the whole group and restart: Bob's old request stays closed for good.
  await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
  assert.equal(host.data().settings.groupMemberAllowlist, '', 'whole-group drops the narrower entry')
  await worker.deactivate()
  const restarted = await setup({ host })
  assert.deepEqual((await restarted.worker.request('bridge.getSnapshot')).groupMemberChatIds, ['oc_grp'])
  assert.deepEqual(await restarted.engine.flushPendingDeliveries(), [])
  const late = await restarted.engine.handleBotComplete({ requestId: bob.payload.request_id, answer: '迟到' })
  assert.notEqual(late.ok, true)
  assert.equal((await restarted.engine.handleBotChatHistory({ requestId: bob.payload.request_id })).code, 'forbidden')
  assert.equal(writes(restarted.transport), 0, 'nothing replayed after restart')
  assert.equal(bob.options!.canAttempt!(), false)
})

test('failure: a failed groupMemberAllowlist write while narrowing leaves disk and live state closed, also after restart', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched, controller } = ctx
  await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
  await transport.simulateIncoming(memberAt('Alice 的问题', { messageId: 'om_alice' }))
  await transport.simulateIncoming(memberAt('Bob 的问题', { messageId: 'om_bob', senderOpenId: BOB }))
  const [alice, bob] = dispatched

  // The host rejects the second single-key write (after `groupMemberChatIds` was already cleared).
  const handle = controller as unknown as { orca: OrcaWorkerApi }
  const { orca } = handle
  let failures = 0
  const settings = Object.create(orca.settings, {
    set: {
      value: async (key: string, value: unknown) => {
        if (key === 'groupMemberAllowlist') {
          failures++
          throw new Error('settings write failed')
        }
        return (orca.settings.set as (k: string, v: unknown) => Promise<void>)(key, value)
      }
    }
  })
  handle.orca = Object.create(orca, { settings: { value: settings } })
  await assert.rejects(
    worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] }),
    /settings write failed/
  )
  handle.orca = orca
  assert.equal(failures, 1)

  // Disk: whole-group cleared, the allowlist never landed.
  assert.equal(host.data().settings.groupMemberChatIds, '')
  assert.equal(host.data().settings.groupMemberAllowlist ?? '', '')
  // Live: resynced from disk, so nobody is admitted and both in-flight requests are revoked.
  const snap = await worker.request('bridge.getSnapshot')
  assert.deepEqual(snap.groupMemberChatIds, [])
  assert.deepEqual(snap.groupMemberAllowlist, {})
  await assertRevoked(ctx, bob)
  await assertRevoked(ctx, alice)
  await transport.simulateIncoming(memberAt('Bob 再问', { messageId: 'om_bob2', senderOpenId: BOB }))
  await transport.simulateIncoming(memberAt('Alice 再问', { messageId: 'om_alice2' }))
  assert.equal(dispatched.length, 2, 'no new member request is accepted')

  // Restart: still closed.
  await worker.deactivate()
  const restarted = await setup({ host })
  const after = await restarted.worker.request('bridge.getSnapshot')
  assert.deepEqual(after.groupMemberChatIds, [])
  assert.deepEqual(after.groupMemberAllowlist, {})
  assert.deepEqual(await restarted.engine.flushPendingDeliveries(), [])
  assert.notEqual((await restarted.engine.handleBotComplete({ requestId: bob.payload.request_id, answer: '迟到' })).ok, true)
  assert.equal((await restarted.engine.handleBotChatHistory({ requestId: bob.payload.request_id })).code, 'forbidden')
  await restarted.transport.simulateIncoming(memberAt('Bob 重启后', { messageId: 'om_bob3', senderOpenId: BOB }))
  assert.equal(restarted.dispatched.length, 0)
  assert.equal(writes(restarted.transport), 0, 'nothing posted after restart')
})

test('e2e: [Alice, Bob] -> [Alice] revokes Bob; [] revokes everyone and clears both settings', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched } = ctx
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE, BOB] })
  assert.equal(host.data().settings.groupMemberAllowlist, `oc_grp = ${ALICE}, ${BOB}`)
  await transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
  await transport.simulateIncoming(memberAt('B1', { messageId: 'om_b1', senderOpenId: BOB }))
  await transport.simulateIncoming(memberAt('E1', { messageId: 'om_e1', senderOpenId: 'ou_eve_unlisted' }))
  assert.equal(dispatched.length, 2, 'the unlisted member is ignored')
  const [a1, b1] = dispatched
  for (const { payload } of [a1, b1]) {
    assert.equal(payload.sender_role, 'group_member')
    assert.equal(payload.is_owner, false)
  }

  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
  await assertRevoked(ctx, b1)
  assert.equal(a1.options!.canAttempt!(), true)

  const cleared = await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [] })
  assert.deepEqual(cleared.groupMemberAllowlist, {})
  assert.deepEqual(cleared.groupMemberChatIds, [])
  assert.equal(host.data().settings.groupMemberAllowlist, '')
  assert.equal(host.data().settings.groupMemberChatIds, '')
  await assertRevoked(ctx, a1)
  // `[]` on a whole-group opt-in clears it as well.
  await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [] })
  assert.equal(host.data().settings.groupMemberChatIds, '')
})

test('e2e: setGroupMemberAccess(false) clears both settings for the group and revokes listed members', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched } = ctx
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_other', openIds: [BOB] })
  await transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
  const [a1] = dispatched
  const off = await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: false })
  assert.deepEqual(off.groupMemberChatIds, [])
  assert.deepEqual(off.groupMemberAllowlist, { oc_other: [maskFeishuId(BOB)] }, 'other groups untouched')
  assert.equal(host.data().settings.groupMemberAllowlist, `oc_other = ${BOB}`)
  await assertRevoked(ctx, a1)
  await transport.simulateIncoming(memberAt('A2', { messageId: 'om_a2' }))
  assert.equal(dispatched.length, 1, 'no hidden per-member backdoor left')
})

test('e2e: removing the group from allowedChatIds prunes its allowlist entry and revokes in flight', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched } = ctx
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_other', openIds: [BOB] })
  await transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
  const [a1] = dispatched
  const snap = await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_other' })
  assert.deepEqual(snap.groupMemberAllowlist, { oc_other: [maskFeishuId(BOB)] })
  assert.equal(host.data().settings.groupMemberAllowlist, `oc_other = ${BOB}`)
  await assertRevoked(ctx, a1)
  // Re-allowlisting starts Owner-only.
  await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_grp\noc_other' })
  await transport.simulateIncoming(memberAt('A2', { messageId: 'om_a2' }))
  assert.equal(dispatched.length, 1)
})

test('e2e: owner-dm mode, Owner unpair and Owner replacement revoke allowlisted member requests', async () => {
  // owner-dm switch.
  {
    const ctx = await setup()
    await ctx.worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
    await ctx.transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
    await ctx.worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
    await assertRevoked(ctx, ctx.dispatched[0])
    await ctx.worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
    assert.equal(ctx.dispatched[0].options!.canAttempt!(), false, 'switching back never revives it')
    await ctx.worker.deactivate()
  }
  // Unpair.
  {
    const ctx = await setup()
    await ctx.worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
    await ctx.transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
    await ctx.worker.request('bridge.revokePairing')
    await assertRevoked(ctx, ctx.dispatched[0])
    await ctx.worker.deactivate()
  }
  // Replacement by a new Owner via pairing code.
  {
    const ctx = await setup()
    await ctx.worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
    await ctx.transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
    const { code } = await ctx.worker.request('bridge.generatePairingCode')
    await ctx.transport.simulateIncoming(msg({
      chatType: 'p2p', chatId: 'oc_new_owner_dm', senderOpenId: 'ou_new_owner', text: `/pair ${code}`, messageId: 'om_repair'
    }))
    await assertRevoked(ctx, ctx.dispatched[0])
  }
})

test('e2e: a raw Orca Settings edit narrowing the allowlist revokes the dropped member at once', async () => {
  const ctx = await setup()
  const { worker, host, transport, dispatched, controller } = ctx
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE, BOB] })
  await transport.simulateIncoming(memberAt('A1', { messageId: 'om_a1' }))
  await transport.simulateIncoming(memberAt('B1', { messageId: 'om_b1', senderOpenId: BOB }))
  const [a1, b1] = dispatched
  const { orca } = controller as unknown as { orca: OrcaWorkerApi }
  // Hand edit, with junk that must be ignored (fail closed, never crash).
  await orca.settings.set('groupMemberAllowlist', `oc_grp = ${ALICE}, garbage\nnot a line\noc_not_listed = ${BOB}`)
  await waitFor(() => b1.options!.canAttempt!() === false, "Bob's request is revoked by the reload")
  await assertRevoked(ctx, b1)
  assert.equal(a1.options!.canAttempt!(), true)
  const snap = await worker.request('bridge.getSnapshot')
  assert.deepEqual(snap.groupMemberAllowlist, { oc_grp: [maskFeishuId(ALICE)] })
  void host

  // Mixed state by hand: a group in both settings keeps whole-group behavior.
  await orca.settings.set('groupMemberChatIds', 'oc_grp')
  await waitFor(() => true, 'settle')
  await new Promise((resolve) => setTimeout(resolve, 20))
  await transport.simulateIncoming(memberAt('Eve', { messageId: 'om_eve', senderOpenId: 'ou_eve_member' }))
  assert.equal(dispatched.at(-1)!.payload.sender_role, 'group_member')
  assert.equal(dispatched.length, 3)
})

test('race: a narrowing that lands (and flips back) while a member message is being claimed closes it for good', async () => {
  const { worker, transport, dispatched, controller } = await setup()
  await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
  const store = controller.store
  const save = store.saveRequest.bind(store)
  let raced = false
  store.saveRequest = async (record: BridgeRequestRecord) => {
    if (!raced && record.senderRole === 'group_member') {
      raced = true
      // Narrow to Alice (Bob loses access) and widen back to the whole group before the record lands:
      // the sweeps cannot see the unsaved record, and the final policy would admit Bob again.
      await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
      await worker.request('bridge.setGroupMemberAccess', { chatId: 'oc_grp', enabled: true })
    }
    return save(record)
  }
  await transport.simulateIncoming(memberAt('Bob 在竞争中', { messageId: 'om_race', senderOpenId: BOB }))
  assert.ok(raced)
  assert.equal(dispatched.length, 0, 'never dispatched')
  assert.equal(transport.reactions.length, 0, 'no reaction')
  const rec = (await worker.request('bridge.getSnapshot')).recentRequests.at(0)
  assert.equal(rec?.status, 'posted')
  assert.match(rec?.deliveryError ?? '', /revoked/)
  // A later message under the (unchanged) final policy works.
  await transport.simulateIncoming(memberAt('Bob 再问', { messageId: 'om_race2', senderOpenId: BOB }))
  assert.equal(dispatched.length, 1)
})

test('containment: an allowlisted member gets the unchanged mem_ read-only framing, routing, refusals and redaction', async () => {
  const { worker, transport, dispatched, engine } = await setup()
  transport.chatMembers.set('oc_grp', [{ openId: ALICE, name: `Alice ${APP_SECRET} ou_hidden_1234567` }])
  await worker.request('bridge.setGroupMemberAllowlist', { chatId: 'oc_grp', openIds: [ALICE] })
  await transport.simulateIncoming(memberAt(`/ReviewBot 部署一下 https://orca.local/webhook/demobot ${APP_SECRET}`, { messageId: 'om_contain' }))
  assert.equal(dispatched.length, 1)
  const { payload, webhookUrl } = dispatched[0]
  assert.equal(webhookUrl, 'https://orca.local/webhook/demobot', 'default entry Bot only')
  assert.equal(payload.target_bot, 'DemoBot')
  assert.equal(payload.sender_role, 'group_member')
  assert.equal(payload.is_owner, false)
  assert.match(payload.conversation_key, /^mem_[0-9a-f]{32}$/)
  assert.ok(payload.text.startsWith('[Group member request (NON-OWNER, READ-ONLY): '), payload.text.split('\n')[0])
  assert.equal(payload.text.includes('[Owner request]'), false)
  const raw = JSON.stringify(payload)
  for (const leak of [ALICE, 'ou_hidden', 'ou_owner', 'oc_grp', 'cli_team_app', APP_SECRET.slice(0, 20)]) {
    assert.equal(raw.includes(leak), false, `${leak} leaked`)
  }

  const { request_id: requestId, conversation_key: key } = payload
  const before = writes(transport)
  const outcomes = [
    await engine.handleBotOpenThread({ requestId, introMarkdown: 'x', itemCard: { title: 't', status: 'planned' } }),
    await engine.handleBotItemCard({ conversationKey: key, card: { title: 't', status: 'planned' } }),
    await engine.handleBotAsk({ conversationKey: key, args: { question: '?', options: ['a', 'b'] } }),
    await engine.handleBotNotify({ conversationKey: key, text: 'hi' }),
    await engine.handleBotSendImage({ conversationKey: key, imagePath: '/tmp/x.png' })
  ]
  for (const outcome of outcomes) {
    assert.equal(outcome.code, 'forbidden', outcome.message)
    assert.match(outcome.message ?? '', /group-member \(non-Owner\)/)
  }
  assert.equal(writes(transport), before, 'no Feishu write')
  const done = await engine.handleBotComplete({ requestId, answer: '只读答复', replyMode: 'thread' })
  assert.equal(done.ok, true, done.message)
  assert.equal(done.reply_mode, 'inline')
  assert.equal(done.conversation_key, undefined)
  assert.equal((await worker.request('bridge.getSnapshot')).threads?.length, 0)
})
