import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { createServer, type HttpUpgradeSocket, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchPayload } from './bot/webhook-dispatcher'
import { BotInfoTracker } from './lark/bot-info-tracker'
import { FeishuDirectTransport } from './lark/feishu-transport'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  getFrameHeader,
  marshalPbbp2Frame,
  unmarshalPbbp2Frame
} from './lark/pbbp2-frame'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { STORAGE_KEYS } from './store'
import { maskFeishuId } from './types'
import * as main from './worker'
import {
  appSecretKey,
  getActiveBridgeController,
  SECRET_APP_SECRET,
  setWorkerTestOverrides
} from './worker'

function makeMessage(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_multi_1',
    chatId: 'oc_dm_owner',
    chatType: 'p2p',
    senderOpenId: 'ou_owner_1',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: JSON.stringify({ text: overrides.text ?? 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: 1_795_666_800_000,
    ...overrides
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const cleanupFns: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn().catch(() => undefined)
  }
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('legacy single-app config auto-migrates cli_ab9ca95f1efadbf7 -> 主理人, preserves secrets, Owner pairing, and legacy conversation_keys', async () => {
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_primary' })
  const createdWith: Array<{ appId: string; appSecret: string; targetBot: string }> = []
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []

  setWorkerTestOverrides({
    createTransport: async (settings, appSecret) => {
      createdWith.push({ appId: settings.appId, appSecret, targetBot: settings.targetBot })
      return transport
    },
    createDispatcher: () => ({
      async dispatch(payload, options) {
        dispatched.push({ payload, webhookUrl: options?.webhookUrl })
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    startCallbackServer: false
  })

  const legacyWebhook = 'https://hooks.orca.test/legacy_secret_webhook'
  const host = mockHost({
    settings: {
      appId: 'cli_ab9ca95f1efadbf7',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: legacyWebhook,
      allowedChatIds: 'oc_orca_hq',
      autoConnect: true
    },
    secrets: {
      [SECRET_APP_SECRET]: 'sec_legacy_primary_1'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_legacy_owner',
        ownerDmChatId: 'oc_legacy_dm',
        pairedAt: 1_795_000_000_000
      },
      [STORAGE_KEYS.bindings]: [
        {
          conversationKey: 'conv_legacy_dm_unprefixed',
          chatId: 'oc_legacy_dm',
          chatType: 'p2p',
          threadOrRootId: 'dm:ou_legacy_owner',
          lastMessageId: 'om_old_dm',
          targetBot: '主理人',
          tenantAppScope: 'https://open.feishu.cn|cli_ab9ca95f1efadbf7',
          updatedAt: 1_795_000_100_000
        },
        {
          conversationKey: 'conv_legacy_hq_group',
          chatId: 'oc_orca_hq',
          chatType: 'group',
          threadOrRootId: 'omt_hq_1',
          lastMessageId: 'om_old_hq',
          targetBot: '主理人',
          tenantAppScope: 'https://open.feishu.cn|cli_ab9ca95f1efadbf7',
          updatedAt: 1_795_000_200_000
        }
      ],
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_pre_upgrade_1',
          messageId: 'om_inflight_legacy',
          chatId: 'oc_legacy_dm',
          chatType: 'p2p',
          conversationKey: 'conv_legacy_dm_unprefixed',
          senderOpenId: 'ou_legacy_owner',
          senderName: 'Owner',
          rawText: 'legacy inflight task',
          promptText: 'legacy inflight task',
          targetBot: '主理人',
          status: 'dispatched',
          progressHistory: [],
          createdAt: 1_795_666_000_000,
          updatedAt: 1_795_666_000_000,
          deadlineAt: Date.now() + 60_000
        }
      ]
    }
  })

  const worker = await mountWorker(main, { host })
  const snap = await worker.request('bridge.getSnapshot')

  // Migrated cleanly into bridge:apps:v1 and per-app secret without needing re-pairing.
  assert.equal(snap.apps.length, 1)
  assert.equal(snap.apps[0].appId, 'cli_ab9ca95f1efadbf7')
  assert.equal(snap.apps[0].targetBot, '主理人')
  assert.equal(snap.apps[0].legacyPrimary, true)
  assert.equal(snap.apps[0].hasAppSecret, true)
  assert.equal(snap.apps[0].connection.state, 'connected')
  assert.ok(snap.apps[0].ownerPairing.ownerOpenId)
  assert.deepEqual(createdWith, [
    { appId: 'cli_ab9ca95f1efadbf7', appSecret: 'sec_legacy_primary_1', targetBot: '主理人' }
  ])
  assert.equal(host.data().secrets[appSecretKey('cli_ab9ca95f1efadbf7')], 'sec_legacy_primary_1')
  const storedApps = host.data().storage[STORAGE_KEYS.apps] as Array<{ appId: string; legacyPrimary?: boolean }>
  assert.equal(storedApps.length, 1)
  assert.equal(storedApps[0].appId, 'cli_ab9ca95f1efadbf7')
  assert.equal(storedApps[0].legacyPrimary, true)

  const controller = getActiveBridgeController()
  assert.ok(controller)

  // Pre-upgrade in-flight request (without appId) completes through the migrated app's transport.
  const completeOutcome = await controller.engine.handleBotComplete({
    requestId: 'req_pre_upgrade_1',
    answer: 'Migrated completion delivered!'
  })
  assert.equal(completeOutcome.ok, true)
  assert.equal(transport.cardReplies.length, 1)
  assert.equal(transport.cardReplies[0].targetMessageId, 'om_inflight_legacy')

  // Legacy unprefixed conv_ key and raw oc_orca_hq chat_id notify both route via migrated primary app.
  const notifyConv = await controller.engine.handleBotNotify({
    conversationKey: 'conv_legacy_dm_unprefixed',
    text: 'Ping on unprefixed conv key'
  })
  assert.equal(notifyConv.ok, true)
  const notifyLegacyChat = await controller.engine.handleBotNotify({
    conversationKey: 'oc_orca_hq',
    text: 'Ping on raw legacy chat_id'
  })
  assert.equal(notifyLegacyChat.ok, true)
  assert.equal(transport.cardSends.length, 1)
  assert.equal(transport.cardSends[0].chatId, 'oc_legacy_dm')
  assert.equal(transport.cardReplies.length, 2)
  assert.equal(transport.cardReplies[1].targetMessageId, 'om_old_hq')

  // Next Owner DM containing union_id passively backfills ownerUnionId so second app can reuse it.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_backfill_union',
      chatId: 'oc_legacy_dm',
      chatType: 'p2p',
      senderOpenId: 'ou_legacy_owner',
      senderUnionId: 'on_tenant_owner_union',
      text: '确认状态'
    })
  )
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].webhookUrl, legacyWebhook)
  const savedOwner = host.data().storage[STORAGE_KEYS.owner] as { ownerUnionId?: string }
  assert.equal(savedOwner.ownerUnionId, 'on_tenant_owner_union')
})

test('multi-app concurrent isolation, independent failure, group @bot routing, Owner reuse (union_id), and deletion', async () => {
  const transports = new Map<string, MockLarkTransport>()
  const dispatched: Array<{ bot: string; webhookUrl?: string; payload: BotDispatchPayload }> = []
  const logs: string[] = []

  setWorkerTestOverrides({
    createTransport: async (settings) => {
      if (settings.appId === 'cli_app_c') {
        const failing = new MockLarkTransport({ botOpenId: 'ou_bot_c' })
        failing.start = async () => {
          throw new Error('simulated WS handshake refusal for C')
        }
        transports.set(settings.appId, failing)
        return failing
      }
      const botOpenId = settings.appId === 'cli_app_a' ? 'ou_bot_a' : 'ou_bot_b'
      const t = new MockLarkTransport({ botOpenId, botName: settings.targetBot })
      transports.set(settings.appId, t)
      return t
    },
    createDispatcher: () => ({
      async dispatch(payload, options) {
        dispatched.push({ bot: payload.target_bot, webhookUrl: options?.webhookUrl, payload })
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    startCallbackServer: false
  })

  const secretA = 'sec_app_a_topsecret'
  const secretB = 'sec_app_b_topsecret'
  const secretC = 'sec_app_c_topsecret'
  const webhookA = 'https://hooks.orca.test/wh/secret_hook_a'
  const webhookB = 'https://hooks.orca.test/wh/secret_hook_b'
  const webhookC = 'https://hooks.orca.test/wh/secret_hook_c'

  const host = mockHost({
    settings: {
      appId: 'cli_app_a',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: webhookA,
      allowedChatIds: 'oc_orca_hq',
      autoConnect: true
    },
    secrets: {
      [appSecretKey('cli_app_a')]: secretA,
      [appSecretKey('cli_app_b')]: secretB,
      [appSecretKey('cli_app_c')]: secretC
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_app_a',
          domain: 'https://open.feishu.cn',
          targetBot: '主理人',
          webhookUrl: webhookA,
          botRoutes: 'ReviewBot=https://hooks.orca.test/wh/secret_review_sub',
          allowedChatIds: 'oc_orca_hq',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_app_b',
          domain: 'https://open.feishu.cn',
          targetBot: '研发专家',
          webhookUrl: webhookB,
          botRoutes: '',
          allowedChatIds: 'oc_orca_hq',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_app_c',
          domain: 'https://open.feishu.cn',
          targetBot: 'Codex',
          webhookUrl: webhookC,
          botRoutes: '',
          allowedChatIds: 'oc_codex_only',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ],
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_owner_a',
        ownerDmChatId: 'oc_dm_a',
        ownerUnionId: 'on_shared_union_owner',
        ownerName: 'Yakun',
        pairedAt: 1_795_000_000_000
      },
      [STORAGE_KEYS.owners]: {}
    }
  })

  const worker = await mountWorker(main, { host })
  for (const line of worker.logs) logs.push(line)

  const tA = transports.get('cli_app_a')!
  const tB = transports.get('cli_app_b')!
  assert.ok(tA && tB)

  // App C failed to connect, while App A and App B are connected independently.
  const snap1 = await worker.request('bridge.getSnapshot')
  assert.equal(snap1.apps.length, 3)
  assert.equal(snap1.apps[0].connection.state, 'connected')
  assert.equal(snap1.apps[1].connection.state, 'connected')
  assert.equal(snap1.apps[2].connection.state, 'error')

  // Owner reuse: copy Owner identity from App A -> App B (uses union_id).
  await worker.request('bridge.copyOwnerFromApp', { fromAppId: 'cli_app_a', toAppId: 'cli_app_b' })

  // Non-Owner stranger DM on App B must NOT auto-pair or invoke webhook, and sets mismatch timestamp.
  await tB.simulateIncoming(
    makeMessage({
      messageId: 'om_stranger_b',
      chatId: 'oc_dm_stranger',
      chatType: 'p2p',
      senderOpenId: 'ou_stranger_b',
      senderUnionId: 'on_stranger_union',
      text: 'hi bot b'
    })
  )
  assert.equal(dispatched.length, 0)
  const snapMismatch = await worker.request('bridge.getSnapshot')
  assert.ok(snapMismatch.apps[1].ownerPairing.expectedOwnerMismatchAt)
  assert.equal(snapMismatch.apps[1].ownerPairing.ownerOpenId, undefined)

  // Even the Owner of App A cannot bypass pairing on App B when sender_type is 'app' (bot message).
  await tB.simulateIncoming(
    makeMessage({
      messageId: 'om_bot_author',
      chatId: 'oc_dm_b',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_b',
      senderUnionId: 'on_shared_union_owner',
      senderType: 'app',
      text: 'echo'
    })
  )
  assert.equal(dispatched.length, 0)

  // Real Owner sends first DM to App B -> union_id matches, App-B open_id auto-pairs!
  await tB.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_pair_b',
      chatId: 'oc_dm_b',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_b',
      senderUnionId: 'on_shared_union_owner',
      text: '认主'
    })
  )
  assert.equal(dispatched.length, 0, 'first prebound DM pairs Owner without waking webhook')
  assert.equal(tB.textReplies.length, 2)
  assert.match(tB.textReplies[1]?.text ?? '', /自动完成 Owner 认主/)

  // Shared group `oc_orca_hq`: SAME message_id delivered to App A and App B is NOT cross-deduped,
  // and direct `@bot <plain text>` routes straight to each app's default targetBot!
  await tA.simulateIncoming(
    makeMessage({
      messageId: 'om_shared_grp_1',
      chatId: 'oc_orca_hq',
      chatType: 'group',
      threadId: 'omt_shared_1',
      senderOpenId: 'ou_owner_a',
      text: '@主理人 汇总上午进度',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_a', name: '主理人' }]
    })
  )
  await tB.simulateIncoming(
    makeMessage({
      messageId: 'om_shared_grp_1',
      chatId: 'oc_orca_hq',
      chatType: 'group',
      threadId: 'omt_shared_1',
      senderOpenId: 'ou_owner_b',
      text: '@研发专家 跑单测',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_b', name: '研发专家' }]
    })
  )
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[0].bot, '主理人')
  assert.equal(dispatched[0].webhookUrl, webhookA)
  assert.equal(dispatched[0].payload.text, '汇总上午进度')
  assert.equal(dispatched[1].bot, '研发专家')
  assert.equal(dispatched[1].webhookUrl, webhookB)
  assert.equal(dispatched[1].payload.text, '跑单测')

  // Unrecognized /slash command and prefix-colliding /主理人2 stay ignored; /ReviewBot secondary route works.
  await tA.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_unknown_cmd',
      chatId: 'oc_orca_hq',
      chatType: 'group',
      senderOpenId: 'ou_owner_a',
      text: '@主理人 /unknown_cmd hi',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_a', name: '主理人' }]
    })
  )
  await tA.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_prefix_collide',
      chatId: 'oc_orca_hq',
      chatType: 'group',
      senderOpenId: 'ou_owner_a',
      text: '@主理人 /主理人2 hi',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_a', name: '主理人' }]
    })
  )
  assert.equal(dispatched.length, 2)

  await tA.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_secondary_route',
      chatId: 'oc_orca_hq',
      chatType: 'group',
      senderOpenId: 'ou_owner_a',
      text: '@主理人 /ReviewBot check PR',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_a', name: '主理人' }]
    })
  )
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2].bot, 'ReviewBot')
  assert.equal(dispatched[2].webhookUrl, 'https://hooks.orca.test/wh/secret_review_sub')
  assert.equal(dispatched[2].payload.text, 'check PR')

  // Deleting App C cleans its secret, owner state, and transport without affecting Apps A or B.
  const snapAfterDel = await worker.request('bridge.deleteApp', { appId: 'cli_app_c' })
  assert.equal(snapAfterDel.apps.length, 2)
  assert.equal(host.data().secrets[appSecretKey('cli_app_c')], undefined)

  // Security check: no appSecret or webhookUrl leaked in snapshots or logs.
  const serialized = JSON.stringify([snapAfterDel, ...worker.logs, ...logs])
  for (const sensitive of [
    secretA,
    secretB,
    secretC,
    'secret_hook_a',
    'secret_hook_b',
    'secret_hook_c',
    'secret_review_sub'
  ]) {
    assert.equal(serialized.includes(sensitive), false, `Must never expose ${sensitive}`)
  }
})

test('BotInfoTracker & both transports auto-retry bot open_id timeout/failure, redact errors, and support lazy group resolution + manual retry', async () => {
  // 1. Direct BotInfoTracker state machine (retrying -> error -> ok + secret/URL redaction + stop cleanup).
  const states: Array<{ status: string; count: number; err?: string }> = []
  let attempt = 0
  const tracker = new BotInfoTracker({
    initialDelayMs: 12,
    maxDelayMs: 30,
    jitterRatio: 0,
    errorThreshold: 3,
    lazyThrottleMs: 15,
    redactValues: ['sec_secret_should_redact'],
    fetchBotInfo: async () => {
      attempt++
      if (attempt <= 4) {
        throw new Error(
          `timeout hitting https://open.feishu.cn/open-apis/bot/v3/info with Bearer t-1234567890abcdef1234 and sec_secret_should_redact`
        )
      }
      return { openId: 'ou_bot_recovered', appName: 'RecoveredBot' }
    },
    onUpdate: (s) => states.push({ status: s.botInfoStatus, count: s.botInfoRetryCount, err: s.botInfoError })
  })

  await tracker.start()
  assert.equal(states[0].status, 'retrying')
  assert.equal(states[0].count, 1)
  assert.equal(states[0].err?.includes('sec_secret_should_redact'), false)
  assert.equal(states[0].err?.includes('t-1234567890abcdef1234'), false)
  assert.equal(states[0].err?.includes('https://open.feishu.cn'), false)

  await waitFor(() => tracker.getSnapshot().botInfoStatus === 'ok', 'BotInfoTracker backoff recovery')
  assert.equal(tracker.getSnapshot().botOpenId, 'ou_bot_recovered')
  assert.equal(tracker.getSnapshot().botInfoRetryCount, 0)
  assert.equal(tracker.getSnapshot().botInfoError, undefined)
  assert.ok(states.some((s) => s.status === 'retrying' && s.count === 2))
  assert.ok(states.some((s) => s.status === 'error' && s.count === 3))
  tracker.stop()

  // Verify stop() halts pending backoff timers cleanly.
  let stuckCalls = 0
  const stoppedTracker = new BotInfoTracker({
    initialDelayMs: 25,
    maxDelayMs: 50,
    jitterRatio: 0,
    fetchBotInfo: async () => {
      stuckCalls++
      throw new Error('timeout')
    },
    onUpdate: () => undefined
  })
  await stoppedTracker.start()
  assert.equal(stuckCalls, 1)
  stoppedTracker.stop()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(stuckCalls, 1)

  // 2. FeishuNodeSdkTransport recovers on WS onReady (triggerOnConnect) after initial bot/v3/info failure.
  let sdkBotCalls = 0
  let savedOnReady: (() => void) | undefined
  const fakeSdk: ConstructorParameters<typeof FeishuNodeSdkTransport>[0] = {
    Client: class {
      async request(req: { url: string }) {
        if (req.url === '/open-apis/bot/v3/info') {
          sdkBotCalls++
          if (sdkBotCalls === 1) throw new Error('ETIMEDOUT fetching bot info')
          return { code: 0, bot: { open_id: 'ou_sdk_recovered', app_name: 'SdkBot' } }
        }
        return { code: 0, data: {} }
      }
    },
    EventDispatcher: class {
      register() {
        return this
      }
    },
    WSClient: class {
      constructor(opts: { onReady?: () => void }) {
        savedOnReady = opts.onReady
      }
      async start() {
        setTimeout(() => savedOnReady?.(), 10)
      }
      async close() {
        return
      }
    }
  }
  const sdkLogs: string[] = []
  const sdkTransport = new FeishuNodeSdkTransport(fakeSdk, {
    appId: 'cli_sdk_retry',
    appSecret: 'sec_sdk_1',
    domain: 'https://open.feishu.cn',
    log: (m) => sdkLogs.push(m),
    botInfoTrackerOptions: { initialDelayMs: 2_000, maxDelayMs: 4_000, jitterRatio: 0 }
  })
  await sdkTransport.start(async () => ({ completion: Promise.resolve({ handled: true }) }))
  assert.equal(sdkTransport.getStatus().botInfoStatus, 'retrying')
  await waitFor(() => sdkTransport.getStatus().botInfoStatus === 'ok', 'SDK WS onReady botInfo recovery')
  assert.equal(sdkTransport.getStatus().botOpenId, 'ou_sdk_recovered')
  assert.ok(sdkLogs.some((l) => l.includes('[cli_sdk_retry]')))
  await sdkTransport.stop()

  // 2b. FeishuDirectTransport initial bot/v3/info failure sets retrying, manual refreshBotInfo recovers to ok.
  let directBotCalls = 0
  const directLogs: string[] = []
  const directTransport = new FeishuDirectTransport({
    appId: 'cli_direct_retry',
    appSecret: 'sec_direct_should_redact',
    domain: 'https://open.feishu.cn',
    log: (m) => directLogs.push(m),
    botInfoTrackerOptions: { initialDelayMs: 60_000, maxDelayMs: 120_000, jitterRatio: 0 },
    fetchImpl: (async (url) => {
      const s = String(url)
      if (s.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_ok', expire: 7200 }), { status: 200 })
      }
      if (s.includes('/open-apis/bot/v3/info')) {
        directBotCalls++
        if (directBotCalls === 1) {
          throw new Error('AbortError: signal timed out (sec_direct_should_redact)')
        }
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_direct_ok', app_name: 'DirectBot' } }), {
          status: 200
        })
      }
      throw new Error(`unexpected direct fetch: ${s}`)
    }) as typeof fetch
  })
  // Trigger initial refresh directly + verify retrying + redaction + manual recovery.
  await directTransport.refreshBotInfo({ force: true })
  assert.equal(directTransport.getStatus().botInfoStatus, 'retrying')
  assert.equal(directTransport.getStatus().botInfoRetryCount, 1)
  assert.equal(directTransport.getStatus().botInfoError?.includes('sec_direct_should_redact'), false)
  const recoveredDirect = await directTransport.refreshBotInfo({ force: true })
  assert.equal(recoveredDirect.openId, 'ou_direct_ok')
  assert.equal(directTransport.getStatus().botInfoStatus, 'ok')
  assert.equal(directTransport.getStatus().botInfoRetryCount, 0)
  assert.ok(directLogs.some((l) => l.includes('[cli_direct_retry]')))
  await directTransport.stop()

  // 3. Lazy group @mention fetch in worker/engine + manual bridge.retryBotInfo RPC.
  let lazyAttempt = 0
  const tLazy = new MockLarkTransport({
    botOpenId: undefined,
    botInfoStatus: 'retrying',
    botInfoError: 'bot/v3/info timeout after 5000ms',
    botInfoRetryCount: 1,
    onRefreshBotInfo: async () => {
      lazyAttempt++
      return { openId: 'ou_bot_lazy_ok', appName: 'LazyBot' }
    }
  })
  let manualAttempt = 0
  const tManual = new MockLarkTransport({
    botOpenId: undefined,
    botInfoStatus: 'error',
    botInfoError: 'temporary 503',
    botInfoRetryCount: 5,
    onRefreshBotInfo: async () => {
      manualAttempt++
      return { openId: 'ou_bot_manual_ok', appName: 'ManualBot' }
    }
  })
  const dispatched: BotDispatchPayload[] = []

  setWorkerTestOverrides({
    createTransport: async (settings) => (settings.appId === 'cli_lazy' ? tLazy : tManual),
    createDispatcher: () => ({
      async dispatch(payload) {
        dispatched.push(payload)
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    startCallbackServer: false
  })

  const host = mockHost({
    settings: {
      appId: 'cli_lazy',
      domain: 'https://open.feishu.cn',
      targetBot: 'LazyBot',
      webhookUrl: 'https://hooks.orca.test/lazy',
      allowedChatIds: 'oc_grp_lazy',
      autoConnect: true
    },
    secrets: {
      [appSecretKey('cli_lazy')]: 'sec_lazy',
      [appSecretKey('cli_manual')]: 'sec_manual'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_lazy',
          domain: 'https://open.feishu.cn',
          targetBot: 'LazyBot',
          webhookUrl: 'https://hooks.orca.test/lazy',
          botRoutes: '',
          allowedChatIds: 'oc_grp_lazy',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_manual',
          domain: 'https://open.feishu.cn',
          targetBot: 'ManualBot',
          webhookUrl: 'https://hooks.orca.test/manual',
          botRoutes: '',
          allowedChatIds: 'oc_grp_lazy',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ],
      [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_own_lazy', ownerDmChatId: 'oc_dm_lazy', pairedAt: 1_795_000_000_000 },
      [STORAGE_KEYS.owners]: {
        cli_manual: { ownerOpenId: 'ou_own_manual', ownerDmChatId: 'oc_dm_manual', pairedAt: 1_795_000_000_000 }
      }
    }
  })

  const worker = await mountWorker(main, { host })
  // Owner @mentions LazyBot while botOpenId was still blank -> lazy fetch resolves it before giving up!
  await tLazy.simulateIncoming(
    makeMessage({
      messageId: 'om_lazy_grp_1',
      chatId: 'oc_grp_lazy',
      chatType: 'group',
      senderOpenId: 'ou_own_lazy',
      text: '@LazyBot 检查日志',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_lazy_ok', name: 'LazyBot' }]
    })
  )
  assert.equal(lazyAttempt, 1)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].text, '检查日志')

  // Manual retry button RPC resolves cli_manual cleanly and updates snapshot.
  const retryRes = await worker.request('bridge.retryBotInfo', { appId: 'cli_manual' })
  assert.equal(manualAttempt, 1)
  assert.equal(retryRes.ok, true)
  assert.equal(retryRes.botInfoStatus, 'ok')
  const snapAfter = await worker.request('bridge.getSnapshot')
  assert.equal(snapAfter.apps[1].connection.botInfoStatus, 'ok')
})

// Minimal RFC-6455 loopback mock Feishu server (HTTP OpenAPI + WebSocket pbbp2.Frame).
interface MockFeishuLoopback {
  baseUrl: string
  replies: Array<{ targetMessageId: string; card?: Record<string, unknown>; msgType: string }>
  patches: Array<{ messageId: string; card: Record<string, unknown> }>
  sends: Array<{ receiveIdType: string; receiveId: string; card: Record<string, unknown> }>
  botInfoCalls: () => number
  hasSocket: () => boolean
  pushMessageEvent: (event: {
    eventId: string
    messageId: string
    chatId: string
    chatType: 'p2p' | 'group'
    senderOpenId: string
    text: string
  }) => Promise<number>
  close: () => Promise<void>
}

function encodeWsBinaryFrame(payload: Uint8Array): Uint8Array {
  const len = payload.length
  let header: number[]
  if (len < 126) {
    header = [0x82, len]
  } else if (len <= 0xffff) {
    header = [0x82, 126, (len >> 8) & 0xff, len & 0xff]
  } else {
    throw new Error(`Payload too large for test WS server: ${len}`)
  }
  const out = new Uint8Array(header.length + len)
  out.set(header, 0)
  out.set(payload, header.length)
  return out
}

function encodeWsPong(payload: Uint8Array): Uint8Array {
  const len = payload.length
  const out = new Uint8Array(2 + len)
  out[0] = 0x8a
  out[1] = len
  out.set(payload, 2)
  return out
}

async function startMockFeishuLoopback(options: {
  botOpenId: string
  botName: string
  failFirstBotInfo?: boolean
}): Promise<MockFeishuLoopback> {
  const replies: MockFeishuLoopback['replies'] = []
  const patches: MockFeishuLoopback['patches'] = []
  const sends: MockFeishuLoopback['sends'] = []
  let botInfoAttempt = 0
  let msgSeq = 0
  let activeSocket: HttpUpgradeSocket | null = null
  const pendingAckResolvers = new Map<string, (code: number) => void>()

  const readReqJson = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolveBody, rejectBody) => {
      const chunks: Uint8Array[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolveBody(text ? (JSON.parse(text) as Record<string, unknown>) : {})
      })
      req.on('error', rejectBody)
    })

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const respond = (status: number, body: Record<string, unknown>): void => {
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      }

      if (req.method === 'POST' && path === '/callback/ws/endpoint') {
        await readReqJson(req)
        const addr = server.address() as import('node:http').AddressInfo
        respond(200, {
          code: 0,
          msg: 'ok',
          data: {
            URL: `ws://127.0.0.1:${addr.port}/ws?service_id=42`,
            ClientConfig: { PingInterval: 120 }
          }
        })
        return
      }

      if (req.method === 'POST' && path === '/open-apis/auth/v3/tenant_access_token/internal') {
        await readReqJson(req)
        respond(200, { code: 0, msg: 'ok', tenant_access_token: 't_mock_token', expire: 7200 })
        return
      }

      if (req.method === 'GET' && path === '/open-apis/bot/v3/info') {
        botInfoAttempt++
        if (options.failFirstBotInfo && botInfoAttempt === 1) {
          respond(500, { code: 50000, msg: 'simulated bot/v3/info transient failure' })
          return
        }
        respond(200, { code: 0, msg: 'ok', bot: { open_id: options.botOpenId, app_name: options.botName } })
        return
      }

      const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path)
      if (req.method === 'POST' && replyMatch) {
        const body = await readReqJson(req)
        const targetMessageId = decodeURIComponent(replyMatch[1])
        const msgType = String(body.msg_type ?? 'interactive')
        const parsedContent = JSON.parse(String(body.content ?? '{}')) as Record<string, unknown>
        replies.push({
          targetMessageId,
          msgType,
          card: msgType === 'interactive' ? parsedContent : undefined
        })
        respond(200, {
          code: 0,
          msg: 'ok',
          data: { message_id: `om_reply_${++msgSeq}_${options.botName}`, thread_id: `omt_${targetMessageId}` }
        })
        return
      }

      const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path)
      if (req.method === 'PATCH' && patchMatch) {
        const body = await readReqJson(req)
        const messageId = decodeURIComponent(patchMatch[1])
        patches.push({ messageId, card: JSON.parse(String(body.content ?? '{}')) as Record<string, unknown> })
        respond(200, { code: 0, msg: 'ok', data: {} })
        return
      }

      if (req.method === 'POST' && path === '/open-apis/im/v1/messages') {
        const body = await readReqJson(req)
        sends.push({
          receiveIdType: url.searchParams.get('receive_id_type') ?? 'chat_id',
          receiveId: String(body.receive_id ?? ''),
          card: JSON.parse(String(body.content ?? '{}')) as Record<string, unknown>
        })
        respond(200, { code: 0, msg: 'ok', data: { message_id: `om_send_${++msgSeq}_${options.botName}` } })
        return
      }

      respond(404, { code: 404, msg: `Unhandled ${req.method} ${path}` })
    })()
  })

  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    activeSocket = socket
    let buf: Uint8Array = new Uint8Array(0)

    const consumeFrames = (): void => {
      while (buf.length >= 2) {
        const b0 = buf[0]
        const b1 = buf[1]
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let len = b1 & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = (buf[2] << 8) | buf[3]
          offset = 4
        } else if (len === 127) {
          return
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const payload = new Uint8Array(len)
        if (masked) {
          const mask = buf.subarray(offset, offset + 4)
          const raw = buf.subarray(offset + 4, offset + 4 + len)
          for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i % 4]
        } else {
          payload.set(buf.subarray(offset, offset + len))
        }
        buf = buf.subarray(offset + maskLen + len)

        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode === 0x9) {
          socket.write(encodeWsPong(payload))
          continue
        }
        if (opcode === 0x2) {
          const frame = unmarshalPbbp2Frame(payload)
          if (!frame) continue
          if (frame.method === FRAME_METHOD_CONTROL && getFrameHeader(frame, 'type') === 'ping') {
            socket.write(
              encodeWsBinaryFrame(
                marshalPbbp2Frame({
                  seqId: frame.seqId,
                  logId: frame.logId,
                  service: frame.service,
                  method: FRAME_METHOD_CONTROL,
                  headers: [{ key: 'type', value: 'pong' }],
                  payloadEncoding: '',
                  payloadType: '',
                  logIdNew: ''
                })
              )
            )
            continue
          }
          if (frame.method === FRAME_METHOD_DATA && frame.payload) {
            const msgId = getFrameHeader(frame, 'message_id')
            const resolver = pendingAckResolvers.get(msgId)
            if (resolver) {
              pendingAckResolvers.delete(msgId)
              const ack = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as { code?: number }
              resolver(ack.code ?? 0)
            }
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      const combined = new Uint8Array(buf.length + chunk.length)
      combined.set(buf, 0)
      combined.set(chunk, buf.length)
      buf = combined
      consumeFrames()
    })
    socket.on('close', () => {
      if (activeSocket === socket) activeSocket = null
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address() as import('node:http').AddressInfo
  const baseUrl = `http://127.0.0.1:${addr.port}`

  return {
    baseUrl,
    replies,
    patches,
    sends,
    botInfoCalls: () => botInfoAttempt,
    hasSocket: () => activeSocket !== null,
    async pushMessageEvent(ev) {
      if (!activeSocket) throw new Error('Mock Feishu WS socket not connected')
      const payloadJson = JSON.stringify({
        schema: '2.0',
        header: {
          event_id: ev.eventId,
          event_type: 'im.message.receive_v1',
          create_time: String(Date.now())
        },
        event: {
          sender: {
            sender_id: { open_id: ev.senderOpenId },
            sender_type: 'user'
          },
          message: {
            message_id: ev.messageId,
            chat_id: ev.chatId,
            chat_type: ev.chatType,
            message_type: 'text',
            content: JSON.stringify({ text: ev.text }),
            create_time: String(Date.now())
          }
        }
      })
      const frameMsgId = `frame_${ev.messageId}`
      const ackPromise = new Promise<number>((resolveAck, rejectAck) => {
        const timer = setTimeout(() => {
          pendingAckResolvers.delete(frameMsgId)
          rejectAck(new Error(`Timed out waiting WS ACK for ${ev.messageId}`))
        }, 4000)
        pendingAckResolvers.set(frameMsgId, (code) => {
          clearTimeout(timer)
          resolveAck(code)
        })
      })
      const wire = marshalPbbp2Frame({
        seqId: BigInt(ev.messageId.length),
        logId: 1n,
        service: 42,
        method: FRAME_METHOD_DATA,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: frameMsgId },
          { key: 'sum', value: '1' },
          { key: 'seq', value: '0' }
        ],
        payloadEncoding: 'utf-8',
        payloadType: 'json',
        payload: new TextEncoder().encode(payloadJson),
        logIdNew: frameMsgId
      })
      activeSocket.write(encodeWsBinaryFrame(wire))
      return ackPromise
    },
    async close() {
      activeSocket?.destroy()
      activeSocket = null
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

async function startMockWebhookReceiver(): Promise<{
  url: string
  received: Array<Record<string, unknown>>
  close: () => Promise<void>
}> {
  const received: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    const chunks: Uint8Array[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      received.push(body)
      res.statusCode = 200
      res.end('ok')
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address() as import('node:http').AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}/webhook`,
    received,
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

test('live loopback E2E: two concurrent real WS+HTTP Feishu bots + isolated runtime.json + shared scripts/mcp-bridge.mjs have zero cross-talk', async () => {
  const feishuA = await startMockFeishuLoopback({
    botOpenId: 'ou_bot_e2e_a',
    botName: '主理人',
    failFirstBotInfo: true
  })
  cleanupFns.push(() => feishuA.close())

  const feishuB = await startMockFeishuLoopback({
    botOpenId: 'ou_bot_e2e_b',
    botName: '研发专家',
    failFirstBotInfo: false
  })
  cleanupFns.push(() => feishuB.close())

  const webhookA = await startMockWebhookReceiver()
  cleanupFns.push(() => webhookA.close())
  const webhookB = await startMockWebhookReceiver()
  cleanupFns.push(() => webhookB.close())

  const runtimeDir = join(tmpdir(), `orca-lark-e2e-${process.pid}-${Date.now()}`)
  await mkdir(runtimeDir, { recursive: true })
  const runtimeFilePath = join(runtimeDir, 'runtime.json')
  cleanupFns.push(async () => {
    await unlink(runtimeFilePath).catch(() => undefined)
  })

  setWorkerTestOverrides({
    startCallbackServer: true,
    runtimeFilePath
  })

  const host = mockHost({
    settings: {
      appId: 'cli_e2e_a',
      domain: feishuA.baseUrl,
      targetBot: '主理人',
      webhookUrl: webhookA.url,
      transportMode: 'direct',
      autoConnect: true
    },
    secrets: {
      [appSecretKey('cli_e2e_a')]: 'sec_e2e_a',
      [appSecretKey('cli_e2e_b')]: 'sec_e2e_b'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_e2e_a',
          domain: feishuA.baseUrl,
          targetBot: '主理人',
          webhookUrl: webhookA.url,
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_e2e_b',
          domain: feishuB.baseUrl,
          targetBot: '研发专家',
          webhookUrl: webhookB.url,
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ],
      [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_e2e_own_a', ownerDmChatId: 'oc_e2e_dm_a', pairedAt: 1_795_000_000_000 },
      [STORAGE_KEYS.owners]: {
        cli_e2e_b: { ownerOpenId: 'ou_e2e_own_b', ownerDmChatId: 'oc_e2e_dm_b', pairedAt: 1_795_000_000_000 }
      }
    }
  })

  const worker = await mountWorker(main, { host })

  // Wait until BOTH direct WS sockets are open AND App A has auto-recovered bot/v3/info via WS connect retry.
  await waitFor(async () => {
    const snap = await worker.request('bridge.getSnapshot')
    return (
      feishuA.hasSocket() &&
      feishuB.hasSocket() &&
      snap.apps[0]?.connection.state === 'connected' &&
      snap.apps[0]?.connection.botInfoStatus === 'ok' &&
      snap.apps[1]?.connection.state === 'connected' &&
      snap.apps[1]?.connection.botInfoStatus === 'ok'
    )
  }, 'both WS apps connected and bot/v3/info recovered')

  assert.equal(feishuA.botInfoCalls() >= 2, true, 'Server A initial bot/v3/info failure auto-retried on WS connect')
  const runtimeRaw = JSON.parse(await readFile(runtimeFilePath, 'utf8')) as { callbackUrl: string }
  assert.ok(runtimeRaw.callbackUrl)

  // Concurrent Owner DMs to App A and App B over real WebSocket frames.
  const [ackA, ackB] = await Promise.all([
    feishuA.pushMessageEvent({
      eventId: 'ev_e2e_a',
      messageId: 'om_e2e_a_1',
      chatId: 'oc_e2e_dm_a',
      chatType: 'p2p',
      senderOpenId: 'ou_e2e_own_a',
      text: '任务给主理人'
    }),
    feishuB.pushMessageEvent({
      eventId: 'ev_e2e_b',
      messageId: 'om_e2e_b_1',
      chatId: 'oc_e2e_dm_b',
      chatType: 'p2p',
      senderOpenId: 'ou_e2e_own_b',
      text: '任务给研发专家'
    })
  ])
  assert.equal(ackA, 200)
  assert.equal(ackB, 200)

  await waitFor(() => webhookA.received.length === 1 && webhookB.received.length === 1, 'both webhooks dispatched')
  assert.equal(webhookA.received.length, 1)
  assert.equal(webhookB.received.length, 1)

  const payA = webhookA.received[0]
  const payB = webhookB.received[0]
  // Verify unchanged webhook.call payload contract & zero raw chat/app leakage in conversation_key.
  for (const pay of [payA, payB]) {
    assert.equal(typeof pay.request_id, 'string')
    assert.equal(typeof pay.conversation_key, 'string')
    assert.equal(pay.chat_type, 'p2p')
    assert.equal(pay.sender_name, 'Owner')
    assert.equal(typeof pay.text, 'string')
    assert.equal(String(pay.conversation_key).includes('oc_e2e_'), false)
    assert.equal(String(pay.conversation_key).includes('cli_e2e_'), false)
  }
  assert.equal(payA.target_bot, '主理人')
  assert.equal(payB.target_bot, '研发专家')
  assert.notEqual(payA.conversation_key, payB.conversation_key)

  await waitFor(() => feishuA.replies.length === 1 && feishuB.replies.length === 1, 'initial Feishu cards posted')

  // Spawn ONE shared `scripts/mcp-bridge.mjs` process pointing at the isolated temp runtime.json.
  const child = spawn('node', [resolve('scripts/mcp-bridge.mjs')], {
    env: { ...process.env, ORCA_LARK_BRIDGE_RUNTIME: runtimeFilePath },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  cleanupFns.push(async () => {
    child.kill('SIGTERM')
  })

  const mcpResponses: Array<Record<string, unknown>> = []
  let stdoutBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk
    const lines = stdoutBuf.split('\n')
    stdoutBuf = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) mcpResponses.push(JSON.parse(line) as Record<string, unknown>)
    }
  })

  const sendMcp = (msg: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  sendMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  sendMcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_report_progress',
      arguments: { request_id: payA.request_id, stage: 'PlanA', text: 'AppA step 1' }
    }
  })
  sendMcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_report_progress',
      arguments: { request_id: payB.request_id, stage: 'BuildB', text: 'AppB step 1' }
    }
  })
  await waitFor(() => mcpResponses.length >= 3, 'init + both progress responses')

  sendMcp({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_complete',
      arguments: { request_id: payA.request_id, answer: 'FINAL_ANSWER_FOR_A' }
    }
  })
  sendMcp({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_fail',
      arguments: { request_id: payB.request_id, error: 'FINAL_ERROR_FOR_B' }
    }
  })
  await waitFor(() => mcpResponses.length >= 5, 'complete + fail responses')

  sendMcp({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_notify',
      arguments: { conversation_key: payA.conversation_key, text: 'ASYNC_NOTIFY_A' }
    }
  })
  sendMcp({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'lark_bridge_notify',
      arguments: { conversation_key: payB.conversation_key, text: 'ASYNC_NOTIFY_B' }
    }
  })

  await waitFor(() => mcpResponses.length >= 7, 'all 7 MCP JSON-RPC responses')
  for (const resp of mcpResponses.slice(1)) {
    const resObj = resp.result as { isError?: boolean }
    assert.equal(resObj.isError, false, `MCP call ${String(resp.id)} failed: ${JSON.stringify(resp)}`)
  }

  // Assert zero cross-talk on Server A and Server B.
  const patchesAText = JSON.stringify(feishuA.patches)
  const patchesBText = JSON.stringify(feishuB.patches)
  const sendsAText = JSON.stringify(feishuA.sends)
  const sendsBText = JSON.stringify(feishuB.sends)

  assert.match(patchesAText, /AppA step 1/)
  assert.match(patchesAText, /FINAL_ANSWER_FOR_A/)
  assert.equal(patchesAText.includes('AppB step 1'), false)
  assert.equal(patchesAText.includes('FINAL_ERROR_FOR_B'), false)

  assert.match(patchesBText, /AppB step 1/)
  assert.match(patchesBText, /FINAL_ERROR_FOR_B/)
  assert.equal(patchesBText.includes('AppA step 1'), false)
  assert.equal(patchesBText.includes('FINAL_ANSWER_FOR_A'), false)

  assert.equal(feishuA.sends.length, 1)
  assert.equal(feishuA.sends[0].receiveId, 'oc_e2e_dm_a')
  assert.match(sendsAText, /ASYNC_NOTIFY_A/)
  assert.equal(sendsAText.includes('ASYNC_NOTIFY_B'), false)

  assert.equal(feishuB.sends.length, 1)
  assert.equal(feishuB.sends[0].receiveId, 'oc_e2e_dm_b')
  assert.match(sendsBText, /ASYNC_NOTIFY_B/)
  assert.equal(sendsBText.includes('ASYNC_NOTIFY_A'), false)
})

test('B1 & B2 regressions: missing targetAppId throws without wiping apps; deleting legacyPrimary preserves App 2 and rejects unattributed legacy routes', async () => {
  const t1 = new MockLarkTransport({ botOpenId: 'ou_bot_b1' })
  const t2 = new MockLarkTransport({ botOpenId: 'ou_bot_b2' })
  setWorkerTestOverrides({
    createTransport: async (settings) => (settings.appId === 'cli_legacy_1' ? t1 : t2),
    startCallbackServer: false
  })

  const host = mockHost({
    settings: {
      appId: 'cli_legacy_1',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: 'https://hooks.orca.test/legacy_primary',
      allowedChatIds: 'oc_hq',
      autoConnect: true
    },
    secrets: {
      [SECRET_APP_SECRET]: 'sec_legacy_1',
      [appSecretKey('cli_legacy_1')]: 'sec_legacy_1',
      [appSecretKey('cli_app_2')]: 'sec_app_2'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_legacy_1',
          domain: 'https://open.feishu.cn',
          targetBot: '主理人',
          webhookUrl: 'https://hooks.orca.test/legacy_primary',
          botRoutes: '',
          allowedChatIds: 'oc_hq',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_app_2',
          domain: 'https://open.feishu.cn',
          targetBot: '研发专家',
          webhookUrl: 'https://hooks.orca.test/app_2_keep',
          botRoutes: '',
          allowedChatIds: 'oc_dev',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ],
      [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_own_1', ownerDmChatId: 'oc_dm_1', pairedAt: 1_795_000_000_000 },
      [STORAGE_KEYS.owners]: {
        cli_app_2: { ownerOpenId: 'ou_own_2', ownerDmChatId: 'oc_dm_2', pairedAt: 1_795_000_000_000 }
      },
      [STORAGE_KEYS.bindings]: [
        {
          conversationKey: 'conv_app2_only',
          appId: 'cli_app_2',
          chatId: 'oc_dm_2',
          chatType: 'p2p',
          threadOrRootId: 'dm:ou_own_2',
          lastMessageId: 'om_app2_1',
          targetBot: '研发专家',
          tenantAppScope: 'https://open.feishu.cn|cli_app_2',
          updatedAt: 1_795_000_200_000
        },
        {
          conversationKey: 'conv_unattributed_old_hq',
          chatId: 'oc_hq',
          chatType: 'group',
          threadOrRootId: 'omt_old',
          lastMessageId: 'om_old',
          targetBot: '主理人',
          tenantAppScope: 'https://open.feishu.cn',
          updatedAt: 1_795_000_100_000
        }
      ],
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_legacy_unattributed',
          messageId: 'om_old_req',
          chatId: 'oc_evicted_chat',
          chatType: 'p2p',
          conversationKey: 'conv_evicted_key',
          senderOpenId: 'ou_own_1',
          senderName: 'Owner',
          rawText: 'old task',
          promptText: 'old task',
          targetBot: '主理人',
          status: 'dispatched',
          progressHistory: [],
          createdAt: 1_795_000_100_000,
          updatedAt: 1_795_000_100_000,
          deadlineAt: Date.now() + 60_000
        }
      ]
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  // B1: updateSettings with missing/stale targetAppId MUST reject and leave both apps intact.
  await assert.rejects(
    worker.request('bridge.updateSettings', { targetAppId: 'cli_stale_deleted', targetBot: 'Clobbered' }),
    /未找到应用配置/
  )
  const snapAfterB1 = await worker.request('bridge.getSnapshot')
  assert.equal(snapAfterB1.apps.length, 2)
  assert.equal(snapAfterB1.apps[1].targetBot, '研发专家')

  // B2: Deleting legacyPrimary must NOT clobber App 2 even if Orca emits settings.onDidChange later.
  const snapAfterDelete = await worker.request('bridge.deleteApp', { appId: 'cli_legacy_1' })
  assert.equal(snapAfterDelete.apps.length, 1)
  assert.equal(snapAfterDelete.apps[0].appId, 'cli_app_2')

  await ctrl['orca'].settings.set('targetBot', 'ShouldNotOverwriteApp2')
  await new Promise((r) => setTimeout(r, 30))

  const snapAfterSettingsEdit = await worker.request('bridge.getSnapshot')
  assert.equal(snapAfterSettingsEdit.apps.length, 1)
  assert.equal(snapAfterSettingsEdit.apps[0].appId, 'cli_app_2')
  assert.equal(snapAfterSettingsEdit.apps[0].targetBot, '研发专家')
  assert.equal(snapAfterSettingsEdit.apps[0].webhookConfigured, true)

  // B2: Unattributed legacy binding & evicted-binding legacy request MUST NOT route to App 2!
  const unattributedNotify = await ctrl.engine.handleBotNotify({
    conversationKey: 'conv_unattributed_old_hq',
    text: 'Should not go to App 2'
  })
  assert.equal(unattributedNotify.ok, false)
  assert.equal(unattributedNotify.code, 'forbidden')

  const unattributedComplete = await ctrl.engine.handleBotComplete({
    requestId: 'req_legacy_unattributed',
    answer: 'Should not land on App 2'
  })
  assert.equal(unattributedComplete.code, 'delivery_failed')
  assert.equal(t2.cardReplies.length, 0)
  assert.equal(t2.cardSends.length, 0)
})

test('B3 regressions: superseded/deleted slow connectApp never leaves zombie transport, concurrent ensureCallbackServer coalesces, config mutations serialize, and transports respect stop() during start()', async () => {
  // 1. Slow FeishuNodeSdkTransport stopped mid-start never constructs WSClient.
  let wsClientCreated = 0
  let releaseSdkBotInfo!: () => void
  const sdkBotGate = new Promise<void>((r) => {
    releaseSdkBotInfo = r
  })
  const sdkMock: ConstructorParameters<typeof FeishuNodeSdkTransport>[0] = {
    Client: class {
      async request() {
        await sdkBotGate
        return { code: 0, bot: { open_id: 'ou_sdk', app_name: 'Sdk' } }
      }
    },
    EventDispatcher: class {
      register() {
        return this
      }
    },
    WSClient: class {
      constructor() {
        wsClientCreated++
      }
      async start() {
        return
      }
      async close() {
        return
      }
    }
  }
  const sdkTransport = new FeishuNodeSdkTransport(sdkMock, {
    appId: 'cli_sdk_abort',
    appSecret: 'sec_sdk_abort',
    domain: 'https://open.feishu.cn'
  })
  const sdkStartP = sdkTransport.start(async () => ({ completion: Promise.resolve({ handled: true }) }))
  await sdkTransport.stop()
  releaseSdkBotInfo()
  await sdkStartP
  assert.equal(wsClientCreated, 0, 'stopped NodeSdkTransport must never construct WSClient after await')
  assert.equal(sdkTransport.getStatus().state, 'offline')

  // 2. Slow FeishuDirectTransport stopped while fetchWsEndpoint is in flight never opens WebSocket.
  let directWsAttempts = 0
  let releaseEndpoint!: () => void
  const endpointGate = new Promise<void>((r) => {
    releaseEndpoint = r
  })
  const directTransport = new FeishuDirectTransport({
    appId: 'cli_direct_abort',
    appSecret: 'sec_direct_abort',
    domain: 'https://open.feishu.cn',
    fetchImpl: (async (url) => {
      const s = String(url)
      if (s.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_ok', expire: 7200 }), { status: 200 })
      }
      if (s.includes('/open-apis/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_direct', app_name: 'Direct' } }), {
          status: 200
        })
      }
      if (s.includes('/callback/ws/endpoint')) {
        directWsAttempts++
        await endpointGate
        return new Response(JSON.stringify({ code: 0, data: { URL: 'ws://127.0.0.1:1/unreachable' } }), {
          status: 200
        })
      }
      throw new Error(`unexpected URL: ${s}`)
    }) as typeof fetch
  })
  const directStartP = directTransport.start(async () => ({ completion: Promise.resolve({ handled: true }) }))
  await new Promise((r) => setTimeout(r, 20))
  await directTransport.stop()
  releaseEndpoint()
  await directStartP
  assert.equal(directWsAttempts, 1)
  assert.equal(directTransport.getStatus().state, 'offline')

  // 3. Concurrent ensureCallbackServer() coalescing + slow connectApp superseded by deleteApp + serialized upsertApp.
  const runtimeDir = join(tmpdir(), `orca-lark-b3-${process.pid}-${Date.now()}`)
  await mkdir(runtimeDir, { recursive: true })
  const runtimeFilePath = join(runtimeDir, 'runtime.json')
  cleanupFns.push(async () => {
    await unlink(runtimeFilePath).catch(() => undefined)
  })

  let releaseSlowStart!: () => void
  const slowStartGate = new Promise<void>((r) => {
    releaseSlowStart = r
  })
  let slowStopped = 0
  let slowAttempt = 0
  setWorkerTestOverrides({
    startCallbackServer: true,
    runtimeFilePath,
    createTransport: async (settings) => {
      if (settings.appId === 'cli_slow_race') {
        slowAttempt++
        const t = new MockLarkTransport({ botOpenId: `ou_slow_${slowAttempt}` })
        if (slowAttempt === 1) {
          t.start = async () => {
            await slowStartGate
          }
          t.stop = async () => {
            slowStopped++
          }
        }
        return t
      }
      return new MockLarkTransport({ botOpenId: `ou_${settings.appId}` })
    }
  })

  const host = mockHost({
    settings: {
      appId: 'cli_base',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: 'https://hooks.orca.test/base',
      autoConnect: true
    },
    secrets: {
      [appSecretKey('cli_base')]: 'sec_base',
      [appSecretKey('cli_slow_race')]: 'sec_slow'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_base',
          domain: 'https://open.feishu.cn',
          targetBot: '主理人',
          webhookUrl: 'https://hooks.orca.test/base',
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ]
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  // Single-flight callback server coalescing under concurrent callers.
  const [cb1, cb2] = await Promise.all([ctrl.ensureCallbackServer(), ctrl.ensureCallbackServer()])
  assert.ok(cb1 && cb2)
  assert.equal(cb1.callbackUrl, cb2.callbackUrl)
  assert.equal(cb1.token, cb2.token)

  // Concurrent upsertApp adds must serialize cleanly with zero lost writes.
  await Promise.all([
    worker.request('bridge.upsertApp', {
      mode: 'add',
      appId: 'cli_slow_race',
      appSecret: 'sec_slow',
      targetBot: 'SlowBot'
    }),
    worker.request('bridge.upsertApp', {
      mode: 'add',
      appId: 'cli_concurrent_2',
      appSecret: 'sec_c2',
      targetBot: 'FastBot2'
    }),
    worker.request('bridge.getSnapshot')
  ])
  const afterConcurrent = await worker.request('bridge.getSnapshot')
  assert.equal(afterConcurrent.apps.length, 3)

  // Delete `cli_slow_race` while its slow first start() is still blocked -> stale transport stopped, runtime gone!
  await worker.request('bridge.deleteApp', { appId: 'cli_slow_race' })
  releaseSlowStart()
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(slowStopped >= 1, true, 'deleted/superseded transport must be stopped cleanly')
  assert.equal(ctrl.getTransport('cli_slow_race'), null)
  const afterDelete = await worker.request('bridge.getSnapshot')
  assert.equal(afterDelete.apps.some((a) => a.appId === 'cli_slow_race'), false)
})

test('NB1 & NB2 regressions: copyOwnerFromApp rejects missing union_id; renaming appId cleans old secrets and owners', async () => {
  setWorkerTestOverrides({
    createTransport: async (s) => new MockLarkTransport({ botOpenId: `ou_${s.appId}` }),
    startCallbackServer: false
  })

  const host = mockHost({
    settings: {
      appId: 'cli_old_primary',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: 'https://hooks.orca.test/p',
      autoConnect: true
    },
    secrets: {
      [SECRET_APP_SECRET]: 'sec_old_p',
      [appSecretKey('cli_old_primary')]: 'sec_old_p',
      [appSecretKey('cli_old_secondary')]: 'sec_old_s'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_old_primary',
          domain: 'https://open.feishu.cn',
          targetBot: '主理人',
          webhookUrl: 'https://hooks.orca.test/p',
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_old_secondary',
          domain: 'https://open.feishu.cn',
          targetBot: '研发专家',
          webhookUrl: 'https://hooks.orca.test/s',
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        },
        {
          appId: 'cli_third',
          domain: 'https://open.feishu.cn',
          targetBot: 'Codex',
          webhookUrl: 'https://hooks.orca.test/c',
          botRoutes: '',
          allowedChatIds: '',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: 1_795_000_000_000,
          updatedAt: 1_795_000_000_000
        }
      ],
      [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_legacy_no_union', ownerDmChatId: 'oc_dm_old', pairedAt: 1_795_000_000_000 },
      [STORAGE_KEYS.owners]: {
        cli_old_secondary: { ownerOpenId: 'ou_sec_old', ownerUnionId: 'on_sec', pairedAt: 1_795_000_000_000 }
      }
    }
  })

  const worker = await mountWorker(main, { host })

  // NB1: copyOwnerFromApp rejects legacy source lacking ownerUnionId instead of copying app-scoped open_id.
  await assert.rejects(
    worker.request('bridge.copyOwnerFromApp', { fromAppId: 'cli_old_primary', toAppId: 'cli_third' }),
    /union_id/
  )
  const ownersBefore = (host.data().storage[STORAGE_KEYS.owners] ?? {}) as Record<string, { expectedOwnerOpenId?: string }>
  assert.equal(ownersBefore.cli_third?.expectedOwnerOpenId, undefined)

  // NB2: Renaming appId via bridge.upsertApp cleans up old secret & old owners entry and revokes stale Owner.
  await worker.request('bridge.upsertApp', {
    mode: 'edit',
    previousAppId: 'cli_old_secondary',
    appId: 'cli_new_secondary'
  })
  assert.equal(host.data().secrets[appSecretKey('cli_old_secondary')], undefined)
  assert.equal(host.data().secrets[appSecretKey('cli_new_secondary')], 'sec_old_s')
  const ownersAfterUpsert = (host.data().storage[STORAGE_KEYS.owners] ?? {}) as Record<string, unknown>
  assert.equal('cli_old_secondary' in ownersAfterUpsert, false)

  // NB2: Renaming primary appId via bridge.updateSettings cleans old secret & resets primary Owner pairing.
  const snapAfterRename = await worker.request('bridge.updateSettings', {
    targetAppId: 'cli_old_primary',
    appId: 'cli_new_primary'
  })
  assert.equal(host.data().secrets[appSecretKey('cli_old_primary')], undefined)
  assert.equal(host.data().secrets[appSecretKey('cli_new_primary')], 'sec_old_p')
  assert.equal(snapAfterRename.ownerPairing.ownerOpenId, undefined)
})

test('UX inheritance: adding apps whitespace-insensitively inherits botRoutes webhook, allowedChatIds, and ownerUnionId (with explicit opt-outs and masked discovery)', async () => {
  const transports = new Map<string, MockLarkTransport>()
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  let clock = 1_795_800_000_000

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body ?? ''))
    const action = params.get('action')
    if (action === 'begin') {
      return new Response(
        JSON.stringify({
          device_code: 'dev_multi_add_1',
          user_code: 'ABCD-1234',
          verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=ABCD-1234',
          expire_in: 600,
          interval: 5
        }),
        { status: 200 }
      )
    }
    return new Response(
      JSON.stringify({
        client_id: 'cli_issue_created',
        client_secret: 'sec_issue_created',
        user_info: { open_id: 'ou_issue_creator', tenant_brand: 'feishu' }
      }),
      { status: 200 }
    )
  }) as typeof fetch

  setWorkerTestOverrides({
    createTransport: async (settings) => {
      const t = new MockLarkTransport({ botOpenId: `ou_${settings.appId}` })
      transports.set(settings.appId, t)
      return t
    },
    createDispatcher: () => ({
      async dispatch(payload, options) {
        dispatched.push({ payload, webhookUrl: options?.webhookUrl })
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    startCallbackServer: false,
    registrationClient: {
      fetchImpl,
      now: () => clock,
      sleep: async () => {
        clock += 10
      }
    }
  })

  const host = mockHost({
    settings: {
      appId: 'cli_primary',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: 'https://hooks.orca.test/wh/secret_primary',
      allowedChatIds: 'oc_orca_hq, oc_ops_room',
      botRoutes: [
        'Codex账号池管家=https://hooks.orca.test/wh/secret_codex',
        'Issue管家=https://hooks.orca.test/wh/secret_issue'
      ].join('\n'),
      autoConnect: true
    },
    secrets: {
      [SECRET_APP_SECRET]: 'sec_primary',
      [appSecretKey('cli_primary')]: 'sec_primary'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_primary_owner',
        ownerDmChatId: 'oc_dm_primary',
        ownerUnionId: 'on_shared_tenant_union',
        ownerName: 'Yakun',
        pairedAt: 1_795_700_000_000
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  const initialSnap = await worker.request('bridge.getSnapshot')
  const discoveredNames = (initialSnap.discoveredBotRoutes ?? []).map((r) => r.name)
  assert.deepEqual(discoveredNames, ['主理人', 'Codex账号池管家', 'Issue管家'])
  assert.equal(initialSnap.discoveredBotRoutes?.every((r) => r.webhookConfigured), true)
  const snapJson = JSON.stringify(initialSnap)
  assert.equal(snapJson.includes('secret_codex'), false)
  assert.equal(snapJson.includes('secret_issue'), false)

  // 1. Manual add matches "Codex 账号池管家" <-> "Codex账号池管家", inherits allowedChatIds & union_id Owner.
  const afterManual = await worker.request('bridge.upsertApp', {
    mode: 'add',
    appId: 'cli_codex',
    appSecret: 'sec_codex',
    targetBot: 'Codex 账号池管家'
  })
  const codexApp = afterManual.apps.find((a) => a.appId === 'cli_codex')
  assert.ok(codexApp)
  assert.equal(codexApp.webhookConfigured, true)
  assert.equal(codexApp.webhookUrlPreview, 'https://hooks.orca.test/…')
  assert.deepEqual(codexApp.allowedChatIds, ['oc_orca_hq', 'oc_ops_room'])
  assert.equal(codexApp.ownerPairing.expectedOwnerUnionId, maskFeishuId('on_shared_tenant_union'))
  assert.equal(codexApp.ownerPairing.copiedFromAppId, 'cli_primary')

  // First DM carrying the same tenant union_id auto-pairs cli_codex seamlessly.
  const codexTransport = transports.get('cli_codex')
  assert.ok(codexTransport)
  await codexTransport.simulateIncoming(
    makeMessage({
      messageId: 'om_codex_pair_1',
      chatId: 'oc_dm_codex',
      senderOpenId: 'ou_codex_owner',
      senderUnionId: 'on_shared_tenant_union',
      text: '你好'
    })
  )
  assert.equal(codexTransport.textReplies.length, 1)
  assert.match(codexTransport.textReplies[0].text, /自动完成 Owner 认主/)

  // 2. Explicit opt-outs prevent inheriting allowedChatIds and ownerUnionId.
  const afterOptOut = await worker.request('bridge.upsertApp', {
    mode: 'add',
    appId: 'cli_optout',
    appSecret: 'sec_optout',
    targetBot: 'OptOutBot',
    inheritAllowedChatIds: false,
    inheritOwner: false
  })
  const optOutApp = afterOptOut.apps.find((a) => a.appId === 'cli_optout')
  assert.ok(optOutApp)
  assert.deepEqual(optOutApp.allowedChatIds, [])
  assert.equal(optOutApp.ownerPairing.ownerOpenId, undefined)
  assert.equal(optOutApp.ownerPairing.expectedOwnerUnionId, undefined)

  // 3. One-click add ("Issue 管家" <-> "Issue管家") inherits webhook, allowedChatIds, AND union_id + creator open_id.
  const waitingReg = await worker.request('bridge.startAppRegistration', {
    addNew: true,
    targetBot: 'Issue 管家'
  })
  assert.equal(waitingReg.mode, 'add')
  await ctrl.waitForRegistration()
  await ctrl.waitForReconnect()

  const afterOneClick = await worker.request('bridge.getSnapshot')
  assert.equal(afterOneClick.registration.state, 'succeeded')
  assert.equal(afterOneClick.registration.mode, 'add')
  assert.equal(afterOneClick.registration.ownerPrebound, true)
  const issueApp = afterOneClick.apps.find((a) => a.appId === 'cli_issue_created')
  assert.ok(issueApp)
  assert.equal(issueApp.targetBot, 'Issue 管家')
  assert.equal(issueApp.webhookConfigured, true)
  assert.deepEqual(issueApp.allowedChatIds, ['oc_orca_hq', 'oc_ops_room'])
  assert.equal(issueApp.ownerPairing.expectedOwnerOpenId, maskFeishuId('ou_issue_creator'))
  assert.equal(issueApp.ownerPairing.expectedOwnerUnionId, maskFeishuId('on_shared_tenant_union'))

  // Raw stored owner carries both creator open_id and inherited union_id.
  const rawOwners = host.data().storage[STORAGE_KEYS.owners] as Record<
    string,
    { expectedOwnerOpenId?: string; expectedOwnerUnionId?: string }
  >
  assert.equal(rawOwners.cli_issue_created?.expectedOwnerOpenId, 'ou_issue_creator')
  assert.equal(rawOwners.cli_issue_created?.expectedOwnerUnionId, 'on_shared_tenant_union')

  // First DM via shared union_id auto-pairs cli_issue_created, then next DM dispatches to inherited Issue webhook!
  const issueTransport = transports.get('cli_issue_created')
  assert.ok(issueTransport)
  await issueTransport.simulateIncoming(
    makeMessage({
      messageId: 'om_issue_1',
      chatId: 'oc_dm_issue',
      senderOpenId: 'ou_other_app_open_id',
      senderUnionId: 'on_shared_tenant_union',
      text: 'hi'
    })
  )
  await issueTransport.simulateIncoming(
    makeMessage({
      messageId: 'om_issue_2',
      chatId: 'oc_dm_issue',
      senderOpenId: 'ou_other_app_open_id',
      senderUnionId: 'on_shared_tenant_union',
      text: '查下 PR #1'
    })
  )
  assert.equal(dispatched.at(-1)?.webhookUrl, 'https://hooks.orca.test/wh/secret_issue')
  assert.equal(dispatched.at(-1)?.payload.target_bot, 'Issue 管家')
})
