import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildMcpToolCommand, buildSetupChecklist } from './setup-guide'
import type { BridgeAppSnapshot, BridgeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

const LINK = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&createOnly=true'
const EMOJI_RE = /[\p{Extended_Pictographic}\u2600-\u27BF✓✗⚠]/u

function codeViews(target: TestPanel): string[] {
  return target.findAll({ type: 'CodeView' }).map((el) => String(el.props.code))
}

function keyValueMap(target: TestPanel, label: string): Record<string, string> {
  const el = target.find({ type: 'KeyValue', label })
  assert.ok(el, `KeyValue "${label}" should be rendered`)
  const items = el.props.items as Array<{ label: string; value: string | number | boolean | null }>
  return Object.fromEntries(items.map((item) => [item.label, String(item.value)]))
}

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  const connection = {
    state: 'offline' as const,
    since: 1_795_666_800_000,
    transportKind: 'direct' as const,
    callbackUrl: 'http://127.0.0.1:41937',
    botInfoStatus: 'idle' as const,
    botInfoRetryCount: 0,
    ...overrides.connection
  }
  const appId = overrides.appId ?? 'cli_demo_app'
  const domain = overrides.domain ?? 'https://open.feishu.cn'
  const targetBot = overrides.targetBot ?? 'MyBot'
  const hasAppSecret = overrides.hasAppSecret ?? false
  const webhookConfigured = overrides.webhookConfigured ?? true
  const webhookUrlPreview = overrides.webhookUrlPreview ?? 'https://hooks.orca.test/…'
  const routes = overrides.routes ?? [
    {
      name: 'MyBot',
      webhookConfigured: true,
      webhookUrlPreview: 'https://hooks.orca.test/…',
      isDefault: true
    },
    {
      name: 'Coder',
      webhookConfigured: true,
      webhookUrlPreview: 'https://hooks.orca.test/…',
      isDefault: false
    }
  ]
  const allowedChatIds = overrides.allowedChatIds ?? ['oc_team_1']
  const allowGroupPrefixWithoutMention = overrides.allowGroupPrefixWithoutMention ?? false
  const groupReplyMode = overrides.groupReplyMode ?? 'in-place'
  const ownerPairing = overrides.ownerPairing ?? {}
  const stats = overrides.stats ?? {
    totalRequests: 0,
    inFlight: 0,
    completed: 0,
    failedOrTimeout: 0,
    notifications: 0,
    dedupedMessages: 0,
    bindingsCount: 0
  }
  const defaultApps: BridgeAppSnapshot[] = appId
    ? [
        {
          appId,
          domain,
          targetBot,
          enabled: true,
          legacyPrimary: true,
          hasAppSecret,
          webhookConfigured,
          webhookUrlPreview,
          routes,
          allowedChatIds,
          allowGroupPrefixWithoutMention,
          groupReplyMode,
          connection,
          ownerPairing,
          stats: {
            totalRequests: stats.totalRequests,
            inFlight: stats.inFlight,
            completed: stats.completed,
            failedOrTimeout: stats.failedOrTimeout,
            notifications: stats.notifications
          }
        }
      ]
    : []

  return {
    apps: overrides.apps ?? defaultApps,
    connection,
    targetBot,
    appId,
    domain,
    hasAppSecret,
    webhookConfigured,
    webhookUrlPreview,
    routes,
    allowedChatIds,
    requestTimeoutSec: 600,
    allowGroupPrefixWithoutMention,
    groupReplyMode,
    ownerPairing,
    recentRequests: [],
    stats,
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    },
    ...overrides
  }
}

function syncPrimaryApp(state: BridgeSnapshot): BridgeSnapshot {
  if (state.apps.length === 0) return state
  const [first, ...rest] = state.apps
  return {
    ...state,
    apps: [
      {
        ...first,
        appId: state.appId,
        domain: state.domain,
        targetBot: state.targetBot,
        hasAppSecret: state.hasAppSecret,
        webhookConfigured: state.webhookConfigured,
        webhookUrlPreview: state.webhookUrlPreview,
        routes: state.routes,
        allowedChatIds: state.allowedChatIds,
        allowGroupPrefixWithoutMention: state.allowGroupPrefixWithoutMention,
        groupReplyMode: state.groupReplyMode,
        connection: state.connection,
        ownerPairing: state.ownerPairing
      },
      ...rest
    ]
  }
}

test('3-tab structure, zero badges/emoji, Chinese statuses, deduplicated requests tab, and live snapshot push', async () => {
  let state = makeSnapshot({
    recentRequests: [
      {
        requestId: 'ntf_ui_1',
        kind: 'notify',
        messageId: 'om_ui_1',
        chatId: 'oc_dm_secret_1',
        chatType: 'p2p',
        conversationKey: 'conv_k1',
        targetBot: 'MyBot',
        status: 'posted',
        outcome: 'completed',
        promptSummary: '发布清单异步核对完成',
        createdAt: 1_795_666_990_000,
        updatedAt: 1_795_666_990_000
      },
      {
        requestId: 'req_ui_1',
        kind: 'request',
        messageId: 'om_ui_1',
        chatId: 'oc_dm_secret_1',
        chatType: 'p2p',
        conversationKey: 'conv_k1',
        targetBot: 'MyBot',
        status: 'posted',
        outcome: 'completed',
        promptSummary: '整理发布清单',
        answerPreview: '已整理完成',
        deliveredLate: true,
        createdAt: 1_795_666_920_000,
        updatedAt: 1_795_666_950_000
      },
      {
        requestId: 'req_ui_2',
        kind: 'request',
        messageId: 'om_ui_2',
        chatId: 'oc_team_1',
        chatType: 'group',
        conversationKey: 'conv_k2',
        targetBot: 'MyBot',
        status: 'dispatched',
        repliedToOwnerDm: true,
        promptSummary: '群里私密任务',
        createdAt: 1_795_666_930_000,
        updatedAt: 1_795_666_940_000
      },
      {
        requestId: 'req_ui_3',
        kind: 'request',
        messageId: 'om_ui_3',
        chatId: 'oc_team_1',
        chatType: 'group',
        conversationKey: 'conv_k3',
        targetBot: 'MyBot',
        status: 'posted',
        outcome: 'timeout',
        promptSummary: '超时的长任务',
        createdAt: 1_795_666_910_000,
        updatedAt: 1_795_666_915_000
      },
      {
        requestId: 'req_ui_4',
        kind: 'request',
        messageId: 'om_ui_4',
        chatId: 'oc_dm_secret_1',
        chatType: 'p2p',
        conversationKey: 'conv_k4',
        targetBot: 'MyBot',
        status: 'posted',
        outcome: 'failed',
        promptSummary: '失败的回调任务',
        errorMessage: 'Webhook HTTP 500',
        createdAt: 1_795_666_900_000,
        updatedAt: 1_795_666_905_000
      }
    ],
    stats: {
      totalRequests: 5,
      inFlight: 1,
      completed: 2,
      failedOrTimeout: 2,
      notifications: 1,
      dedupedMessages: 1,
      bindingsCount: 1
    }
  })

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Lark Bot' }))
  assert.equal(view.findAll({ type: 'Badge' }).length, 0, 'zero Badge elements in apps tab')
  assert.equal(EMOJI_RE.test(JSON.stringify(view.tree())), false, 'no system emoji in apps tab')

  const mainTabs = view.find({ type: 'Tabs', label: '主导航' })
  assert.ok(mainTabs)
  const tabLabels = view.findAll({ type: 'Tab' }).map((el) => String(el.props.label))
  assert.deepEqual(tabLabels, ['应用 (1)', '请求 (1)', '设置'])

  assert.ok(view.find({ text: '离线' }))
  assert.ok(view.find({ text: '未配对' }))
  assert.ok(view.find({ text: 'Secret 未配置' }))

  // Switch to 请求 tab.
  await view.select({ label: '主导航' }, 'requests')
  assert.equal(view.findAll({ type: 'Badge' }).length, 0, 'zero Badge elements in requests tab')
  assert.equal(EMOJI_RE.test(JSON.stringify(view.tree())), false, 'no system emoji in requests tab')
  assert.ok(view.find({ text: /共 5 条 · 进行中 1 · 推送 1/ }))
  assert.ok(view.find({ text: '已发送' }))
  assert.ok(view.find({ text: '已完成' }))
  assert.ok(view.find({ text: '执行中' }))
  assert.ok(view.find({ text: '已超时' }))
  assert.ok(view.find({ text: '失败' }))
  assert.ok(view.find({ text: /· 主动推送 · MyBot · 私聊/ }))
  assert.ok(view.find({ text: /· 延迟送达 · MyBot · 私聊/ }))
  assert.ok(view.find({ text: /· MyBot · 群聊→私聊/ }))
  assert.ok(view.find({ text: /· MyBot · 群聊/ }))
  assert.equal(JSON.stringify(view.tree()).includes('oc_dm_secret_1'), false, 'panel never renders p2p chat_id')

  // Switch to 设置 tab (read-only by default).
  await view.select({ label: '主导航' }, 'settings')
  assert.equal(view.findAll({ type: 'Badge' }).length, 0, 'zero Badge elements in settings tab')
  assert.equal(EMOJI_RE.test(JSON.stringify(view.tree())), false, 'no system emoji in settings tab')
  assert.equal(view.findAll({ type: 'Input' }).length, 0, 'no inputs rendered in default read-only mode')
  assert.equal(view.findAll({ type: 'Switch' }).length, 0, 'no switches rendered in default read-only mode')
  assert.ok(view.find({ type: 'KeyValue', label: '基础与群聊配置' }))
  assert.ok(view.find({ type: 'KeyValue', label: '应用凭证与连接诊断' }))
  assert.ok(view.find({ text: '未配对' }))
  assert.equal(keyValueMap(view, '应用凭证与连接诊断')['App Secret'], '未配置')

  // Live worker snapshot push transitions header & requests tab title.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      hasAppSecret: true,
      connection: {
        state: 'connected',
        since: 1_795_666_900_000,
        lastEventAt: 1_795_666_950_000,
        transportKind: 'direct',
        callbackUrl: 'http://127.0.0.1:41937',
        botInfoStatus: 'ok',
        botOpenId: 'ou_…demo',
        botInfoRetryCount: 0
      },
      ownerPairing: {
        ownerOpenId: 'ou_…own',
        ownerName: 'Yakun',
        pairedAt: 1_795_666_850_000
      },
      setup: {
        pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
        mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
        pluginDirSource: 'module',
        mcpLastSeenAt: 1_795_666_940_000
      },
      recentRequests: [],
      stats: {
        totalRequests: 1,
        inFlight: 0,
        completed: 1,
        failedOrTimeout: 0,
        notifications: 0,
        dedupedMessages: 1,
        bindingsCount: 1
      }
    })
  )

  assert.ok(view.find({ text: '在线' }))
  assert.ok(view.find({ text: '已配对' }))
  assert.equal(keyValueMap(view, '应用凭证与连接诊断')['App Secret'], '已存于钥匙串')
  assert.deepEqual(
    view.findAll({ type: 'Tab' }).map((el) => String(el.props.label)),
    ['应用 (1)', '请求', '设置']
  )

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('settings read-only mode, edit/save/cancel for Section 1 & Section 3, and app switch resets all edit/confirm states', async () => {
  const app1: BridgeAppSnapshot = {
    appId: 'cli_app_1',
    domain: 'https://open.feishu.cn',
    targetBot: '主理人',
    enabled: true,
    legacyPrimary: true,
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [
      { name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true },
      { name: 'Coder', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false }
    ],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      lastEventAt: 1_795_666_950_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own1', ownerUnionId: 'on_…un1', ownerName: 'Yakun', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 1, inFlight: 0, completed: 1, failedOrTimeout: 0, notifications: 0 }
  }
  const app2: BridgeAppSnapshot = {
    ...app1,
    appId: 'cli_app_2',
    targetBot: '研发专家',
    legacyPrimary: false,
    routes: [{ name: '研发专家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_dev'],
    ownerPairing: { ownerOpenId: 'ou_…own2', ownerName: 'Dev', pairedAt: 1_795_666_810_000 }
  }

  let state = makeSnapshot({
    apps: [app1, app2],
    appId: app1.appId,
    targetBot: app1.targetBot,
    hasAppSecret: true,
    connection: app1.connection,
    ownerPairing: app1.ownerPairing,
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module',
      mcpLastSeenAt: 1_795_666_940_000
    }
  })

  const upserts: unknown[] = []
  const settingsPatches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.upsertApp': (input) => {
        upserts.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === (input.previousAppId || input.appId)
              ? {
                  ...a,
                  appId: input.appId,
                  domain: input.domain ?? a.domain,
                  targetBot: input.targetBot ?? a.targetBot,
                  allowedChatIds:
                    input.allowedChatIds !== undefined
                      ? input.allowedChatIds
                          .split(/[,\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                      : a.allowedChatIds,
                  allowGroupPrefixWithoutMention:
                    input.allowGroupPrefixWithoutMention ?? a.allowGroupPrefixWithoutMention,
                  groupReplyMode: input.groupReplyMode ?? a.groupReplyMode
                }
              : a
          )
        }
        return state
      },
      'bridge.updateSettings': (patch) => {
        settingsPatches.push(patch)
        if (typeof patch.requestTimeoutSec === 'number') {
          state = { ...state, requestTimeoutSec: patch.requestTimeoutSec }
        }
        return state
      }
    }
  })

  view = await mount(panel, { host })

  // Click gear IconButton on app2 -> navigates to 设置 tab with app2 selected in read-only mode.
  await view.press({ label: '设置 研发专家' })
  assert.equal(view.valueOf({ label: '主导航' }), 'settings')
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_2')
  assert.equal(view.findAll({ type: 'Input' }).length, 0)
  assert.equal(view.findAll({ type: 'Switch' }).length, 0)
  // Duplicate "连接与目标 Bot" card is removed.
  assert.equal(view.find({ text: /连接与目标 Bot/ }), null)

  // Switch back to cli_app_1 via Select.
  await view.select({ label: '当前配置应用' }, 'cli_app_1')
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_1')
  assert.ok(view.find({ text: /1 条（\/Coder）/ }))

  // Section 1: click 编辑 -> validate timeout -> save -> returns to read-only.
  await view.press({ text: '编辑' })
  assert.equal(view.valueOf({ label: '请求超时（秒）' }), '600')
  assert.ok(view.find({ text: /im:message\.group_msg/ }))
  assert.ok(view.find({ text: /群聊「引用消息」上下文/ }))

  // Invalid timeout rejected locally without worker call.
  await view.type({ label: '请求超时（秒）' }, '4000', { replace: true })
  await view.press({ text: '保存' })
  assert.equal(upserts.length, 0)
  assert.equal(settingsPatches.length, 0)
  assert.ok(view.find({ text: /5–3600/ }))

  // Valid update: timeout 900 + allowGroupPrefixWithoutMention + owner-dm.
  await view.type({ label: '请求超时（秒）' }, '900', { replace: true })
  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  await view.press({ text: '保存' })

  assert.equal(upserts.length, 1)
  assert.deepEqual(upserts[0], {
    mode: 'edit',
    previousAppId: 'cli_app_1',
    appId: 'cli_app_1',
    targetBot: '主理人',
    allowedChatIds: 'oc_hq',
    allowGroupPrefixWithoutMention: true,
    groupReplyMode: 'owner-dm'
  })
  assert.deepEqual(settingsPatches, [{ requestTimeoutSec: 900 }])
  assert.equal(view.findAll({ type: 'Input' }).length, 0, 'returns to read-only after save')
  const basicKv = keyValueMap(view, '基础与群聊配置')
  assert.equal(basicKv['请求超时'], '900 秒')
  assert.equal(basicKv['群聊免 @ 触发'], '已开启（仅 Owner）')
  assert.equal(basicKv['群聊回复方式'], '私密回复到 Owner 私聊')

  // Open edit/confirm states across all 3 sections, then switch app -> all reset to read-only.
  await view.press({ text: '编辑' })
  await view.press({ text: '改备注' })
  await view.press({ text: '修改凭证' })
  await view.press({ text: '删除应用' })
  assert.ok(view.find({ label: '绑定 Orca Bot' }))
  assert.ok(view.find({ label: 'Owner 备注名称' }))
  assert.ok(view.find({ label: 'Feishu App ID' }))
  assert.ok(view.find({ text: '确认删除' }))

  await view.select({ label: '当前配置应用' }, 'cli_app_2')
  assert.equal(view.findAll({ type: 'Input' }).length, 0, 'switching app closes all edit inputs')
  assert.equal(view.findAll({ type: 'Switch' }).length, 0, 'switching app closes basic edit switch')
  assert.equal(view.find({ text: '确认删除' }), null, 'switching app resets delete confirmation')

  // Cancel restores read-only without mutating.
  await view.press({ text: '编辑' })
  await view.type({ label: '绑定 Orca Bot' }, 'UnsavedBot', { replace: true })
  await view.press({ text: '取消' })
  assert.equal(view.findAll({ type: 'Input' }).length, 0)
  assert.equal(upserts.length, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('single-app settings: saves/clears secret safely without leakage and updates settings via bridge.updateSettings', async () => {
  let state = makeSnapshot({ hasAppSecret: false })
  let savedSecret = ''
  let cleared = false
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.saveSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = syncPrimaryApp({ ...state, hasAppSecret: true })
        return { ok: true as const, hasAppSecret: true }
      },
      'bridge.clearSecret': () => {
        cleared = true
        state = syncPrimaryApp({ ...state, hasAppSecret: false })
        return { ok: true as const, hasAppSecret: false }
      },
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = syncPrimaryApp({
          ...state,
          ...(typeof patch.requestTimeoutSec === 'number' ? { requestTimeoutSec: patch.requestTimeoutSec } : {}),
          ...(typeof patch.allowGroupPrefixWithoutMention === 'boolean'
            ? { allowGroupPrefixWithoutMention: patch.allowGroupPrefixWithoutMention }
            : {}),
          ...(patch.groupReplyMode ? { groupReplyMode: patch.groupReplyMode } : {})
        })
        return state
      }
    }
  })

  view = await mount(panel, { host })
  await view.select({ label: '主导航' }, 'settings')
  assert.equal(keyValueMap(view, '应用凭证与连接诊断')['App Secret'], '未配置')

  // Section 3: click 修改凭证 -> save secret -> exits edit mode & never leaks secret.
  await view.press({ text: '修改凭证' })
  await view.type({ label: 'Feishu App Secret' }, 'sec_live_xyz')
  await view.press({ text: '保存凭证' })
  assert.equal(savedSecret, 'sec_live_xyz')
  assert.equal(view.findAll({ type: 'Input' }).length, 0, 'returns to read-only after saving credentials')
  assert.equal(keyValueMap(view, '应用凭证与连接诊断')['App Secret'], '已存于钥匙串')
  assert.equal(JSON.stringify(view.tree()).includes('sec_live_xyz'), false)

  // Clear secret -> exits edit mode & shows 未配置.
  await view.press({ text: '修改凭证' })
  await view.press({ text: '清除 Secret' })
  assert.equal(cleared, true)
  assert.equal(view.findAll({ type: 'Input' }).length, 0)
  assert.equal(keyValueMap(view, '应用凭证与连接诊断')['App Secret'], '未配置')

  // Section 1 in single-app mode saves via bridge.updateSettings.
  await view.press({ text: '编辑' })
  await view.type({ label: '请求超时（秒）' }, '720', { replace: true })
  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  await view.press({ text: '保存' })
  assert.deepEqual(patches, [
    {
      allowGroupPrefixWithoutMention: true,
      groupReplyMode: 'owner-dm',
      targetBot: 'MyBot',
      requestTimeoutSec: 720
    }
  ])
  assert.equal(view.findAll({ type: 'Input' }).length, 0)
  assert.equal(keyValueMap(view, '基础与群聊配置')['请求超时'], '720 秒')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('Owner pairing Section 2: paired note edit & two-step revoke, unpaired reuse (NB1), pairing code, mismatch warning, and two-step cancel prebind', async () => {
  const appPairedNoUnion: BridgeAppSnapshot = {
    appId: 'cli_legacy_nouid',
    domain: 'https://open.feishu.cn',
    targetBot: '主理人',
    enabled: true,
    legacyPrimary: true,
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [{ name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own_legacy', ownerName: 'Owner', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 }
  }
  const appWithUnion: BridgeAppSnapshot = {
    ...appPairedNoUnion,
    appId: 'cli_with_union',
    targetBot: '产品顾问',
    legacyPrimary: false,
    ownerPairing: {
      ownerOpenId: 'ou_…own_union',
      ownerUnionId: 'on_…union_1',
      ownerName: 'Yakun',
      pairedAt: 1_795_666_810_000
    }
  }
  const appAwaiting: BridgeAppSnapshot = {
    ...appPairedNoUnion,
    appId: 'cli_awaiting',
    targetBot: '研发专家',
    legacyPrimary: false,
    ownerPairing: {
      expectedOwnerOpenId: 'ou_creator',
      expectedOwnerAppId: 'cli_awaiting',
      expectedOwnerSetAt: 1_795_666_800_000,
      expectedOwnerMismatchAt: 1_795_666_850_000
    }
  }

  let state = makeSnapshot({
    apps: [appPairedNoUnion, appWithUnion, appAwaiting],
    appId: appPairedNoUnion.appId,
    targetBot: appPairedNoUnion.targetBot,
    hasAppSecret: true,
    connection: appPairedNoUnion.connection,
    ownerPairing: appPairedNoUnion.ownerPairing
  })

  const updatedNames: unknown[] = []
  const revoked: unknown[] = []
  const copied: unknown[] = []
  const generated: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateOwnerName': (input) => {
        updatedNames.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === input.appId
              ? { ...a, ownerPairing: { ...a.ownerPairing, ownerName: input.ownerName } }
              : a
          )
        }
        return state
      },
      'bridge.revokePairing': (input) => {
        revoked.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) => (a.appId === input?.appId ? { ...a, ownerPairing: {} } : a))
        }
        return { ok: true as const }
      },
      'bridge.copyOwnerFromApp': (input) => {
        copied.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === input.toAppId
              ? {
                  ...a,
                  ownerPairing: {
                    expectedOwnerUnionId: 'on_…union_1',
                    expectedOwnerAppId: input.toAppId,
                    copiedFromAppId: input.fromAppId
                  }
                }
              : a
          )
        }
        return state
      },
      'bridge.generatePairingCode': (input) => {
        generated.push(input)
        const pendingCode = {
          code: '654321',
          createdAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000,
          attempts: 0,
          maxAttempts: 5
        }
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === input?.appId ? { ...a, ownerPairing: { ...a.ownerPairing, pendingCode } } : a
          )
        }
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      }
    }
  })

  view = await mount(panel, { host })

  // NB1 check in Add App Select: cli_legacy_nouid is disabled with union_id hint.
  await view.press({ text: '添加应用' })
  const ownerSel = view.find({ type: 'Select', label: 'Owner 认主方式' })
  assert.ok(ownerSel)
  const opts = ownerSel.props.options as Array<{ value: string; label: string; disabled?: boolean }>
  const legacyOpt = opts.find((o) => o.value === 'cli_legacy_nouid')
  assert.equal(legacyOpt?.disabled, true)
  assert.match(legacyOpt?.label ?? '', /同步 union_id/)
  await view.press({ text: '收起添加' })

  // Go to 设置 for cli_legacy_nouid (paired): edit note & two-step revoke.
  await view.select({ label: '主导航' }, 'settings')
  assert.ok(view.find({ text: '已配对' }))
  await view.press({ text: '改备注' })
  await view.type({ label: 'Owner 备注名称' }, '张三', { replace: true })
  await view.press({ text: '保存备注' })
  assert.deepEqual(updatedNames, [{ appId: 'cli_legacy_nouid', ownerName: '张三' }])
  assert.equal(view.find({ label: 'Owner 备注名称' }), null, 'returns to read-only after saving owner name')
  assert.equal(keyValueMap(view, 'Owner 认主配对')['Owner 备注'], '张三')

  // Two-step revoke for paired app.
  await view.press({ text: '核销重配' })
  assert.equal(revoked.length, 0, 'first click only asks for confirmation')
  await view.press({ text: '确认核销' })
  assert.deepEqual(revoked, [{ appId: 'cli_legacy_nouid' }])
  assert.ok(view.find({ text: '未配对' }))

  // Switch to cli_awaiting: mismatch warning, two-step cancel prebind, copy owner, generate pairing code.
  await view.select({ label: '当前配置应用' }, 'cli_awaiting')
  assert.ok(view.find({ text: '待首条私聊' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))

  // Two-step cancel prebind.
  await view.press({ text: '取消预绑定' })
  assert.equal(revoked.length, 1)
  await view.press({ text: '确认取消' })
  assert.deepEqual(revoked.at(-1), { appId: 'cli_awaiting' })
  assert.ok(view.find({ text: '未配对' }))

  // Reuse owner from 产品顾问 (enabled).
  await view.press({ text: '复用 产品顾问 的 Owner' })
  assert.deepEqual(copied, [{ fromAppId: 'cli_with_union', toAppId: 'cli_awaiting' }])
  assert.ok(view.find({ text: /已复用来自 cli_with_union/ }))

  // Generate 6-digit pairing code.
  await view.press({ text: '生成配对码' })
  assert.deepEqual(generated, [{ appId: 'cli_awaiting' }])
  assert.ok(view.find({ text: '654321' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('Apps tab: all-green single-line summary & hidden setup wizard, inline issues/retry/webhook paste, and collapsed unbound local bots', async () => {
  const appGreen: BridgeAppSnapshot = {
    appId: 'cli_app_1',
    domain: 'https://open.feishu.cn',
    targetBot: '主理人',
    enabled: true,
    legacyPrimary: true,
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [{ name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      lastEventAt: 1_795_666_950_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own1', ownerUnionId: 'on_…un1', ownerName: 'Owner', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 1, inFlight: 0, completed: 1, failedOrTimeout: 0, notifications: 0 }
  }
  const appRetrying: BridgeAppSnapshot = {
    ...appGreen,
    appId: 'cli_app_2',
    targetBot: '研发专家',
    legacyPrimary: false,
    routes: [{ name: '研发专家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_hq', 'oc_dev'],
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937',
      botInfoStatus: 'retrying',
      botInfoError: 'bot/v3/info timeout after 5000ms',
      botInfoLastAttemptAt: 1_795_666_900_000,
      botInfoRetryCount: 2
    },
    ownerPairing: { expectedOwnerUnionId: 'on_…un1', expectedOwnerAppId: 'cli_app_2' }
  }
  const appCodexMissingWebhook: BridgeAppSnapshot = {
    ...appGreen,
    appId: 'cli_app_codex',
    targetBot: 'Codex 账号池管家',
    legacyPrimary: false,
    webhookConfigured: false,
    webhookUrlPreview: '',
    routes: [{ name: 'Codex 账号池管家', webhookConfigured: false, webhookUrlPreview: '', isDefault: true }],
    connection: {
      state: 'offline',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      botInfoStatus: 'idle',
      botInfoRetryCount: 0
    },
    ownerPairing: {}
  }

  let state = makeSnapshot({
    apps: [appGreen, appRetrying, appCodexMissingWebhook],
    appId: appGreen.appId,
    targetBot: appGreen.targetBot,
    routes: appGreen.routes,
    hasAppSecret: true,
    connection: appGreen.connection,
    ownerPairing: appGreen.ownerPairing,
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module',
      mcpLastSeenAt: 1_795_666_940_000
    },
    discoveredBotRoutes: [
      { name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true },
      { name: 'Codex账号池管家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false },
      { name: '开发专家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false },
      { name: '运维小助手', webhookConfigured: false, webhookUrlPreview: '', isDefault: false }
    ]
  })

  const retried: unknown[] = []
  const upserts: unknown[] = []
  const starts: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.retryBotInfo': (input) => {
        retried.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) => {
            if (a.appId !== 'cli_app_2') return a
            const { botInfoError: _drop, ...restConn } = a.connection
            return {
              ...a,
              connection: { ...restConn, botOpenId: 'ou_…bot2', botInfoStatus: 'ok', botInfoRetryCount: 0 }
            }
          })
        }
        return { ok: true, botInfoStatus: 'ok' as const, botOpenId: 'ou_…bot2' }
      },
      'bridge.upsertApp': (input) => {
        upserts.push(input)
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === input.appId
              ? { ...a, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
              : a
          )
        }
        return state
      },
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        state = {
          ...state,
          registration: {
            state: 'waiting',
            mode: input.addNew ? 'add' : 'replace',
            ...(input.targetBot ? { targetBot: input.targetBot } : {}),
            ...(input.replaceAppId ? { targetAppId: input.replaceAppId } : {}),
            verificationUrl: LINK,
            startedAt: 1_795_666_800_000,
            expiresAt: 1_795_667_400_000
          }
        }
        return state.registration
      },
      'bridge.cancelAppRegistration': () => {
        state = { ...state, registration: { state: 'idle' } }
        return state.registration
      }
    }
  })

  view = await mount(panel, { host })

  // Header shows 2/3 在线 without Badge, no "主应用" badge.
  assert.ok(view.find({ text: '2/3 在线' }))
  assert.equal(view.find({ text: '主应用' }), null)
  // App 1 (all green): clean single-line summary & NO setup wizard.
  assert.ok(view.find({ text: /Owner: Owner · 白名单群 1/ }))
  // App 1 has remaining === 0, App 2 has remaining === 1, App 3 has remaining === 3 -> 2 setup collapsibles, NOT 3.
  assert.equal(view.findAll({ type: 'Collapsible', label: /接入向导/ }).length, 2)

  // App 2 retrying bot info + manual retry.
  assert.ok(view.find({ text: '待首条私聊认主' }))
  assert.ok(view.find({ text: 'Bot ID 重试中 (2)' }))
  assert.ok(view.find({ text: /bot\/v3\/info timeout after 5000ms/ }))
  await view.press({ text: '重试' })
  assert.deepEqual(retried, [{ appId: 'cli_app_2' }])
  assert.equal(view.find({ text: 'Bot ID 重试中 (2)' }), null)

  // App 3 inline webhook paste rejects bad URL, saves valid URL without leaking secret.
  await view.type({ label: '快速粘贴 Codex 账号池管家 Webhook URL' }, 'not-a-url')
  await view.press({ text: '保存' })
  assert.equal(upserts.length, 0)

  const secretHook = 'https://hooks.orca.test/wh/super_secret_codex'
  await view.type({ label: '快速粘贴 Codex 账号池管家 Webhook URL' }, secretHook, { replace: true })
  await view.press({ text: '保存' })
  assert.deepEqual(upserts[0], { mode: 'edit', appId: 'cli_app_codex', webhookUrl: secretHook })
  assert.equal(JSON.stringify(view.tree()).includes('super_secret_codex'), false)

  // Unbound local bots collapsible is collapsed by default.
  assert.ok(view.find({ type: 'Collapsible', label: '未接入飞书的本地 Bot (2)' }))
  assert.equal(view.find({ text: '开发专家' }), null, 'unbound bots hidden while collapsed')

  await view.toggle({ type: 'Collapsible', label: '未接入飞书的本地 Bot (2)' })
  assert.ok(view.find({ text: '开发专家' }))
  assert.ok(view.find({ text: '运维小助手' }))
  assert.equal(view.find({ text: 'Codex账号池管家' }), null, 'whitespace-normalized bound bot excluded')

  // Quick-create for 开发专家.
  const quickCreateBtns = view.findAll({ text: '一键创建' })
  assert.equal(quickCreateBtns.length, 2)
  await view.press(quickCreateBtns[0])
  assert.deepEqual(starts, [{ addNew: true, targetBot: '开发专家' }])
  assert.ok(view.find({ text: /正在为「开发专家」创建飞书机器人/ }))
  assert.equal(view.findAll({ type: 'Callout', label: '等待在飞书中确认' }).length, 1)

  await view.press({ text: '取消' })

  // Manual prefill for 运维小助手.
  const manualBtns = view.findAll({ text: '手动' })
  assert.equal(manualBtns.length, 2)
  await view.press(manualBtns[1])
  assert.equal(view.valueOf({ label: '新应用绑定 Orca Bot' }), '运维小助手')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard auto-hides when all steps pass and renders commands + PLUGIN_DIR fallback when incomplete', async () => {
  let state = makeSnapshot({
    hasAppSecret: false,
    webhookConfigured: false,
    webhookUrlPreview: '',
    routes: [],
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    }
  })

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Collapsible', label: '接入向导（还差 5 项）' }))
  assert.equal(view.findAll({ text: '待完成' }).length, 5)

  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
    ),
    commands.join('\n---\n')
  )
  const automation = commands.find((c) => c.startsWith('orca automations create'))
  assert.ok(automation)
  assert.match(automation, /--bot MyBot/)
  assert.match(automation, /--on "webhook\.call subject-from=body\.request_id pick=body\.request_id,body\.conversation_key/)

  // Unresolved pluginDir renders placeholder + explanation.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      targetBot: 'My Bot',
      webhookConfigured: false,
      setup: { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }
    })
  )
  assert.ok(
    codeViews(view).includes(
      `orca bot tools add "node '<PLUGIN_DIR>/scripts/mcp-bridge.mjs'" --name lark-bridge --bot 'My Bot'`
    )
  )
  assert.ok(view.find({ text: /命令里用了占位符/ }))

  // All steps done -> setup wizard completely hidden.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      hasAppSecret: true,
      webhookConfigured: true,
      connection: {
        state: 'connected',
        since: 1_795_666_900_000,
        transportKind: 'direct',
        botInfoStatus: 'ok',
        botOpenId: 'ou_…bot',
        botInfoRetryCount: 0
      },
      ownerPairing: { ownerOpenId: 'ou_…own', pairedAt: 1_795_666_900_000 },
      setup: {
        pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
        mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
        pluginDirSource: 'module',
        mcpLastSeenAt: 1_795_666_950_000
      }
    })
  )
  assert.equal(view.find({ type: 'Collapsible', label: /接入向导/ }), null, 'wizard hidden when all steps done')
  assert.equal(view.find({ text: /待完成/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('unconfigured one-click creation lifecycle, replace in Settings Section 3, and NB3 regressions (waiting callout, filter reset on delete, legacyPrimary checklist)', async () => {
  let state = makeSnapshot({
    appId: '',
    hasAppSecret: false,
    webhookConfigured: false,
    connection: {
      state: 'unconfigured',
      since: 1_795_666_800_000,
      transportKind: 'none',
      botInfoStatus: 'idle',
      botInfoRetryCount: 0
    }
  })

  const starts: unknown[] = []
  const deleted: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        const registration = {
          state: 'waiting' as const,
          mode: input.replaceExisting ? ('replace' as const) : input.addNew ? ('add' as const) : ('primary' as const),
          ...(input.replaceAppId ? { targetAppId: input.replaceAppId } : {}),
          ...(input.targetBot ? { targetBot: input.targetBot } : {}),
          verificationUrl: LINK,
          startedAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000
        }
        state = { ...state, registration }
        return registration
      },
      'bridge.cancelAppRegistration': () => {
        const registration = {
          state: 'cancelled' as const,
          errorCode: 'cancelled',
          error: '已取消一键创建，插件配置没有任何改动。',
          finishedAt: 1_795_666_900_000
        }
        state = { ...state, registration }
        return registration
      },
      'bridge.deleteApp': ({ appId }) => {
        deleted.push({ appId })
        state = { ...state, apps: state.apps.filter((a) => a.appId !== appId) }
        return state
      }
    },
    results: { 'shell.openExternal': { opened: true } }
  })

  view = await mount(panel, { host })
  // Unconfigured renders unified Add App block directly without empty 3-tab shell.
  assert.equal(view.find({ type: 'Tabs', label: '主导航' }), null)
  assert.ok(view.find({ text: /im:message\.p2p_msg:readonly/ }))

  await view.press({ text: '一键创建飞书机器人' })
  assert.deepEqual(starts, [{ replaceExisting: false }])
  assert.ok(codeViews(view).includes(LINK))
  assert.ok(view.find({ type: 'RelativeTime' }))
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null)

  await view.press({ text: '在浏览器打开' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])

  await view.press({ text: '取消' })
  assert.ok(view.find({ text: /已取消一键创建/ }))
  assert.equal(codeViews(view).includes(LINK), false)

  // Succeeded transitions into 3-tab shell and shows success callout once above tabs even with mode:'primary' & targetAppId (B1).
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: 'cli_created_app',
      hasAppSecret: true,
      registration: {
        state: 'succeeded',
        mode: 'primary',
        appId: 'cli_created_app',
        targetAppId: 'cli_created_app',
        targetBot: 'MyBot',
        brand: 'feishu',
        ownerPrebound: true,
        followUpUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_created_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_created_app',
        finishedAt: 1_795_666_950_000
      },
      ownerPairing: {
        expectedOwnerOpenId: 'ou_creator',
        expectedOwnerAppId: 'cli_created_app',
        expectedOwnerSetAt: 1_795_666_950_000
      }
    })
  )
  assert.ok(view.find({ type: 'Tabs', label: '主导航' }))
  assert.ok(view.find({ text: /只有账号核对一致才会自动认主/ }))
  assert.ok(view.find({ type: 'Link', text: '补配置链接' }))
  assert.ok(view.find({ type: 'Link', text: '打开开发者后台' }))
  await view.press({ text: '知道了' })
  assert.equal(view.find({ text: /只有账号核对一致才会自动认主/ }), null)

  // Replace flow inside Settings Section 3 -> 修改凭证 -> 一键新建并替换当前飞书应用.
  await view.select({ label: '主导航' }, 'settings')
  await view.press({ text: '修改凭证' })
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null, 'replace collapsible collapsed by default')
  await view.toggle({ type: 'Collapsible', label: '一键新建并替换当前飞书应用' })
  await view.press({ text: '一键新建并替换当前应用' })
  assert.deepEqual(starts.at(-1), { replaceExisting: true, replaceAppId: 'cli_created_app' })
  assert.equal(view.findAll({ type: 'Callout', label: '等待在飞书中确认' }).length, 1)

  // Reset to multi-app with requests for NB3.1 & NB3.3 & NB3.4 checks.
  const app1: BridgeAppSnapshot = {
    appId: 'cli_legacy_nouid',
    domain: 'https://open.feishu.cn',
    targetBot: '主理人',
    enabled: true,
    legacyPrimary: true,
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [{ name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own_legacy', ownerName: 'Owner', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 1, inFlight: 0, completed: 1, failedOrTimeout: 0, notifications: 0 }
  }
  const app2: BridgeAppSnapshot = {
    ...app1,
    appId: 'cli_second_app',
    targetBot: '研发专家',
    legacyPrimary: false,
    ownerPairing: {}
  }

  // NB3.4: buildSetupChecklist prefers legacyPrimary even at index 1.
  const reorderedSnap = makeSnapshot({ apps: [app2, app1] })
  const checklist = buildSetupChecklist(reorderedSnap)
  assert.match(checklist.find((s) => s.id === 'owner')?.hint ?? '', /Owner 已绑定/)

  state = makeSnapshot({
    apps: [app1, app2],
    appId: app1.appId,
    targetBot: app1.targetBot,
    hasAppSecret: true,
    connection: app1.connection,
    ownerPairing: app1.ownerPairing,
    recentRequests: [
      {
        requestId: 'req_f_1',
        appId: 'cli_legacy_nouid',
        kind: 'request',
        messageId: 'om_f_1',
        chatId: 'oc_…1',
        chatType: 'p2p',
        conversationKey: 'k1',
        targetBot: '主理人',
        status: 'posted',
        outcome: 'completed',
        promptSummary: '主理人任务',
        createdAt: 1_795_666_900_000,
        updatedAt: 1_795_666_910_000
      },
      {
        requestId: 'req_f_2',
        appId: 'cli_second_app',
        kind: 'request',
        messageId: 'om_f_2',
        chatId: 'oc_…2',
        chatType: 'p2p',
        conversationKey: 'k2',
        targetBot: '研发专家',
        status: 'posted',
        outcome: 'completed',
        promptSummary: '研发专家任务',
        createdAt: 1_795_666_920_000,
        updatedAt: 1_795_666_930_000
      }
    ]
  })
  await view.post('bridge.snapshot', state)

  // NB3.1: Waiting add-new registration renders once above tabs without duplicate in Settings.
  await view.post('bridge.snapshot', {
    ...state,
    registration: {
      state: 'waiting',
      verificationUrl: LINK,
      startedAt: 1_795_666_800_000,
      expiresAt: 1_795_667_400_000,
      targetBot: 'Planner'
    }
  })
  assert.equal(view.findAll({ type: 'Callout', label: '等待在飞书中确认' }).length, 1)
  assert.equal(view.findAll({ type: 'CodeView', label: '飞书确认链接' }).length, 1)
  assert.equal(view.find({ text: '收起' }), null)

  // NB3.3: Filter requests by app1, then two-step delete app1 in Settings -> filter resets to 'all'.
  await view.select({ label: '主导航' }, 'requests')
  await view.select({ label: '按应用筛选' }, 'cli_legacy_nouid')
  assert.equal(view.valueOf({ label: '按应用筛选' }), 'cli_legacy_nouid')
  assert.equal(view.find({ text: '研发专家任务' }), null)

  await view.select({ label: '主导航' }, 'settings')
  await view.select({ label: '当前配置应用' }, 'cli_legacy_nouid')
  await view.press({ text: '删除应用' })
  await view.press({ text: '确认删除' })
  assert.deepEqual(deleted, [{ appId: 'cli_legacy_nouid' }])

  await view.select({ label: '主导航' }, 'requests')
  assert.ok(view.find({ text: '研发专家任务' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    `orca bot tools add "node '/tmp/it'\\\\''s here/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add "node '/opt/\\$HOME/x/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '豆芽'`
  )
})

test('B1 regressions: mode add with targetAppId shows success callout and single-app failed add retries with addNew: true', async () => {
  const starts: unknown[] = []
  let state = makeSnapshot({
    appId: 'cli_existing_1',
    hasAppSecret: true,
    registration: {
      state: 'failed',
      mode: 'add',
      errorCode: 'access_denied',
      error: '在飞书确认页拒绝了创建应用',
      finishedAt: 1_795_666_800_000
    }
  })

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        state = {
          ...state,
          registration: {
            state: 'waiting',
            mode: 'add',
            verificationUrl: LINK,
            startedAt: 1_795_666_850_000,
            expiresAt: 1_795_667_450_000
          }
        }
        return state.registration
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /在飞书确认页拒绝了创建应用/ }))
  await view.press({ text: '重新一键创建' })
  assert.deepEqual(starts, [{ addNew: true }])

  // Succeeded add with both appId and targetAppId renders success Callout once above tabs.
  const secondApp: BridgeAppSnapshot = {
    ...state.apps[0],
    appId: 'cli_added_2',
    targetBot: 'Coder',
    legacyPrimary: false
  }
  await view.post('bridge.snapshot', {
    ...state,
    apps: [state.apps[0], secondApp],
    registration: {
      state: 'succeeded',
      mode: 'add',
      appId: 'cli_added_2',
      targetAppId: 'cli_added_2',
      targetBot: 'Coder',
      brand: 'feishu',
      ownerPrebound: true,
      finishedAt: 1_795_666_900_000
    }
  })
  assert.ok(view.find({ text: /cli_added_2/ }))
  assert.ok(view.find({ text: /飞书机器人已创建/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('B2 & B3 & Polish regressions: snapshot push keeps cleared drafts, multi-app rename & manual add align drafts, leaving Settings or exiting edit resets confirms, and deleting last app resets tab', async () => {
  const app1: BridgeAppSnapshot = {
    appId: 'cli_app_1',
    domain: 'https://open.feishu.cn',
    targetBot: '主理人',
    enabled: true,
    legacyPrimary: true,
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [{ name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own1', ownerUnionId: 'on_…un1', ownerName: 'Owner', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 }
  }
  const app2: BridgeAppSnapshot = {
    ...app1,
    appId: 'cli_app_2',
    targetBot: '研发专家',
    legacyPrimary: false,
    ownerPairing: { ownerOpenId: 'ou_…own2', ownerName: 'Dev', pairedAt: 1_795_666_810_000 }
  }

  let state = makeSnapshot({
    apps: [app1, app2],
    appId: app1.appId,
    targetBot: app1.targetBot,
    hasAppSecret: true,
    connection: app1.connection,
    ownerPairing: app1.ownerPairing
  })

  const upserts: unknown[] = []
  let simulateMidFlightSnapshotOnRename = true
  let panelRef: TestPanel | undefined

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.clearSecret': () => ({ ok: true as const, hasAppSecret: false }),
      'bridge.deleteApp': ({ appId }) => {
        const nextApps = state.apps.filter((a) => a.appId !== appId)
        state = {
          ...state,
          apps: nextApps,
          ...(nextApps.length === 0 ? { appId: '', hasAppSecret: false } : {})
        }
        return state
      },
      'bridge.upsertApp': async (input) => {
        upserts.push(input)
        if (input.mode === 'add') {
          const created: BridgeAppSnapshot = {
            ...app2,
            appId: input.appId,
            domain: input.domain ?? 'https://open.feishu.cn',
            targetBot: input.targetBot || 'NewBot',
            hasAppSecret: Boolean(input.appSecret)
          }
          state = { ...state, apps: [...state.apps, created] }
          return state
        }
        const prevId = input.previousAppId || input.appId
        state = {
          ...state,
          apps: state.apps.map((a) =>
            a.appId === prevId
              ? {
                  ...a,
                  appId: input.appId,
                  domain: input.domain ?? a.domain,
                  hasAppSecret: input.appSecret ? true : a.hasAppSecret
                }
              : a
          )
        }
        // Simulate worker emitting a snapshot before upsertApp RPC promise resolves.
        if (simulateMidFlightSnapshotOnRename && prevId !== input.appId && panelRef) {
          simulateMidFlightSnapshotOnRename = false
          void panelRef.post('bridge.snapshot', state)
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        return state
      }
    }
  })

  view = await mount(panel, { host })
  panelRef = view

  // B2.1: Cleared drafts in edit mode are NOT overwritten when bridge.snapshot pushes for the same app.
  await view.select({ label: '主导航' }, 'settings')
  await view.press({ text: '编辑' })
  await view.press({ text: '修改凭证' })
  await view.type({ label: '绑定 Orca Bot' }, '', { replace: true })
  await view.type({ label: '请求超时（秒）' }, '', { replace: true })
  await view.type({ label: 'Feishu App ID' }, '', { replace: true })

  await view.post('bridge.snapshot', { ...state, stats: { ...state.stats, dedupedMessages: 9 } })
  assert.equal(view.valueOf({ label: '绑定 Orca Bot' }), '')
  assert.equal(view.valueOf({ label: '请求超时（秒）' }), '')
  assert.equal(view.valueOf({ label: 'Feishu App ID' }), '')

  // B3.1 & B3.2: Exiting credentials edit via 取消/保存凭证/清除 Secret clears confirmDelete and replaceDisclosure.
  await view.toggle({ type: 'Collapsible', label: '一键新建并替换当前飞书应用' })
  assert.ok(view.find({ text: '一键新建并替换当前应用' }))
  await view.press({ text: '删除应用' })
  assert.ok(view.find({ text: '确认删除' }))
  await view.press(view.findAll({ text: '取消' })[1]) // credentials 取消
  assert.equal(view.find({ text: '确认删除' }), null)
  assert.equal(view.find({ label: 'Feishu App ID' }), null)

  await view.press({ text: '修改凭证' })
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null, 'replace disclosure reset')
  await view.toggle({ type: 'Collapsible', label: '一键新建并替换当前飞书应用' })
  await view.press({ text: '删除应用' })
  await view.press({ text: '清除 Secret' })
  assert.equal(view.find({ text: '确认删除' }), null, 'clearSecret resets confirmDelete')
  assert.equal(view.find({ label: 'Feishu App ID' }), null)

  // 保存凭证 also clears confirmDelete & replaceDisclosure.
  await view.press({ text: '修改凭证' })
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null, 'replace disclosure reset after clearSecret')
  await view.toggle({ type: 'Collapsible', label: '一键新建并替换当前飞书应用' })
  await view.type({ label: 'Feishu App ID' }, 'cli_app_1_tmp', { replace: true })
  await view.press({ text: '删除应用' })
  await view.type({ label: 'Feishu App ID' }, 'cli_app_1', { replace: true })
  await view.select({ label: 'Open API 域名' }, 'https://open.larksuite.com')
  await view.press({ text: '保存凭证' })
  assert.equal(view.find({ text: '确认删除' }), null, 'saveCredentials resets confirmDelete')

  // B3.3: Leaving 设置 tab resets all edit and confirmation states (Section 1 is still open from B2.1).
  await view.press({ text: '改备注' })
  await view.press({ text: '修改凭证' })
  await view.press({ text: '删除应用' })
  await view.select({ label: '主导航' }, 'apps')
  await view.select({ label: '主导航' }, 'settings')
  assert.equal(view.findAll({ type: 'Input' }).length, 0, 'leaving 设置 tab resets edit states')
  assert.equal(view.find({ text: '确认删除' }), null, 'leaving 设置 tab resets confirmDelete')

  // B2.2: Renaming non-first app App ID & domain keeps selection and aligns drafts even with mid-flight snapshot push.
  await view.select({ label: '当前配置应用' }, 'cli_app_2')
  await view.press({ text: '修改凭证' })
  await view.type({ label: 'Feishu App ID' }, 'cli_app_2_renamed', { replace: true })
  await view.select({ label: 'Open API 域名' }, 'https://open.larksuite.com')
  await view.press({ text: '保存凭证' })
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_2_renamed')
  const credKv = keyValueMap(view, '应用凭证与连接诊断')
  assert.equal(credKv['Feishu App ID'], 'cli_app_2_renamed')
  assert.equal(credKv['Open API 域名'], 'Lark 国际版 (open.larksuite.com)')
  await view.press({ text: '编辑' })
  assert.equal(view.valueOf({ label: '绑定 Orca Bot' }), '研发专家', 'drafts align to renamed app, not apps[0]')
  await view.press({ text: '取消' })

  // Polish #4: Manual add app from + 添加应用 closes add card, selects new app, and never leaks secret.
  await view.press({ text: '添加应用' })
  await view.select({ label: '添加方式' }, 'manual')
  await view.type({ label: '新应用 App ID' }, 'cli_app_3')
  await view.type({ label: '新应用 App Secret' }, 'sec_manual_secret_3')
  await view.type({ label: '新应用绑定 Orca Bot' }, 'Codex')
  await view.press({ text: '添加并连接' })
  assert.equal((upserts.at(-1) as { appId: string }).appId, 'cli_app_3')
  assert.equal(JSON.stringify(view.tree()).includes('sec_manual_secret_3'), false)
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_3')

  // Polish #3: Multi-app replace registration on non-first app (index 1, not apps[0]) auto-selects targetAppId and displays success Callout.
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_3')
  state = {
    ...state,
    apps: state.apps
      .filter((a) => a.appId !== 'cli_app_3')
      .map((a) => (a.appId === 'cli_app_2_renamed' ? { ...a, appId: 'cli_app_2_replaced' } : a)),
    registration: {
      state: 'succeeded',
      mode: 'replace',
      appId: 'cli_app_2_replaced',
      targetAppId: 'cli_app_2_replaced',
      targetBot: '研发专家',
      brand: 'feishu',
      ownerPrebound: true,
      finishedAt: 1_795_666_985_000
    }
  }
  await view.post('bridge.snapshot', state)
  assert.equal(view.valueOf({ label: '当前配置应用' }), 'cli_app_2_replaced')
  assert.ok(view.find({ text: /飞书机器人已创建/ }))
  await view.press({ text: '知道了' })

  // Polish #1: Deleting all remaining apps while on 设置 tab resets activeTab back to 'apps' when a new app is added later.
  for (const id of ['cli_app_2_replaced', 'cli_app_1']) {
    await view.select({ label: '主导航' }, 'settings')
    if (view.find({ type: 'Select', label: '当前配置应用' })) {
      await view.select({ label: '当前配置应用' }, id)
    }
    await view.press({ text: '删除应用' })
    await view.press({ text: '确认删除' })
  }
  assert.equal(view.find({ type: 'Tabs', label: '主导航' }), null)
  await view.post('bridge.snapshot', makeSnapshot({ apps: [app1], appId: app1.appId, targetBot: app1.targetBot }))
  assert.equal(view.valueOf({ label: '主导航' }), 'apps', 'lands on apps tab instead of stale settings tab')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('B4 regression: unconfigured state renders default-open unbound local bots collapsible with quick-create and manual prefill', async () => {
  let state = makeSnapshot({
    apps: [],
    appId: '',
    hasAppSecret: false,
    webhookConfigured: false,
    routes: [],
    discoveredBotRoutes: [
      { name: '开发专家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false },
      { name: '运维小助手', webhookConfigured: false, webhookUrlPreview: '', isDefault: false }
    ],
    connection: {
      state: 'unconfigured',
      since: 1_795_666_800_000,
      transportKind: 'none',
      botInfoStatus: 'idle',
      botInfoRetryCount: 0
    }
  })

  const starts: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        state = {
          ...state,
          registration: {
            state: 'waiting',
            mode: 'add',
            targetBot: input.targetBot,
            verificationUrl: LINK,
            startedAt: 1_795_666_800_000,
            expiresAt: 1_795_667_400_000
          }
        }
        return state.registration
      },
      'bridge.cancelAppRegistration': () => {
        state = { ...state, registration: { state: 'idle' } }
        return state.registration
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.find({ type: 'Tabs', label: '主导航' }), null)
  const unboundCollapsible = view.find({ type: 'Collapsible', label: '未接入飞书的本地 Bot (2)' })
  assert.ok(unboundCollapsible)
  // Default open on apps.length === 0: items are immediately visible without toggling.
  assert.ok(view.find({ text: '开发专家' }))
  assert.ok(view.find({ text: '运维小助手' }))

  // Clicking 手动 switches add tab to manual with Target Bot prefilled, then quick-create switches back to oneclick and shows link.
  await view.press(view.findAll({ text: '手动' })[1])
  assert.equal(view.valueOf({ label: '新应用绑定 Orca Bot' }), '运维小助手')

  await view.press(view.findAll({ type: 'Button', text: '一键创建' })[0])
  assert.deepEqual(starts, [{ addNew: true, targetBot: '开发专家' }])
  assert.equal(view.valueOf({ label: '添加方式' }), 'oneclick')
  assert.ok(view.find({ text: /正在为「开发专家」创建飞书机器人/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
