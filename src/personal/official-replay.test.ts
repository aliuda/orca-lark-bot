import * as nodeFs from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import type { BotDispatchPayload } from '../bot/webhook-dispatcher'
import { evaluateIncomingMessage } from '../guard'
import { parseFeishuReceiveEvent } from '../lark/feishu-transport'
import type { BridgeSettings } from '../types'
import { PersonalDeliveryLedger } from './ledger'
import { OfficialYield, officialPrompt } from './official-yield'
import { PersonalRequests } from './requests'
import { YieldTombstones } from './yield-tombstones'

// Synthetic Open Platform IDs and Personal Web IDs of the same fictional people, chats and messages.
// Each keeps the shape of its protocol: hex ou_/oc_/om_ strings against 19-digit decimals.
const T0 = 1_800_000_000_000
const OWNER = 'ou_' + '1'.padStart(32, '0')
const BOT = 'ou_' + '2'.padStart(32, '0')
const OFFICIAL_CHAT = 'oc_' + '3'.padStart(32, '0')
const SELF = '7101234567890123456'
const SHARED_CHAT = '7412345678901234002'
const PERSONAL_CHAT = '7412345678901234003'
const id = (n: number) => '758800112233445566' + n
const TEXT = '/DemoBot help the demo team'
const route = { name: 'DemoBot', webhookUrl: 'https://bot.test/DemoBot', isDefault: true }

const { statSync } = nodeFs as unknown as { statSync(path: string): { mode: number } }

const temp: string[] = []
const open: PersonalRequests[] = []
afterEach(async () => {
  for (const requests of open.splice(0)) requests.close()
  for (const path of temp.splice(0)) await rm(path, { force: true, recursive: true })
})

async function harness(yieldWindowMs = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'official-replay-'))
  temp.push(dir)
  const file = join(dir, 'yielded.json')
  const calls: BotDispatchPayload[] = []
  let clock = T0
  let connected = true
  let count = 0
  const settings = {
    personalWebEnabled: true, personalWebTriggerPrefix: '/ai', targetBot: 'DemoBot', webhookUrl: route.webhookUrl,
    botRoutes: '', requestTimeoutSec: 60
  } as BridgeSettings
  let officialYield: OfficialYield
  let requests: PersonalRequests
  const start = () => {
    officialYield = new OfficialYield(() => connected, () => clock, yieldWindowMs)
    requests = new PersonalRequests({
      officialYield, settings: () => settings, ownerDmChatId: () => 'oc_dm', now: () => clock, self: SELF,
      dispatcher: { async dispatch(payload) { calls.push(payload); return { accepted: true } } },
      ledger: new PersonalDeliveryLedger(join(dir, 'ledger.json')),
      tombstones: new YieldTombstones(file, () => clock),
      read: async () => ({}), historyRedactor: () => text => text, send: async () => {}
    })
    open.push(requests)
  }
  start()
  return {
    dir, file, calls,
    at: (ms: number) => { clock = T0 + ms },
    connect: (value: boolean) => { connected = value },
    restart: () => { requests.close(); start() },
    cancel: () => officialYield.cancelWaits(),
    /** Wire event -> official guard -> the same record() call as the bridge engine. */
    official(text = TEXT, createdMs = T0) {
      const msg = parseFeishuReceiveEvent(JSON.stringify({
        header: { event_type: 'im.message.receive_v1' },
        event: { sender: { sender_id: { open_id: OWNER }, sender_type: 'user' }, message: {
          message_id: 'om_x100' + String(count++).padStart(28, '0'), chat_id: OFFICIAL_CHAT, chat_type: 'group',
          message_type: 'text', content: JSON.stringify({ text }), create_time: String(createdMs)
        } }
      }))!
      const decision = evaluateIncomingMessage(msg, {
        ownerState: { ownerOpenId: OWNER, ownerDmChatId: 'oc_dm' }, allowedChatIds: [OFFICIAL_CHAT],
        defaultRoute: route, routes: [route], botOpenId: BOT, allowGroupPrefixWithoutMention: true, now: clock
      } as Parameters<typeof evaluateIncomingMessage>[1])
      assert.equal(decision.action, 'dispatch')
      if (decision.action !== 'dispatch') return
      officialYield.record({
        chatType: msg.chatType, createTimeMs: msg.createTimeMs, targetBot: decision.targetBot,
        promptText: officialPrompt(msg, decision.promptText, settings.personalWebTriggerPrefix)
      })
    },
    personal: (n: number, extra: Record<string, unknown> = {}) => requests.accept({
      event: 'message', message_id: id(n), chat_id: SHARED_CHAT, chat_type: 'group', sender_id: SELF,
      self_user_id: SELF, sender_type: 'user', is_backfill: false, create_time_ms: T0, text: TEXT, ...extra
    }),
    tombstones: async () => (JSON.parse(await readFile(file, 'utf8')) as { entries: unknown[] }).entries.length
  }
}

test('a yielded message re-pushed 74 seconds later is not dispatched', async () => {
  const h = await harness()
  h.official()
  await h.personal(1)
  h.at(74_000)
  await h.personal(1)
  assert.equal(h.calls.length, 0)
  assert.equal(await h.tombstones(), 1)
})

test('the replay stays suppressed offline, after eviction and after a restart, while new messages still dispatch', async () => {
  const h = await harness()
  h.official()
  await h.personal(1)
  h.at(74_000)
  h.connect(false)
  await h.personal(1)
  assert.equal(h.calls.length, 0)
  await h.personal(2)
  assert.equal(h.calls.length, 1)
  h.connect(true)
  for (let i = 0; i < 300; i++) h.official('/DemoBot newer ' + i, T0 + 74_000)
  await h.personal(1)
  h.restart()
  await h.personal(1)
  h.connect(false)
  await h.personal(1)
  assert.equal(h.calls.length, 1)
  await h.personal(3)
  assert.equal(h.calls.length, 2)
  assert.equal(await h.tombstones(), 1)
})

test('a first arrival 74 seconds late still yields, and so does its replay', async () => {
  const h = await harness()
  h.official()
  h.at(74_000)
  await h.personal(3)
  assert.equal(await h.tombstones(), 1)
  h.at(90_000)
  h.connect(false)
  await h.personal(3)
  assert.equal(h.calls.length, 0)
})

test('the same text in a Personal-Web-only group dispatches 20 seconds later, or 2 seconds after a consumed match', async () => {
  const later = await harness()
  later.official()
  later.at(20_000)
  await later.personal(4, { chat_id: PERSONAL_CHAT, create_time_ms: T0 + 20_000 })
  assert.equal(later.calls.length, 1)

  const close = await harness()
  close.official()
  await close.personal(1)
  close.at(2000)
  await close.personal(5, { chat_id: PERSONAL_CHAT, create_time_ms: T0 + 2000 })
  assert.equal(close.calls.length, 1)
  close.at(74_000)
  await close.personal(1)
  assert.equal(close.calls.length, 1)
  assert.equal(await close.tombstones(), 1)
})

test('concurrent frames dispatch once without an official match, and never with one', async () => {
  const none = await harness(40)
  await Promise.all([none.personal(6), none.personal(6)])
  assert.equal(none.calls.length, 1)
  await assert.rejects(readFile(none.file, 'utf8'))

  const matched = await harness(60_000)
  const frames = [matched.personal(6), matched.personal(6)]
  matched.official()
  await Promise.all(frames)
  assert.equal(matched.calls.length, 0)
  assert.equal(await matched.tombstones(), 1)
})

test('a cancelled wait leaves no record, so a retry without the official channel dispatches', async () => {
  const h = await harness(60_000)
  const frame = h.personal(6)
  h.cancel()
  await frame
  assert.equal(h.calls.length, 0)
  await assert.rejects(readFile(h.file, 'utf8'))
  h.connect(false)
  await h.personal(6)
  assert.equal(h.calls.length, 1)
  await assert.rejects(readFile(h.file, 'utf8'))
})

test('the yield record is private, hashed, bounded and expires with the personal guard', async () => {
  const h = await harness()
  h.official()
  await h.personal(1)
  const raw = await readFile(h.file, 'utf8')
  for (const secret of [id(1), SELF, SHARED_CHAT, 'help']) assert.ok(!raw.includes(secret))
  assert.match(raw, /^\{"version":1,"entries":\[\["[0-9a-f]{64}",\d+\]\]\}\n$/)
  assert.equal(statSync(h.file).mode & 0o777, 0o600)
  assert.deepEqual((await readdir(h.dir)).filter(name => name.endsWith('.tmp')), [])

  let clock = T0
  const key = (n: number) => n.toString(16).padStart(64, '0')
  const path = join(h.dir, 'bounded.json')
  const bounded = new YieldTombstones(path, () => clock, 3)
  for (let i = 0; i < 5; i++) bounded.add(key(i))
  assert.deepEqual([0, 1, 2, 3, 4].map(i => bounded.has(key(i))), [false, false, true, true, true])
  assert.equal(new YieldTombstones(path, () => clock, 3).size, 3)
  clock += 630_000
  assert.equal(new YieldTombstones(path, () => clock, 3).size, 3)
  clock += 1
  assert.equal(new YieldTombstones(path, () => clock, 3).size, 0)
})

test('an unusable yield record starts empty and is replaced, and a failed write still counts in memory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'official-replay-'))
  temp.push(dir)
  const path = join(dir, 'yielded.json')
  const key = 'a'.repeat(64)
  for (const bad of ['', '{broken', 'null', '[]', '{"version":2,"entries":[]}', '{"version":1,"entries":[null,["x",1],["' + key + '","1"]]}',
    ' '.repeat(300_000)]) {
    await writeFile(path, bad)
    const store = new YieldTombstones(path, () => T0)
    assert.equal(store.size, 0, bad.slice(0, 40))
    store.add(key)
    assert.ok(new YieldTombstones(path, () => T0).has(key), bad.slice(0, 40))
  }
  const target = join(dir, 'target.json')
  await writeFile(target, 'untouched')
  await rm(path)
  await symlink(target, path)
  new YieldTombstones(path, () => T0).add(key)
  assert.equal(await readFile(target, 'utf8'), 'untouched')
  assert.ok(new YieldTombstones(path, () => T0).has(key))

  await chmod(dir, 0o500)
  try {
    const store = new YieldTombstones(path, () => T0)
    store.add('b'.repeat(64))
    assert.ok(store.has('b'.repeat(64)))
    assert.ok(!new YieldTombstones(path, () => T0).has('b'.repeat(64)))
  } finally {
    await chmod(dir, 0o700)
  }
})
