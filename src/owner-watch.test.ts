// Read-only @Owner watch (P0.1): wire metadata, matching, broadcast tagging, batch
// lifecycle on a fake clock, fences, byte cap / split, metadata_only, atomic publish, the
// reply-chain context window, and zero side effects on the command paths.
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { parseFeishuReceiveEvent } from './lark/feishu-transport'
import { fetchWatchWindow } from './lark/message-context'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import {
  buildWatchEnvelopes,
  detectBroadcast,
  encodeWithinCap,
  matchOwnerMention,
  OwnerMentionWatch,
  parseWatchChatIds,
  resolveWatchInboxDir,
  sanitizeWatchText,
  utf8Bytes,
  validateWatchEnvelope,
  WATCH_LIMITS,
  writeBindingDescriptor,
  type EnvelopeInput,
  type WatchClock,
  type WatchEnvelope,
  type WatchTextMode,
  type WatchTriggerRecord
} from './lark/owner-watch'
import type { LarkIncomingMessage, LarkMessageItem } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import type { OwnerPairingState } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const T0 = 1_795_666_800_000
const OWNER_ID = 'ou_owner'
const EPOCH_A = '11111111-1111-4111-8111-111111111111'
const EPOCH_B = '22222222-2222-4222-8222-222222222222'
const WATCHED = 'oc_watch'
const OWNER_MENTION = { key: '@_user_1', openId: OWNER_ID, name: '王主人' }

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

class FakeClock implements WatchClock {
  private t: number
  private seq = 0
  private readonly timers = new Map<number, { at: number; fn: () => void }>()
  constructor(start: number) {
    this.t = start
  }
  now(): number {
    return this.t
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }
  /** Moves time forward, firing due timers in order (including ones scheduled meanwhile). */
  advance(ms: number): void {
    const target = this.t + ms
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined
      for (const e of this.timers) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e
      if (!next) break
      this.timers.delete(next[0])
      this.t = next[1].at
      next[1].fn()
    }
    this.t = target
  }
  set(at: number): void {
    this.advance(at - this.t)
  }
  pending(): number {
    return this.timers.size
  }
}

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_1',
    chatId: WATCHED,
    chatType: 'group',
    rawChatType: 'group',
    senderOpenId: 'ou_zhang',
    senderType: 'user',
    rawSenderType: 'user',
    messageType: 'text',
    rawContent: JSON.stringify({ text: '@_user_1 请帮忙看下合同' }),
    text: '@_user_1 请帮忙看下合同',
    mentions: [OWNER_MENTION],
    createTimeMs: T0,
    ...overrides
  }
}

function item(id: string, at: number, text: string, extra: Partial<LarkMessageItem> = {}): LarkMessageItem {
  return {
    messageId: id,
    msgType: 'text',
    content: JSON.stringify({ text }),
    createTimeMs: at,
    senderId: 'ou_li',
    senderType: 'user',
    chatId: WATCHED,
    ...extra
  }
}

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'owner-watch-test-'))
}

async function inboxFiles(root: string): Promise<string[]> {
  try {
    return (await readdir(join(root, 'inbox', 'plugin'))).sort()
  } catch {
    return []
  }
}

async function readEnvelopes(root: string): Promise<WatchEnvelope[]> {
  const out: WatchEnvelope[] = []
  for (const name of await inboxFiles(root)) {
    out.push(JSON.parse(await readFile(join(root, 'inbox', 'plugin', name), 'utf8')) as WatchEnvelope)
  }
  return out
}

interface UnitHarness {
  watch: OwnerMentionWatch
  clock: FakeClock
  transport: MockLarkTransport
  root: string
  owner: { state: OwnerPairingState }
  settings: { appId: string; watchChatIds: string }
  observe(m: LarkIncomingMessage): void
}

async function unit(
  options: {
    textMode?: WatchTextMode
    transport?: boolean
    chats?: string
    inboxRoot?: string
    protectedDirs?: string[]
    afterStage?: () => Promise<void>
    afterPrepare?: () => Promise<void>
  } = {}
): Promise<UnitHarness> {
  const root = options.inboxRoot ?? (await tempRoot())
  const clock = new FakeClock(T0)
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const owner = { state: { ownerOpenId: OWNER_ID, ownerDmChatId: 'oc_dm', pairedAt: T0 - 1000, pairingEpoch: EPOCH_A, pairingAppId: 'cli_team_app' } as OwnerPairingState }
  const settings = { appId: 'cli_team_app', watchChatIds: options.chats ?? WATCHED }
  const watch = new OwnerMentionWatch({
    config: { appId: settings.appId, watchChatIdsRaw: settings.watchChatIds, textMode: options.textMode ?? 'full', inboxRoot: root },
    getTransport: () => (options.transport === false ? null : transport),
    getOwnerState: () => structuredClone(owner.state),
    names: { chatName: () => '项目群', memberName: (_c, id) => (id === 'ou_zhang' ? '张三' : undefined) },
    clock,
    protectedDirs: options.protectedDirs ?? [],
    testHooks: { afterStage: options.afterStage, afterPrepare: options.afterPrepare }
  })
  return { watch, clock, transport, root, owner, settings, observe: (m) => watch.observe(m, structuredClone(owner.state), settings) }
}

/** Raw `im.message.receive_v1` envelope as the direct transport receives it. */
function wire(opts: {
  id?: string
  senderType?: string | null
  chatType?: string | null
  sender?: string
  messageType?: string
  content: unknown
  mentions?: Array<{ key: string; id: { open_id: string }; name: string }>
}): Record<string, unknown> {
  const sender: Record<string, unknown> = { sender_id: { open_id: opts.sender ?? 'ou_zhang' } }
  if (opts.senderType !== null) sender.sender_type = opts.senderType ?? 'user'
  const message: Record<string, unknown> = {
    message_id: opts.id ?? 'om_w',
    chat_id: WATCHED,
    message_type: opts.messageType ?? 'text',
    content: JSON.stringify(opts.content),
    create_time: String(T0),
    mentions: opts.mentions ?? []
  }
  if (opts.chatType !== null) message.chat_type = opts.chatType ?? 'group'
  return { schema: '2.0', header: { event_id: 'ev_1', event_type: 'im.message.receive_v1' }, event: { sender, message } }
}

const OWNER_WIRE_MENTION = { key: '@_user_1', id: { open_id: OWNER_ID }, name: '王主人' }

async function viaNodeSdk(raw: Record<string, unknown>): Promise<LarkIncomingMessage> {
  const registered: Record<string, (data: unknown) => Promise<unknown>> = {}
  class Client {
    request = async () => ({ code: 0, bot: { open_id: 'ou_bot_demo', app_name: 'DemoBot' }, data: {} })
  }
  class EventDispatcher {
    register(handlers: Record<string, (data: unknown) => Promise<unknown>>) {
      Object.assign(registered, handlers)
      return this
    }
  }
  class WSClient {
    async start() {}
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client, EventDispatcher, WSClient } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_team_app', appSecret: 'test-only', domain: 'https://open.feishu.cn' }
  )
  let got: LarkIncomingMessage | undefined
  await sdk.start(async (m) => {
    got = m
  })
  // The SDK hands handlers the flattened event (header fields merged in).
  const event = raw.event as Record<string, unknown>
  await registered['im.message.receive_v1']({ event_id: 'ev_1', ...event })
  await sdk.stop()
  assert.ok(got)
  return got
}

async function bothTransports(raw: Record<string, unknown>): Promise<LarkIncomingMessage[]> {
  const direct = parseFeishuReceiveEvent(JSON.stringify(raw))
  assert.ok(direct)
  return [direct, await viaNodeSdk(raw)]
}

const CTX = { enabled: true, ownerOpenId: OWNER_ID, watchChatSet: new Set([WATCHED]) }

// ---------------------------------------------------------------------------------------------
// Wire metadata + matching (both transports)
// ---------------------------------------------------------------------------------------------

test('wire fixtures: text, direct post and locale-wrapped post @Owner match on both transports; raw types preserved', async () => {
  const fixtures = [
    wire({ content: { text: '@_user_1 请看一下' }, mentions: [OWNER_WIRE_MENTION] }),
    wire({
      messageType: 'post',
      content: { title: '', content: [[{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' 看下' }]] },
      mentions: [OWNER_WIRE_MENTION]
    }),
    wire({
      messageType: 'post',
      content: { zh_cn: { title: '周报', content: [[{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' 请审' }]] } },
      mentions: [OWNER_WIRE_MENTION]
    })
  ]
  for (const raw of fixtures) {
    for (const m of await bothTransports(raw)) {
      assert.equal(m.rawSenderType, 'user')
      assert.equal(m.rawChatType, 'group')
      assert.deepEqual(matchOwnerMention(m, CTX), { matched: true })
      assert.equal(detectBroadcast(m), false)
    }
  }
})

test('wire fixtures: @all variants are tag-only (never trigger); mixed @all + @Owner matches with broadcast_also', async () => {
  const allOnly = [
    wire({ content: { text: '@_all 下午开会' } }), // empty mentions[]
    wire({ content: { text: '@_all 下午开会' }, mentions: [{ key: '@_all', id: { open_id: '' }, name: '所有人' }] }),
    wire({ messageType: 'post', content: { title: '', content: [[{ tag: 'at', user_id: 'all' }, { tag: 'text', text: ' 通知' }]] } }),
    wire({ messageType: 'post', content: { en_us: { title: '', content: [[{ tag: 'at', user_id: 'all' }]] } } })
  ]
  for (const raw of allOnly) {
    for (const m of await bothTransports(raw)) {
      assert.equal(detectBroadcast(m), true, JSON.stringify(raw))
      assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'owner_not_mentioned' })
    }
  }
  const mixed = wire({
    content: { text: '@_all @_user_1 请确认' },
    mentions: [{ key: '@_all', id: { open_id: '' }, name: '所有人' }, OWNER_WIRE_MENTION]
  })
  for (const m of await bothTransports(mixed)) {
    assert.deepEqual(matchOwnerMention(m, CTX), { matched: true })
    assert.equal(detectBroadcast(m), true)
  }
  // Plain prose is not a broadcast.
  for (const text of ['@all 大家好', 'mail me at x@_allison.com', '所有人注意']) {
    assert.equal(detectBroadcast({ mentions: [], messageType: 'text', rawContent: JSON.stringify({ text }) }), false, text)
  }
  assert.equal(detectBroadcast({ mentions: [], messageType: 'text', rawContent: JSON.stringify({ text: '<at user_id="all">所有人</at> hi' }) }), true)
})

test('wire fixtures: missing sender_type / chat_type fail closed while the normalized command fields keep their defaults', async () => {
  const noSender = wire({ senderType: null, content: { text: '@_user_1 hi' }, mentions: [OWNER_WIRE_MENTION] })
  for (const m of await bothTransports(noSender)) {
    assert.equal(m.rawSenderType, undefined)
    assert.equal(m.senderType, 'user', 'command path default unchanged')
    assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'not_user_sender' })
  }
  const noChat = wire({ chatType: null, content: { text: '@_user_1 hi' }, mentions: [OWNER_WIRE_MENTION] })
  for (const m of await bothTransports(noChat)) {
    assert.equal(m.rawChatType, undefined)
    assert.equal(m.chatType, 'group', 'command path default unchanged')
    assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'not_group' })
  }
  const app = wire({ senderType: 'app', content: { text: '@_user_1 hi' }, mentions: [OWNER_WIRE_MENTION] })
  for (const m of await bothTransports(app)) assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'not_user_sender' })
  const self = wire({ sender: OWNER_ID, content: { text: '@_user_1 note to self' }, mentions: [OWNER_WIRE_MENTION] })
  for (const m of await bothTransports(self)) {
    assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'owner_or_empty_sender' })
  }
  const p2p = wire({ chatType: 'p2p', content: { text: '@_user_1 hi' }, mentions: [OWNER_WIRE_MENTION] })
  for (const m of await bothTransports(p2p)) assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'not_group' })
  // A post `at` node for the Owner without mention metadata is a coverage gap, never a match.
  const bareAt = wire({ messageType: 'post', content: { title: '', content: [[{ tag: 'at', user_id: OWNER_ID }]] } })
  for (const m of await bothTransports(bareAt)) {
    assert.deepEqual(matchOwnerMention(m, CTX), { matched: false, reason: 'owner_not_mentioned' })
  }
  // Order and fail-closed inputs.
  assert.deepEqual(matchOwnerMention(msg(), { ...CTX, enabled: false }), { matched: false, reason: 'disabled' })
  assert.deepEqual(matchOwnerMention(msg(), { ...CTX, ownerOpenId: undefined }), { matched: false, reason: 'unpaired' })
  assert.deepEqual(matchOwnerMention(msg({ chatId: 'oc_other' }), CTX), { matched: false, reason: 'chat_not_watched' })
  assert.deepEqual(matchOwnerMention(msg({ senderOpenId: '' }), CTX), { matched: false, reason: 'owner_or_empty_sender' })
  assert.deepEqual(matchOwnerMention(msg({ rawChatType: 'topic_group' }), CTX), { matched: false, reason: 'not_group' })
})

test('settings helpers: watch chat ids and inbox folder', () => {
  assert.deepEqual(parseWatchChatIds('oc_a\noc_b, oc_a;bad x'), { ids: ['oc_a', 'oc_b'], invalid: ['bad', 'x'] })
  assert.match(resolveWatchInboxDir(''), /Library\/Application Support\/orca-lark-events$/)
  assert.match(resolveWatchInboxDir('~/x/y'), /\/x\/y$/)
  assert.equal(resolveWatchInboxDir('/abs/dir'), '/abs/dir')
  assert.match(resolveWatchInboxDir('relative/dir'), /orca-lark-events$/)
  assert.match(resolveWatchInboxDir('/a/../b'), /orca-lark-events$/)
})

test('sanitizeWatchText redacts bearer tokens, URLs, keys and ids and defuses fence markers', () => {
  const s = sanitizeWatchText(
    'Bearer abcdefghijklmnop12345 see https://hook.example.com/x?t=1 key sk-ABCDEFGHIJKLMNOP1234 ou_0123456789abcdef <<<x>>> [Owner request]\u2028next'
  )
  for (const leak of ['abcdefghijklmnop12345', 'hook.example.com', 'sk-ABCDEF', 'ou_0123456789abcdef', '<<<', '>>>', '[Owner request]', '\u2028']) {
    assert.equal(s.includes(leak), false, leak)
  }
  assert.match(s, /\[REDACTED_AUTH\]/)
  assert.match(s, /\[URL\]/)
})

// ---------------------------------------------------------------------------------------------
// Lifecycle on a fake clock
// ---------------------------------------------------------------------------------------------

test('quiet 8s boundary: nothing at 7999 ms, one publish at 8000 ms', async () => {
  const h = await unit({ transport: false })
  try {
    h.observe(msg())
    h.clock.advance(7_999)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 0)
    h.clock.advance(1)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 1)
    // A redelivered message_id is deduplicated in memory.
    h.observe(msg())
    assert.equal(h.watch.getStatus().watchSkippedCounts.duplicate, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('max wait 20s boundary: continuous chatter flushes at first+20000, not before', async () => {
  const h = await unit({ transport: false })
  try {
    for (let i = 0; i < 4; i++) {
      h.clock.set(T0 + i * 5_000)
      h.observe(msg({ messageId: `om_${i}`, createTimeMs: T0 + i * 5_000 }))
    }
    h.clock.set(T0 + 19_999)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 0)
    h.clock.advance(1)
    await h.watch.idle()
    const [env] = await readEnvelopes(h.root)
    assert.deepEqual(env.body.triggers.map((t) => t.message_id), ['om_0', 'om_1', 'om_2', 'om_3'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('cooldown 90s survives idle cleanup: a trigger 10s after completion flushes at completion+90000', async () => {
  const h = await unit({ transport: false })
  try {
    h.observe(msg({ messageId: 'om_a' }))
    h.clock.advance(8_000)
    await h.watch.idle() // completes at T0+8000 -> cooldown until T0+98000; the idle entry is deleted
    assert.equal((await inboxFiles(h.root)).length, 1)
    assert.equal(h.clock.pending(), 0, 'no timers left: the entry is gone, only the cooldown record remains')
    h.clock.advance(10_000)
    h.observe(msg({ messageId: 'om_b', createTimeMs: T0 + 18_000 }))
    h.clock.set(T0 + 97_999)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 1, 'still cooling down at 89.999 s')
    h.clock.advance(1)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 2)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('rolling cap 30/h: the 31st batch waits for the next slot and wakes exactly then', async () => {
  const h = await unit({ transport: false })
  try {
    for (let i = 0; i < 30; i++) h.observe(msg({ messageId: `om_r${i}`, rootId: `om_root${i}` }))
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 30)
    h.clock.advance(1_000)
    h.observe(msg({ messageId: 'om_r30', rootId: 'om_root30' }))
    h.clock.set(T0 + 8_000 + 3_600_000 - 1)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 30)
    assert.ok((h.watch.getStatus().watchSkippedCounts.rate_wait ?? 0) >= 1)
    h.clock.advance(1)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 31)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('pending key cap: the 51st conversation evicts the oldest pending batch (counted as overflow)', async () => {
  const h = await unit({ transport: false })
  try {
    for (let i = 0; i < 51; i++) {
      h.clock.advance(10)
      h.observe(msg({ messageId: `om_k${i}`, rootId: `om_kroot${i}` }))
    }
    const st = h.watch.getStatus()
    assert.equal(st.watchSkippedCounts.overflow, 1)
    assert.equal(st.watchDropped, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('pending key cap evicts the OLDEST entry even in flight (design: abort, then clear); counted once, nothing published', async () => {
  const h = await unit()
  try {
    h.transport.listMessagesDelayMs = 30
    h.observe(msg({ messageId: 'om_live', rootId: 'om_liveroot' }))
    h.clock.advance(8_000) // detached; history read in flight
    for (let i = 0; i < 51; i++) {
      h.clock.advance(10)
      h.observe(msg({ messageId: `om_q${i}`, rootId: `om_qroot${i}` }))
    }
    // 52 keys vs cap 50: the in-flight entry (oldest) and the oldest pending one go.
    assert.equal(h.watch.getStatus().watchSkippedCounts.overflow, 2)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 0, 'the aborted in-flight batch never publishes')
    assert.equal(h.watch.getStatus().watchSkippedCounts.fenced ?? 0, 0, 'its loss is counted once, as overflow')
    assert.equal(h.watch.getStatus().watchDropped, 2)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('fences: pairingEpoch rotation during the in-flight history read drops the batch; enqueue under a new epoch replaces the entry', async () => {
  const h = await unit()
  try {
    h.transport.listMessagesDelayMs = 30
    h.observe(msg({ messageId: 'om_f1' }))
    h.clock.advance(8_000) // detached synchronously; history read in flight
    h.owner.state = { ...h.owner.state, pairingEpoch: EPOCH_B }
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 0)
    assert.equal(h.watch.getStatus().watchSkippedCounts.fenced, 1)

    // Pending under epoch B, then the Owner re-pairs (epoch A again is a different generation too).
    h.clock.advance(100_000)
    h.observe(msg({ messageId: 'om_f2' }))
    h.owner.state = { ...h.owner.state, pairingEpoch: EPOCH_A }
    h.observe(msg({ messageId: 'om_f3' }))
    h.transport.listMessagesDelayMs = 0
    h.clock.advance(8_000)
    await h.watch.idle()
    const envs = await readEnvelopes(h.root)
    assert.equal(envs.length, 1)
    assert.deepEqual(envs[0].body.triggers.map((t) => t.message_id), ['om_f3'], 'om_f2 belonged to the replaced generation')
    assert.equal(envs[0].recipient_binding.pairing_epoch, EPOCH_A)

    // Unpaired before publish: fenced.
    h.clock.advance(100_000)
    h.observe(msg({ messageId: 'om_f4' }))
    h.owner.state = {}
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('dispose cancels timers and in-flight readers; nothing is published afterwards', async () => {
  const h = await unit()
  try {
    h.transport.listMessagesDelayMs = 30
    h.observe(msg({ messageId: 'om_d1' }))
    h.observe(msg({ messageId: 'om_d2', rootId: 'om_other' }))
    h.clock.advance(8_000)
    h.watch.dispose()
    await h.watch.idle()
    h.clock.advance(100_000)
    assert.equal((await inboxFiles(h.root)).length, 0)
    assert.equal(h.clock.pending(), 0)
    h.observe(msg({ messageId: 'om_d3' }))
    assert.equal(h.clock.pending(), 0, 'a disposed watch ignores new messages')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('missing pairingEpoch fails closed (no batch, no timer)', async () => {
  const h = await unit()
  try {
    h.owner.state = { ownerOpenId: OWNER_ID, pairedAt: T0 }
    h.observe(msg())
    assert.equal(h.clock.pending(), 0)
    assert.equal(h.watch.getStatus().watchSkippedCounts.no_pairing_epoch, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Envelope, byte cap, metadata_only, publish
// ---------------------------------------------------------------------------------------------

function trigger(i: number, text: string): WatchTriggerRecord {
  return { message_id: `om_${String(i).padStart(3, '0')}`, create_time_ms: T0 + i, sender_label: '张三', msg_type: 'text', text, broadcast_also: false }
}

function input(triggers: WatchTriggerRecord[], contextCount: number, contextText: string): EnvelopeInput {
  return {
    appId: 'cli_team_app',
    pairingEpoch: EPOCH_A,
    producedAtMs: T0,
    containerKey: 'main',
    body: {
      chat_id: WATCHED,
      chat_name: '项目群',
      container: 'chat',
      context_scope: 'chat_recent',
      text_mode: 'full',
      triggers,
      context: Array.from({ length: contextCount }, (_, i) => ({
        message_id: `om_c${String(i).padStart(3, '0')}`,
        create_time_ms: T0 - 1000 + i,
        sender_label: 'User 1',
        msg_type: 'text',
        text: contextText
      })),
      chronology: 'create_time_best_effort',
      trigger_in_context: true,
      context_gap: false,
      overflow: 0
    }
  }
}

// CJK, emoji and characters that need JSON escaping.
const HEAVY = '中文内容😀"\\\n\t'.repeat(60)

test('16 KB UTF-8 cap: context dropped oldest first, then triggers clipped to 200, then a deterministic split', () => {
  // (1) Context only.
  const [one] = buildWatchEnvelopes(input([trigger(1, '请看')], 15, HEAVY))
  assert.ok(utf8Bytes(JSON.stringify(one)) <= WATCH_LIMITS.envelopeMaxBytes)
  assert.equal(one.body.truncated, true)
  assert.ok(one.body.context.length > 0 && one.body.context.length < 15)
  assert.equal(one.body.context.at(-1)?.message_id, 'om_c014', 'the newest context survives')
  assert.equal(one.body.triggers[0].text, '请看')
  assert.deepEqual(validateWatchEnvelope(one), [])

  // (2) Clip: ten huge triggers fit once clipped to 200 characters.
  const clipped = buildWatchEnvelopes(input(Array.from({ length: 10 }, (_, i) => trigger(i, HEAVY.repeat(3))), 5, HEAVY))
  assert.equal(clipped.length, 1)
  assert.equal(clipped[0].body.context.length, 0)
  for (const t of clipped[0].body.triggers) assert.ok([...t.text].length <= 200)

  // (3) Split: more triggers than one envelope can carry even clipped.
  const many = Array.from({ length: 40 }, (_, i) => trigger(40 - i, HEAVY)) // reverse order on purpose
  const parts = buildWatchEnvelopes(input(many, 3, HEAVY))
  assert.ok(parts.length > 1)
  const ids = parts.flatMap((p) => p.body.triggers.map((t) => t.message_id))
  assert.deepEqual(ids, [...ids].sort(), 'create_time order')
  assert.equal(new Set(ids).size, 40)
  parts.forEach((p, i) => {
    assert.ok(utf8Bytes(JSON.stringify(p)) <= WATCH_LIMITS.envelopeMaxBytes)
    assert.deepEqual(p.body.split, { index: i + 1, total: parts.length })
    assert.deepEqual(validateWatchEnvelope(p), [])
  })
  assert.equal(new Set(parts.map((p) => p.delivery_id)).size, parts.length)
  const again = buildWatchEnvelopes(input(many, 3, HEAVY))
  assert.deepEqual(again.map((p) => p.delivery_id), parts.map((p) => p.delivery_id), 'deterministic, stable delivery ids')
})

test('metadata_only emits zero message text and does not read history', async () => {
  const h = await unit({ textMode: 'metadata_only' })
  try {
    h.transport.chatHistory.set(`chat:${WATCHED}`, [item('om_ctx', T0 - 5000, 'CONTEXT_SENTINEL_秘密')])
    h.observe(msg({ text: '@_user_1 TRIGGER_SENTINEL_秘密', rawContent: JSON.stringify({ text: '@_user_1 TRIGGER_SENTINEL_秘密' }) }))
    h.clock.advance(8_000)
    await h.watch.idle()
    const files = await inboxFiles(h.root)
    assert.equal(files.length, 1)
    const raw = await readFile(join(h.root, 'inbox', 'plugin', files[0]), 'utf8')
    assert.equal(raw.includes('SENTINEL'), false)
    assert.equal(raw.includes('秘密'), false)
    const env = JSON.parse(raw) as WatchEnvelope
    assert.equal(env.body.text_mode, 'metadata_only')
    assert.equal(env.body.triggers[0].text, '')
    assert.deepEqual(env.body.context, [])
    assert.equal(env.body.degraded_reason, 'metadata_only')
    assert.equal(h.transport.listMessagesCalls.length, 0)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('atomic publish: staging -> inbox rename, 0600 file in 0700 dirs, valid envelope, no open_id; staging debris never reaches the inbox', async () => {
  const h = await unit()
  try {
    h.transport.chatHistory.set(`chat:${WATCHED}`, [
      item('om_ctx1', T0 - 60_000, '上次说的合同 https://docs.example.com/abc'),
      item('om_1', T0, '@_user_1 请帮忙看下合同', { senderId: 'ou_zhang' })
    ])
    h.observe(msg({ mentions: [OWNER_MENTION, { key: '@_all', name: '所有人' }] }))
    h.clock.advance(8_000)
    await h.watch.idle()
    const files = await inboxFiles(h.root)
    assert.equal(files.length, 1)
    assert.match(files[0], /^\d{13}-wch_[0-9a-f]{24}\.json$/)
    assert.deepEqual(await readdir(join(h.root, 'staging', 'plugin')), [])
    const p = join(h.root, 'inbox', 'plugin', files[0])
    assert.equal((await stat(p)).mode & 0o777, 0o600)
    assert.equal((await stat(join(h.root, 'inbox', 'plugin'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(h.root, 'staging', 'plugin'))).mode & 0o777, 0o700)
    const raw = await readFile(p, 'utf8')
    const env = JSON.parse(raw) as WatchEnvelope
    assert.deepEqual(validateWatchEnvelope(env), [])
    assert.equal(env.schema_version, 1)
    assert.equal(env.producer, 'plugin_watch')
    assert.equal(env.kind, 'watch')
    assert.deepEqual(env.recipient_binding, { type: 'bot_owner', app_id: 'cli_team_app', pairing_epoch: EPOCH_A })
    assert.equal(env.body.triggers[0].sender_label, '张三')
    assert.equal(env.body.triggers[0].broadcast_also, true)
    assert.equal(env.body.trigger_in_context, true)
    assert.equal(env.body.context_gap, false)
    assert.deepEqual(env.body.context.map((c) => c.message_id), ['om_ctx1'])
    assert.equal(raw.includes('docs.example.com'), false, 'URLs redacted')
    for (const id of ['ou_zhang', 'ou_owner', 'ou_li']) assert.equal(raw.includes(id), false, id)

    // Crash debris in staging: never in the watched leaf. Only THIS producer's own old names are
    // cleaned; foreign files (any name, any age) are never touched.
    const old = (T0 - 7_200_000) / 1000
    const debris = join(h.root, 'staging', 'plugin', 'wch_0123456789abcdef01234567.0123456789ab.tmp')
    const foreign = ['wch_dead.tmp', 'notes.txt'].map((n) => join(h.root, 'staging', 'plugin', n))
    for (const f of [debris, ...foreign]) {
      await writeFile(f, '{}', { mode: 0o600 })
      await utimes(f, old, old)
    }
    assert.equal((await inboxFiles(h.root)).length, 1)
    assert.equal(await h.watch.startMaintenance(), 1)
    assert.deepEqual(await readdir(join(h.root, 'staging', 'plugin')), ['notes.txt', 'wch_dead.tmp'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// fetchWatchWindow
// ---------------------------------------------------------------------------------------------

test('fetchWatchWindow: one 50-item page, reply chain filtered BEFORE keeping the newest 15', async () => {
  const transport = new MockLarkTransport()
  const history: LarkMessageItem[] = []
  // 20 newer unrelated messages, then the chain (root + 18 replies) further down the page.
  for (let i = 0; i < 20; i++) history.push(item(`om_n${i}`, T0 - i * 1000, `闲聊 ${i}`))
  history.push(item('om_root', T0 - 100_000, '合同初稿'))
  for (let i = 0; i < 18; i++) history.push(item(`om_c${i}`, T0 - 90_000 + i * 100, `回复 ${i}`, { rootId: 'om_root' }))
  history.push(item('om_trig', T0 - 50, '@王主人 看下', { rootId: 'om_root' }))
  transport.chatHistory.set(`chat:${WATCHED}`, history)
  const res = await fetchWatchWindow({
    transport,
    container: { type: 'chat', chatId: WATCHED },
    triggers: ['om_trig'],
    rootId: 'om_root'
  })
  assert.ok(res.ok)
  assert.equal(transport.listMessagesCalls.length, 1)
  assert.equal(transport.listMessagesCalls[0].pageSize, 50)
  assert.equal(res.scope, 'reply_chain')
  assert.equal(res.items.length, 15)
  assert.ok(res.items.every((i) => i.rootId === 'om_root' || i.messageId === 'om_root'))
  assert.deepEqual(res.items.map((i) => i.messageId).slice(-2), ['om_c16', 'om_c17'], 'newest kept, oldest first')
  assert.equal(res.items.some((i) => i.messageId === 'om_trig'), false, 'triggers are not repeated as context')
  assert.equal(res.contextGap, false)

  const missing = await fetchWatchWindow({ transport, container: { type: 'chat', chatId: WATCHED }, triggers: ['om_absent'] })
  assert.ok(missing.ok)
  assert.equal(missing.contextGap, true)
  assert.equal(missing.scope, 'chat_recent')

  transport.listMessagesDelayMs = 200
  const slow = await fetchWatchWindow({ transport, container: { type: 'chat', chatId: WATCHED }, triggers: [], timeoutMs: 20 })
  assert.deepEqual(slow, { ok: false, reason: 'timeout' })
  transport.listMessagesDelayMs = 0
  transport.chatHistory.set(`chat:${WATCHED}`, Object.assign(new Error('no permission'), { feishuCode: 230027 }))
  assert.deepEqual(await fetchWatchWindow({ transport, container: { type: 'chat', chatId: WATCHED }, triggers: [] }), {
    ok: false,
    reason: 'permission'
  })
})

// ---------------------------------------------------------------------------------------------
// Engine integration: zero side effects on command paths
// ---------------------------------------------------------------------------------------------

interface WorkerHarness {
  transport: MockLarkTransport
  dispatched: BotDispatchPayload[]
  clock: FakeClock
  root: string
  host: ReturnType<typeof mockHost>
  storageWrites(): number
  transportWrites(): number
  mounted: Awaited<ReturnType<typeof mountWorker>>
}

async function worker(watch: boolean, owner: OwnerPairingState, extra: Record<string, string> = {}): Promise<WorkerHarness> {
  const root = await tempRoot()
  const clock = new FakeClock(T0)
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const dispatched: BotDispatchPayload[] = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload) {
      dispatched.push(payload)
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => clock.now(),
    watchClock: clock,
    watchProtectedDirs: []
  })
  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'DemoBot',
      // The dispatcher is injected: the route only needs to be non-empty, never a real destination.
      webhookUrl: `injected-dispatcher:${randomUUID()}`,
      allowedChatIds: WATCHED,
      autoConnect: true,
      ...(watch ? { watchChatIds: WATCHED, watchInboxDir: root } : {}),
      ...extra
    },
    secrets: { [SECRET_APP_SECRET]: 'test-only' },
    storage: { 'bridge:owner:v1': owner as Record<string, string | number> }
  })
  const mounted = await mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 20))
  // The first binding descriptor is published after the persisted-root reconciliation.
  await getActiveBridgeController()?.engine.getOwnerWatch()?.idle()
  const storageWrites = () =>
    host.calls.filter((c) => c.method.startsWith('storage.') && !/get|list|keys/i.test(c.method)).length
  const transportWrites = () =>
    transport.cardReplies.length +
    transport.cardSends.length +
    transport.cardPatches.length +
    transport.textReplies.length +
    transport.reactions.length +
    transport.sentCards.length
  return { transport, dispatched, clock, root, host, storageWrites, transportWrites, mounted }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

const LEGACY_OWNER: OwnerPairingState = { ownerOpenId: OWNER_ID, ownerDmChatId: 'oc_dm', pairedAt: T0 - 1000 }

test('engine: legacy owner gets a pairingEpoch once only when the watch is enabled; pairing rotates it', async () => {
  const off = await worker(false, LEGACY_OWNER)
  assert.equal(getActiveBridgeController()!.store.getOwnerState().pairingEpoch, undefined, 'watch off: no write')
  assert.deepEqual(off.host.data().storage['bridge:owner:v1'], LEGACY_OWNER, 'watch off: owner record untouched')
  await main.deactivate()
  await rm(off.root, { recursive: true, force: true })

  const on = await worker(true, LEGACY_OWNER)
  try {
    const ctl = getActiveBridgeController()!
    const epoch = ctl.store.getOwnerState().pairingEpoch
    assert.match(epoch ?? '', /^[0-9a-f-]{36}$/)
    assert.equal((on.host.data().storage['bridge:owner:v1'] as OwnerPairingState).pairingEpoch, epoch, 'durable')
    // Same pairing rewritten (pending code): epoch kept. Revoke: dropped. Re-pair: a new one.
    await ctl.engine.createPairingCode()
    assert.equal(ctl.store.getOwnerState().pairingEpoch, epoch)
    await ctl.engine.revokeOwnerPairing()
    assert.equal(ctl.store.getOwnerState().pairingEpoch, undefined)
    await ctl.store.saveOwnerState({ ownerOpenId: OWNER_ID, ownerDmChatId: 'oc_dm', pairedAt: T0 + 5 })
    const next = ctl.store.getOwnerState().pairingEpoch
    assert.ok(next && next !== epoch)
    await new Promise((r) => setTimeout(r, 20))
    await ctl.engine.getOwnerWatch()?.idle()
  } finally {
    await rm(on.root, { recursive: true, force: true })
  }
})

test('engine: ordinary ignored chatter in a watched group writes nothing to Feishu or storage, even after the timers', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const writes = h.storageWrites()
    await h.transport.simulateIncoming(msg({ messageId: 'om_chat1', text: '今天吃什么', rawContent: '{"text":"今天吃什么"}', mentions: [] }))
    await h.transport.simulateIncoming(msg({ messageId: 'om_chat2', senderOpenId: 'ou_li', text: '@_user_2 你好', mentions: [{ key: '@_user_2', openId: 'ou_li2', name: '李二' }] }))
    h.clock.advance(200_000)
    await getActiveBridgeController()!.engine.getOwnerWatch()!.idle()
    assert.equal(h.storageWrites(), writes)
    assert.equal(h.transportWrites(), 0)
    assert.equal(h.transport.listMessagesCalls.length, 0)
    assert.equal(h.dispatched.length, 0)
    assert.equal((await inboxFiles(h.root)).length, 0)
    const st = getActiveBridgeController()!.engine.getSnapshot().watch!
    assert.ok(st.watchSeenAt)
    assert.equal(st.watchMatchedAt, undefined)
    assert.equal(st.watchSkippedCounts.owner_not_mentioned, 2)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('engine: overlap "@bot /Route @Owner" by someone else has zero additional command-path side effects vs watch disabled', async () => {
  const overlap = (id: string) =>
    msg({
      messageId: id,
      text: '@_user_9 /DemoBot @_user_1 帮我查一下',
      rawContent: JSON.stringify({ text: '@_user_9 /DemoBot @_user_1 帮我查一下' }),
      mentions: [{ key: '@_user_9', openId: 'ou_bot_demo', name: 'DemoBot' }, OWNER_MENTION]
    })
  const owner = { ...LEGACY_OWNER, pairingEpoch: EPOCH_A }
  const results: Array<{ storage: number; transport: string; dispatched: number; history: number }> = []
  for (const watch of [false, true]) {
    const h = await worker(watch, owner)
    try {
      const before = h.storageWrites()
      await h.transport.simulateIncoming(overlap('om_ov'))
      results.push({
        storage: h.storageWrites() - before,
        transport: JSON.stringify([h.transport.cardReplies, h.transport.textReplies, h.transport.reactions, h.transport.sentCards, h.transport.cardSends]),
        dispatched: h.dispatched.length,
        history: h.transport.listMessagesCalls.length
      })
      if (watch) {
        // The watch's own (only) effects come later, after the debounce: one history read and one inbox file.
        h.clock.advance(8_000)
        await getActiveBridgeController()!.engine.getOwnerWatch()!.idle()
        assert.equal((await inboxFiles(h.root)).length, 1)
        assert.equal(h.transport.listMessagesCalls.length, 1)
        assert.equal(h.storageWrites() - before, results[0].storage, 'the publish wrote nothing to plugin storage')
      }
    } finally {
      await main.deactivate()
      setWorkerTestOverrides(null)
      await rm(h.root, { recursive: true, force: true })
    }
  }
  assert.deepEqual(results[1], results[0])
})

test('engine: settings reload disposes the watch; an empty watchChatIds removes it', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const ctl = getActiveBridgeController()!
    const first = ctl.engine.getOwnerWatch()!
    await h.transport.simulateIncoming(msg({ messageId: 'om_s1' }))
    assert.ok(h.clock.pending() > 0)
    await (ctl as unknown as { orca: { settings: { set(k: string, v: unknown): Promise<void> } } }).orca.settings.set('watchTextMode', 'metadata_only')
    await new Promise((r) => setTimeout(r, 20))
    const second = ctl.engine.getOwnerWatch()!
    assert.notEqual(second, first)
    assert.equal(first.enabled, false, 'old instance disposed')
    h.clock.advance(60_000)
    await second.idle()
    assert.equal((await inboxFiles(h.root)).length, 0, 'the disposed batch never publishes')
    await (ctl as unknown as { orca: { settings: { set(k: string, v: unknown): Promise<void> } } }).orca.settings.set('watchChatIds', '')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(ctl.engine.getOwnerWatch(), null)
    assert.equal(second.enabled, false)
    assert.equal(ctl.engine.getSnapshot().watch, undefined)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Cross-layer contract: the exact envelope the Python Broker test ingests
// ---------------------------------------------------------------------------------------------

const FIXTURE = fileURLToPath(new URL('../tools/lark-triage-broker/fixtures/plugin-watch-envelope.json', import.meta.url).href)

test('cross-layer: the deterministic plugin envelope equals the committed Broker fixture', async () => {
  const h = await unit()
  try {
    h.transport.chatHistory.set(`chat:${WATCHED}`, [
      item('om_ctx_fixture', T0 - 120_000, '周五前要交合同终稿'),
      item('om_fixture_1', T0, '@_user_1 请帮忙看下合同', { senderId: 'ou_zhang' })
    ])
    h.observe(msg({ messageId: 'om_fixture_1' }))
    h.clock.advance(8_000)
    await h.watch.idle()
    const [env] = await readEnvelopes(h.root)
    assert.deepEqual(validateWatchEnvelope(env), [])
    if (process.env.UPDATE_WATCH_FIXTURE === '1') {
      await writeFile(FIXTURE, JSON.stringify(env, null, 2) + '\n')
    }
    const fixture = JSON.parse(await readFile(FIXTURE, 'utf8')) as WatchEnvelope
    assert.deepEqual(env, fixture)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('engine: an App ID saved from the panel rebuilds the watch (no silent config_stale)', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const ctl = getActiveBridgeController()!
    const first = ctl.engine.getOwnerWatch()!
    const firstEpoch = ctl.store.getOwnerState().pairingEpoch
    assert.equal(ctl.store.getOwnerState().pairingAppId, 'cli_team_app')
    await h.mounted.request('bridge.updateSettings', { appId: 'cli_new_app' })
    await new Promise((r) => setTimeout(r, 20))
    const second = ctl.engine.getOwnerWatch()!
    assert.notEqual(second, first)
    assert.equal(first.enabled, false)
    // The app-scoped pairing is invalidated: a NEW epoch, bound to the new App ID.
    const owner = ctl.store.getOwnerState()
    assert.equal(owner.pairingAppId, 'cli_new_app')
    assert.ok(owner.pairingEpoch && owner.pairingEpoch !== firstEpoch && owner.pairingEpoch !== EPOCH_A)
    await h.transport.simulateIncoming(msg({ messageId: 'om_after_appid' }))
    assert.equal(second.getStatus().watchSkippedCounts.config_stale, undefined)
    h.clock.advance(8_000)
    await second.idle()
    const [env] = await readEnvelopes(h.root)
    assert.equal(env.recipient_binding.app_id, 'cli_new_app')
    assert.equal(env.recipient_binding.pairing_epoch, owner.pairingEpoch)
    const binding = JSON.parse(await readFile(join(h.root, 'watch-binding.json'), 'utf8'))
    assert.deepEqual({ ...binding, updated_at_ms: 0 }, {
      schema_version: 1, kind: 'watch_binding', active: true, app_id: 'cli_new_app', paired: true,
      pairing_epoch: owner.pairingEpoch, watch_text_mode: 'full', updated_at_ms: 0
    })
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Review R1: final fence, transport binding, filesystem boundary, binding record, budgets
// ---------------------------------------------------------------------------------------------

test('final fence: unpair, epoch rotation or dispose after the staging fsync (before rename) publish nothing; the staged file is removed', async () => {
  for (const revoke of ['unpair', 'epoch', 'dispose'] as const) {
    let h: UnitHarness | undefined
    h = await unit({
      afterStage: async () => {
        if (revoke === 'unpair') h!.owner.state = {}
        else if (revoke === 'epoch') h!.owner.state = { ...h!.owner.state, pairingEpoch: EPOCH_B }
        else h!.watch.dispose()
      }
    })
    try {
      h.observe(msg({ messageId: `om_rv_${revoke}` }))
      h.clock.advance(8_000)
      await h.watch.idle()
      assert.equal((await inboxFiles(h.root)).length, 0, `${revoke}: nothing reached the inbox`)
      assert.deepEqual(await readdir(join(h.root, 'staging', 'plugin')), [], `${revoke}: staging file removed`)
      assert.equal(h.watch.getStatus().watchSkippedCounts.fenced, 1, `${revoke}: counted once`)
    } finally {
      await rm(h.root, { recursive: true, force: true })
    }
  }
})

test('a batch revoked before its timer fires never starts a history read', async () => {
  const h = await unit()
  try {
    h.observe(msg({ messageId: 'om_pre' }))
    h.owner.state = { ...h.owner.state, pairingEpoch: EPOCH_B }
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.equal(h.transport.listMessagesCalls.length, 0)
    assert.equal(h.watch.getStatus().watchSkippedCounts.fenced, 1)
    assert.equal((await inboxFiles(h.root)).length, 0)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('transport binding: events from another App ID or a replaced transport are ignored; an epoch minted for another app never matches', async () => {
  const h = await unit()
  try {
    const state = structuredClone(h.owner.state)
    h.watch.observe(msg({ messageId: 'om_o1' }), state, h.settings, { appId: 'cli_old_app', live: () => true })
    h.watch.observe(msg({ messageId: 'om_o2' }), state, h.settings, { appId: 'cli_team_app', live: () => false })
    assert.equal(h.watch.getStatus().watchSkippedCounts.stale_transport, 2)
    let asked = 0
    const other = new OwnerMentionWatch({
      config: { appId: 'cli_team_app', watchChatIdsRaw: WATCHED, textMode: 'full', inboxRoot: h.root },
      getTransport: () => h.transport,
      getOwnerState: () => ({ ...state, pairingAppId: 'cli_old_app' }),
      onEpochNeeded: () => asked++,
      clock: h.clock
    })
    other.observe(msg({ messageId: 'om_o3' }), { ...state, pairingAppId: 'cli_old_app' }, h.settings, {
      appId: 'cli_team_app',
      live: () => true
    })
    assert.equal(other.getStatus().watchSkippedCounts.no_pairing_epoch, 1)
    assert.equal(asked, 1)
    other.dispose()
    h.watch.observe(msg({ messageId: 'om_o4' }), state, h.settings, { appId: 'cli_team_app', live: () => true })
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.deepEqual((await readEnvelopes(h.root)).map((e) => e.body.triggers[0].message_id), ['om_o4'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('filesystem boundary: a protected tree (exact, case variant, alias link) or a linked leaf is refused before any mutation', async () => {
  const base = await realpath(await tempRoot())
  try {
    const guarded = join(base, 'guarded-tree')
    await mkdir(guarded)
    await symlink(guarded, join(base, 'alias'))
    const roots = [join(guarded, 'events'), join(base, 'alias', 'events'), guarded]
    // APFS is case-insensitive by default: the variant names the very same directory.
    if (await stat(join(base, 'GUARDED-TREE')).catch(() => null)) roots.push(join(base, 'GUARDED-TREE', 'events'))
    for (const root of roots) {
      const h = await unit({ inboxRoot: root, protectedDirs: [guarded] })
      h.observe(msg({ messageId: 'om_guard' }))
      h.clock.advance(8_000)
      await h.watch.idle()
      assert.equal(await h.watch.startMaintenance(), 0)
      assert.match(h.watch.getStatus().watchError ?? '', /protected_location/, root)
      assert.deepEqual(await readdir(guarded), [], `${root}: nothing created inside the protected tree`)
    }

    // A pre-existing linked leaf (staging -> elsewhere) is refused; its target stays untouched.
    const root = join(base, 'events')
    const elsewhere = join(base, 'elsewhere')
    await mkdir(root)
    await mkdir(elsewhere)
    await symlink(elsewhere, join(root, 'staging'))
    const h = await unit({ inboxRoot: root, protectedDirs: [guarded] })
    h.observe(msg({ messageId: 'om_link' }))
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.match(h.watch.getStatus().watchError ?? '', /not_a_real_directory/)
    assert.deepEqual(await readdir(elsewhere), [])
    assert.equal((await inboxFiles(root)).length, 0)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('binding record: current app, epoch and privacy mode for the Broker (0600, atomic); unpair and switch-off are published', async () => {
  const h = await unit()
  const read = async () => {
    const p = join(h.root, 'watch-binding.json')
    assert.equal((await stat(p)).mode & 0o777, 0o600)
    const d = JSON.parse(await readFile(p, 'utf8'))
    return { ...d, updated_at_ms: 0 }
  }
  const base = { schema_version: 1, kind: 'watch_binding', app_id: 'cli_team_app', watch_text_mode: 'full', updated_at_ms: 0 }
  try {
    await h.watch.startMaintenance()
    assert.deepEqual(await read(), { ...base, active: true, paired: true, pairing_epoch: EPOCH_A })
    h.owner.state = {}
    h.watch.syncBinding()
    await h.watch.idle()
    assert.deepEqual(await read(), { ...base, active: true, paired: false, pairing_epoch: null })
    h.watch.dispose({ revoke: true })
    await h.watch.idle()
    assert.deepEqual(await read(), { ...base, active: false, paired: false, pairing_epoch: null })
    assert.deepEqual((await readdir(h.root)).filter((n) => n.endsWith('.tmp')), [])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
  const m = await unit({ textMode: 'metadata_only' })
  try {
    await m.watch.startMaintenance()
    const d = JSON.parse(await readFile(join(m.root, 'watch-binding.json'), 'utf8'))
    assert.equal(d.watch_text_mode, 'metadata_only')
  } finally {
    await rm(m.root, { recursive: true, force: true })
  }
})

test('pre-ACK work is O(mentions): a large rich post is not parsed or expanded in observe, only at flush', async () => {
  const h = await unit()
  try {
    const lines = Array.from({ length: 1_000 }, (_, i) => [{ tag: 'text', text: `第${i}行内容` }])
    const rawContent = JSON.stringify({ zh_cn: { title: '长文', content: [[{ tag: 'at', user_id: '@_user_1' }], ...lines] } })
    const big = msg({ messageId: 'om_big', messageType: 'post', text: '', rawContent })
    const original = JSON.parse
    let parses = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parses++
      return original(...args)
    }) as typeof JSON.parse
    try {
      h.observe(big)
    } finally {
      JSON.parse = original
    }
    assert.equal(parses, 0, 'observe never parses the raw content')
    h.clock.advance(8_000)
    await h.watch.idle()
    const [env] = await readEnvelopes(h.root)
    assert.ok(env.body.triggers[0].text.length > 0, 'expanded after the ACK')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('retained memory is charged at a conservative UTF-8 bound: CJK batches hit the 200 KB budget (UTF-16 counting would not)', async () => {
  const h = await unit()
  try {
    const cjk = '合'.repeat(3_990)
    for (let i = 0; i < 20; i++) {
      h.clock.advance(10)
      h.observe(msg({ messageId: `om_cjk${i}`, rootId: `om_cjkroot${i}`, text: cjk, rawContent: JSON.stringify({ text: cjk }) }))
    }
    // 3 bytes per UTF-16 unit of text (11,970) + raw content (12,003) + head + mention ≈ 24.4 KB
    // each: 8 fit in 200,000, so 12 oldest are evicted.
    assert.equal(h.watch.getStatus().watchSkippedCounts.overflow, 12)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('inbox budget: concurrent publishers serialize the last slot (exactly one publishes, the other is counted inbox_full)', async () => {
  const h = await unit({ transport: false })
  try {
    await h.watch.startMaintenance()
    const inbox = join(h.root, 'inbox', 'plugin')
    for (let i = 0; i < WATCH_LIMITS.inboxMaxFiles - 1; i++) await writeFile(join(inbox, `seed-${i}.json`), '{}')
    h.observe(msg({ messageId: 'om_slot_a', rootId: 'om_slotroot_a' }))
    h.observe(msg({ messageId: 'om_slot_b', rootId: 'om_slotroot_b' }))
    h.clock.advance(8_000) // both detach in the same tick
    await h.watch.idle()
    assert.equal((await readdir(inbox)).length, WATCH_LIMITS.inboxMaxFiles)
    assert.equal(h.watch.getStatus().watchPublished, 1)
    assert.equal(h.watch.getStatus().watchSkippedCounts.inbox_full, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('16 KB invariant: metadata is bounded at ingress, an invalid App ID disables the watch, and the final bytes are checked', async () => {
  const h = await unit()
  try {
    h.observe(msg({ messageId: `om_${'x'.repeat(200)}` }))
    h.observe(msg({ messageId: 'om_type', messageType: 'x'.repeat(64) }))
    assert.equal(h.watch.getStatus().watchSkippedCounts.bad_metadata, 2)
    const env = buildWatchEnvelopes(input([trigger(1, 'hi')], 0, ''))[0]
    assert.equal(typeof encodeWithinCap(env), 'string')
    assert.equal(encodeWithinCap({ ...env, delivery_id: 'x'.repeat(WATCH_LIMITS.envelopeMaxBytes) }), null)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
  const bad = new OwnerMentionWatch({
    config: { appId: `cli_${'a'.repeat(200)}`, watchChatIdsRaw: WATCHED, textMode: 'full', inboxRoot: '/nonexistent-root' },
    getTransport: () => null,
    getOwnerState: () => ({})
  })
  assert.equal(bad.enabled, false)
  assert.equal(bad.getStatus().watchError, 'invalid_app_id')
})

test('broadcast tag at Unicode punctuation boundaries; plain prose and embedded tokens never tag', () => {
  const tagged = ['请看，@_all 开会', '通知：@_all', '好！@_all', '(@_all)', '「@_all」']
  for (const text of tagged) {
    assert.equal(detectBroadcast({ mentions: [OWNER_MENTION], messageType: 'text', rawContent: JSON.stringify({ text: `@_user_1 ${text}` }) }), true, text)
  }
  for (const text of ['@all 开会', 'mail@_all', '@_allx', 'all hands']) {
    assert.equal(detectBroadcast({ mentions: [OWNER_MENTION], messageType: 'text', rawContent: JSON.stringify({ text }) }), false, text)
  }
  // Broadcast-only (no Owner mention) still never matches.
  assert.deepEqual(matchOwnerMention(msg({ mentions: [{ key: '@_all', openId: 'all', name: '所有人' }] }), CTX), {
    matched: false,
    reason: 'owner_not_mentioned'
  })
})

test('forbidden fields are object keys, not words: a message literally saying "open_id" is valid', () => {
  const env = buildWatchEnvelopes(input([trigger(1, 'open_id')], 0, ''))[0]
  assert.deepEqual(validateWatchEnvelope(env), [])
  const bad = { ...env, body: { ...env.body, triggers: [{ ...env.body.triggers[0], open_id: 'ou_x' }] } }
  assert.deepEqual(validateWatchEnvelope(bad), ['body carries a forbidden field'])
})

test('engine: discovery overlap (@bot + @Owner in a watched, non-allowlisted group) keeps discovery and defers all watch work past the ACK', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A }, { watchChatIds: `${WATCHED}\noc_disc` })
  try {
    await new Promise((r) => setTimeout(r, 20))
    const m = msg({
      messageId: 'om_disc',
      chatId: 'oc_disc',
      text: '@_user_9 @_user_1 看下',
      rawContent: JSON.stringify({ text: '@_user_9 @_user_1 看下' }),
      mentions: [{ key: '@_user_9', openId: 'ou_bot_demo', name: 'DemoBot' }, OWNER_MENTION]
    })
    await h.transport.simulateIncoming(m)
    const watch = getActiveBridgeController()!.engine.getOwnerWatch()!
    assert.ok(watch.getStatus().watchMatchedAt)
    assert.equal(h.transport.listMessagesCalls.length, 0, 'no history read before the debounce')
    assert.equal(h.transportWrites(), 0, 'discovery stays silent in Feishu')
    h.clock.advance(8_000)
    await watch.idle()
    assert.equal((await inboxFiles(h.root)).length, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Review R2: binding hand-over, transport snapshot, pre-read fence, retained-memory bounds
// ---------------------------------------------------------------------------------------------

type SettingsHandle = { orca: { settings: { set(k: string, v: unknown): Promise<void> } } }

test('engine: an inbox root change deactivates the OLD root before the new one is activated', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  const newRoot = await tempRoot()
  try {
    const ctl = getActiveBridgeController()!
    const first = ctl.engine.getOwnerWatch()!
    await first.idle()
    const binding = async (root: string) => JSON.parse(await readFile(join(root, 'watch-binding.json'), 'utf8'))
    assert.equal((await binding(h.root)).active, true)
    await (ctl as unknown as SettingsHandle).orca.settings.set('watchInboxDir', newRoot)
    await new Promise((r) => setTimeout(r, 20))
    const second = ctl.engine.getOwnerWatch()!
    assert.notEqual(second, first)
    await first.bindingSettled()
    await second.bindingSettled()
    const old = await binding(h.root)
    const next = await binding(newRoot)
    assert.equal(old.active, false, 'the Broker on the old root holds this instance’s work')
    assert.equal(next.active, true)
    assert.ok(old.updated_at_ms <= next.updated_at_ms, 'serialized: old deactivation first')
  } finally {
    await rm(h.root, { recursive: true, force: true })
    await rm(newRoot, { recursive: true, force: true })
  }
})

test('transport snapshot: an App ID change while the factory is pending discards the stale transport (it can never emit)', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const ctl = getActiveBridgeController()!
    const overrides = (ctl as unknown as { overrides: { createTransport: (s: { appId: string }) => Promise<MockLarkTransport> } }).overrides
    const stale = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
    const fresh = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const asked: string[] = []
    overrides.createTransport = async (s) => {
      asked.push(s.appId)
      if (asked.length === 1) {
        await gate
        return stale
      }
      return fresh
    }
    const pending = h.mounted.request('bridge.reconnect', undefined) as Promise<{ ok: boolean }>
    for (let i = 0; i < 50 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 2))
    assert.deepEqual(asked, ['cli_team_app'], 'the factory is pending for the old App ID')
    await h.mounted.request('bridge.updateSettings', { appId: 'cli_new_app' })
    release()
    const result = await pending
    assert.equal(result.ok, false, 'the superseded connect reports failure')
    assert.equal((ctl as unknown as { transport: unknown }).transport !== stale, true, 'never installed')
    await assert.rejects(stale.simulateIncoming(msg({ messageId: 'om_stale' })), /has not been started/)
    assert.equal(stale.getStatus().state, 'offline', 'stopped')
    await new Promise((r) => setTimeout(r, 20))
    await ctl.engine.getOwnerWatch()?.idle()
    await ctl.engine.getOwnerWatch()?.bindingSettled()
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('pre-read fence: an unpair during the asynchronous path preparation never starts a history read', async () => {
  let h: UnitHarness | undefined
  h = await unit({
    afterPrepare: async () => {
      h!.owner.state = {}
    }
  })
  try {
    h.observe(msg({ messageId: 'om_prep' }))
    h.clock.advance(8_000)
    await h.watch.idle()
    assert.equal(h.transport.listMessagesCalls.length, 0)
    assert.equal(h.watch.getStatus().watchSkippedCounts.fenced, 1)
    assert.equal((await inboxFiles(h.root)).length, 0)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('pre-ACK charge is a constant-time bound: observe never measures UTF-8 byte lengths', async () => {
  const h = await unit()
  try {
    const huge = '合'.repeat(20_000)
    const original = Buffer.byteLength
    let calls = 0
    Buffer.byteLength = ((...args: Parameters<typeof Buffer.byteLength>) => {
      calls++
      return original(...args)
    }) as typeof Buffer.byteLength
    try {
      h.observe(msg({ messageId: 'om_huge', text: huge, rawContent: JSON.stringify({ text: huge }) }))
    } finally {
      Buffer.byteLength = original
    }
    assert.equal(calls, 0)
    assert.ok((h.watch as unknown as { retainedBytes: number }).retainedBytes >= 120_000, 'text + raw content charged')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('metadata_only: mentions and the raw body are charged, then dropped after deferred processing (broadcast tag kept)', async () => {
  const h = await unit({ textMode: 'metadata_only', transport: false })
  try {
    const body = '@_all @_user_1 ' + 'x'.repeat(10_000)
    const mentions = [OWNER_MENTION, { key: '@_all', openId: 'all', name: '所有人' }]
    h.observe(msg({ messageId: 'om_meta', text: body, rawContent: JSON.stringify({ text: body }), mentions }))
    const retained = () => (h.watch as unknown as { retainedBytes: number }).retainedBytes
    assert.ok(retained() >= 30_000, 'raw content is charged until processed')
    h.clock.advance(0) // the deferred (post-ACK) compaction
    assert.ok(retained() < 1_000, `body dropped, only the projection head remains (${retained()})`)
    h.clock.advance(8_000)
    await h.watch.idle()
    const [env] = await readEnvelopes(h.root)
    assert.equal(env.body.triggers[0].text, '')
    assert.equal(env.body.triggers[0].broadcast_also, true)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('global byte cap: a single over-budget item is rejected before anything else is evicted', async () => {
  const h = await unit({ transport: false })
  try {
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_keep1', rootId: 'om_keeproot1' }))
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_keep2', rootId: 'om_keeproot2' }))
    const giant = 'x'.repeat(70_000)
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_giant', rootId: 'om_giantroot', text: giant, rawContent: JSON.stringify({ text: giant }) }))
    const st = h.watch.getStatus()
    assert.equal(st.watchSkippedCounts.oversize, 1)
    assert.equal(st.watchSkippedCounts.overflow ?? 0, 0, 'nothing unrelated was evicted')
    h.clock.advance(8_000)
    await h.watch.idle()
    const ids = (await readEnvelopes(h.root)).map((e) => e.body.triggers[0].message_id).sort()
    assert.deepEqual(ids, ['om_keep1', 'om_keep2'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('global byte cap: the entry just appended to competes for "oldest" (it is evicted when it is the oldest)', async () => {
  const h = await unit({ transport: false })
  try {
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_a1', rootId: 'om_aroot' }))
    const mid = 'y'.repeat(10_000)
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_b1', rootId: 'om_broot', text: mid, rawContent: JSON.stringify({ text: mid }) }))
    h.clock.advance(10)
    h.observe(msg({ messageId: 'om_c1', rootId: 'om_croot' }))
    const big = 'z'.repeat(30_000)
    h.clock.advance(10)
    // Appends to the OLDEST entry (A) and pushes the total over 200 KB: A itself goes, not B.
    h.observe(msg({ messageId: 'om_a2', rootId: 'om_aroot', text: big, rawContent: JSON.stringify({ text: big }) }))
    h.clock.advance(8_000)
    await h.watch.idle()
    const ids = (await readEnvelopes(h.root)).map((e) => e.body.triggers[0].message_id).sort()
    assert.deepEqual(ids, ['om_b1', 'om_c1'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Review R3: revocation on an invalid successor, retried root-move revocation, losing reconnect
// ---------------------------------------------------------------------------------------------

async function bindingAt(root: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(join(root, 'watch-binding.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

test('engine: clearing the App ID while chats stay watched revokes the previous binding (last valid identity)', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const ctl = getActiveBridgeController()!
    const first = ctl.engine.getOwnerWatch()!
    await first.idle()
    assert.equal((await bindingAt(h.root))?.active, true)
    await (ctl as unknown as SettingsHandle).orca.settings.set('appId', '')
    await new Promise((r) => setTimeout(r, 20))
    const second = ctl.engine.getOwnerWatch()!
    assert.notEqual(second, first)
    assert.equal(second.getStatus().watchError, 'invalid_app_id')
    await first.bindingSettled()
    await second.idle()
    const d = await bindingAt(h.root)
    assert.equal(d?.active, false, 'the Broker stops classifying the previous app backlog')
    assert.equal(d?.app_id, 'cli_team_app', 'revoked under the last valid identity')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('an instance without a valid identity deactivates an active descriptor an earlier run left on its root', async () => {
  const root = await tempRoot()
  try {
    const clock = new FakeClock(T0)
    const seed = new OwnerMentionWatch({
      config: { appId: 'cli_team_app', watchChatIdsRaw: WATCHED, textMode: 'full', inboxRoot: root },
      getTransport: () => null,
      getOwnerState: () => ({ ownerOpenId: OWNER_ID, pairingEpoch: EPOCH_A, pairingAppId: 'cli_team_app' }),
      clock,
      protectedDirs: []
    })
    await seed.startMaintenance()
    assert.equal((await bindingAt(root))?.active, true)
    const invalid = new OwnerMentionWatch({
      config: { appId: '', watchChatIdsRaw: WATCHED, textMode: 'full', inboxRoot: root },
      getTransport: () => null,
      getOwnerState: () => ({}),
      clock,
      protectedDirs: []
    })
    assert.equal(invalid.enabled, false)
    await invalid.startMaintenance()
    const d = await bindingAt(root)
    assert.deepEqual([d?.active, d?.app_id, d?.pairing_epoch], [false, 'cli_team_app', EPOCH_A])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('root move: a failed old-root deactivation is retained and retried; the new root activates only after it lands', async () => {
  const oldRoot = await tempRoot()
  const newRoot = await tempRoot()
  try {
    const clock = new FakeClock(T0)
    const owner = { ownerOpenId: OWNER_ID, pairingEpoch: EPOCH_A, pairingAppId: 'cli_team_app' } as OwnerPairingState
    const make = (root: string, predecessor?: Promise<void>) =>
      new OwnerMentionWatch({
        config: { appId: 'cli_team_app', watchChatIdsRaw: WATCHED, textMode: 'full', inboxRoot: root },
        getTransport: () => null,
        getOwnerState: () => owner,
        clock,
        protectedDirs: [],
        ...(predecessor ? { predecessor } : {})
      })
    const a = make(oldRoot)
    await a.startMaintenance()
    assert.equal((await bindingAt(oldRoot))?.active, true)
    // The old root's descriptor cannot be replaced (a directory sits at its name): the write fails.
    const descriptor = join(oldRoot, 'watch-binding.json')
    await rm(descriptor)
    await mkdir(descriptor)
    a.dispose({ revoke: true })
    for (let i = 0; i < 100 && !a.getStatus().watchError; i++) await new Promise((r) => setTimeout(r, 5))
    assert.ok(a.getStatus().watchError, 'the failure is surfaced, not swallowed')
    assert.equal(a.getStatus().revocationPending, true)
    let settled = false
    void a.bindingSettled().then(() => (settled = true))
    const b = make(newRoot, a.bindingSettled())
    const started = b.startMaintenance()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(settled, false, 'a failed revocation never counts as settled')
    assert.equal(await bindingAt(newRoot), null, 'the new root is not activated while the old one is active')
    assert.ok(clock.pending() > 0, 'the revocation is retained for retry')
    await rm(descriptor, { recursive: true })
    clock.advance(1_000)
    await started
    assert.equal(settled, true)
    assert.equal((await bindingAt(oldRoot))?.active, false, 'old root deactivated on retry')
    assert.equal((await bindingAt(newRoot))?.active, true)
    assert.equal(a.getStatus().revocationPending, undefined)
  } finally {
    await rm(oldRoot, { recursive: true, force: true })
    await rm(newRoot, { recursive: true, force: true })
  }
})

test('transport generations: a losing (older) reconnect that resumes late never stops the winning transport', async () => {
  const h = await worker(false, LEGACY_OWNER)
  try {
    const ctl = getActiveBridgeController()!
    const live = () => (ctl as unknown as { transport: unknown }).transport
    assert.equal(live(), h.transport)
    let releaseStop!: () => void
    const stopGate = new Promise<void>((r) => (releaseStop = r))
    let stopCalled = false
    const realStop = h.transport.stop.bind(h.transport)
    h.transport.stop = async () => {
      stopCalled = true
      await stopGate
      return realStop()
    }
    const winner = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
    const overrides = (ctl as unknown as { overrides: { createTransport: () => Promise<MockLarkTransport> } }).overrides
    overrides.createTransport = async () => winner
    const older = h.mounted.request('bridge.reconnect', undefined) as Promise<{ ok: boolean }>
    for (let i = 0; i < 100 && !stopCalled; i++) await new Promise((r) => setTimeout(r, 2))
    assert.ok(stopCalled, 'the older reconnect is tearing down the previous transport')
    const newer = (await h.mounted.request('bridge.reconnect', undefined)) as { ok: boolean }
    assert.equal(newer.ok, true)
    assert.equal(live(), winner)
    releaseStop()
    const late = await older
    assert.equal(late.ok, false, 'the older reconnect reports it was superseded')
    assert.equal(live(), winner, 'the winning transport stays installed')
    assert.equal(winner.getStatus().state, 'connected', 'and running')
    await winner.simulateIncoming(msg({ messageId: 'om_after_race', chatId: 'oc_other' }))
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Review R4: stale reloads, persisted revocation across restart, late disconnect
// ---------------------------------------------------------------------------------------------

const WATCH_ROOTS_KEY = 'bridge:watch-roots:v1'

/** Boots the worker on a host whose storage (and clock) carry over from a previous run. */
async function boot(settings: Record<string, string>, storage: Record<string, unknown>, clock: FakeClock) {
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => ({ async dispatch() { return { accepted: true, statusCode: 200, attempts: 1 } } }),
    startCallbackServer: false,
    now: () => clock.now(),
    watchClock: clock,
    watchProtectedDirs: []
  })
  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'DemoBot',
      webhookUrl: `injected-dispatcher:${randomUUID()}`,
      allowedChatIds: WATCHED,
      autoConnect: true,
      ...settings
    },
    secrets: { [SECRET_APP_SECRET]: 'test-only' },
    storage: storage as Record<string, Record<string, string | number>>
  })
  const mounted = await mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 20))
  return { host, mounted, transport }
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail(`timed out waiting for: ${what}`)
}

test('reload generations: an older reconnect that finishes reading `full` never overrides a newer `metadata_only`', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    const ctl = getActiveBridgeController()!
    type SettingsApi = { get(): Promise<unknown>; set(k: string, v: unknown): Promise<void> }
    const handle = ctl as unknown as { orca: { settings: SettingsApi } }
    const realOrca = handle.orca
    const settingsApi = realOrca.settings
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let gated = 0
    // The host API object is frozen: the controller gets a delegating handle whose first settings
    // read is taken NOW (full) but completes only after a newer reload committed.
    const slowSettings = Object.create(settingsApi, {
      get: {
        value: async () => {
          const value = structuredClone(await settingsApi.get())
          if (gated++ === 0) await gate
          return value
        }
      }
    }) as SettingsApi
    handle.orca = Object.create(realOrca, { settings: { value: slowSettings } }) as typeof realOrca
    const older = h.mounted.request('bridge.reconnect', undefined) as Promise<{ ok: boolean }>
    await until(() => gated === 1, 'the older reload has read `full`')
    await settingsApi.set('watchTextMode', 'metadata_only') // Orca settings change -> newer reload commits
    await new Promise((r) => setTimeout(r, 20))
    await h.mounted.request('bridge.reconnect', undefined)
    assert.equal(ctl.engine.getOwnerWatch()!.getStatus().textMode, 'metadata_only')
    release()
    await older
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(ctl.engine.getOwnerWatch()!.getStatus().textMode, 'metadata_only', 'the stale read never committed')
    await ctl.engine.getOwnerWatch()!.idle()
    assert.equal((await bindingAt(h.root))?.watch_text_mode, 'metadata_only')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('restart: a watch disabled while the worker was stopped is revoked on the next start; a never-enabled install creates nothing', async () => {
  const h = await worker(true, { ...LEGACY_OWNER, pairingEpoch: EPOCH_A })
  try {
    await getActiveBridgeController()!.engine.getOwnerWatch()!.idle()
    assert.equal((await bindingAt(h.root))?.active, true)
    assert.deepEqual(h.host.data().storage[WATCH_ROOTS_KEY], [h.root], 'the active root is persisted')
    const storage = structuredClone(h.host.data().storage) as Record<string, unknown>
    await main.deactivate() // stopped; the operator then clears watchChatIds in Orca settings
    const next = await boot({ watchInboxDir: h.root }, storage, h.clock)
    await until(async () => (await bindingAt(h.root))?.active === false, 'the old binding is deactivated')
    assert.equal((await bindingAt(h.root))?.app_id, 'cli_team_app', 'under its last valid identity')
    await until(() => JSON.stringify(next.host.data().storage[WATCH_ROOTS_KEY]) === '[]', 'the root is cleared')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
  const fresh = await tempRoot()
  try {
    await main.deactivate()
    const clock = new FakeClock(T0)
    const never = await boot({ watchInboxDir: join(fresh, 'never') }, { 'bridge:owner:v1': LEGACY_OWNER }, clock)
    assert.equal(never.host.data().storage[WATCH_ROOTS_KEY], undefined)
    assert.deepEqual(await readdir(fresh), [], 'no spool directory for an installation that never enabled the watch')
  } finally {
    await rm(fresh, { recursive: true, force: true })
  }
})

test('restart: a failed cold-start deactivation is retried until it lands (App ID cleared, chats still watched)', async () => {
  const root = await tempRoot()
  const clock = new FakeClock(T0)
  try {
    await writeBindingDescriptor(root, {
      schema_version: 1, kind: 'watch_binding', active: true, app_id: 'cli_team_app', paired: true,
      pairing_epoch: EPOCH_A, watch_text_mode: 'full', updated_at_ms: T0
    })
    await chmod(root, 0o500) // the deactivation write fails
    const storage = { 'bridge:owner:v1': { ...LEGACY_OWNER, pairingEpoch: EPOCH_A }, [WATCH_ROOTS_KEY]: [root] }
    const run = await boot({ appId: '', watchChatIds: WATCHED, watchInboxDir: root }, storage, clock)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal((await bindingAt(root))?.active, true, 'not yet deactivated')
    assert.ok(clock.pending() > 0, 'the failed deactivation is retained for retry')
    assert.deepEqual(run.host.data().storage[WATCH_ROOTS_KEY], [root], 'still persisted')
    await chmod(root, 0o700)
    clock.advance(1_000)
    await until(async () => (await bindingAt(root))?.active === false, 'deactivated on retry')
    assert.equal((await bindingAt(root))?.app_id, 'cli_team_app')
    await until(() => JSON.stringify(run.host.data().storage[WATCH_ROOTS_KEY]) === '[]', 'the root is cleared')
  } finally {
    await chmod(root, 0o700).catch(() => undefined)
    await main.deactivate()
    await new Promise((r) => setTimeout(r, 20))
    await rm(root, { recursive: true, force: true })
  }
})

test('transport generations: a late disconnect never overwrites the status or bot identity of a newer winning reconnect', async () => {
  const h = await worker(false, LEGACY_OWNER)
  try {
    const ctl = getActiveBridgeController()!
    let releaseStop!: () => void
    const stopGate = new Promise<void>((r) => (releaseStop = r))
    let stopCalled = false
    const realStop = h.transport.stop.bind(h.transport)
    h.transport.stop = async () => {
      stopCalled = true
      await stopGate
      return realStop()
    }
    const winner = new MockLarkTransport({ botOpenId: 'ou_bot_winner', botName: 'Winner' })
    const overrides = (ctl as unknown as { overrides: { createTransport: () => Promise<MockLarkTransport> } }).overrides
    overrides.createTransport = async () => winner
    const late = h.mounted.request('bridge.disconnect', undefined)
    await until(() => stopCalled, 'the disconnect is stopping the old transport')
    assert.equal(((await h.mounted.request('bridge.reconnect', undefined)) as { ok: boolean }).ok, true)
    releaseStop()
    await late
    const status = (ctl as unknown as { transportStatus: { state: string; botName?: string } }).transportStatus
    assert.equal(status.state, 'connected', 'the winner status is not overwritten with offline')
    assert.equal(status.botName, 'Winner', 'and keeps its bot identity')
    assert.equal(ctl.engine.getSnapshot().connection.state, 'connected')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})
