import { afterEach, assert, mockHost, mount, mountWorker, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import * as main from './worker'
import { SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'
import { resolveBotRoutes } from './routes'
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

type PanelTab = 'overview' | 'settings' | 'requests' | 'guide'

/** Finders only see the selected tab's content. */
async function showTab(target: TestPanel, tab: PanelTab): Promise<void> {
  await target.select({ type: 'Tabs', label: 'Lark Bot' }, tab)
  assert.equal(target.valueOf({ type: 'Tabs', label: 'Lark Bot' }), tab)
}

/** The words of a keyed surface (概览 tiles `tile-*`, section cards `card-*`). */
function textOf(target: TestPanel, testId: string): string {
  const el = target.find({ testId })
  assert.ok(el, testId)
  return el.text
}

function markdownOf(target: TestPanel, testId: string): string {
  const card = target.find({ testId })
  assert.ok(card, testId)
  const md = target.findAll({ type: 'Markdown' }).find((el) => el.path.startsWith(card.path))
  assert.ok(md, `${testId} markdown`)
  return String(md.props.content)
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
    cardReadingMode: 'smart',
    groupReplyMode: 'in-place',
    groupRecentContextMessages: 40,
    groupRecentContextOverrides: '',
    contextImages: 10,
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
  assert.match(textOf(view, 'tile-default-bot'), /^默认 Bot\s*MyBot/)
  assert.deepEqual(view.rowsOf({ type: 'Table', label: 'Bot 路由' }), ['route:MyBot', 'route:Coder'])
  await showTab(view, 'settings')
  assert.ok(view.find({ text: '未配对' }))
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

  assert.ok(view.find({ type: 'Badge', text: '在线' }))
  assert.ok(view.find({ type: 'Badge', text: '已配对' }))
  await showTab(view, 'requests')
  assert.ok(view.find({ type: 'ListItem', text: /整理发布清单/ }))
  // Proactive lark_bridge_notify pushes and late-delivered results are visible in the request flow.
  assert.ok(view.find({ type: 'ListItem', text: /发布清单异步核对完成/ }))
  assert.ok(view.find({ text: 'Notify' }))
  assert.ok(view.find({ text: 'Sent' }))
  assert.ok(view.find({ text: 'Late' }))
  assert.match(textOf(view, 'metric-notify'), /主动推送\s*1/)
  assert.match(textOf(view, 'card-requests'), /显示最新 2 \/ 2 条/)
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
  await showTab(view, 'settings')
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '600')

  // Out-of-range value is rejected in the panel and never sent to the worker.
  await view.type({ label: 'Request Timeout (s)' }, '4000', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ type: 'Callout', text: /请求超时需为 5–3600/ }))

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

test('the global card reading Select saves only the mode and follows snapshots', async () => {
  const patches: SettingsPatch[] = []
  view = await mount(panel, { host: mockHost({ requests: {
    'bridge.getSnapshot': () => makeSnapshot(),
    'bridge.updateSettings': (patch) => {
      patches.push(patch)
      return makeSnapshot({ cardReadingMode: patch.cardReadingMode })
    }
  } }) })
  await showTab(view, 'settings')
  const select = { type: 'Select', label: '卡片阅读' }
  assert.equal(view.valueOf(select), 'smart')
  assert.deepEqual(view.find(select)?.props.options, [
    { value: 'smart', label: '智能' },
    { value: 'compact', label: '精简' },
    { value: 'expanded', label: '正文展开' }
  ])
  await view.select(select, 'compact')
  assert.deepEqual(patches, [{ cardReadingMode: 'compact' }])
  assert.equal(view.valueOf(select), 'compact')
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'in-place')
  await view.post('bridge.snapshot', makeSnapshot({ cardReadingMode: 'expanded' }))
  assert.equal(view.valueOf(select), 'expanded')
  assert.equal(patches.length, 1)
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
  await showTab(view, 'settings')
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'in-place')
  // Reference prose lives in 使用说明; the settings card only links to it.
  assert.equal(view.find({ text: /群聊「引用消息」上下文同样依赖/ }), null)
  await view.press({ text: '查看群聊权限与上下文说明' })
  assert.equal(view.valueOf({ type: 'Tabs', label: 'Lark Bot' }), 'guide')
  const reference = markdownOf(view, 'card-group-reference')
  assert.match(reference, /群聊「引用消息」上下文同样依赖 `im:message.group_msg`/, 'group quote scope dependency is documented in the panel')
  assert.match(reference, /notify`、`ask`、`open_thread` 和 `item_card` 均不可向群聊或话题写入/)
  assert.match(reference, /每条最多 500 字、整块最多 8000 字/)
  assert.match(reference, /6000 字/)
  assert.match(reference, /card\.action\.trigger/)

  await showTab(view, 'settings')
  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  assert.deepEqual(patches.at(-1), { allowGroupPrefixWithoutMention: true })
  await showTab(view, 'guide')
  assert.match(markdownOf(view, 'card-commands'), /当前已开启）.*可省略 `@机器人`/)
  await showTab(view, 'settings')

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
  await showTab(view, 'requests')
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
  await showTab(view, 'requests')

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
  await showTab(view, 'settings')
  assert.ok(view.find({ type: 'Badge', text: '等创建者第一次私聊' }))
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
  // Configured: one-click creation moved into the credentials card.
  await showTab(view, 'settings')
  const replace = view.find({ text: '一键新建并替换当前应用' })
  assert.ok(replace && replace.path.startsWith(view.find({ testId: 'card-credentials' })!.path))
  await view.press(replace)
  assert.deepEqual(starts, [{ replaceExisting: true }])

  assert.ok(view.find({ type: 'Badge', text: '等创建者第一次私聊' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))
  assert.equal(view.find({ text: '解除绑定' })?.disabled, false)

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
  // Incomplete: the 概览 banner jumps to 使用说明 with the checklist open.
  assert.match(textOf(view, 'setup-banner'), /还差 6 项配置/)
  await view.press({ text: '打开接入向导' })
  assert.equal(view.valueOf({ type: 'Tabs', label: 'Lark Bot' }), 'guide')
  assert.equal(view.find({ testId: 'setup-banner' }), null, 'no banner on top of the wizard itself')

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
  await showTab(view, 'settings')
  await view.type({ label: 'Orca Bot Webhook URL' }, 'https://:443')
  await view.press({ text: '保存基础配置' })
  assert.ok(view.find({ text: /Copy URL 得到的 HTTP\(S\) 地址/ }))
  assert.equal(patches.length, 0)
  await showTab(view, 'guide')
  assert.equal(view.valueOf({ label: '粘贴 Webhook URL' }), 'https://:443', 'drafts survive tab switches')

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
    await showTab(view, 'overview')
    assert.match(textOf(view, 'tile-default-bot'), /MyBot\s*未配 Webhook/)
    await showTab(view, 'guide')
    assert.match(view.find({ type: 'ListItem', label: 'Webhook URL' })?.text ?? '', /待完成/)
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
  // The worker projects a current DM receipt onto the default route too (one source of truth).
  await view.post('bridge.snapshot', {
    ...overridden,
    dmProbeVerified: true,
    dmProbeVerifiedAt: verifiedAt,
    routes: overridden.routes.map((route) => (route.isDefault ? { ...route, verifiedAt } : route))
  })
  // Complete: the checklist collapses inside its card.
  assert.equal(view.find({ type: 'List', label: '接入检查清单' }), null)
  assert.match(textOf(view, 'card-wizard'), /全部完成/)
  await showTab(view, 'overview')
  assert.equal(view.find({ testId: 'setup-banner' }), null, 'no setup banner once complete')
  assert.match(textOf(view, 'tile-default-bot'), /✓ 已验证/)
  await showTab(view, 'guide')
  await view.press({ text: '展开' })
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
  await showTab(view, 'settings')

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
      { name: 'DemoBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false, provenance: 'botRoutes 第 1 行' },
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
  assert.deepEqual(view.rowsOf(table), ['route:MyBot', 'route:DemoBot', 'route:ftp', 'group:oc_team_1'])
  const rows = table.props.rows as Array<{ key: string; cells: Record<string, unknown>; disabled?: boolean }>
  assert.deepEqual(rows[0].cells, { bot: 'MyBot ★', webhook: 'https://hooks.orca.test/…', source: '默认', status: '✓ 已验证' })
  assert.equal(rows[1].cells.status, '○ 待验证', 'a valid route without a delivered reply is pending, not a failure')
  assert.equal(rows[2].cells.status, '⚠ 地址无效')
  assert.deepEqual(rows[3], {
    key: 'group:oc_team_1',
    disabled: true,
    cells: { bot: '研发群 → MyBot', webhook: 'https://hooks.orca.test/…', source: '群 oc_team_1 独立', status: '○ 待验证' }
  })
  // Bug #1: one plus (the icon), never a literal "+" in the label.
  const add = view.find({ type: 'Button', text: '添加 Bot' })
  assert.ok(add)
  assert.equal(add.props.icon, 'add')
  assert.equal(view.find({ text: /\+\s*添加 Bot/ }), null)
  // Bug #2: the ★ row and the 默认 Bot tile read the same evidence.
  assert.match(textOf(view, 'tile-default-bot'), /MyBot\s*✓ 已验证/)
  assert.ok(view.findAll({ type: 'RelativeTime' }).some((el) => el.props.at === Date.parse('2026-12-10T08:00:00.000Z')))
  // No usage prose in the routes card: it lives in 使用说明.
  assert.equal(view.find({ text: /选中一行即可编辑/ }), null)
  assert.equal(JSON.stringify(view.tree()).includes('<Bot名> <需求>'), false)
  const callout = view.find({ type: 'Callout', label: undefined, text: /botRoutes 有 2 行需要处理/ })
  assert.ok(callout)
  assert.match(callout.text, /第 3 行 Code Reviewer=https:\/\/hooks\.orca\.test\/… ?： ?Bot 名不能含空格/)
  assert.match(callout.text, /# 无效（原因）：原文/)

  // The verified default row shows when it was last verified; an unexercised one says so honestly.
  await view.selectRows(table, ['route:MyBot'])
  assert.ok(view.find({ text: /✓ 已验证 · 最近一次回复送达/ }))
  // Select a row: the editor shows its name and provenance; the URL field is empty (never echoed).
  await view.selectRows(table, ['route:DemoBot'])
  assert.ok(view.find({ text: /○ 待验证：还没有经这个地址送达的 Bot 回复/ }))
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), 'DemoBot')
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
  await view.type({ type: 'Input', label: 'Bot 名' }, 'DemoBot2', { replace: true })
  await view.press({ text: '保存' })
  assert.deepEqual(calls.at(-1), { method: 'upsert', input: { originalName: 'DemoBot', botName: 'DemoBot2' } })
  assert.equal(view.find({ type: 'Field', label: 'Webhook URL' })?.props.error, undefined)
  assert.ok(view.find({ text: /已保存 DemoBot2/ }))

  // Set as default.
  await view.press({ text: '设为默认' })
  assert.deepEqual(calls.at(-1), { method: 'setDefault', input: { botName: 'DemoBot2' } })
  assert.ok(view.find({ text: /DemoBot2 已设为默认 Bot/ }))
  assert.equal(view.find({ text: '设为默认' }), null, 'the default Bot has no 设为默认 / 删除')
  assert.equal(view.find({ text: '删除' }), null)

  // Add a Bot.
  await view.press({ type: 'Button', text: '添加 Bot' })
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), '')
  assert.equal(view.find({ type: 'Input', label: 'Webhook URL' })?.props.placeholder, '粘贴 Orca 自动化卡片的 Copy URL')
  await view.type({ type: 'Input', label: 'Bot 名' }, 'Code Reviewer')
  await view.press({ text: '保存' })
  assert.equal(view.find({ type: 'Field', label: 'Bot 名' })?.props.error, 'Bot 名不能含空格')
  assert.equal(view.valueOf({ type: 'Input', label: 'Bot 名' }), 'Code Reviewer')
  await view.type({ type: 'Input', label: 'Bot 名' }, 'ReviewBot', { replace: true })
  await view.type({ type: 'Input', label: 'Webhook URL' }, 'https://hooks.orca.test/webhook/secret-key-123')
  await view.press({ text: '保存' })
  assert.deepEqual(calls.at(-1), {
    method: 'upsert',
    input: { botName: 'ReviewBot', webhookUrl: 'https://hooks.orca.test/webhook/secret-key-123' }
  })
  assert.equal(view.valueOf({ type: 'Input', label: 'Webhook URL' }), '', 'the pasted URL is cleared after saving')
  assert.ok(view.find({ text: /已添加 ReviewBot/ }))
  assert.equal(JSON.stringify(view.tree()).includes('secret-key-123'), false)

  // Delete needs a second press (no dialogs in panels).
  await view.press({ text: '删除' })
  assert.equal(calls.at(-1)?.method, 'upsert', 'first press only arms')
  const armed = view.find({ text: '再点一次确认删除' })
  assert.ok(armed)
  assert.equal(armed.props.variant, 'solid')
  assert.equal(armed.props.tone, 'danger')
  await view.press(armed)
  assert.deepEqual(calls.at(-1), { method: 'remove', input: { botName: 'ReviewBot' } })
  assert.equal(view.rowsOf({ type: 'Table', label: 'Bot 路由' }).includes('route:ReviewBot'), false)
  assert.equal(view.find({ type: 'Input', label: 'Bot 名' }), null, 'editor closes after delete')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('概览 status tiles: link + loopback, default Bot verification, card self-check button, request summary', async () => {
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
  const grid = view.find({ type: 'Grid' })
  assert.ok(grid)
  // Fixed columns stay flush with the section cards; minItemWidth (auto-fill) leaves empty tracks.
  assert.equal(grid.props.columns, 2)
  assert.equal(grid.props.minItemWidth, undefined)
  for (const id of ['tile-connection', 'tile-default-bot', 'tile-self-check', 'tile-requests']) {
    const tile = view.find({ testId: id })
    assert.ok(tile && tile.path.startsWith(grid.path), id)
    assert.deepEqual(
      { border: tile.props.border, background: tile.props.background, radius: tile.props.radius, padding: tile.props.padding },
      { border: true, background: 'card', radius: 'md', padding: 'sm' }
    )
  }
  assert.match(textOf(view, 'tile-connection'), /连接状态\s*● 在线\s*本地回环就绪/)
  assert.match(textOf(view, 'tile-default-bot'), /默认 Bot\s*MyBot\s*○ 待验证/)
  assert.match(textOf(view, 'tile-self-check'), /飞书卡片自检\s*未自检/)
  assert.match(textOf(view, 'tile-requests'), /请求概览\s*共 0 条\s*暂无记录/)
  const probe = view.find({ type: 'Button', text: '发自检卡' })
  assert.ok(probe)
  assert.match(String(probe.props.tooltip), /交互自检卡/)

  await view.press(probe)
  assert.ok(view.find({ text: /还没有认主/ }))

  probeResult = { ok: true, selfCheck: { state: 'sent', sentAt: 1_795_666_900_000 } }
  await view.press({ text: '发自检卡' })
  assert.ok(view.find({ text: /自检卡已发到你的飞书私聊/ }))
  assert.match(textOf(view, 'tile-self-check'), /等待私聊点击/)

  const verifiedAt = '2026-12-10T08:00:00.000Z'
  await view.post('bridge.snapshot', {
    ...state,
    dmProbeVerified: true,
    dmProbeVerifiedAt: verifiedAt,
    routes: state.routes.map((route) => (route.isDefault ? { ...route, verifiedAt } : route)),
    selfCheck: { state: 'confirmed', sentAt: 1_795_666_900_000, confirmedAt: 1_795_666_903_200, latencyMs: 3_200 },
    recentRequests: [
      {
        requestId: 'req_live',
        kind: 'request',
        messageId: 'om_live',
        chatId: 'oc_dm_1',
        chatType: 'p2p',
        conversationKey: 'k',
        targetBot: 'MyBot',
        status: 'dispatched',
        promptSummary: '进行中的请求',
        createdAt: 1_795_666_990_000,
        updatedAt: 1_795_666_990_000
      }
    ],
    stats: { ...state.stats, totalRequests: 3, inFlight: 1, notifications: 2 }
  })
  assert.match(textOf(view, 'tile-self-check'), /已确认 · 3\.2 s/)
  assert.match(textOf(view, 'tile-default-bot'), /✓ 已验证/)
  assert.match(textOf(view, 'tile-requests'), /共 3 条\s*进行中 1/)
  const rows = view.find({ type: 'Table', label: 'Bot 路由' })!.props.rows as Array<{ cells: Record<string, unknown> }>
  assert.equal(rows[0].cells.status, '✓ 已验证', 'the ★ row never contradicts the tile')
  const times = view.findAll({ type: 'RelativeTime' }).map((el) => el.props.at)
  assert.ok(times.includes(1_795_666_903_200))
  assert.ok(times.includes(Date.parse(verifiedAt)))
  assert.ok(times.includes(1_795_666_990_000))

  // Invalid and blank default URLs read as configuration problems, never as verified.
  await view.post('bridge.snapshot', {
    ...state,
    routes: state.routes.map((route) => (route.isDefault ? { ...route, webhookInvalid: true } : route))
  })
  assert.match(textOf(view, 'tile-default-bot'), /⚠ 地址无效/)
  await view.post('bridge.snapshot', {
    ...state,
    defaultWebhookConfigured: false,
    routes: state.routes.map((route) => (route.isDefault ? { ...route, webhookConfigured: false } : route))
  })
  assert.match(textOf(view, 'tile-default-bot'), /未配 Webhook/)
  assert.equal((view.find({ type: 'Table', label: 'Bot 路由' })!.props.rows as Array<{ cells: Record<string, unknown> }>)[0].cells.status, '— 未配置')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('tabbed layout: header actions, 概览 / 配置 / 请求 / 使用说明 with bordered cards and no stray prose', async () => {
  const incomplete = makeSnapshot({
    routes: [
      { name: 'HelperBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: true, provenance: '默认' },
      { name: 'ReviewBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false, provenance: 'botRoutes 第 1 行' },
      { name: 'DemoBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…', isDefault: false, provenance: 'botRoutes 第 2 行' }
    ],
    targetBot: 'HelperBot'
  })
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => incomplete } }) })

  // Header: title + status badge + compact actions; tabs default to 概览.
  const tabs = view.find({ type: 'Tabs', label: 'Lark Bot' })
  assert.ok(tabs)
  assert.equal(view.valueOf(tabs), 'overview')
  assert.deepEqual(view.findAll({ type: 'Tab' }).map((t) => [t.props.value, t.label, t.props.icon]), [
    ['overview', '概览', 'gauge'],
    ['settings', '配置', 'settings'],
    ['requests', '请求', 'activity'],
    ['guide', '使用说明', 'book']
  ])
  assert.equal(view.find({ type: 'Heading', text: 'Lark Bot' })?.props.level, 1)
  assert.ok(view.find({ type: 'Badge', text: '离线' }))
  assert.equal(view.find({ type: 'Button', text: '重连' })?.props.icon, 'refresh')
  assert.equal(view.find({ type: 'Button', text: '断开' })?.disabled, true, 'offline: nothing to disconnect')
  assert.equal(view.find({ type: 'Collapsible' }), null, 'no bare disclosure rows on 概览')

  // Overview: tiles + one route card, zero usage prose.
  assert.match(textOf(view, 'card-routes'), /多 Bot 路由\s*3/)
  const overview = JSON.stringify(view.tree())
  for (const prose of ['/<Bot名> <需求>', '@机器人 <需求>', '/pair', 'im:message.group_msg']) {
    assert.equal(overview.includes(prose), false, `概览 has no "${prose}" instructions`)
  }

  // 命令速查 jumps to 使用说明 without opening the wizard; the cheatsheet uses the live default Bot.
  await view.press({ text: '命令速查' })
  assert.equal(view.valueOf({ type: 'Tabs', label: 'Lark Bot' }), 'guide')
  const commands = markdownOf(view, 'card-commands')
  assert.match(commands, /直接发消息：交给默认 Bot `HelperBot`/)
  assert.match(commands, /`\/ReviewBot …`、`\/DemoBot …`/)
  assert.match(commands, /`@机器人 \/<Bot名> <需求>`：指定 Bot/)
  assert.match(commands, /`\/pair <6位配对码>`/)
  assert.match(commands, /「概览 → 多 Bot 路由」点选一行/)
  assert.match(commands, /`○ 待验证` 地址有效但还没有送达记录/)
  assert.ok(view.find({ testId: 'card-wizard' }))
  assert.ok(view.find({ testId: 'card-group-reference' }))
  assert.ok(view.find({ type: 'List', label: '接入检查清单' }), 'incomplete: the checklist is open')
  await view.press({ text: '收起' })
  assert.equal(view.find({ type: 'List', label: '接入检查清单' }), null)
  await view.press({ text: '展开' })
  await view.press({ text: /去「配置」填凭证/ })
  assert.equal(view.valueOf({ type: 'Tabs', label: 'Lark Bot' }), 'settings')

  // Settings: uniformly framed cards with summaries in their headers.
  for (const id of ['card-credentials', 'card-owner', 'card-reading', 'card-groups']) {
    const card = view.find({ testId: id })
    assert.ok(card, id)
    assert.equal(card.props.border, true)
    assert.equal(card.props.background, 'card')
  }
  assert.match(textOf(view, 'card-credentials'), /^飞书凭证与基础配置\s*cli_dem… · Secret 未存 · 超时 600s/)
  assert.match(textOf(view, 'card-owner'), /^Owner 认主\s*未配对/)
  assert.match(textOf(view, 'card-groups'), /^群聊与话题事项\s*1 个白名单群 · 免@ 关 · 群内回复 · 上下文 40 条/)
  assert.equal(view.find({ type: 'Collapsible' }), null, 'settings sections are cards, not hover rows')

  // Requests: metrics + bordered list card with an honest empty state.
  // Opened from the banner while incomplete: it still collapses by itself once setup completes.
  await showTab(view, 'overview')
  await view.press({ text: '打开接入向导' })
  await view.post('bridge.snapshot', {
    ...incomplete,
    hasAppSecret: true,
    dmProbeVerified: true,
    ownerPairing: { ownerOpenId: 'ou_…owner', pairedAt: 1_795_666_850_000 },
    connection: { state: 'connected', since: 1_795_666_800_000, transportKind: 'direct', callbackUrl: 'http://127.0.0.1:41937' },
    setup: { pluginDir: '/x', mcpBridgePath: '/x/scripts/mcp-bridge.mjs', pluginDirSource: 'module', mcpLastSeenAt: 1_795_666_900_000 }
  })
  assert.equal(view.find({ type: 'List', label: '接入检查清单' }), null)
  await view.post('bridge.snapshot', incomplete)
  assert.ok(view.find({ type: 'List', label: '接入检查清单' }), 'a regressed step reopens it')

  await showTab(view, 'requests')
  const metricGrid = view.find({ type: 'Grid' })
  assert.equal(metricGrid?.props.columns, 4)
  assert.equal(metricGrid?.props.minItemWidth, undefined)
  for (const [id, label] of [['metric-total', '最近请求'], ['metric-inflight', '进行中'], ['metric-notify', '主动推送'], ['metric-deduped', '已去重']]) {
    assert.match(textOf(view, id), new RegExp(`${label}\\s*0`))
  }
  assert.ok(view.find({ type: 'EmptyState', label: '暂无飞书请求' }))

  // Complete: banner and its jump disappear.
  const complete = makeSnapshot({
    hasAppSecret: true,
    dmProbeVerified: true,
    dmProbeVerifiedAt: '2026-12-10T08:00:00.000Z',
    ownerPairing: { ownerOpenId: 'ou_…owner', pairedAt: 1_795_666_850_000 },
    connection: { state: 'connected', since: 1_795_666_800_000, transportKind: 'direct', callbackUrl: 'http://127.0.0.1:41937' },
    setup: { pluginDir: '/x', mcpBridgePath: '/x/scripts/mcp-bridge.mjs', pluginDirSource: 'module', mcpLastSeenAt: 1_795_666_900_000 }
  })
  await view.post('bridge.snapshot', complete)
  await showTab(view, 'overview')
  assert.equal(view.find({ testId: 'setup-banner' }), null)
  assert.equal(view.find({ type: 'Button', text: '断开' })?.disabled, false)
  await showTab(view, 'settings')
  assert.match(textOf(view, 'card-owner'), /^Owner 认主\s*已配对/)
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
  await showTab(view, 'settings')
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

test('one compact JSON botRoutes line with several issues of the same kind mounts without duplicate keys', async () => {
  const { issues } = resolveBotRoutes({ targetBot: 'MyBot', webhookUrl: 'https://hooks.orca.test/x', botRoutes: '{"ReviewBot":"","DemoBot":""}' })
  assert.equal(issues.length, 2)
  assert.equal(`${issues[0].line}-${issues[0].kind}`, `${issues[1].line}-${issues[1].kind}`, 'same line and kind')
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => makeSnapshot({ routeIssues: issues }) } }) })
  const callout = view.find({ type: 'Callout', text: /botRoutes 有 2 行需要处理/ })
  assert.ok(callout)
  assert.match(callout.text, /ReviewBot/)
  assert.match(callout.text, /DemoBot/)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
})

test('group override rows: an invalid URL reads ⚠ 地址无效 even with an older verification', async () => {
  const state = makeSnapshot({
    allowedGroups: [
      { chatId: 'oc_bad', ownWebhook: true, webhookUrlPreview: 'configured', webhookInvalid: true, verifiedAt: '2026-12-10T08:00:00.000Z' },
      { chatId: 'oc_ok', ownWebhook: true, webhookUrlPreview: 'https://hooks.orca.test/…', verifiedAt: '2026-12-10T08:00:00.000Z' },
      { chatId: 'oc_new', ownWebhook: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
    ]
  })
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => state } }) })
  const rows = view.find({ type: 'Table', label: 'Bot 路由' })!.props.rows as Array<{ key: string; cells: Record<string, unknown> }>
  assert.deepEqual(
    rows.filter((r) => r.key.startsWith('group:')).map((r) => [r.key, r.cells.status]),
    [['group:oc_bad', '⚠ 地址无效'], ['group:oc_ok', '✓ 已验证'], ['group:oc_new', '○ 待验证']]
  )
  assert.deepEqual(view.errors, [])
})

test('one-click success without a creator account points to 配置 → Owner 认主 and jumps there', async () => {
  const state = makeSnapshot({
    appId: 'cli_created_app',
    hasAppSecret: true,
    registration: { state: 'succeeded', appId: 'cli_created_app', brand: 'feishu', ownerPrebound: false, finishedAt: 1_795_666_950_000 }
  })
  view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => state } }) })
  assert.ok(view.find({ text: /请到「配置 → Owner 认主」点「生成配对码」/ }))
  assert.equal(view.find({ text: /下方「生成配对码」/ }), null)
  await view.press({ type: 'Button', text: '前往配置认主' })
  assert.equal(view.valueOf({ type: 'Tabs', label: 'Lark Bot' }), 'settings')
  assert.ok(view.find({ type: 'Button', text: '生成配对码' }))
  assert.deepEqual(view.errors, [])
})

test('配置 allowlist: a quoted or <bracketed> webhook pasted without = never shows, from the real worker snapshot', async () => {
  const leaked = 'https://hooks.orca.dev/secret-token'
  setWorkerTestOverrides({ startCallbackServer: false })
  const workerHost = mockHost({
    settings: {
      appId: 'cli_demo_app',
      targetBot: 'MyBot',
      webhookUrl: 'https://hooks.orca.test/default',
      autoConnect: false,
      allowedChatIds: `oc_valid "${leaked}"\noc_other <${leaked}>\n<${leaked}?k=v>`
    },
    secrets: { [SECRET_APP_SECRET]: 'mock-secret' }
  })
  try {
    const worker = await mountWorker(main, { host: workerHost })
    const snap = await worker.request('bridge.getSnapshot')
    assert.deepEqual(snap.allowedGroups?.map((g) => g.chatId), ['oc_valid', 'oc_other'])
    assert.equal(JSON.stringify(snap).includes('secret-token'), false)

    view = await mount(panel, { host: mockHost({ requests: { 'bridge.getSnapshot': () => snap } }) })
    await showTab(view, 'settings')
    assert.ok(view.find({ type: 'ListItem', text: /oc_valid/ }))
    assert.ok(view.find({ type: 'ListItem', text: /oc_other/ }))
    assert.equal(JSON.stringify(view.tree()).includes('secret-token'), false)
    assert.equal(JSON.stringify(view.tree()).includes('hooks.orca.dev'), false)
    assert.deepEqual(view.errors, [])
  } finally {
    await main.deactivate()
  }
})
