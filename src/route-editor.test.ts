// PR-UX2: in-panel route editor RPCs and the Owner-DM self-check card, through the real worker.
import { afterEach, assert, hostError, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { dmRouteRevision, ownerPairingRevision, routeFingerprint } from './bridge-engine'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import * as panel from './panel'
import { BridgeStore, MAX_ROUTE_VERIFICATIONS, STORAGE_KEYS, type KeyValueStorage } from './store'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const SECRET = 'secret-key-123'
const url = (name: string) => `https://hooks.orca.test/webhook/${name}-${SECRET}`
const OWNER = 'ou_owner_1'
const OWNER_DM = 'oc_dm_owner'

function makeDispatcher(): { dispatcher: BotDispatcher; dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> } {
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  return {
    dispatched,
    dispatcher: {
      async dispatch(payload: BotDispatchPayload, options?: BotDispatchOptions) {
        dispatched.push({ payload, webhookUrl: options?.webhookUrl })
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }
  }
}

function dm(messageId: string, text: string): LarkIncomingMessage {
  return {
    messageId,
    chatId: OWNER_DM,
    chatType: 'p2p',
    senderOpenId: OWNER,
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: JSON.stringify({ text }),
    text,
    mentions: [],
    createTimeMs: 1_795_666_800_000
  }
}

const T0 = 1_795_666_800_000
const PAIRED_OWNER = { ownerOpenId: OWNER, ownerDmChatId: OWNER_DM, pairedAt: T0 - 60_000 }
const APP = { domain: 'https://open.feishu.cn', appId: 'cli_routes' }

async function setup(
  options: {
    botRoutes?: string
    paired?: boolean
    connect?: boolean
    settings?: Record<string, unknown>
    storage?: Record<string, unknown>
  } = {}
) {
  let now = T0
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot' })
  const { dispatcher, dispatched } = makeDispatcher()
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => now
  })
  const host = mockHost({
    settings: {
      appId: 'cli_routes',
      targetBot: 'anna',
      webhookUrl: url('anna'),
      botRoutes: options.botRoutes ?? `Rotta=${url('rotta')}`,
      autoConnect: options.connect !== false,
      ...options.settings
    },
    secrets: { [SECRET_APP_SECRET]: 'mock-secret' },
    storage: {
      ...(options.paired === false ? {} : { [STORAGE_KEYS.owner]: PAIRED_OWNER }),
      ...options.storage
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()!
  return {
    worker,
    host,
    transport,
    controller,
    dispatched,
    advance: (ms: number) => {
      now += ms
    }
  }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('bridge.upsertRoute adds and edits routes in botRoutes; refusals flag a field and write nothing; URLs never reach the panel', async () => {
  const { worker, host } = await setup({ botRoutes: `# 研发\nRotta=${url('rotta')}\nCoder: ${url('coder')}` })
  const before = await worker.request('bridge.getSnapshot')
  assert.deepEqual(before.routeIssues.map((i) => [i.line, i.kind]), [[3, 'missing_eq']])
  assert.equal(JSON.stringify(before).includes(SECRET), false)

  const refused = await worker.request('bridge.upsertRoute', { botName: 'Code Reviewer', webhookUrl: url('cr') })
  assert.equal(refused.ok, false)
  assert.equal(!refused.ok && refused.field, 'botName')
  const noUrl = await worker.request('bridge.upsertRoute', { botName: 'ayuta' })
  assert.equal(!noUrl.ok && noUrl.field, 'webhookUrl')
  assert.equal(host.data().settings.botRoutes, `# 研发\nRotta=${url('rotta')}\nCoder: ${url('coder')}`, 'nothing written')

  const added = await worker.request('bridge.upsertRoute', { botName: 'ayuta', webhookUrl: url('ayuta') })
  assert.ok(added.ok)
  assert.equal(
    host.data().settings.botRoutes,
    `# 研发\nRotta=${url('rotta')}\n# 无效（缺少 =）：Coder: ${url('coder')}\nayuta=${url('ayuta')}`
  )
  assert.deepEqual(added.snapshot.routes.map((r) => [r.name, r.provenance]), [
    ['anna', '默认'],
    ['Rotta', 'botRoutes 第 2 行'],
    ['ayuta', 'botRoutes 第 4 行']
  ])
  assert.deepEqual(added.snapshot.routeIssues, [], 'the broken line is kept as a comment, not reported again')
  assert.equal(JSON.stringify(added.snapshot).includes(SECRET), false)

  // Rename keeps the URL; the router follows at once.
  const renamed = await worker.request('bridge.upsertRoute', { originalName: 'ayuta', botName: 'Ayuta2' })
  assert.ok(renamed.ok)
  assert.match(host.data().settings.botRoutes as string, new RegExp(`\\nAyuta2=${url('ayuta')}$`))

  // Editing the default Bot writes targetBot / webhookUrl.
  const defaultEdit = await worker.request('bridge.upsertRoute', { originalName: 'anna', botName: 'anna', webhookUrl: url('anna-new') })
  assert.ok(defaultEdit.ok)
  assert.equal(host.data().settings.webhookUrl, url('anna-new'))
  assert.equal(host.data().settings.targetBot, 'anna')
})

test('bridge.setDefaultRoute swaps targetBot / webhookUrl with the botRoutes line in one patch; bridge.removeRoute deletes', async () => {
  const { worker, host, transport, dispatched } = await setup({ botRoutes: `Rotta=${url('rotta')}\nayuta=${url('ayuta')}` })
  const swapped = await worker.request('bridge.setDefaultRoute', { botName: 'ayuta' })
  assert.ok(swapped.ok)
  const settings = host.data().settings
  assert.equal(settings.targetBot, 'ayuta')
  assert.equal(settings.webhookUrl, url('ayuta'))
  assert.equal(settings.botRoutes, `Rotta=${url('rotta')}\nanna=${url('anna')}`)
  assert.equal(swapped.snapshot.targetBot, 'ayuta')
  assert.deepEqual(swapped.snapshot.routes.map((r) => [r.name, r.isDefault]), [
    ['ayuta', true],
    ['Rotta', false],
    ['anna', false]
  ])
  assert.equal(JSON.stringify(swapped.snapshot).includes(SECRET), false)

  // Plain DMs now go to the new default.
  await transport.simulateIncoming(dm('om_after_swap', 'hi'))
  assert.equal(dispatched.at(-1)?.webhookUrl, url('ayuta'))
  assert.equal(dispatched.at(-1)?.payload.target_bot, 'ayuta')

  const refused = await worker.request('bridge.removeRoute', { botName: 'ayuta' })
  assert.equal(!refused.ok && refused.error, '默认 Bot 不能删除：先把另一个 Bot 设为默认。')
  const removed = await worker.request('bridge.removeRoute', { botName: 'rotta' })
  assert.ok(removed.ok)
  assert.equal(host.data().settings.botRoutes, `anna=${url('anna')}`)
  assert.deepEqual(removed.snapshot.routes.map((r) => r.name), ['ayuta', 'anna'])
})

test('a route reads 已验证 after a delivered reply through its current URL, and is cleared when its URL changes', async () => {
  const { worker, transport, controller, dispatched } = await setup()
  const routeOf = async (name: string) => (await worker.request('bridge.getSnapshot')).routes.find((r) => r.name === name)

  await transport.simulateIncoming(dm('om_rotta', '/Rotta 测试'))
  const requestId = dispatched.at(-1)!.payload.request_id
  assert.equal((await routeOf('Rotta'))?.verifiedAt, undefined, 'dispatched is not verified')
  assert.equal((await controller.engine.handleBotComplete({ requestId, answer: 'ok' })).ok, true)
  const verified = await routeOf('Rotta')
  assert.ok(verified?.verifiedAt)
  assert.equal((await routeOf('anna'))?.verifiedAt, undefined, 'other routes are untouched')

  const edited = await worker.request('bridge.upsertRoute', { originalName: 'Rotta', botName: 'Rotta', webhookUrl: url('rotta-new') })
  assert.ok(edited.ok)
  assert.equal(edited.snapshot.routes.find((r) => r.name === 'Rotta')?.verifiedAt, undefined, 'new URL: not verified yet')
})

test('bridge.probeDm sends a self-check card to the Owner DM; the tap records latency and never wakes a Bot', async () => {
  const { worker, transport, controller, dispatched, advance } = await setup()
  const sent = await worker.request('bridge.probeDm')
  assert.ok(sent.ok)
  assert.equal(sent.selfCheck.state, 'sent')
  const card = transport.sentCards.at(-1)!
  assert.deepEqual(card.target, { receiveIdType: 'chat_id', receiveId: OWNER_DM })
  const button = JSON.stringify(card.card).match(/"value":(\{[^}]*\})/)
  assert.ok(button, 'card has a callback button')
  const value = JSON.parse(button[1]) as Record<string, unknown>
  assert.equal(value.kind, 'selfcheck')

  // Someone else (or a stale probe) cannot confirm it.
  const stranger = await transport.simulateCardAction({ operatorOpenId: 'ou_other', messageId: card.messageId, value })
  assert.equal(stranger.toast?.type, 'warning')
  const stale = await transport.simulateCardAction({ operatorOpenId: OWNER, messageId: card.messageId, value: { ...value, probe: 'old' } })
  assert.match(stale.toast?.content ?? '', /已过期/)

  advance(3_200)
  const tapped = await transport.simulateCardAction({ operatorOpenId: OWNER, messageId: card.messageId, chatId: OWNER_DM, value })
  assert.deepEqual(tapped.toast, { type: 'success', content: '往返打通：3.2 s' })
  assert.match(JSON.stringify(tapped.card?.data), /往返打通/)
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.selfCheck?.state, 'confirmed')
  assert.equal(snap.selfCheck?.latencyMs, 3_200)
  assert.equal(JSON.stringify(snap.selfCheck).includes(card.messageId), false)
  assert.equal(dispatched.length, 0, 'no Bot webhook fired')
  assert.equal(controller.store.listAllRequests().length, 0, 'no request record')
  assert.equal(snap.dmProbeVerified, false, 'the self-check is not the T0.3 Bot round trip')

  const again = await transport.simulateCardAction({ operatorOpenId: OWNER, messageId: card.messageId, value })
  assert.deepEqual(again.toast, { type: 'info', content: '已经确认过了' })
})

test('bridge.probeDm guides the Owner when unpaired or offline instead of sending anything', async () => {
  const unpaired = await setup({ paired: false })
  const res = await unpaired.worker.request('bridge.probeDm')
  assert.equal(res.ok, false)
  assert.match(!res.ok ? res.error : '', /还没有认主/)
  assert.equal(unpaired.transport.sentCards.length, 0)
  await main.deactivate()

  const offline = await setup({ connect: false })
  const res2 = await offline.worker.request('bridge.probeDm')
  assert.match(!res2.ok ? res2.error : '', /重连/)
  assert.equal(offline.transport.sentCards.length, 0)
})

test('concurrent route edits are serialized: two parallel adds both survive', async () => {
  const { worker, host } = await setup()
  const [a, b] = await Promise.all([
    worker.request('bridge.upsertRoute', { botName: 'ayuta', webhookUrl: url('ayuta') }),
    worker.request('bridge.upsertRoute', { botName: 'Coder', webhookUrl: url('coder') })
  ])
  assert.ok(a.ok && b.ok)
  assert.equal(host.data().settings.botRoutes, `Rotta=${url('rotta')}\nayuta=${url('ayuta')}\nCoder=${url('coder')}`)
  const removed = await Promise.all([
    worker.request('bridge.removeRoute', { botName: 'ayuta' }),
    worker.request('bridge.setDefaultRoute', { botName: 'Coder' })
  ])
  assert.ok(removed.every((r) => r.ok))
  assert.equal(host.data().settings.targetBot, 'Coder')
  assert.equal(host.data().settings.botRoutes, `Rotta=${url('rotta')}\nanna=${url('anna')}`)
})

test('setDefaultRoute never loses the old default URL when a settings write fails', async () => {
  const values: Record<string, unknown> = {
    appId: 'cli_routes',
    targetBot: 'anna',
    webhookUrl: url('anna'),
    botRoutes: `Rotta=${url('rotta')}`,
    autoConnect: false
  }
  let fail: (key: string) => boolean = () => false
  setWorkerTestOverrides({ startCallbackServer: false, createDispatcher: () => makeDispatcher().dispatcher })
  const host = mockHost({
    secrets: { [SECRET_APP_SECRET]: 'mock-secret' },
    results: {
      'settings.get': () => ({ settings: { ...values } }),
      'settings.set': ({ key, value }: { key: string; value: unknown }) => {
        if (fail(key)) throw hostError('unavailable', 'settings store unavailable')
        values[key] = value
        return { ok: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const routeKeys = () => ({ targetBot: values.targetBot, webhookUrl: values.webhookUrl, botRoutes: values.botRoutes })
  const original = routeKeys()

  // The targetBot write fails: everything already written is restored.
  fail = (key) => key === 'targetBot'
  await assert.rejects(worker.request('bridge.setDefaultRoute', { botName: 'Rotta' }), /路由没有保存成功/)
  assert.deepEqual(routeKeys(), original)

  // Only the first (staged) write lands and even the restore fails: both URLs are still in settings.
  let writes = 0
  fail = () => ++writes > 1
  await assert.rejects(worker.request('bridge.setDefaultRoute', { botName: 'Rotta' }))
  assert.equal(values.webhookUrl, url('anna'))
  assert.equal(values.targetBot, 'anna')
  assert.equal(values.botRoutes, `Rotta=${url('rotta')}\nanna=${url('anna')}`)

  // webhookUrl was written but cannot be put back: the staged botRoutes (the only other copy of
  // the old default URL) is kept instead of being restored.
  values.botRoutes = `Rotta=${url('rotta')}`
  writes = 0
  fail = (key) => ++writes >= 3 && key !== 'botRoutes'
  await assert.rejects(worker.request('bridge.setDefaultRoute', { botName: 'Rotta' }))
  assert.equal(values.webhookUrl, url('rotta'), 'webhookUrl restore failed')
  assert.equal(values.botRoutes, `Rotta=${url('rotta')}\nanna=${url('anna')}`, 'old default URL still in botRoutes')
  values.webhookUrl = url('anna')

  fail = () => false
  const snap = await worker.request('bridge.getSnapshot')
  assert.deepEqual(snap.routes.map((r) => [r.name, r.isDefault, r.webhookConfigured]), [
    ['anna', true, true],
    ['Rotta', false, true]
  ])
})

test('a self-check card is void after revoke / re-pair, and only its own message can confirm it', async () => {
  const { worker, transport, controller, advance } = await setup()
  assert.ok((await worker.request('bridge.probeDm')).ok)
  const card = transport.sentCards.at(-1)!
  const value = JSON.parse(JSON.stringify(card.card).match(/"value":(\{[^}]*\})/)![1]) as Record<string, unknown>

  const otherMessage = await transport.simulateCardAction({ operatorOpenId: OWNER, messageId: 'om_other_card', value })
  assert.match(otherMessage.toast?.content ?? '', /已过期/)

  await worker.request('bridge.revokePairing')
  assert.equal((await worker.request('bridge.getSnapshot')).selfCheck, undefined)
  advance(60_000)
  await controller.store.saveOwnerState({ ownerOpenId: OWNER, ownerDmChatId: OWNER_DM, pairedAt: 1_795_666_900_000 })
  const afterRepair = await transport.simulateCardAction({ operatorOpenId: OWNER, messageId: card.messageId, value })
  assert.match(afterRepair.toast?.content ?? '', /已过期/)
  assert.equal((await worker.request('bridge.getSnapshot')).selfCheck, undefined)
})

/** The DM readiness receipt a delivered Owner DM to `anna` at `url(anna)` left behind (current pairing). */
function annaReceipt(webhookUrl = url('anna'), app = APP) {
  return {
    revision: dmRouteRevision('anna', webhookUrl),
    pairingRevision: ownerPairingRevision(app, PAIRED_OWNER) ?? '',
    verifiedAt: new Date(T0 - 3_540_000).toISOString(),
    botName: 'anna'
  }
}

/** A delivered request persisted before per-route fingerprints existed (no `routeRevision`). */
const LEGACY_DELIVERED = {
  requestId: 'req_legacy',
  messageId: 'om_legacy',
  chatId: OWNER_DM,
  chatType: 'p2p',
  conversationKey: 'conv_legacy',
  senderOpenId: OWNER,
  rawText: '',
  promptText: '测试',
  targetBot: 'anna',
  status: 'posted',
  outcome: 'completed',
  progressHistory: [],
  createdAt: T0 - 3_600_000,
  updatedAt: T0 - 3_540_000,
  postedAt: T0 - 3_540_000,
  deadlineAt: T0
}

test('the default route reads the current DM receipt even when no retained request has a route fingerprint', async () => {
  const { worker } = await setup({
    botRoutes: `ayuta=${url('ayuta')}\nRotta=${url('rotta')}`,
    storage: { [STORAGE_KEYS.dmProbe]: annaReceipt(), [STORAGE_KEYS.requests]: [LEGACY_DELIVERED] }
  })
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.dmProbeVerified, true)
  const byName = Object.fromEntries(snap.routes.map((r) => [r.name, r]))
  assert.equal(byName.anna.verifiedAt, snap.dmProbeVerifiedAt, 'the ★ row and the Owner-DM status share one timestamp')
  assert.equal(byName.anna.verifiedAt, annaReceipt().verifiedAt)
  assert.equal(byName.ayuta.verifiedAt, undefined, 'never exercised: pending, not verified')
  assert.equal(byName.Rotta.verifiedAt, undefined)
})

test('a DM receipt never verifies another route, a group override, a changed URL or another app', async () => {
  const groupUrl = url('alpha-group')
  const { worker } = await setup({
    settings: { allowedChatIds: `oc_alpha = ${groupUrl}` },
    storage: { [STORAGE_KEYS.dmProbe]: annaReceipt() }
  })
  let snap = await worker.request('bridge.getSnapshot')
  assert.ok(snap.routes.find((r) => r.name === 'anna')?.verifiedAt)
  assert.equal(snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt, undefined, 'non-default route')
  assert.equal(snap.allowedGroups?.find((g) => g.chatId === 'oc_alpha')?.verifiedAt, undefined, 'group override URL')

  snap = await worker.request('bridge.updateSettings', { webhookUrl: url('anna-moved') })
  assert.equal(snap.dmProbeVerified, false)
  assert.equal(snap.routes.find((r) => r.name === 'anna')?.verifiedAt, undefined, 'URL changed since the receipt')

  snap = await worker.request('bridge.updateSettings', { webhookUrl: url('anna') })
  assert.ok(snap.routes.find((r) => r.name === 'anna')?.verifiedAt, 'back on the verified URL')
  snap = await worker.request('bridge.updateSettings', { appId: 'cli_other_app' })
  assert.equal(snap.dmProbeVerified, false)
  assert.equal(snap.routes.find((r) => r.name === 'anna')?.verifiedAt, undefined, 'another Feishu app')
})

test('route verification is durable: it survives a worker restart without any request history', async () => {
  const first = await setup()
  await first.transport.simulateIncoming(dm('om_rotta_durable', '/Rotta 测试'))
  const requestId = first.dispatched.at(-1)!.payload.request_id
  assert.equal((await first.controller.engine.handleBotComplete({ requestId, answer: 'ok' })).ok, true)
  const verifiedAt = (await first.worker.request('bridge.getSnapshot')).routes.find((r) => r.name === 'Rotta')?.verifiedAt
  assert.ok(verifiedAt)
  const index = first.host.data().storage[STORAGE_KEYS.routeVerified] as Array<Record<string, unknown>>
  assert.equal(index.length, 1)
  assert.deepEqual(Object.keys(index[0]).sort(), ['botName', 'key', 'verifiedAt'])
  assert.equal(JSON.stringify(index).includes(SECRET), false, 'the index never stores a webhook URL')

  // Restart with the request history gone (evicted): the durable index still verifies Rotta.
  const storage = { ...first.host.data().storage }
  delete storage[STORAGE_KEYS.requests]
  await main.deactivate()
  const second = await setup({ storage })
  assert.equal(second.controller.store.listAllRequests().length, 0)
  const snap = await second.worker.request('bridge.getSnapshot')
  assert.equal(snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt, verifiedAt)
  assert.equal(snap.routes.find((r) => r.name === 'anna')?.verifiedAt, undefined)
})

test('switching Feishu apps hides the previous app\'s route verification; switching back restores it', async () => {
  const { worker, transport, controller, dispatched } = await setup()
  await transport.simulateIncoming(dm('om_rotta_app', '/Rotta 测试'))
  const requestId = dispatched.at(-1)!.payload.request_id
  assert.equal((await controller.engine.handleBotComplete({ requestId, answer: 'ok' })).ok, true)
  const rotta = (snap: { routes: Array<{ name: string; verifiedAt?: string }> }) => snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt
  const verifiedAt = rotta(await worker.request('bridge.getSnapshot'))
  assert.ok(verifiedAt)
  assert.equal(controller.store.getRequest(requestId)?.routeAppScope, 'https://open.feishu.cn|cli_routes')

  assert.equal(rotta(await worker.request('bridge.updateSettings', { appId: 'cli_other_app' })), undefined)
  assert.equal(rotta(await worker.request('bridge.updateSettings', { appId: 'cli_routes' })), verifiedAt)
})

test('the durable route index ignores malformed entries, keeps the newest time and stays bounded', async () => {
  const data = new Map<string, unknown>([
    [
      STORAGE_KEYS.routeVerified,
      [
        { key: 'a', verifiedAt: '2026-12-10T08:00:00.000Z', botName: 'anna' },
        { key: 'a', verifiedAt: '2026-12-10T09:00:00.000Z' },
        { key: '', verifiedAt: '2026-12-10T08:00:00.000Z' },
        { key: 'b', verifiedAt: 'not a date' },
        'garbage',
        null
      ]
    ]
  ])
  const storage: KeyValueStorage = {
    get: async (key) => (data.has(key) ? (structuredClone(data.get(key)) as never) : null),
    set: async (key, value) => void data.set(key, structuredClone(value)),
    delete: async (key) => void data.delete(key)
  }
  const store = new BridgeStore(storage)
  await store.load()
  assert.deepEqual(store.listRouteVerifications(), [{ key: 'a', verifiedAt: '2026-12-10T09:00:00.000Z' }])

  await store.recordRouteVerification({ key: 'a', verifiedAt: '2026-12-10T07:00:00.000Z' })
  assert.equal(store.listRouteVerifications()[0].verifiedAt, '2026-12-10T09:00:00.000Z', 'an older reply never rolls it back')
  for (let i = 0; i < MAX_ROUTE_VERIFICATIONS + 5; i++) {
    await store.recordRouteVerification({ key: `k${i}`, verifiedAt: new Date(Date.UTC(2026, 11, 11, 0, i)).toISOString() })
  }
  const kept = store.listRouteVerifications()
  assert.equal(kept.length, MAX_ROUTE_VERIFICATIONS)
  assert.equal(kept[0].key, `k${MAX_ROUTE_VERIFICATIONS + 4}`, 'newest first')
  assert.equal(kept.some((e) => e.key === 'a'), false, 'oldest evicted')
  assert.deepEqual(data.get(STORAGE_KEYS.routeVerified), kept)
})

test('fingerprinted records without an app scope count only through a binding of the current app', async () => {
  const fingerprinted = (requestId: string, conversationKey: string, postedAt: number) => ({
    ...LEGACY_DELIVERED,
    requestId,
    messageId: `om_${requestId}`,
    conversationKey,
    targetBot: 'Rotta',
    routeRevision: routeFingerprint('Rotta', url('rotta')),
    updatedAt: postedAt,
    postedAt
  })
  const { worker } = await setup({
    botRoutes: `Rotta=${url('rotta')}\nayuta=${url('ayuta')}`,
    storage: {
      [STORAGE_KEYS.bindings]: [
        {
          conversationKey: 'conv_bound',
          tenantAppScope: 'https://open.feishu.cn|cli_routes|rotta',
          chatId: OWNER_DM,
          chatType: 'p2p',
          threadOrRootId: 'dm',
          targetBot: 'Rotta',
          lastRequestId: 'req_bound',
          lastMessageId: 'om_req_bound',
          createdAt: T0 - 7_200_000,
          updatedAt: T0 - 7_200_000
        }
      ],
      [STORAGE_KEYS.requests]: [
        fingerprinted('req_bound', 'conv_bound', T0 - 7_200_000),
        // No binding left to tell which app delivered it: never counts (newer, so it would win).
        fingerprinted('req_orphan', 'conv_orphan', T0 - 60_000)
      ]
    }
  })
  const rotta = (snap: { routes: Array<{ name: string; verifiedAt?: string }> }) => snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt
  assert.equal(rotta(await worker.request('bridge.getSnapshot')), new Date(T0 - 7_200_000).toISOString())
  assert.equal(rotta(await worker.request('bridge.updateSettings', { appId: 'cli_other_app' })), undefined)
})

test('a webhook URL pasted into allowedChatIds without = never reaches the snapshot or the 配置 tab', async () => {
  const { worker } = await setup({ settings: { allowedChatIds: 'oc_alpha https://hooks.orca.dev/secret-token' } })
  const snap = await worker.request('bridge.getSnapshot')
  assert.deepEqual(snap.allowedChatIds, ['oc_alpha'])
  assert.deepEqual(snap.allowedGroups?.map((g) => [g.chatId, g.ownWebhook]), [['oc_alpha', false]])
  assert.equal(JSON.stringify(snap).includes('secret-token'), false)

  const view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => snap } }) })
  try {
    await view.select({ type: 'Tabs', label: 'Lark Bot' }, 'settings')
    assert.ok(view.find({ type: 'ListItem', text: /oc_alpha/ }))
    assert.equal(JSON.stringify(view.tree()).includes('secret-token'), false)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('a failed first read of the route index never lets a later write erase persisted entries', async () => {
  const persisted = [{ key: 'kept', verifiedAt: '2026-12-10T08:00:00.000Z', botName: 'anna' }]
  const data = new Map<string, unknown>([[STORAGE_KEYS.routeVerified, persisted]])
  let failReads = 1
  const storage: KeyValueStorage = {
    get: async (key) => {
      if (key === STORAGE_KEYS.routeVerified && failReads > 0) {
        failReads--
        throw new Error('storage busy')
      }
      return data.has(key) ? (structuredClone(data.get(key)) as never) : null
    },
    set: async (key, value) => void data.set(key, structuredClone(value)),
    delete: async (key) => void data.delete(key)
  }
  const store = new BridgeStore(storage)
  await store.load()
  assert.deepEqual(store.listRouteVerifications(), [], 'unread: nothing shown yet, startup not failed')

  // The read fails again: the write is refused instead of overwriting the unread key.
  failReads = 1
  await assert.rejects(store.recordRouteVerification({ key: 'new', verifiedAt: '2026-12-10T09:00:00.000Z' }), /storage busy/)
  assert.deepEqual(data.get(STORAGE_KEYS.routeVerified), persisted)

  // Once the key reads, the write merges into what was persisted.
  await store.recordRouteVerification({ key: 'new', verifiedAt: '2026-12-10T09:00:00.000Z' })
  assert.deepEqual(data.get(STORAGE_KEYS.routeVerified), [{ key: 'new', verifiedAt: '2026-12-10T09:00:00.000Z' }, ...persisted])
  assert.deepEqual(store.listRouteVerifications().map((e) => e.key), ['new', 'kept'])
})

const ROTTA_BINDING = {
  conversationKey: 'conv_bound',
  tenantAppScope: 'https://open.feishu.cn|cli_routes|rotta',
  chatId: OWNER_DM,
  chatType: 'p2p',
  threadOrRootId: 'dm',
  targetBot: 'Rotta',
  lastRequestId: 'req_bound',
  lastMessageId: 'om_req_bound',
  createdAt: T0 - 7_200_000,
  updatedAt: T0 - 7_200_000
}

function legacyRotta(requestId: string, extra: Record<string, unknown> = {}) {
  return {
    ...LEGACY_DELIVERED,
    requestId,
    messageId: `om_${requestId}`,
    conversationKey: 'conv_bound',
    targetBot: 'Rotta',
    routeRevision: routeFingerprint('Rotta', url('rotta')),
    updatedAt: T0 - 7_200_000,
    postedAt: T0 - 7_200_000,
    ...extra
  }
}

test('startup backfills attributable pre-index deliveries, so history eviction keeps the route verified', async () => {
  const { worker, controller, host } = await setup({
    storage: {
      [STORAGE_KEYS.bindings]: [ROTTA_BINDING],
      [STORAGE_KEYS.requests]: [legacyRotta('req_bound')]
    }
  })
  const verifiedAt = new Date(T0 - 7_200_000).toISOString()
  const index = host.data().storage[STORAGE_KEYS.routeVerified] as Array<{ verifiedAt: string; botName?: string }>
  assert.deepEqual(index.map((e) => [e.verifiedAt, e.botName]), [[verifiedAt, 'Rotta']])

  for (let i = 0; i < 201; i++) {
    const at = T0 + i
    await controller.store.saveRequest({
      requestId: `ntf_${i}`,
      kind: 'notify',
      messageId: `om_ntf_${i}`,
      chatId: OWNER_DM,
      chatType: 'p2p',
      conversationKey: 'conv_bound',
      senderOpenId: '',
      rawText: '',
      promptText: `推送 ${i}`,
      targetBot: 'Rotta',
      status: 'posted',
      outcome: 'completed',
      progressHistory: [],
      createdAt: at,
      updatedAt: at,
      postedAt: at,
      deadlineAt: at
    })
  }
  assert.equal(controller.store.getRequest('req_bound'), undefined, 'the legacy delivery was evicted')
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt, verifiedAt)
})

test('a legacy private owner-dm group reply keeps its route verified only under the current Owner pairing', async () => {
  const ownerDm = { openId: OWNER, pairingRevision: ownerPairingRevision(APP, PAIRED_OWNER) }
  const { worker } = await setup({
    botRoutes: `Rotta=${url('rotta')}\nayuta=${url('ayuta')}`,
    storage: {
      [STORAGE_KEYS.requests]: [
        // Private replies to group requests have no public conversation binding.
        legacyRotta('req_owner_dm', { chatId: 'oc_group', chatType: 'group', conversationKey: 'conv_reply_handle', ownerDm }),
        legacyRotta('req_old_pairing', {
          chatId: 'oc_group',
          chatType: 'group',
          conversationKey: 'conv_reply_handle_2',
          targetBot: 'ayuta',
          routeRevision: routeFingerprint('ayuta', url('ayuta')),
          ownerDm: { openId: OWNER, pairingRevision: 'revision-of-an-earlier-pairing' }
        })
      ]
    }
  })
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.routes.find((r) => r.name === 'Rotta')?.verifiedAt, new Date(T0 - 7_200_000).toISOString())
  assert.equal(snap.routes.find((r) => r.name === 'ayuta')?.verifiedAt, undefined, 'unprovable scope never counts')
})

test('a group override with a non-HTTP(S) URL is flagged invalid', async () => {
  const { worker } = await setup({ settings: { allowedChatIds: 'oc_bad = ftp://x.test/hook\noc_good = https://hooks.orca.test/good' } })
  const snap = await worker.request('bridge.getSnapshot')
  const byId = Object.fromEntries((snap.allowedGroups ?? []).map((g) => [g.chatId, g]))
  assert.equal(byId.oc_bad.webhookInvalid, true)
  assert.equal(byId.oc_good.webhookInvalid, undefined)
})
