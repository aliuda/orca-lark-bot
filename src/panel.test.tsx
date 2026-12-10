import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildMcpToolCommand } from './setup-guide'
import type { SettingsPatch } from './protocol'
import type { BridgeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

/** Low-frequency sections start closed (finders do not see inside a closed Collapsible). */
async function openSection(target: TestPanel, title: string | RegExp): Promise<void> {
  const section = target.find({ type: 'Collapsible', label: title })
  assert.ok(section, `section ${String(title)}`)
  if (target.valueOf(section) !== true) await target.toggle(section)
}

/** The health bar's KeyValue items, label -> value. */
function healthOf(target: TestPanel): Record<string, unknown> {
  const kv = target.find({ type: 'KeyValue', label: '健康状态' })
  assert.ok(kv, 'health bar')
  return Object.fromEntries((kv.props.items as Array<{ label: string; value: unknown }>).map((i) => [i.label, i.value]))
}

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    connection: {
      state: 'offline',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937'
    },
    targetBot: 'MyBot',
    appId: 'cli_demo_app',
    domain: 'https://open.feishu.cn',
    hasAppSecret: false,
    webhookConfigured: true,
    defaultWebhookConfigured: true,
    defaultRouteOverriddenByBotRoutes: false,
    defaultRouteRevision: 'current-route',
    dmProbeVerified: false,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [
      {
        name: 'MyBot',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: true,
        provenance: '默认'
      },
      {
        name: 'Coder',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: false,
        provenance: 'botRoutes 第 1 行'
      }
    ],
    routeIssues: [],
    allowedChatIds: ['oc_team_1'],
    requestTimeoutSec: 600,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    groupRecentContextMessages: 40,
    groupRecentContextOverrides: '',
    ownerPairing: {},
    recentRequests: [],
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 0,
      bindingsCount: 0
    },
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    },
    ...overrides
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
        state = { ...state, ownerPairing: { pendingCode } }
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      },
      'bridge.saveSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = { ...state, hasAppSecret: true }
        return { ok: true as const, hasAppSecret: true }
      },
      'bridge.revokePairing': () => {
        state = { ...state, ownerPairing: {} }
        return { ok: true as const }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Lark Bot' }))
  assert.equal(healthOf(view)['默认 Bot'], 'MyBot')
  assert.deepEqual(view.rowsOf({ type: 'Table', label: 'Bot 路由' }), ['route:MyBot', 'route:Coder'])
  await openSection(view, 'Owner 认主')
  assert.ok(view.find({ text: 'Unpaired' }))
  await openSection(view, '飞书凭证与基础配置')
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
        callbackUrl: 'http://127.0.0.1:41937'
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
  await openSection(view, /^最近请求/)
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
  await openSection(view, '飞书凭证与基础配置')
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
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })
  await openSection(view, '群聊与话题事项')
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
  await openSection(view, /^最近请求/)
  assert.ok(view.find({ text: 'Group → DM' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('T0.2: a completed request still waiting for Feishu delivery is not green and shows 待送达', async () => {
  const request = {
    kind: 'request' as const,
    messageId: 'om_d',
    chatId: 'oc_dm_1',
    chatType: 'p2p' as const,
    conversationKey: 'k',
    targetBot: 'MyBot',
    createdAt: 1_795_666_920_000,
    updatedAt: 1_795_666_950_000
  }
  const state = makeSnapshot({
    recentRequests: [
      {
        ...request,
        requestId: 'req_pending',
        status: 'completed',
        outcome: 'completed',
        promptSummary: '结果已存但未送达',
        deliveryError: '结果已记录，但投递到飞书失败（重连后自动重试）：offline'
      },
      { ...request, requestId: 'req_done', status: 'posted', outcome: 'completed', promptSummary: '已送达的结果' }
    ]
  })
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => state } }) })
  await openSection(view, '最近请求 (2)')

  const badgesOf = (title: RegExp) => {
    const item = view!.find({ type: 'ListItem', text: title })
    assert.ok(item, String(title))
    return view!
      .findAll({ type: 'Badge' })
      .filter((b) => b.path.startsWith(item.path) && b.path !== item.path)
      .map((b) => ({ text: b.text, tone: b.props.tone }))
  }
  const pending = badgesOf(/结果已存但未送达/)
  assert.deepEqual(pending.slice(0, 2), [
    { text: 'completed', tone: 'warning' },
    { text: '待送达', tone: 'warning' }
  ])
  const delivered = badgesOf(/已送达的结果/)
  assert.deepEqual(delivered[0], { text: 'Completed', tone: 'success' })
  assert.equal(delivered.some((b) => b.text === '待送达'), false)
  assert.deepEqual(view.errors, [])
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
    defaultWebhookConfigured: false,
    connection: { state: 'unconfigured', since: 1_795_666_800_000, transportKind: 'none' }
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
  await openSection(view, 'Owner 认主')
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
  // Configured: one-click creation moved into the credentials section.
  await openSection(view, '飞书凭证与基础配置')
  await view.press({ text: '一键新建并替换当前应用' })
  assert.deepEqual(starts, [{ replaceExisting: true }])

  await openSection(view, 'Owner 认主')
  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))
  assert.equal(view.find({ text: '核销配对' })?.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard: checklist, ready-to-paste commands with the real plugin path, placeholder fallback, and webhook paste', async () => {
  let state = makeSnapshot({ webhookConfigured: false, defaultWebhookConfigured: false, webhookUrlPreview: '', routes: [] })
  const patches: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, webhookConfigured: true, defaultWebhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
        return state
      }
    }
  })
  view = await mount(panel, { host })

  for (const label of ['飞书凭证', '长连接', 'MCP 工具', 'Webhook URL', '已认主', '私聊往返验证']) {
    const item = view.find({ type: 'ListItem', label })
    assert.ok(item, `${label} listed`)
    assert.match(item.text, /待完成/)
  }
  assert.ok(view.find({ text: /还差 6 项/ }))

  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add 'node '\\''/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs'\\''' --name lark-bridge --bot MyBot`
    ),
    commands.join('\n---\n')
  )
  const automation = commands.find((c) => c.startsWith('orca automations create'))
  assert.ok(automation)
  assert.match(automation, /--bot MyBot/)
  assert.match(automation, /--on 'webhook\.call subject-from=body\.request_id pick=body\.request_id,body\.conversation_key/)
  assert.match(automation, /lark_bridge_notify\(conversation_key/)
  // Optional per-group automation: fixed Orca chat, merged by conversation_key.
  const groupAutomation = commands.find((c) => c.includes("--runs-in 'chat:<CHAT_ID>'"))
  assert.ok(groupAutomation, commands.join('\n---\n'))
  assert.match(groupAutomation, /--bot MyBot/)
  assert.match(groupAutomation, /--on 'webhook\.call subject-from=body\.conversation_key pick=/)
  assert.ok(view.find({ text: /合并依据推荐/ }))
  // Both point the Bot at the protocol reference in the verified plugin folder (the Bot runs in its
  // own home folder, so the path is absolute); only the per-group one adds this group.
  for (const command of [automation, groupAutomation]) {
    assert.ok(
      command.includes('先读「/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/docs/bot-bridge-protocol.md」'),
      command
    )
    assert.equal(command.includes('<PLUGIN_DIR>'), false)
  }
  assert.equal(automation.includes('只接飞书群'), false)
  assert.match(groupAutomation, /--name 'Feishu Bot Bridge \(<群名>\)'/)
  assert.match(groupAutomation, /只接飞书群「<群名>」/)
  assert.ok(view.find({ text: /--runs-in chat 接着 Bot 的主聊天（Home Chat）运行；--runs-in chat:<CHAT_ID> 接着指定聊天运行/ }))
  assert.ok(view.find({ text: /两处\s*<群名>/ }))

  // A malformed HTTP(S) URL is refused from either form before writing settings.
  await view.type({ label: '粘贴 Webhook URL' }, 'https://:443')
  await view.press({ text: '保存 Webhook URL' })
  assert.ok(view.find({ text: /Copy URL 得到的 HTTP\(S\) 地址/ }))
  await openSection(view, '飞书凭证与基础配置')
  await view.type({ label: 'Orca Bot Webhook URL' }, 'https://:443')
  await view.press({ text: '保存基础配置' })
  assert.ok(view.find({ text: /Copy URL 得到的 HTTP\(S\) 地址/ }))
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
      `orca bot tools add 'node '\\''<PLUGIN_DIR>/scripts/mcp-bridge.mjs'\\''' --name lark-bridge --bot 'My Bot'`
    )
  )
  assert.ok(view.find({ text: /命令里用了占位符/ }))
  const unresolved = codeViews(view).find((c) => c.startsWith('orca automations create'))
  assert.ok(unresolved?.includes('先读「<PLUGIN_DIR>/docs/bot-bridge-protocol.md」'), unresolved)
  assert.ok(view.find({ text: /命令里的 <PLUGIN_DIR> 同样要换成插件目录/ }))
  assert.match(view.find({ type: 'ListItem', label: 'MCP 工具' })?.text ?? '', /完成/)
  assert.ok(view.find({ text: /最近一次 MCP 回调：.+任意 Bot 共享记录/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard checks the default webhook and waits for a delivered DM after pairing', async () => {
  const readyToProbe = makeSnapshot({ hasAppSecret: true, ownerPairing: { ownerOpenId: 'ou_…owner' } })
  readyToProbe.connection.state = 'connected'
  readyToProbe.setup.mcpLastSeenAt = 1_795_666_900_000
  const secondaryOnly = makeSnapshot({
    ...readyToProbe,
    defaultWebhookConfigured: false,
    webhookUrlPreview: '',
    routes: readyToProbe.routes.map((route) => route.isDefault
      ? { ...route, webhookConfigured: false, webhookUrlPreview: '' }
      : route)
  })
  const host = mockHost({ requests: { 'bridge.getSnapshot': () => secondaryOnly } })
  view = await mount(panel, { host })

  for (const state of [secondaryOnly, { ...secondaryOnly, routes: secondaryOnly.routes.filter((route) => route.isDefault) }]) {
    await view.post('bridge.snapshot', state)
    assert.match(view.find({ type: 'ListItem', label: 'Webhook URL' })?.text ?? '', /待完成/)
    assert.equal(healthOf(view)['默认 Bot'], 'MyBot · 未配 Webhook')
    assert.ok(view.find({ text: /还差 2 项/ }))
    assert.equal(view.find({ text: /全部完成，可以在飞书里聊了/ }), null)
  }

  const overridden = { ...readyToProbe, defaultRouteOverriddenByBotRoutes: true }
  await view.post('bridge.snapshot', overridden)
  assert.ok(view.find({ text: /botRoutes 中的同名路由覆盖了默认 webhookUrl/ }))
  assert.ok(view.find({ text: /还差 1 项/ }))
  assert.ok(view.find({ text: /配对完成后，在飞书私聊发送「测试」，收到默认 Bot 回复即完成验证/ }))
  assert.equal(view.find({ text: /全部完成，可以在飞书里聊了/ }), null)

  const verifiedAt = '2026-11-26T08:05:00.000Z'
  await view.post('bridge.snapshot', { ...overridden, dmProbeVerified: true, dmProbeVerifiedAt: verifiedAt })
  // Complete: the wizard collapses into the bottom fold.
  assert.equal(view.valueOf({ type: 'Collapsible', label: '接入向导' }), false)
  assert.equal(healthOf(view)['Bot 回复验证'], '✓ 已验证')
  await openSection(view, '接入向导')
  assert.match(view.find({ type: 'ListItem', label: '私聊往返验证' })?.text ?? '', /已验证/)
  assert.ok(view.findAll({ type: 'RelativeTime' }).some((el) => el.props.at === Date.parse(verifiedAt)))
  assert.ok(view.find({ text: /全部完成，可以在飞书里聊了/ }))

  await view.post('bridge.snapshot', { ...overridden, defaultRouteRevision: 'replacement' })
  assert.match(view.find({ type: 'ListItem', label: '私聊往返验证' })?.text ?? '', /待完成/)
  assert.equal(view.find({ text: /全部完成，可以在飞书里聊了/ }), null)
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    // Quoted twice: the shell turns the outer single quotes back into node '/tmp/it'\\''s here/...',
    // which Orca splits (shell-like) into node and /tmp/it's here/.... The argv round trip, with `!`,
    // `$` and backticks too, is covered in group-items.test.ts.
    `orca bot tools add 'node '\\''/tmp/it'\\''\\'\\'''\\''s here/scripts/mcp-bridge.mjs'\\''' --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add 'node '\\''/opt/$HOME/x/scripts/mcp-bridge.mjs'\\''' --name lark-bridge --bot '豆芽'`
  )
})

test('group items: allowlisted groups with routing, discovered group -> 加入白名单, item threads, capability badges and scope helper', async () => {
  let state = makeSnapshot({
    hasAppSecret: true,
    allowedChatIds: ['oc_team_1', 'oc_team_2'],
    allowedGroups: [
      { chatId: 'oc_team_1', name: '发布群', ownWebhook: false },
      { chatId: 'oc_team_2', ownWebhook: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
    ],
    discoveredGroups: [
      { chatId: 'oc_found_1', name: '试一下', firstSeenAt: 1_795_666_700_000, lastSeenAt: 1_795_666_790_000, mentions: 2, ownerMentioned: true }
    ],
    threads: [
      {
        conversationKey: 'conv_thread_1',
        chatName: '发布群',
        targetBot: 'MyBot',
        title: '修复 flaky 测试',
        status: 'needs_you',
        pendingAction: 'done',
        createdAt: 1_795_666_700_000,
        updatedAt: 1_795_666_790_000
      }
    ],
    signals: { cardActionSeenAt: 1_795_666_780_000 },
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 0,
      bindingsCount: 0,
      threadsCount: 1
    }
  })
  const allowed: string[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.allowDiscoveredGroup': ({ chatId }) => {
        allowed.push(chatId)
        state = {
          ...state,
          allowedChatIds: [...state.allowedChatIds, chatId],
          allowedGroups: [...(state.allowedGroups ?? []), { chatId, name: '试一下', ownWebhook: false }],
          discoveredGroups: []
        }
        return state
      },
      'bridge.getScopeHelper': () => ({
        url: 'https://open.feishu.cn/page/launcher?clientID=cli_demo_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_demo_app',
        scopes: ['im:message.group_msg', 'im:chat:readonly'],
        callbacks: ['card.action.trigger'],
        manualSteps: ['开通权限', '回调配置：使用长连接接收回调', '发布版本', 'Reconnect']
      })
    }
  })
  view = await mount(panel, { host })
  await openSection(view, '群聊与话题事项')

  assert.ok(view.find({ type: 'ListItem', text: /发布群/ }))
  assert.ok(view.find({ text: '默认 webhook' }))
  assert.ok(view.find({ text: /独立 webhook https:\/\/hooks\.orca\.test/ }))
  assert.ok(view.find({ text: '试一下' }))
  assert.ok(view.find({ text: 'Owner @过' }))
  assert.ok(view.find({ type: 'ListItem', text: /修复 flaky 测试/ }))
  assert.ok(view.find({ text: '需要你' }))
  assert.ok(view.find({ text: '等 Bot 处理：完成' }))
  assert.ok(view.find({ text: '未检测到' }), 'stickiness scope not seen yet')
  assert.ok(view.find({ text: '收到过' }), 'card callbacks seen')

  await view.press({ text: '加入白名单' })
  assert.deepEqual(allowed, ['oc_found_1'])
  assert.equal(view.find({ text: 'Owner @过' }), null)
  assert.ok(view.find({ text: /已把 oc_found_1 加入群白名单/ }))

  await view.press({ text: '生成补配置链接' })
  assert.ok(view.find({ text: /im:message\.group_msg、im:chat:readonly/ }))
  assert.ok(view.find({ type: 'ListItem', text: /使用长连接接收回调/ }))
  assert.equal(JSON.stringify(view.tree()).includes('hooks.orca.test/secret'), false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('PR-UX2 routes zone: table with provenance/status and group overrides, issue callout, inline editor with Field errors that keep input', async () => {
  let state = makeSnapshot({
    hasAppSecret: true,
    routes: [
      { name: 'MyBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true, provenance: '默认', verifiedAt: '2026-12-10T08:00:00.000Z' },
      { name: 'Rotta', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false, provenance: 'botRoutes 第 1 行' },
      { name: 'ftp', webhookConfigured: true, webhookUrlPreview: 'ftp://x.test/…', isDefault: false, provenance: 'botRoutes 第 4 行', webhookInvalid: true }
    ],
    routeIssues: [
      { line: 3, kind: 'invalid_name', preview: 'Code Reviewer=https://hooks.orca.test/…', reason: 'Bot 名不能含空格、/ 或冒号，这一行没生效' },
      { line: 4, kind: 'invalid_url', preview: 'ftp=ftp://x.test/…', reason: '地址不是 HTTP(S)，这个 Bot 的派发会失败' }
    ],
    allowedGroups: [
      { chatId: 'oc_team_1', name: '研发群', ownWebhook: true, webhookUrlPreview: 'https://hooks.orca.test/…' },
      { chatId: 'oc_team_2', ownWebhook: false }
    ]
  })
  const calls: Array<{ method: string; input: unknown }> = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.upsertRoute': (input) => {
        calls.push({ method: 'upsert', input })
        if (input.webhookUrl === 'https://:443') return { ok: false as const, field: 'webhookUrl' as const, error: '请粘贴 HTTP(S) 地址' }
        if (input.botName.includes(' ')) return { ok: false as const, field: 'botName' as const, error: 'Bot 名不能含空格' }
        state = {
          ...state,
          routes: state.routes.map((r) => (r.name === input.originalName ? { ...r, name: input.botName } : r)).concat(
            input.originalName ? [] : [{ name: input.botName, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false, provenance: 'botRoutes 第 5 行' }]
          )
        }
        return { ok: true as const, snapshot: state }
      },
      'bridge.setDefaultRoute': (input) => {
        calls.push({ method: 'setDefault', input })
        state = {
          ...state,
          targetBot: input.botName,
          routes: state.routes.map((r) => ({ ...r, isDefault: r.name === input.botName }))
        }
        return { ok: true as const, snapshot: state }
      },
      'bridge.removeRoute': (input) => {
        calls.push({ method: 'remove', input })
        state = { ...state, routes: state.routes.filter((r) => r.name !== input.botName) }
        return { ok: true as const, snapshot: state }
      }
    }
  })
  view = await mount(panel, { host })

  const table = view.find({ type: 'Table', label: 'Bot 路由' })
  assert.ok(table)
  assert.equal(table.props.selectionMode, 'single')
  assert.deepEqual(view.rowsOf(table), ['route:MyBot', 'route:Rotta', 'route:ftp', 'group:oc_team_1'])
  const rows = table.props.rows as Array<{ key: string; cells: Record<string, unknown>; disabled?: boolean }>
  assert.deepEqual(rows[0].cells, { bot: 'MyBot ★', webhook: 'https://hooks.orca.test/…', source: '默认', status: '✓ 已验证' })
  assert.equal(rows[1].cells.status, '⚠ 未打通')
  assert.equal(rows[2].cells.status, '⚠ 地址无效')
  assert.deepEqual(rows[3], {
    key: 'group:oc_team_1',
    disabled: true,
    cells: { bot: '研发群 → MyBot', webhook: 'https://hooks.orca.test/…', source: '群 oc_team_1 独立', status: '—' }
  })
  const callout = view.find({ type: 'Callout', label: undefined, text: /botRoutes 有 2 行需要处理/ })
  assert.ok(callout)
  assert.match(callout.text, /第 3 行 Code Reviewer=https:\/\/hooks\.orca\.test\/… ?： ?Bot 名不能含空格/)
  assert.match(callout.text, /# 无效（原因）：原文/)

  // Select a row: the editor shows its name and provenance; the URL field is empty (never echoed).
  await view.selectRows(table, ['route:Rotta'])
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), 'Rotta')
  assert.equal(view.valueOf({ type: 'Input', label: 'Webhook URL' }), '')
  assert.equal(view.find({ type: 'Input', label: 'Webhook URL' })?.props.type, 'password')
  assert.equal(view.find({ type: 'Input', label: 'Webhook URL' })?.props.placeholder, '粘贴新地址，留空不变')
  assert.match(view.find({ type: 'Field', label: 'Bot 名' })?.text ?? '', /来源：botRoutes 第 1 行/)

  // A refused save marks the field and keeps what was typed.
  await view.type({ type: 'Input', label: 'Webhook URL' }, 'https://:443')
  await view.press({ text: '保存' })
  assert.equal(view.find({ type: 'Field', label: 'Webhook URL' })?.props.error, '请粘贴 HTTP(S) 地址')
  assert.equal(view.valueOf({ type: 'Input', label: 'Webhook URL' }), 'https://:443')
  assert.equal(view.find({ type: 'Input', label: 'Webhook URL' })?.props.invalid, true)

  // Rename only: empty URL means "keep".
  await view.type({ type: 'Input', label: 'Webhook URL' }, '', { replace: true })
  await view.type({ type: 'Input', label: 'Bot 名' }, 'Rotta2', { replace: true })
  await view.press({ text: '保存' })
  assert.deepEqual(calls.at(-1), { method: 'upsert', input: { originalName: 'Rotta', botName: 'Rotta2' } })
  assert.equal(view.find({ type: 'Field', label: 'Webhook URL' })?.props.error, undefined)
  assert.ok(view.find({ text: /已保存 Rotta2/ }))

  // Set as default.
  await view.press({ text: '设为默认' })
  assert.deepEqual(calls.at(-1), { method: 'setDefault', input: { botName: 'Rotta2' } })
  assert.ok(view.find({ text: /Rotta2 已设为默认 Bot/ }))
  assert.equal(view.find({ text: '设为默认' }), null, 'the default Bot has no 设为默认 / 删除')
  assert.equal(view.find({ text: '删除' }), null)

  // Add a Bot.
  await view.press({ text: '+ 添加 Bot' })
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), '')
  assert.equal(view.find({ type: 'Input', label: 'Webhook URL' })?.props.placeholder, '粘贴 Orca 自动化卡片的 Copy URL')
  await view.type({ type: 'Input', label: 'Bot 名' }, 'Code Reviewer')
  await view.press({ text: '保存' })
  assert.equal(view.find({ type: 'Field', label: 'Bot 名' })?.props.error, 'Bot 名不能含空格')
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), 'Code Reviewer')
  await view.type({ type: 'Input', label: 'Bot 名' }, 'ayuta', { replace: true })
  await view.type({ type: 'Input', label: 'Webhook URL' }, 'https://hooks.orca.test/webhook/secret-key-123')
  await view.press({ text: '保存' })
  assert.deepEqual(calls.at(-1), {
    method: 'upsert',
    input: { botName: 'ayuta', webhookUrl: 'https://hooks.orca.test/webhook/secret-key-123' }
  })
  assert.equal(view.valueOf({ type: 'Input', label: 'Webhook URL' }), '', 'the pasted URL is cleared after saving')
  assert.ok(view.find({ text: /已添加 ayuta/ }))
  assert.equal(JSON.stringify(view.tree()).includes('secret-key-123'), false)

  // Delete needs a second press (no dialogs in panels).
  await view.press({ text: '删除' })
  assert.equal(calls.at(-1)?.method, 'upsert', 'first press only arms')
  const armed = view.find({ text: '再点一次确认删除' })
  assert.ok(armed)
  assert.equal(armed.props.variant, 'solid')
  assert.equal(armed.props.tone, 'danger')
  await view.press(armed)
  assert.deepEqual(calls.at(-1), { method: 'remove', input: { botName: 'ayuta' } })
  assert.equal(view.rowsOf({ type: 'Table', label: 'Bot 路由' }).includes('route:ayuta'), false)
  assert.equal(view.find({ type: 'Input', label: 'Bot 名' }), null, 'editor closes after delete')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('PR-UX2 health bar: link / loopback / default Bot / T0.3 verification / self-check, and the self-check card button', async () => {
  const state = makeSnapshot({
    hasAppSecret: true,
    connection: { state: 'connected', since: 1_795_666_800_000, transportKind: 'direct', callbackUrl: 'http://127.0.0.1:41937' }
  })
  let probeResult: { ok: true; selfCheck: { state: 'sent'; sentAt: number } } | { ok: false; error: string } = {
    ok: false,
    error: '还没有认主：先在「Owner 认主」生成配对码'
  }
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.probeDm': () => probeResult
    }
  })
  view = await mount(panel, { host })
  assert.deepEqual(healthOf(view), {
    飞书长连接: '● 在线',
    本地回环: '● 就绪',
    '默认 Bot': 'MyBot',
    'Bot 回复验证': '待验证（私聊发「测试」）',
    私聊自检: '未自检'
  })
  const bar = view.find({ type: 'Box', text: /发一张自检卡到我的私聊/ })
  assert.ok(bar)
  assert.equal(bar.props.background, 'muted')

  await view.press({ text: '发一张自检卡到我的私聊' })
  assert.ok(view.find({ text: /还没有认主/ }))

  probeResult = { ok: true, selfCheck: { state: 'sent', sentAt: 1_795_666_900_000 } }
  await view.press({ text: '发一张自检卡到我的私聊' })
  assert.ok(view.find({ text: /自检卡已发到你的飞书私聊/ }))
  assert.equal(healthOf(view)['私聊自检'], '已发出，等你在飞书点「我收到了」')

  await view.post('bridge.snapshot', {
    ...state,
    dmProbeVerified: true,
    dmProbeVerifiedAt: '2026-12-10T08:00:00.000Z',
    selfCheck: { state: 'confirmed', sentAt: 1_795_666_900_000, confirmedAt: 1_795_666_903_200, latencyMs: 3_200 }
  })
  assert.equal(healthOf(view)['私聊自检'], '✓ 3.2 s')
  assert.equal(healthOf(view)['Bot 回复验证'], '✓ 已验证')
  const times = view.findAll({ type: 'RelativeTime' }).map((el) => el.props.at)
  assert.ok(times.includes(1_795_666_903_200))
  assert.ok(times.includes(Date.parse('2026-12-10T08:00:00.000Z')))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('PR-UX2 layout: incomplete setup puts the wizard open on top; once complete it collapses into the bottom fold', async () => {
  const incomplete = makeSnapshot()
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => incomplete } }) })
  const order = () => {
    const tree = view!.tree() as { children?: Array<{ key?: string } | string> }
    return (tree.children ?? []).map((c) => (typeof c === 'string' ? c : c.key)).filter((k): k is string => Boolean(k))
  }
  assert.deepEqual(order(), ['wizard-open', 'credentials', 'groups', 'owner', 'requests'])
  assert.equal(view.valueOf({ type: 'Collapsible', label: '接入向导' }), true)
  for (const title of ['飞书凭证与基础配置', '群聊与话题事项', 'Owner 认主', '最近请求 (0)']) {
    assert.equal(view.valueOf({ type: 'Collapsible', label: title }), false, `${title} starts collapsed`)
  }
  assert.match(view.find({ type: 'Collapsible', label: '飞书凭证与基础配置' })?.props.description as string, /^cli_dem… · Secret 未存 · 超时 600s$/)
  assert.equal(view.find({ type: 'Collapsible', label: '群聊与话题事项' })?.props.description, '1 个白名单群 · 免@ 关 · 群内回复 · 上下文 40 条')

  const complete = makeSnapshot({
    hasAppSecret: true,
    dmProbeVerified: true,
    dmProbeVerifiedAt: '2026-12-10T08:00:00.000Z',
    ownerPairing: { ownerOpenId: 'ou_…owner', pairedAt: 1_795_666_850_000 },
    connection: { state: 'connected', since: 1_795_666_800_000, transportKind: 'direct', callbackUrl: 'http://127.0.0.1:41937' },
    setup: { pluginDir: '/x', mcpBridgePath: '/x/scripts/mcp-bridge.mjs', pluginDirSource: 'module', mcpLastSeenAt: 1_795_666_900_000 }
  })
  await view.post('bridge.snapshot', complete)
  assert.deepEqual(order(), ['credentials', 'groups', 'owner', 'wizard-done', 'requests'])
  assert.equal(view.valueOf({ type: 'Collapsible', label: '接入向导' }), false)
  assert.equal(view.find({ type: 'Collapsible', label: 'Owner 认主' })?.props.description, '已配对')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
})

test('PR-UX2: the base-config Target Orca Bot draft follows a default swapped in the route editor (never reverted)', async () => {
  let state = makeSnapshot({ hasAppSecret: true })
  const patches: SettingsPatch[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.setDefaultRoute': ({ botName }) => {
        state = { ...state, targetBot: botName, routes: state.routes.map((r) => ({ ...r, isDefault: r.name === botName })) }
        return { ok: true as const, snapshot: state }
      },
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })
  view = await mount(panel, { host })
  await view.selectRows({ type: 'Table', label: 'Bot 路由' }, ['route:Coder'])
  await view.press({ text: '设为默认' })
  await openSection(view, '飞书凭证与基础配置')
  assert.equal(view.valueOf({ label: 'Target Orca Bot' }), 'Coder')

  await view.type({ label: 'Request Timeout (s)' }, '900', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.at(-1)?.requestTimeoutSec, 900)
  assert.equal(patches.at(-1)?.targetBot, undefined, 'an unchanged name is not sent')

  // A default renamed elsewhere (Orca Settings) follows too; a name being typed is kept.
  await view.post('bridge.snapshot', { ...state, targetBot: 'Zed' })
  assert.equal(view.valueOf({ label: 'Target Orca Bot' }), 'Zed')
  await view.type({ label: 'Target Orca Bot' }, 'Mine', { replace: true })
  await view.post('bridge.snapshot', { ...state, targetBot: 'Other' })
  assert.equal(view.valueOf({ label: 'Target Orca Bot' }), 'Mine')
  assert.deepEqual(view.errors, [])
})
