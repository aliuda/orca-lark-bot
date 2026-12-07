import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildMcpToolCommand, buildSetupChecklist } from './setup-guide'
import type { BridgeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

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
  const defaultApps = appId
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

test('renders bridge status, generates pairing code, saves secret safely, and updates on worker snapshot push', async () => {
  let state = makeSnapshot()
  let savedSecret = ''

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.generatePairingCode': () => {
        const pendingCode = {
          code: '654321',
          createdAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000,
          attempts: 0,
          maxAttempts: 5
        }
        state = syncPrimaryApp({ ...state, ownerPairing: { pendingCode } })
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      },
      'bridge.saveSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = syncPrimaryApp({ ...state, hasAppSecret: true })
        return { ok: true as const, hasAppSecret: true }
      },
      'bridge.revokePairing': () => {
        state = syncPrimaryApp({ ...state, ownerPairing: {} })
        return { ok: true as const }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Lark Bot' }))
  assert.ok(view.find({ text: 'MyBot' }))
  assert.ok(view.find({ text: '/MyBot' }))
  assert.ok(view.find({ text: '/Coder' }))
  assert.ok(view.find({ text: 'Unpaired' }))
  assert.ok(view.find({ text: 'Missing' }))
  assert.equal(JSON.stringify(view.tree()).includes('secret_token'), false)

  // Generate 6-digit pairing code.
  await view.press({ text: '生成配对码' })
  assert.ok(view.find({ text: '654321' }))

  // Save App Secret -> input clears after saving and badge turns to Saved in Keyring.
  await view.type({ label: 'Feishu App Secret' }, 'sec_live_xyz')
  await view.press({ text: '保存 Secret' })
  assert.equal(savedSecret, 'sec_live_xyz')
  assert.equal(view.valueOf({ label: 'Feishu App Secret' }), '')
  assert.ok(view.find({ text: 'Saved in Keyring' }))

  // Worker pushes a live snapshot update (e.g. online + completed request).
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
        ownerOpenId: 'ou_owner_verified',
        ownerDmChatId: 'oc_dm_1',
        pairedAt: 1_795_666_850_000
      },
      recentRequests: [
        {
          requestId: 'ntf_ui_1',
          kind: 'notify',
          messageId: 'om_ui_1',
          chatId: 'oc_dm_1',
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
          chatId: 'oc_dm_1',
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
        }
      ],
      stats: {
        totalRequests: 1,
        inFlight: 0,
        completed: 1,
        failedOrTimeout: 0,
        notifications: 1,
        dedupedMessages: 1,
        bindingsCount: 1
      }
    })
  )

  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ text: 'Paired' }))
  assert.ok(view.find({ type: 'ListItem', text: /整理发布清单/ }))
  // Proactive lark_bridge_notify pushes and late-delivered results are visible in the request flow.
  assert.ok(view.find({ type: 'ListItem', text: /发布清单异步核对完成/ }))
  assert.ok(view.find({ text: 'Notify' }))
  assert.ok(view.find({ text: 'Sent' }))
  assert.ok(view.find({ text: 'Late' }))
  assert.ok(view.find({ text: /主动推送 1 条/ }))
  assert.equal(JSON.stringify(view.tree()).includes('oc_dm_1'), false, 'panel never renders chat_id')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('shows the 600s default request timeout and saves a validated timeout via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        if (typeof patch.requestTimeoutSec === 'number') {
          state = { ...state, requestTimeoutSec: patch.requestTimeoutSec }
        }
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '600')

  // Out-of-range value is rejected in the panel and never sent to the worker.
  await view.type({ label: 'Request Timeout (s)' }, '4000', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ text: /5–3600/ }))

  // Valid value is sent as an integer and reflected back from the worker snapshot.
  await view.type({ label: 'Request Timeout (s)' }, '900', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 1)
  assert.equal((patches[0] as { requestTimeoutSec?: number }).requestTimeoutSec, 900)
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '900')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('group trigger switch and reply-mode select save immediately via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = syncPrimaryApp({ ...state, ...patch } as typeof state)
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'in-place')
  assert.ok(view.find({ text: 'im:message.group_msg' }))
  assert.ok(view.find({ text: /群聊「引用消息」上下文同样依赖/ }), 'group quote scope dependency is documented in the panel')

  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  assert.deepEqual(patches.at(-1), { allowGroupPrefixWithoutMention: true })
  assert.ok(view.find({ text: /Owner 可省略 @机器人/ }))

  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  assert.deepEqual(patches.at(-1), { groupReplyMode: 'owner-dm' })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'owner-dm')

  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      recentRequests: [
        {
          requestId: 'req_grp',
          kind: 'request',
          messageId: 'om_grp',
          chatId: 'oc_team_1',
          chatType: 'group',
          conversationKey: 'k',
          targetBot: 'MyBot',
          status: 'dispatched',
          repliedToOwnerDm: true,
          promptSummary: '群里私密任务',
          createdAt: 1_795_666_920_000,
          updatedAt: 1_795_666_950_000
        }
      ]
    })
  )
  assert.ok(view.find({ text: 'Group → DM' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

const LINK = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&createOnly=true'

function codeViews(target: TestPanel): string[] {
  return target.findAll({ type: 'CodeView' }).map((el) => String(el.props.code))
}

test('one-click creation: start, waiting link with countdown, open in browser, cancel, and success/failure callouts', async () => {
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
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        const registration = {
          state: 'waiting' as const,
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
      }
    },
    results: { 'shell.openExternal': { opened: true } }
  })

  view = await mount(panel, { host })
  // Least-privilege scope list is spelled out before anything is created.
  assert.ok(view.find({ text: /im:message\.p2p_msg:readonly/ }))
  await view.press({ text: '一键创建飞书机器人' })
  assert.deepEqual(starts, [{ replaceExisting: false }])

  // Waiting: the link (copyable), a live countdown, open-in-browser and cancel.
  assert.ok(codeViews(view).includes(LINK))
  assert.ok(view.find({ type: 'RelativeTime' }))
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null, 'no second start while waiting')
  await view.press({ text: '在浏览器打开' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])

  await view.press({ text: '取消' })
  assert.ok(view.find({ text: /已取消一键创建/ }))
  assert.equal(codeViews(view).includes(LINK), false)

  // Worker pushes success: credentials saved, creator only *expected* as Owner, fix-up links shown.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: 'cli_created_app',
      hasAppSecret: true,
      registration: {
        state: 'succeeded',
        appId: 'cli_created_app',
        brand: 'feishu',
        ownerPrebound: true,
        followUpUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_created_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_created_app',
        finishedAt: 1_795_666_950_000
      },
      ownerPairing: { expectedOwnerOpenId: 'ou_creator', expectedOwnerAppId: 'cli_created_app', expectedOwnerSetAt: 1_795_666_950_000 }
    })
  )
  assert.ok(view.find({ text: /只有账号核对一致才会自动认主/ }))
  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ type: 'Link', text: '补配置链接' }))
  assert.ok(view.find({ type: 'Link', text: '打开开发者后台' }))
  await view.press({ text: '知道了' })
  assert.equal(view.find({ text: /只有账号核对一致才会自动认主/ }), null)

  // A failure shows the reason and a retry.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: '',
      registration: {
        state: 'failed',
        errorCode: 'access_denied',
        error: '你在飞书确认页拒绝了创建应用，插件配置没有任何改动。',
        finishedAt: 1_795_667_000_000
      }
    })
  )
  assert.ok(view.find({ text: /拒绝了创建应用/ }))
  assert.ok(view.find({ text: '重新一键创建' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('one-click creation with credentials configured asks to replace explicitly; owner card warns about a non-matching first DM', async () => {
  const starts: unknown[] = []
  const state = makeSnapshot({
    appId: 'cli_existing',
    hasAppSecret: true,
    ownerPairing: {
      expectedOwnerOpenId: 'ou_creator',
      expectedOwnerAppId: 'cli_existing',
      expectedOwnerSetAt: 1_795_666_800_000,
      expectedOwnerMismatchAt: 1_795_666_850_000
    }
  })
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        return { state: 'idle' as const }
      },
      'bridge.revokePairing': () => ({ ok: true as const })
    }
  })
  view = await mount(panel, { host })
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null)
  // Replace section is collapsed by default and directs users to the quick-create card above.
  assert.ok(view.find({ text: /上方「添加更多 Bot 飞书应用」/ }))
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null)
  await view.toggle({ type: 'Collapsible', label: '展开：一键新建并替换当前飞书应用' })
  await view.press({ text: '一键新建并替换当前应用' })
  assert.deepEqual(starts, [{ replaceExisting: true, replaceAppId: 'cli_existing' }])

  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))
  assert.equal(view.find({ text: '核销配对' })?.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard: checklist, ready-to-paste commands with the real plugin path, placeholder fallback, and webhook paste', async () => {
  let state = makeSnapshot({ webhookConfigured: false, webhookUrlPreview: '', routes: [] })
  const patches: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = syncPrimaryApp({ ...state, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' })
        return state
      }
    }
  })
  view = await mount(panel, { host })

  for (const label of ['飞书凭证', '长连接', 'MCP 工具', 'Webhook URL', '已认主']) {
    const item = view.find({ type: 'ListItem', label })
    assert.ok(item, `${label} listed`)
    assert.match(item.text, /待完成/)
  }
  assert.ok(view.find({ text: /还差 5 项/ }))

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
  assert.match(automation, /lark_bridge_notify\(conversation_key/)

  // Not a URL: refused in the panel.
  await view.type({ label: '粘贴 Webhook URL' }, 'not-a-url')
  await view.press({ text: '保存 Webhook URL' })
  assert.equal(patches.length, 0)

  const hook = 'https://hooks.orca.test/webhook/secret-key-123'
  await view.type({ label: '粘贴 Webhook URL' }, hook, { replace: true })
  await view.press({ text: '保存 Webhook URL' })
  assert.deepEqual(patches, [{ webhookUrl: hook }])
  assert.equal(view.valueOf({ label: '粘贴 Webhook URL' }), '')
  assert.equal(JSON.stringify(view.tree()).includes('secret-key-123'), false, 'only the masked preview is rendered')
  assert.match(view.find({ type: 'ListItem', label: 'Webhook URL' })?.text ?? '', /完成/)

  // Plugin folder not verifiable at runtime: placeholder + explanation, never a guessed path.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      targetBot: 'My Bot',
      setup: { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved', mcpLastSeenAt: 1_795_666_900_000 }
    })
  )
  assert.ok(
    codeViews(view).includes(
      `orca bot tools add "node '<PLUGIN_DIR>/scripts/mcp-bridge.mjs'" --name lark-bridge --bot 'My Bot'`
    )
  )
  assert.ok(view.find({ text: /命令里用了占位符/ }))
  assert.match(view.find({ type: 'ListItem', label: 'MCP 工具' })?.text ?? '', /完成/)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    // Inside bash double quotes the doubled backslash collapses to one, so Orca receives the
    // single-quoted path with the usual '\\'' escape and splits it back to /tmp/it's here/....
    `orca bot tools add "node '/tmp/it'\\\\''s here/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add "node '/opt/\\$HOME/x/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '豆芽'`
  )
})

test('multi-app panel: shows botInfo retrying status + manual retry, inline webhook paste, manual add, owner reuse, and delete confirmation', async () => {
  const app1 = {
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
    groupReplyMode: 'in-place' as const,
    connection: {
      state: 'connected' as const,
      since: 1_795_666_800_000,
      transportKind: 'direct' as const,
      callbackUrl: 'http://127.0.0.1:41937',
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok' as const,
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own1', ownerUnionId: 'on_…un1', ownerName: 'Yakun', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 1, inFlight: 0, completed: 1, failedOrTimeout: 0, notifications: 0 }
  }
  const app2 = {
    appId: 'cli_app_2',
    domain: 'https://open.feishu.cn',
    targetBot: '研发专家',
    enabled: true,
    hasAppSecret: true,
    webhookConfigured: false,
    webhookUrlPreview: '',
    routes: [{ name: '研发专家', webhookConfigured: false, webhookUrlPreview: '', isDefault: true }],
    allowedChatIds: ['oc_hq'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place' as const,
    connection: {
      state: 'connected' as const,
      since: 1_795_666_800_000,
      transportKind: 'direct' as const,
      callbackUrl: 'http://127.0.0.1:41937',
      botInfoStatus: 'retrying' as const,
      botInfoError: 'bot/v3/info timeout after 5000ms',
      botInfoLastAttemptAt: 1_795_666_900_000,
      botInfoRetryCount: 2
    },
    ownerPairing: {},
    stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 }
  }

  let state = makeSnapshot({
    apps: [app1, app2],
    appId: app1.appId,
    targetBot: app1.targetBot,
    hasAppSecret: true,
    connection: app1.connection,
    ownerPairing: app1.ownerPairing
  })

  const retried: unknown[] = []
  const upserts: unknown[] = []
  const copied: unknown[] = []
  const deleted: unknown[] = []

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
              connection: {
                ...restConn,
                botOpenId: 'ou_…bot2',
                botInfoStatus: 'ok',
                botInfoRetryCount: 0
              }
            }
          })
        }
        return { ok: true, botInfoStatus: 'ok' as const, botOpenId: 'ou_…bot2' }
      },
      'bridge.upsertApp': (input) => {
        upserts.push(input)
        if (input.mode === 'add') {
          const added = {
            ...app2,
            appId: input.appId,
            targetBot: input.targetBot || 'Codex',
            webhookConfigured: Boolean(input.webhookUrl),
            webhookUrlPreview: input.webhookUrl ? 'https://hooks.orca.test/…' : '',
            connection: { ...app1.connection, botOpenId: 'ou_…bot3' },
            ownerPairing: {}
          }
          state = { ...state, apps: [...state.apps, added] }
        } else {
          state = {
            ...state,
            apps: state.apps.map((a) =>
              a.appId === input.appId
                ? { ...a, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
                : a
            )
          }
        }
        return state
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
                    expectedOwnerUnionId: 'on_…un1',
                    expectedOwnerAppId: input.toAppId,
                    copiedFromAppId: input.fromAppId
                  }
                }
              : a
          )
        }
        return state
      },
      'bridge.deleteApp': (input) => {
        deleted.push(input)
        state = { ...state, apps: state.apps.filter((a) => a.appId !== input.appId) }
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Card', label: '飞书应用列表 (2)' }))
  assert.ok(view.find({ text: '1/2 Online' }) || view.find({ text: '2/2 Online' }))
  assert.ok(view.find({ text: 'Bot ID 重试中 (2)' }))
  assert.ok(view.find({ text: /bot\/v3\/info timeout after 5000ms/ }))

  // Retry bot info manually for app2.
  await view.press({ text: '重试 Bot ID' })
  assert.deepEqual(retried, [{ appId: 'cli_app_2' }])
  assert.ok(view.find({ text: 'Bot ID: ou_…bot2' }))

  // Fast inline webhook URL paste on app2 card (never leaks secret path).
  const secretHook = 'https://hooks.orca.test/wh/super_secret_app2'
  await view.type({ label: '快速粘贴 研发专家 Webhook URL' }, secretHook)
  await view.press({ text: '保存' })
  assert.deepEqual(upserts[0], { mode: 'edit', appId: 'cli_app_2', webhookUrl: secretHook })
  assert.equal(JSON.stringify(view.tree()).includes('super_secret_app2'), false)

  // Switch selected app to app2 and reuse Owner from app1.
  await view.press({ text: '管理' })
  await view.press({ text: '复用 主理人 的 Owner' })
  assert.deepEqual(copied, [{ fromAppId: 'cli_app_1', toAppId: 'cli_app_2' }])
  assert.ok(view.find({ text: /已复用来自 cli_app_1/ }))

  // Add a 3rd app manually.
  await view.press({ text: '添加应用' })
  await view.select({ label: '添加方式' }, 'manual')
  await view.type({ label: '新应用 App ID' }, 'cli_app_3')
  await view.type({ label: '新应用 App Secret' }, 'sec_manual_secret_3')
  await view.type({ label: '新应用 Target Orca Bot' }, 'Codex')
  await view.press({ text: '添加并连接' })
  assert.equal(upserts.length, 2)
  assert.equal((upserts[1] as { appId: string }).appId, 'cli_app_3')
  assert.equal(JSON.stringify(view.tree()).includes('sec_manual_secret_3'), false)

  // Two-step delete confirmation for app1.
  const deleteBtn = view.findAll({ text: '删除' })[0]
  assert.ok(deleteBtn)
  await view.press(deleteBtn)
  await view.press({ text: '确认删除' })
  assert.deepEqual(deleted, [{ appId: 'cli_app_1' }])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('NB1 & NB3 regressions: disabled owner reuse without union_id, waiting add-app callout routing, filter reset on delete, and legacyPrimary checklist preference', async () => {
  const appLegacyNoUnion = {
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
    groupReplyMode: 'in-place' as const,
    connection: {
      state: 'connected' as const,
      since: 1_795_666_800_000,
      transportKind: 'direct' as const,
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok' as const,
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own_legacy', ownerName: 'Owner', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 1, inFlight: 0, completed: 1, failedOrTimeout: 0, notifications: 0 }
  }
  const { botOpenId: _dropBotOpenId, ...baseConnNoBotId } = appLegacyNoUnion.connection
  const app2 = {
    ...appLegacyNoUnion,
    appId: 'cli_second_app',
    targetBot: '研发专家',
    legacyPrimary: false,
    connection: {
      ...baseConnNoBotId,
      state: 'offline' as const,
      botInfoStatus: 'idle' as const
    },
    ownerPairing: {}
  }

  let state = makeSnapshot({
    apps: [appLegacyNoUnion, app2],
    appId: appLegacyNoUnion.appId,
    targetBot: appLegacyNoUnion.targetBot,
    hasAppSecret: true,
    connection: appLegacyNoUnion.connection,
    ownerPairing: appLegacyNoUnion.ownerPairing,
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

  // NB3.4: buildSetupChecklist prefers legacyPrimary even when placed at index 1.
  const reorderedSnap = makeSnapshot({ apps: [app2, appLegacyNoUnion] })
  const checklist = buildSetupChecklist(reorderedSnap)
  assert.match(checklist.find((s) => s.id === 'owner')?.hint ?? '', /Owner 已绑定/)

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.deleteApp': ({ appId }) => {
        state = { ...state, apps: state.apps.filter((a) => a.appId !== appId) }
        return state
      }
    }
  })

  view = await mount(panel, { host })

  // NB1: Select option in Add App is disabled when source lacks ownerUnionId, and reuse button on App 2 is disabled.
  await view.press({ text: '添加应用' })
  const ownerSel = view.find({ type: 'Select', label: 'Owner 认主方式' })
  assert.ok(ownerSel)
  const opts = ownerSel.props.options as Array<{ value: string; label: string; disabled?: boolean }>
  const legacyOpt = opts.find((o) => o.value === 'cli_legacy_nouid')
  assert.equal(legacyOpt?.disabled, true)
  assert.match(legacyOpt?.label ?? '', /同步 union_id/)
  await view.press({ text: '收起添加' })

  const manageBtns = view.findAll({ text: '管理' })
  assert.ok(manageBtns.length >= 1)
  await view.press(manageBtns[0])
  const disabledReuseBtn = view.find({ text: /复用 主理人 的 Owner（待同步 union_id）/ })
  assert.ok(disabledReuseBtn)
  assert.equal(disabledReuseBtn.disabled, true)

  // NB3.1: Waiting add-new registration keeps waiting callout inside Add App card even without clicking Add App again,
  // and does NOT duplicate the waiting link into renderOneClickReplaceCard.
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

  // NB3.3: Selecting app 1 in request filter and deleting app 1 resets filter back to 'all'.
  await view.select({ label: '按应用筛选' }, 'cli_legacy_nouid')
  assert.equal(view.valueOf({ label: '按应用筛选' }), 'cli_legacy_nouid')
  assert.equal(view.find({ type: 'ListItem', text: /研发专家任务/ }), null)

  await view.press(view.findAll({ text: '删除' })[0])
  await view.press({ text: '确认删除' })
  assert.ok(view.find({ type: 'ListItem', text: /研发专家任务/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('unbound bots quick-create section: discovers routes whitespace-insensitively, starts one-click creation, prefills manual form, and auto-opens replace collapsible on active replace', async () => {
  const app1 = {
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
    groupReplyMode: 'in-place' as const,
    connection: {
      state: 'connected' as const,
      since: 1_795_666_800_000,
      transportKind: 'direct' as const,
      botOpenId: 'ou_…bot1',
      botInfoStatus: 'ok' as const,
      botInfoRetryCount: 0
    },
    ownerPairing: { ownerOpenId: 'ou_…own1', ownerUnionId: 'on_…un1', pairedAt: 1_795_666_800_000 },
    stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 }
  }
  const appCodex = {
    ...app1,
    appId: 'cli_app_codex',
    targetBot: 'Codex 账号池管家',
    legacyPrimary: false,
    routes: [{ name: 'Codex 账号池管家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true }]
  }

  let state = makeSnapshot({
    apps: [app1, appCodex],
    appId: app1.appId,
    targetBot: app1.targetBot,
    hasAppSecret: true,
    connection: app1.connection,
    ownerPairing: app1.ownerPairing,
    routes: app1.routes,
    discoveredBotRoutes: [
      { name: '主理人', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true },
      { name: 'Codex账号池管家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false },
      { name: '开发专家', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false },
      { name: '运维小助手', webhookConfigured: false, webhookUrlPreview: '', isDefault: false }
    ]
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
  assert.ok(view.find({ type: 'Card', label: '添加更多 Bot 飞书应用（2 个待创建）' }))
  assert.ok(view.find({ text: '开发专家' }))
  assert.ok(view.find({ text: '运维小助手' }))
  assert.equal(view.find({ text: 'Codex账号池管家' }), null, 'whitespace-normalized bound bot is excluded')
  assert.equal(view.findAll({ text: '已自动匹配 Webhook' }).length, 1)
  assert.equal(view.findAll({ text: '待配置 Webhook' }).length, 1)
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null, 'replace card collapsed by default')

  const quickCreateBtns = view.findAll({ text: '一键创建' })
  assert.equal(quickCreateBtns.length, 2)
  await view.press(quickCreateBtns[0])
  assert.deepEqual(starts, [{ addNew: true, targetBot: '开发专家' }])
  assert.ok(view.find({ text: /正在为「开发专家」创建飞书机器人/ }))
  assert.equal(view.findAll({ type: 'Callout', label: '等待在飞书中确认' }).length, 1)
  assert.equal(view.find({ text: '一键新建并替换当前应用' }), null, 'add registration never opens replace collapsible')

  await view.press({ text: '取消' })

  const manualBtns = view.findAll({ text: '手动填凭证' })
  assert.equal(manualBtns.length, 2)
  await view.press(manualBtns[1])
  assert.ok(view.find({ type: 'Card', label: /添加飞书应用/ }))
  assert.equal(view.valueOf({ label: '新应用 Target Orca Bot' }), '运维小助手')

  // Active replace registration for selected app opens the replace collapsible automatically.
  await view.post('bridge.snapshot', {
    ...state,
    registration: {
      state: 'waiting',
      mode: 'replace',
      targetAppId: 'cli_app_1',
      verificationUrl: LINK,
      startedAt: 1_795_666_800_000,
      expiresAt: 1_795_667_400_000
    }
  })
  assert.equal(view.findAll({ type: 'Callout', label: '等待在飞书中确认' }).length, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
