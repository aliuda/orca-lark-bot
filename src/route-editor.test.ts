// PR-UX2: in-panel route editor RPCs and the Owner-DM self-check card, through the real worker.
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { STORAGE_KEYS } from './store'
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

async function setup(options: { botRoutes?: string; paired?: boolean; connect?: boolean } = {}) {
  let now = 1_795_666_800_000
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
      autoConnect: options.connect !== false
    },
    secrets: { [SECRET_APP_SECRET]: 'mock-secret' },
    storage:
      options.paired === false
        ? {}
        : { [STORAGE_KEYS.owner]: { ownerOpenId: OWNER, ownerDmChatId: OWNER_DM, pairedAt: now - 60_000 } }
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
  assert.match(!res2.ok ? res2.error : '', /Reconnect/)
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
