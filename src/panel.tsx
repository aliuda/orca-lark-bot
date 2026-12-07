// Orca right-sidebar components panel for Lark Bot Bridge.
// No hooks, no DOM, no external network: all state lives in atoms and talks to the
// plugin worker via plugin.request / plugin.on.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  Link,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext
} from 'orca'
import { normalizeBotNameKey } from './routes'
import { buildAutomationCommand, buildAppSetupChecklist, buildMcpToolCommand } from './setup-guide'
import {
  isGroupReplyMode,
  maskFeishuId,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BotInfoStatus,
  type BotRouteSummary,
  type BridgeAppSnapshot,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ConnectionState,
  type RequestSummary
} from './types'
import type { SettingsPatch } from './protocol'

const snapshotAtom = atom<BridgeSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const noticeAtom = atom<{ tone: 'success' | 'danger' | 'warning' | 'neutral'; text: string } | null>(
  null
)

const selectedAppIdAtom = atom<string | null>('selectedAppId', null)
const draftSyncedAppIdAtom = atom<string | null>('draftSyncedAppId', null)
const addingAppAtom = atom<boolean>('addingApp', false)
const addTabAtom = atom<'oneclick' | 'manual'>('addTab', 'oneclick')
const replaceDisclosureOpenAtom = atom<boolean>('replaceDisclosureOpen', false)
const addInheritChatsAtom = atom<boolean>('addInheritChats', true)
const confirmDeleteAppIdAtom = atom<string | null>('confirmDeleteAppId', null)
const requestFilterAppIdAtom = atom<string>('requestFilterAppId', 'all')

// Selected-app detail drafts
const secretDraftAtom = atom('secretDraft', '')
const appIdDraftAtom = atom('appIdDraft', '')
const domainDraftAtom = atom('domainDraft', 'https://open.feishu.cn')
const webhookDraftAtom = atom('webhookDraft', '')
const targetBotDraftAtom = atom('targetBotDraft', '')
const allowedChatIdsDraftAtom = atom('allowedChatIdsDraft', '')
const botRoutesDraftAtom = atom('botRoutesDraft', '')
const timeoutDraftAtom = atom('timeoutDraft', '')
const wizardWebhookDraftAtom = atom('wizardWebhookDraft', '')
const ownerNameDraftAtom = atom('ownerNameDraft', '')

// Inline per-app fast webhook paste drafts (`appId -> url`)
const inlineWebhooksAtom = atom<Record<string, string>>('inlineWebhooks', {})

// Add-app form drafts
const AUTO_INHERIT_OWNER_OPTION = '__auto__'
const INDEPENDENT_OWNER_OPTION = '__independent__'
const addOneClickTargetBotAtom = atom('addOneClickTargetBot', '')
const addOneClickWebhookAtom = atom('addOneClickWebhook', '')
const addOneClickChatsAtom = atom('addOneClickChats', '')
const addOneClickCopyOwnerAtom = atom('addOneClickCopyOwner', AUTO_INHERIT_OWNER_OPTION)

const addManualAppIdAtom = atom('addManualAppId', '')
const addManualSecretAtom = atom('addManualSecret', '')
const addManualDomainAtom = atom('addManualDomain', 'https://open.feishu.cn')
const addManualTargetBotAtom = atom('addManualTargetBot', '')
const addManualWebhookAtom = atom('addManualWebhook', '')
const addManualChatsAtom = atom('addManualChats', '')
const addManualCopyOwnerAtom = atom('addManualCopyOwner', AUTO_INHERIT_OWNER_OPTION)

/** `finishedAt` of the one-click result the user dismissed, so its callout stays hidden. */
const registrationDismissedAtom = atom<number | null>(null)

function resolvedApps(snap: BridgeSnapshot): BridgeAppSnapshot[] {
  if (snap.apps && snap.apps.length > 0) return snap.apps
  if (!snap.appId && !snap.hasAppSecret) return []
  return [
    {
      appId: snap.appId,
      domain: snap.domain,
      targetBot: snap.targetBot,
      enabled: true,
      legacyPrimary: true,
      hasAppSecret: snap.hasAppSecret,
      webhookConfigured: snap.webhookConfigured,
      webhookUrlPreview: snap.webhookUrlPreview,
      routes: snap.routes,
      allowedChatIds: snap.allowedChatIds,
      allowGroupPrefixWithoutMention: snap.allowGroupPrefixWithoutMention,
      groupReplyMode: snap.groupReplyMode,
      connection: snap.connection,
      ownerPairing: snap.ownerPairing,
      stats: {
        totalRequests: snap.stats.totalRequests,
        inFlight: snap.stats.inFlight,
        completed: snap.stats.completed,
        failedOrTimeout: snap.stats.failedOrTimeout,
        notifications: snap.stats.notifications
      }
    }
  ]
}

function getSelectedApp(snap: BridgeSnapshot): BridgeAppSnapshot | undefined {
  const apps = resolvedApps(snap)
  if (apps.length === 0) return undefined
  const selectedId = read(selectedAppIdAtom)
  return apps.find((a) => a.appId === selectedId) ?? apps[0]
}

function loadAppDrafts(app: BridgeAppSnapshot | undefined, snap: BridgeSnapshot): void {
  set(appIdDraftAtom, app?.appId ?? snap.appId ?? '')
  set(domainDraftAtom, app?.domain ?? snap.domain ?? 'https://open.feishu.cn')
  set(targetBotDraftAtom, app?.targetBot ?? snap.targetBot ?? '')
  set(
    allowedChatIdsDraftAtom,
    (app ? app.allowedChatIds : snap.allowedChatIds).join(', ')
  )
  set(ownerNameDraftAtom, app?.ownerPairing.ownerName ?? snap.ownerPairing.ownerName ?? '')
  set(secretDraftAtom, '')
  set(webhookDraftAtom, '')
  set(botRoutesDraftAtom, '')
  set(wizardWebhookDraftAtom, '')
}

function syncDraftsFromSnapshot(snap: BridgeSnapshot): void {
  const apps = resolvedApps(snap)
  const currentSelectedId = read(selectedAppIdAtom)
  const selected = apps.find((a) => a.appId === currentSelectedId) ?? apps[0]
  if ((selected?.appId ?? null) !== currentSelectedId) {
    set(selectedAppIdAtom, selected?.appId ?? null)
  }

  const targetKey = selected?.appId ?? (snap.appId || null)
  if (read(draftSyncedAppIdAtom) !== targetKey) {
    loadAppDrafts(selected, snap)
    set(draftSyncedAppIdAtom, targetKey)
  } else {
    if (!read(appIdDraftAtom) && (selected?.appId || snap.appId)) {
      set(appIdDraftAtom, selected?.appId || snap.appId)
    }
    if (!read(targetBotDraftAtom) && (selected?.targetBot || snap.targetBot)) {
      set(targetBotDraftAtom, selected?.targetBot || snap.targetBot)
    }
  }

  if (!read(timeoutDraftAtom) && snap.requestTimeoutSec) {
    set(timeoutDraftAtom, String(snap.requestTimeoutSec))
  }
}

function selectApp(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  set(selectedAppIdAtom, app.appId)
  set(draftSyncedAppIdAtom, app.appId)
  set(confirmDeleteAppIdAtom, null)
  set(replaceDisclosureOpenAtom, false)
  loadAppDrafts(app, snap)
}

async function refreshSnapshot(): Promise<void> {
  try {
    const snap = await plugin.request('bridge.getSnapshot')
    set(snapshotAtom, snap)
    syncDraftsFromSnapshot(snap)
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `加载桥接状态失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(loadingAtom, false)
  }
}

async function runAction(label: string, fn: () => Promise<void>): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, label)
  set(noticeAtom, null)
  try {
    await fn()
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

function scopedAppArg(snap: BridgeSnapshot, appId?: string): { appId?: string } {
  const apps = resolvedApps(snap)
  if (!appId || (apps.length <= 1 && apps[0]?.appId === appId)) return {}
  return { appId }
}

function scopedTargetAppArg(snap: BridgeSnapshot, appId?: string): { targetAppId?: string } {
  const apps = resolvedApps(snap)
  if (!appId || (apps.length <= 1 && apps[0]?.appId === appId)) return {}
  return { targetAppId: appId }
}

async function handleSaveSecret(snap: BridgeSnapshot, appId?: string): Promise<void> {
  const secret = read(secretDraftAtom).trim()
  if (!secret) {
    set(noticeAtom, { tone: 'warning', text: '请先输入 Feishu App Secret。' })
    return
  }
  await runAction('saveSecret', async () => {
    await plugin.request('bridge.saveSecret', { ...scopedAppArg(snap, appId), appSecret: secret })
    set(secretDraftAtom, '')
    set(noticeAtom, {
      tone: 'success',
      text: 'App Secret 已安全写入 Orca secrets:own，凭证就绪后将自动连接。'
    })
    await refreshSnapshot()
  })
}

async function handleClearSecret(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction('clearSecret', async () => {
    await plugin.request('bridge.clearSecret', scopedAppArg(snap, appId))
    set(secretDraftAtom, '')
    set(noticeAtom, { tone: 'neutral', text: '已清除 App Secret 并断开长连接。' })
    await refreshSnapshot()
  })
}

async function handleSaveQuickConfig(snap: BridgeSnapshot, targetAppId?: string): Promise<void> {
  const timeoutRaw = read(timeoutDraftAtom).trim()
  let requestTimeoutSec: number | undefined
  if (timeoutRaw) {
    const checked = validateRequestTimeoutSec(timeoutRaw)
    if (!checked.ok) {
      set(noticeAtom, { tone: 'warning', text: '请求超时需为 5–3600 之间的整数秒（默认 600 秒 = 10 分钟）。' })
      return
    }
    requestTimeoutSec = checked.value
  }
  await runAction('saveConfig', async () => {
    const patch: SettingsPatch & { appId?: string } = {}
    const appIdDraft = read(appIdDraftAtom).trim()
    const domain = read(domainDraftAtom).trim()
    const targetBot = read(targetBotDraftAtom).trim()
    const webhookUrl = read(webhookDraftAtom).trim()
    const allowedChatIds = read(allowedChatIdsDraftAtom).trim()
    const botRoutes = read(botRoutesDraftAtom).trim()
    const apps = resolvedApps(snap)

    if (apps.length > 1 && targetAppId) {
      const nextSnap = await plugin.request('bridge.upsertApp', {
        mode: 'edit',
        previousAppId: targetAppId,
        appId: appIdDraft || targetAppId,
        ...(domain ? { domain } : {}),
        ...(targetBot ? { targetBot } : {}),
        ...(webhookUrl ? { webhookUrl } : {}),
        allowedChatIds,
        ...(botRoutes ? { botRoutes } : {})
      })
      if (requestTimeoutSec !== undefined && requestTimeoutSec !== snap.requestTimeoutSec) {
        const withTimeout = await plugin.request('bridge.updateSettings', { requestTimeoutSec })
        set(snapshotAtom, withTimeout)
        set(timeoutDraftAtom, String(withTimeout.requestTimeoutSec))
      } else {
        set(snapshotAtom, nextSnap)
      }
      if (appIdDraft && appIdDraft !== targetAppId) {
        set(selectedAppIdAtom, appIdDraft)
        set(draftSyncedAppIdAtom, appIdDraft)
      }
    } else {
      if (appIdDraft) patch.appId = appIdDraft
      if (domain && domain !== snap.domain) patch.domain = domain
      if (targetBot) patch.targetBot = targetBot
      if (webhookUrl) patch.webhookUrl = webhookUrl
      if (allowedChatIds !== snap.allowedChatIds.join(', ')) patch.allowedChatIds = allowedChatIds
      if (botRoutes) patch.botRoutes = botRoutes
      if (requestTimeoutSec !== undefined) patch.requestTimeoutSec = requestTimeoutSec
      const nextSnap = await plugin.request('bridge.updateSettings', patch)
      set(snapshotAtom, nextSnap)
      set(timeoutDraftAtom, String(nextSnap.requestTimeoutSec))
    }

    if (webhookUrl) set(webhookDraftAtom, '')
    if (botRoutes) set(botRoutesDraftAtom, '')
    set(noticeAtom, {
      tone: 'success',
      text: '基础配置已保存到插件设置，凭证就绪后将自动连接。'
    })
  })
}

/** Group trigger / reply-mode toggles apply immediately (no separate save button). */
async function handleGroupSetting(
  snap: BridgeSnapshot,
  appId: string | undefined,
  patch: SettingsPatch,
  okText: string
): Promise<void> {
  await runAction('groupSetting', async () => {
    const nextSnap = await plugin.request('bridge.updateSettings', {
      ...patch,
      ...scopedTargetAppArg(snap, appId)
    })
    set(snapshotAtom, nextSnap)
    set(noticeAtom, { tone: 'success', text: okText })
  })
}

function mergeRegistration(registration: AppRegistrationSnapshot): void {
  const snap = read(snapshotAtom)
  if (snap) set(snapshotAtom, { ...snap, registration })
}

async function handleStartRegistration(options: {
  replaceExisting?: boolean
  replaceAppId?: string
  addNew?: boolean
  targetBot?: string
  quickAdd?: boolean
}): Promise<void> {
  await runAction('startRegistration', async () => {
    let payload: {
      replaceExisting?: boolean
      replaceAppId?: string
      addNew?: boolean
      targetBot?: string
      webhookUrl?: string
      allowedChatIds?: string
      copyOwnerFromAppId?: string
      inheritAllowedChatIds?: boolean
      inheritOwner?: boolean
    }
    if (options.quickAdd) {
      const targetBot = options.targetBot?.trim()
      payload = {
        addNew: true,
        ...(targetBot ? { targetBot } : {})
      }
      set(addingAppAtom, false)
    } else if (options.addNew) {
      const oneClickTarget = (options.targetBot ?? read(addOneClickTargetBotAtom)).trim()
      const oneClickWebhook = read(addOneClickWebhookAtom).trim()
      const oneClickChats = read(addOneClickChatsAtom).trim()
      const inheritChats = read(addInheritChatsAtom)
      const rawOneClickCopyOwner = read(addOneClickCopyOwnerAtom).trim()
      const copyOwnerFromAppId =
        rawOneClickCopyOwner &&
        rawOneClickCopyOwner !== AUTO_INHERIT_OWNER_OPTION &&
        rawOneClickCopyOwner !== INDEPENDENT_OWNER_OPTION
          ? rawOneClickCopyOwner
          : ''
      payload = {
        addNew: true,
        ...(oneClickTarget ? { targetBot: oneClickTarget } : {}),
        ...(oneClickWebhook ? { webhookUrl: oneClickWebhook } : {}),
        ...(oneClickChats
          ? { allowedChatIds: oneClickChats }
          : inheritChats
            ? {}
            : { inheritAllowedChatIds: false }),
        ...(copyOwnerFromAppId
          ? { copyOwnerFromAppId }
          : rawOneClickCopyOwner === INDEPENDENT_OWNER_OPTION
            ? { inheritOwner: false }
            : {})
      }
    } else if (options.replaceAppId) {
      payload = { replaceExisting: true, replaceAppId: options.replaceAppId }
    } else {
      payload = { replaceExisting: Boolean(options.replaceExisting) }
    }
    const registration = await plugin.request('bridge.startAppRegistration', payload)
    mergeRegistration(registration)
  })
}

async function handleCancelRegistration(): Promise<void> {
  await runAction('cancelRegistration', async () => {
    mergeRegistration(await plugin.request('bridge.cancelAppRegistration'))
  })
}

function handleDismissRegistration(finishedAt: number | undefined): void {
  set(registrationDismissedAtom, finishedAt ?? null)
}

async function handleOpenExternal(url: string): Promise<void> {
  try {
    const res = await shell.openExternal(url)
    if (!res.opened) {
      set(noticeAtom, { tone: 'warning', text: '没有打开浏览器，请复制下方链接手动打开。' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'warning',
      text: `无法打开浏览器（${err instanceof Error ? err.message : String(err)}），请复制下方链接手动打开。`
    })
  }
}

async function handleSaveWizardWebhook(snap: BridgeSnapshot, appId?: string): Promise<void> {
  const webhookUrl = read(wizardWebhookDraftAtom).trim()
  if (!/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: '请粘贴 Orca 自动化卡片上 Copy URL 得到的 https:// 地址。' })
    return
  }
  await runAction('saveWebhook', async () => {
    const nextSnap = await plugin.request('bridge.updateSettings', {
      webhookUrl,
      ...scopedTargetAppArg(snap, appId)
    })
    set(snapshotAtom, nextSnap)
    set(wizardWebhookDraftAtom, '')
    set(noticeAtom, { tone: 'success', text: 'Webhook URL 已保存到插件设置（面板只显示脱敏预览）。' })
  })
}

async function handleSaveInlineWebhook(app: BridgeAppSnapshot): Promise<void> {
  const drafts = read(inlineWebhooksAtom)
  const webhookUrl = (drafts[app.appId] ?? '').trim()
  if (!/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: '请粘贴有效的 https:// Webhook URL。' })
    return
  }
  await runAction(`inlineWebhook:${app.appId}`, async () => {
    const nextSnap = await plugin.request('bridge.upsertApp', {
      mode: 'edit',
      appId: app.appId,
      webhookUrl
    })
    set(snapshotAtom, nextSnap)
    const nextDrafts = { ...read(inlineWebhooksAtom) }
    delete nextDrafts[app.appId]
    set(inlineWebhooksAtom, nextDrafts)
    set(noticeAtom, { tone: 'success', text: `已保存 ${app.targetBot} 的 Webhook URL（仅展示脱敏预览）。` })
  })
}

async function handleAddManualApp(): Promise<void> {
  const appId = read(addManualAppIdAtom).trim()
  const appSecret = read(addManualSecretAtom).trim()
  const domain = read(addManualDomainAtom).trim() || 'https://open.feishu.cn'
  const targetBot = read(addManualTargetBotAtom).trim()
  const webhookUrl = read(addManualWebhookAtom).trim()
  const allowedChatIds = read(addManualChatsAtom).trim()
  const inheritChats = read(addInheritChatsAtom)
  const rawCopyOwner = read(addManualCopyOwnerAtom).trim()
  const copyOwnerFromAppId =
    rawCopyOwner &&
    rawCopyOwner !== AUTO_INHERIT_OWNER_OPTION &&
    rawCopyOwner !== INDEPENDENT_OWNER_OPTION
      ? rawCopyOwner
      : undefined

  if (!appId) {
    set(noticeAtom, { tone: 'warning', text: '请输入 Feishu App ID（如 cli_xxxx）。' })
    return
  }
  if (!appSecret) {
    set(noticeAtom, { tone: 'warning', text: '请输入 Feishu App Secret（将加密写入 secrets:own）。' })
    return
  }
  if (webhookUrl && !/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: 'Webhook URL 需为有效的 https:// 地址（或暂时留空稍后粘贴）。' })
    return
  }

  await runAction('addManualApp', async () => {
    const nextSnap = await plugin.request('bridge.upsertApp', {
      mode: 'add',
      appId,
      appSecret,
      domain,
      ...(targetBot ? { targetBot } : {}),
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(allowedChatIds
        ? { allowedChatIds }
        : inheritChats
          ? {}
          : { inheritAllowedChatIds: false }),
      ...(copyOwnerFromAppId
        ? { copyOwnerFromAppId }
        : rawCopyOwner === INDEPENDENT_OWNER_OPTION
          ? { inheritOwner: false }
          : {})
    })
    set(snapshotAtom, nextSnap)
    set(selectedAppIdAtom, appId)
    set(draftSyncedAppIdAtom, null)
    syncDraftsFromSnapshot(nextSnap)
    set(addingAppAtom, false)
    set(addManualAppIdAtom, '')
    set(addManualSecretAtom, '')
    set(addManualTargetBotAtom, '')
    set(addManualWebhookAtom, '')
    set(addManualChatsAtom, '')
    set(addInheritChatsAtom, true)
    set(addManualCopyOwnerAtom, AUTO_INHERIT_OWNER_OPTION)
    set(noticeAtom, { tone: 'success', text: `已添加飞书应用 ${appId}，正在连接长连接。` })
  })
}

async function handleDeleteApp(appId: string): Promise<void> {
  await runAction(`deleteApp:${appId}`, async () => {
    const nextSnap = await plugin.request('bridge.deleteApp', { appId })
    set(confirmDeleteAppIdAtom, null)
    if (read(requestFilterAppIdAtom) === appId) {
      set(requestFilterAppIdAtom, 'all')
    }
    set(snapshotAtom, nextSnap)
    set(draftSyncedAppIdAtom, null)
    syncDraftsFromSnapshot(nextSnap)
    set(noticeAtom, { tone: 'neutral', text: `已删除飞书应用 ${appId} 及其密钥和配对状态。` })
  })
}

async function handleRetryBotInfo(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction(`retryBotInfo:${appId ?? 'primary'}`, async () => {
    const res = await plugin.request('bridge.retryBotInfo', scopedAppArg(snap, appId))
    if (res.ok) {
      set(noticeAtom, {
        tone: 'success',
        text: `已获取 Bot Open ID（${res.botOpenId ?? 'ok'}），群聊 @机器人 已就绪。`
      })
    } else {
      set(noticeAtom, {
        tone: 'warning',
        text: `重试获取 Bot Open ID 未成功：${res.error ?? '请稍后重试'}`
      })
    }
    await refreshSnapshot()
  })
}

async function handleCopyOwnerFromApp(fromAppId: string, toAppId: string): Promise<void> {
  await runAction(`copyOwner:${toAppId}`, async () => {
    const nextSnap = await plugin.request('bridge.copyOwnerFromApp', { fromAppId, toAppId })
    set(snapshotAtom, nextSnap)
    set(noticeAtom, {
      tone: 'success',
      text: '已设置复用 Owner：请用该飞书账号私聊一次新机器人，核对通过即自动认主。'
    })
  })
}

async function handleSaveOwnerName(appId: string): Promise<void> {
  const ownerName = read(ownerNameDraftAtom).trim()
  await runAction(`ownerName:${appId}`, async () => {
    const nextSnap = await plugin.request('bridge.updateOwnerName', { appId, ownerName })
    set(snapshotAtom, nextSnap)
    set(noticeAtom, { tone: 'success', text: ownerName ? `已更新 Owner 备注名：${ownerName}` : '已清除 Owner 备注名。' })
  })
}

async function handleGeneratePairingCode(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction('generateCode', async () => {
    const res = await plugin.request('bridge.generatePairingCode', scopedAppArg(snap, appId))
    set(noticeAtom, {
      tone: 'success',
      text: `配对码已生成：${res.code}（10 分钟内有效），请私聊机器人发送 /pair ${res.code}。`
    })
    await refreshSnapshot()
  })
}

async function handleRevokePairing(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction('revokePairing', async () => {
    await plugin.request('bridge.revokePairing', scopedAppArg(snap, appId))
    set(noticeAtom, { tone: 'warning', text: '已核销当前 Owner 绑定与待配对码。' })
    await refreshSnapshot()
  })
}

async function handleReconnect(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction(`reconnect:${appId ?? 'all'}`, async () => {
    const res = await plugin.request('bridge.reconnect', scopedAppArg(snap, appId))
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: `飞书长连接状态：${res.state}` })
    } else {
      set(noticeAtom, { tone: 'danger', text: res.error ?? '重连失败' })
    }
    await refreshSnapshot()
  })
}

async function handleReconnectAll(): Promise<void> {
  await runAction('reconnectAll', async () => {
    const res = await plugin.request('bridge.reconnect')
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: '已重连所有已启用的飞书应用。' })
    } else {
      set(noticeAtom, { tone: 'warning', text: res.error ?? '部分应用重连失败，请查看各应用卡片。' })
    }
    await refreshSnapshot()
  })
}

async function handleDisconnect(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction(`disconnect:${appId ?? 'all'}`, async () => {
    await plugin.request('bridge.disconnect', scopedAppArg(snap, appId))
    set(noticeAtom, { tone: 'neutral', text: '已主动断开飞书长连接。' })
    await refreshSnapshot()
  })
}

async function handleDisconnectAll(): Promise<void> {
  await runAction('disconnectAll', async () => {
    await plugin.request('bridge.disconnect')
    set(noticeAtom, { tone: 'neutral', text: '已断开所有飞书长连接。' })
    await refreshSnapshot()
  })
}

function connectionTone(
  state: ConnectionState
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (state) {
    case 'connected':
      return 'success'
    case 'connecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function connectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Online'
    case 'connecting':
      return 'Connecting'
    case 'error':
      return 'Error'
    case 'offline':
      return 'Offline'
    case 'unconfigured':
      return 'Setup Required'
  }
}

function botInfoTone(status: BotInfoStatus, connState: ConnectionState): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ok') return 'success'
  if (status === 'retrying') return 'warning'
  if (status === 'error') return 'danger'
  return connState === 'connected' ? 'warning' : 'neutral'
}

function botInfoLabel(conn: ConnectionSnapshot): string {
  if (conn.botInfoStatus === 'ok' && conn.botOpenId) return `Bot ID: ${conn.botOpenId}`
  if (conn.botInfoStatus === 'retrying') return `Bot ID 重试中 (${conn.botInfoRetryCount})`
  if (conn.botInfoStatus === 'error') return `Bot ID 获取失败 (${conn.botInfoRetryCount})`
  if (conn.state === 'connected') return 'Bot ID 未获取'
  return 'Bot ID 待获取'
}

function aggregatedStatusBadge(snap: BridgeSnapshot): { tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; label: string } {
  const apps = resolvedApps(snap)
  if (apps.length <= 1) {
    return { tone: connectionTone(snap.connection.state), label: connectionLabel(snap.connection.state) }
  }
  const enabled = apps.filter((a) => a.enabled)
  const online = enabled.filter((a) => a.connection.state === 'connected').length
  const anyError = enabled.some((a) => a.connection.state === 'error')
  const anyBotIssue = enabled.some(
    (a) => a.connection.state === 'connected' && (a.connection.botInfoStatus === 'retrying' || a.connection.botInfoStatus === 'error')
  )
  const tone =
    online === enabled.length && enabled.length > 0
      ? anyBotIssue
        ? 'warning'
        : 'success'
      : online > 0
        ? 'warning'
        : anyError
          ? 'danger'
          : 'neutral'
  return { tone, label: `${online}/${enabled.length} Online` }
}

function requestTone(
  req: RequestSummary
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (req.outcome === 'completed') return 'success'
  if (req.outcome === 'timeout') return 'warning'
  if (req.outcome === 'failed' || req.status === 'failed') return 'danger'
  if (req.status === 'dispatched') return 'accent'
  return 'neutral'
}

function requestLabel(req: RequestSummary): string {
  if (req.kind === 'notify') {
    return req.outcome === 'failed' ? 'Failed' : 'Sent'
  }
  if (req.status === 'posted' && req.outcome) {
    return req.outcome === 'completed'
      ? 'Completed'
      : req.outcome === 'timeout'
        ? 'Timeout'
        : 'Failed'
  }
  return req.status
}

const MINIMAL_SCOPE_SUMMARY =
  'im:message、im:message:send_as_bot、im:message.p2p_msg:readonly、im:message.group_at_msg:readonly、im:message.reactions:write_only'

function registrationResultVisible(reg: AppRegistrationSnapshot): boolean {
  return (
    (reg.state === 'succeeded' || reg.state === 'failed' || reg.state === 'cancelled') &&
    (reg.finishedAt ?? null) !== read(registrationDismissedAtom)
  )
}

function renderRegistrationResult(
  reg: AppRegistrationSnapshot,
  retryOptions: {
    replaceExisting?: boolean
    replaceAppId?: string
    addNew?: boolean
    targetBot?: string
    quickAdd?: boolean
  },
  busy: string | null
): OrcaNode {
  if (reg.state === 'succeeded') {
    return (
      <Callout tone="success" icon="check" title="飞书机器人已创建">
        <Stack gap="xs">
          <Text size="sm">
            App ID <Code>{reg.appId ?? ''}</Code>（{reg.brand === 'lark' ? 'Lark' : '飞书'}
            {reg.targetBot ? ` · ${reg.targetBot}` : ''}）已写入配置，App Secret 已存入 Orca secrets:own，正在自动连接长连接。
          </Text>
          <Text size="sm">
            {reg.ownerPrebound
              ? '已记下创建者的飞书账号：你第一次私聊机器人时，只有账号核对一致才会自动认主，其他账号不会被认主。'
              : '没有拿到创建者账号，请用下方「生成配对码」，在私聊中发送 /pair <配对码> 认主。'}
          </Text>
          <Text size="xs" muted>
            如果机器人收不到消息：在开发者后台确认「事件与回调」的订阅方式是「长连接」且已添加 im.message.receive_v1，或打开
            {reg.followUpUrl ? <Link href={reg.followUpUrl}>补配置链接</Link> : '补配置链接'}
            一次补齐权限和事件；部分企业还需要管理员审核发布。
            {reg.consoleUrl ? <Link href={reg.consoleUrl}>打开开发者后台</Link> : null}
          </Text>
          <Row gap="xs">
            <Button size="sm" variant="outline" onPress={() => handleDismissRegistration(reg.finishedAt)}>
              知道了
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }
  return (
    <Callout
      tone={reg.state === 'cancelled' ? 'neutral' : 'danger'}
      icon={reg.state === 'cancelled' ? 'info' : 'error'}
      title={reg.state === 'cancelled' ? '已取消一键创建' : '一键创建没有完成'}
    >
      <Stack gap="xs">
        <Text size="sm">{reg.error ?? '一键创建没有完成。'}</Text>
        {reg.consoleUrl ? (
          <Text size="xs" muted>
            <Link href={reg.consoleUrl}>打开开发者后台</Link>
          </Text>
        ) : null}
        <Row gap="xs">
          <Button
            size="sm"
            disabled={busy !== null}
            onPress={() => void handleStartRegistration(retryOptions)}
          >
            重新一键创建
          </Button>
          <Button size="sm" variant="outline" onPress={() => handleDismissRegistration(reg.finishedAt)}>
            知道了
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function renderOneClickWaitingOrResult(
  reg: AppRegistrationSnapshot,
  retryOptions: {
    replaceExisting?: boolean
    replaceAppId?: string
    addNew?: boolean
    targetBot?: string
    quickAdd?: boolean
  },
  busy: string | null
): OrcaNode {
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  return (
    <Stack gap="xs">
      {waiting && reg.verificationUrl ? (
        <Callout tone="accent" icon="bot" title="等待在飞书中确认">
          <Stack gap="xs">
            <Text size="sm">
              {reg.targetBot
                ? `正在为「${reg.targetBot}」创建飞书机器人：在浏览器（已登录飞书）或飞书里打开确认页，核对应用名称和权限后点创建：`
                : '在浏览器（已登录飞书）或飞书里打开确认页，核对应用名称和权限后点创建：'}
            </Text>
            <Row gap="xs" wrap>
              <Button size="sm" icon="open-external" onPress={() => void handleOpenExternal(reg.verificationUrl!)}>
                在浏览器打开
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onPress={() => void handleCancelRegistration()}
              >
                取消
              </Button>
            </Row>
            <CodeView code={reg.verificationUrl} label="飞书确认链接" wrap />
            {reg.expiresAt ? (
              <Text size="xs" muted>
                链接 <RelativeTime at={reg.expiresAt} /> 失效，只能用一次；确认后这里会自动更新。
              </Text>
            ) : null}
            <Spinner label="等待飞书确认" labelHidden />
          </Stack>
        </Callout>
      ) : null}
      {registrationResultVisible(reg) ? renderRegistrationResult(reg, retryOptions, busy) : null}
    </Stack>
  )
}

function pairedOwnerOptions(
  apps: readonly BridgeAppSnapshot[]
): Array<{ value: string; label: string; disabled?: boolean }> {
  const pairedApps = apps.filter((a) => Boolean(a.ownerPairing.ownerOpenId))
  const hasAnyUnion = pairedApps.some((a) => Boolean(a.ownerPairing.ownerUnionId))
  return [
    {
      value: AUTO_INHERIT_OWNER_OPTION,
      label: hasAnyUnion
        ? '自动复用已有 Owner（推荐，通过 union_id 首聊自动认主）'
        : '自动复用已有 Owner（当前无已同步 union_id，将独立认主）'
    },
    { value: INDEPENDENT_OWNER_OPTION, label: '独立配对（不复用已有 Owner）' },
    ...pairedApps.map((a) =>
      a.ownerPairing.ownerUnionId
        ? {
            value: a.appId,
            label: `复用 ${a.targetBot} 的 Owner (${a.ownerPairing.ownerName || a.ownerPairing.ownerOpenId})`
          }
        : {
            value: a.appId,
            disabled: true,
            label: `复用 ${a.targetBot} 的 Owner（需先给 ${a.targetBot} 发一条消息同步 union_id）`
          }
    )
  ]
}

function getUnboundDiscoveredBots(snap: BridgeSnapshot): BotRouteSummary[] {
  const apps = resolvedApps(snap)
  const boundKeys = new Set(apps.map((a) => normalizeBotNameKey(a.targetBot)).filter(Boolean))
  const merged = new Map<string, BotRouteSummary>()

  const addCandidates = (list: readonly BotRouteSummary[] | undefined) => {
    if (!list) return
    for (const r of list) {
      const name = r.name.trim()
      const key = normalizeBotNameKey(name)
      if (!key || boundKeys.has(key)) continue
      const prev = merged.get(key)
      if (!prev) {
        merged.set(key, {
          name,
          webhookConfigured: r.webhookConfigured,
          webhookUrlPreview: r.webhookUrlPreview,
          isDefault: r.isDefault
        })
      } else {
        merged.set(key, {
          name: prev.name,
          webhookConfigured: prev.webhookConfigured || r.webhookConfigured,
          webhookUrlPreview: prev.webhookUrlPreview || r.webhookUrlPreview,
          isDefault: prev.isDefault || r.isDefault
        })
      }
    }
  }

  addCandidates(snap.discoveredBotRoutes)
  addCandidates(snap.routes)
  for (const app of apps) {
    addCandidates(app.routes)
  }
  return Array.from(merged.values())
}

function renderAddMoreBotsCard(
  snap: BridgeSnapshot,
  busy: string | null,
  showRegistrationHere: boolean
): OrcaNode {
  const unboundBots = getUnboundDiscoveredBots(snap)
  const reg = snap.registration
  const waitingAny = reg.state === 'waiting' && Boolean(reg.verificationUrl)

  return (
    <Card
      title={
        unboundBots.length > 0
          ? `添加更多 Bot 飞书应用（${unboundBots.length} 个待创建）`
          : '添加更多 Bot 飞书应用'
      }
      description="每个 Orca Bot 绑定独立飞书机器人；新增时自动继承已有 Webhook、白名单群与 Owner"
    >
      <Stack gap="sm">
        {showRegistrationHere
          ? renderOneClickWaitingOrResult(
              reg,
              { addNew: true, targetBot: reg.targetBot, quickAdd: Boolean(reg.targetBot) },
              busy
            )
          : null}
        {unboundBots.length > 0 ? (
          <Stack gap="xs">
            {unboundBots.map((bot) => (
              <Box key={bot.name} border radius="md" padding="sm">
                <Row justify="between" align="center" wrap gap="xs">
                  <Stack gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Text weight="semibold" size="sm">
                        {bot.name}
                      </Text>
                      <Badge tone={bot.webhookConfigured ? 'success' : 'neutral'}>
                        {bot.webhookConfigured ? '已自动匹配 Webhook' : '待配置 Webhook'}
                      </Badge>
                    </Row>
                    <Text size="xs" muted>
                      {bot.webhookConfigured
                        ? `Webhook ${bot.webhookUrlPreview} · 将自动继承白名单群与 Owner`
                        : '创建后可在应用卡片粘贴 Webhook URL · 将自动继承白名单群与 Owner'}
                    </Text>
                  </Stack>
                  <Row gap="xs" wrap>
                    <Button
                      size="sm"
                      variant="solid"
                      icon="rocket"
                      disabled={busy !== null || waitingAny}
                      onPress={() =>
                        void handleStartRegistration({
                          addNew: true,
                          targetBot: bot.name,
                          quickAdd: true
                        })
                      }
                    >
                      一键创建
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy !== null}
                      onPress={() => {
                        set(addManualTargetBotAtom, bot.name)
                        set(addTabAtom, 'manual')
                        set(addingAppAtom, true)
                      }}
                    >
                      手动填凭证
                    </Button>
                  </Row>
                </Row>
              </Box>
            ))}
          </Stack>
        ) : (
          <Text size="xs" muted>
            需要为新的 Orca Bot 接入飞书吗？点击下方按钮一键新建或手动绑定独立飞书应用。
          </Text>
        )}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            variant={unboundBots.length === 0 ? 'solid' : 'outline'}
            icon="add"
            disabled={busy !== null}
            onPress={() => {
              set(addTabAtom, 'oneclick')
              set(addingAppAtom, true)
            }}
          >
            添加自定义 Bot
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="wrench"
            disabled={busy !== null}
            onPress={() => {
              set(addTabAtom, 'manual')
              set(addingAppAtom, true)
            }}
          >
            手动填写 App ID / Secret
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function renderAddAppCard(snap: BridgeSnapshot, busy: string | null, isInitialEmpty: boolean): OrcaNode {
  const apps = resolvedApps(snap)
  const reg = snap.registration
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  const ownerOptions = pairedOwnerOptions(apps)
  const useAddNew = apps.length > 0

  return (
    <Card
      title={isInitialEmpty ? '一键创建飞书机器人' : '添加飞书应用（1 个飞书机器人 ↔ 1 个 Orca Bot）'}
      description="在飞书里确认一次自动新建应用，或手动输入现有应用的 App ID 与 Secret"
    >
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text size="xs" muted>
            支持为每个 Orca Bot 绑定独立飞书机器人，共用本地 MCP 回传服务且零串台。
          </Text>
          {!isInitialEmpty && !waiting ? (
            <Button size="xs" variant="ghost" onPress={() => set(addingAppAtom, false)}>
              收起
            </Button>
          ) : null}
        </Row>

        <Tabs
          label="添加方式"
          value={read(addTabAtom)}
          onChange={(v) => set(addTabAtom, v === 'manual' ? 'manual' : 'oneclick')}
        >
          <Tab value="oneclick" label="一键创建" icon="rocket">
            <Stack gap="sm">
              {renderOneClickWaitingOrResult(reg, useAddNew ? { addNew: true } : { replaceExisting: false }, busy)}
              {!waiting ? (
                <Stack gap="xs">
                  <Text size="xs" muted>
                    只申请插件用到的权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。需要你在飞书里确认一次，企业可能还要管理员审核。
                  </Text>
                  {useAddNew ? (
                    <Stack gap="xs">
                      <Input
                        label="Target Orca Bot"
                        placeholder="例如：Coder / 开发专家（将自动匹配已有 Webhook 路由）"
                        value={read(addOneClickTargetBotAtom)}
                        onChange={(v) => set(addOneClickTargetBotAtom, v)}
                      />
                      <Input
                        label="Orca Bot Webhook URL（可选）"
                        type="password"
                        placeholder="留空时自动按 Bot 名称从已有路由匹配；也可手动粘贴"
                        value={read(addOneClickWebhookAtom)}
                        onChange={(v) => set(addOneClickWebhookAtom, v)}
                      />
                      <Input
                        label="白名单群 Chat IDs（可选）"
                        placeholder={
                          read(addInheritChatsAtom)
                            ? '留空将自动继承现有白名单群配置'
                            : 'oc_xxxx, oc_yyyy'
                        }
                        value={read(addOneClickChatsAtom)}
                        onChange={(v) => set(addOneClickChatsAtom, v)}
                      />
                      <Switch
                        label="未填写时自动继承现有白名单群"
                        checked={read(addInheritChatsAtom)}
                        disabled={busy !== null}
                        onChange={(checked) => set(addInheritChatsAtom, checked)}
                      />
                      {ownerOptions.length > 2 ? (
                        <Select
                          label="Owner 认主方式"
                          value={read(addOneClickCopyOwnerAtom)}
                          options={ownerOptions}
                          onChange={(v) => set(addOneClickCopyOwnerAtom, v)}
                        />
                      ) : null}
                    </Stack>
                  ) : null}
                  <Row gap="xs">
                    <Button
                      size="sm"
                      variant="solid"
                      icon="rocket"
                      disabled={busy !== null}
                      onPress={() => void handleStartRegistration(useAddNew ? { addNew: true } : { replaceExisting: false })}
                    >
                      {useAddNew ? '一键创建新飞书机器人' : '一键创建飞书机器人'}
                    </Button>
                  </Row>
                </Stack>
              ) : null}
            </Stack>
          </Tab>

          <Tab value="manual" label="手动添加" icon="wrench">
            <Stack gap="xs">
              <Input
                label="新应用 App ID"
                placeholder="cli_xxxxxxxxxxxx"
                value={read(addManualAppIdAtom)}
                onChange={(v) => set(addManualAppIdAtom, v)}
              />
              <Input
                label="新应用 App Secret"
                type="password"
                placeholder="加密写入 Orca secrets:own"
                value={read(addManualSecretAtom)}
                onChange={(v) => set(addManualSecretAtom, v)}
              />
              <Select
                label="Open API 域名"
                value={read(addManualDomainAtom)}
                options={[
                  { value: 'https://open.feishu.cn', label: '飞书 (open.feishu.cn)' },
                  { value: 'https://open.larksuite.com', label: 'Lark 国际版 (open.larksuite.com)' }
                ]}
                onChange={(v) => set(addManualDomainAtom, v)}
              />
              <Input
                label="新应用 Target Orca Bot"
                placeholder="例如：Coder / 开发专家"
                value={read(addManualTargetBotAtom)}
                onChange={(v) => set(addManualTargetBotAtom, v)}
              />
              <Input
                label="新应用 Webhook URL（可选）"
                type="password"
                placeholder="留空将按 Bot 名称从已有路由自动匹配"
                value={read(addManualWebhookAtom)}
                onChange={(v) => set(addManualWebhookAtom, v)}
              />
              <Input
                label="新应用白名单群 Chat IDs（可选）"
                placeholder={
                  read(addInheritChatsAtom)
                    ? '留空将自动继承现有白名单群配置'
                    : 'oc_xxxx, oc_yyyy'
                }
                value={read(addManualChatsAtom)}
                onChange={(v) => set(addManualChatsAtom, v)}
              />
              {useAddNew ? (
                <Switch
                  label="未填写时自动继承现有白名单群"
                  checked={read(addInheritChatsAtom)}
                  disabled={busy !== null}
                  onChange={(checked) => set(addInheritChatsAtom, checked)}
                />
              ) : null}
              {ownerOptions.length > 2 ? (
                <Select
                  label="Owner 认主方式"
                  value={read(addManualCopyOwnerAtom)}
                  options={ownerOptions}
                  onChange={(v) => set(addManualCopyOwnerAtom, v)}
                />
              ) : null}
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="solid"
                  icon="add"
                  disabled={busy !== null}
                  onPress={() => void handleAddManualApp()}
                >
                  添加并连接
                </Button>
              </Row>
            </Stack>
          </Tab>
        </Tabs>
      </Stack>
    </Card>
  )
}

function renderOneClickReplaceCard(
  snap: BridgeSnapshot,
  selected: BridgeAppSnapshot,
  busy: string | null,
  showResultHere = true
): OrcaNode {
  const reg = snap.registration
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  const replaceRegActive =
    showResultHere && (waiting || registrationResultVisible(reg))
  const isOpen = replaceRegActive || read(replaceDisclosureOpenAtom)
  const retryOpts = { replaceExisting: true, replaceAppId: selected.appId }
  return (
    <Card
      title="替换当前应用凭证（高级）"
      description={`替换当前选中的 ${selected.targetBot} (${selected.appId}) 的飞书应用与凭证`}
    >
      <Stack gap="sm">
        <Text size="xs" muted>
          上方「添加更多 Bot 飞书应用」可为其他 Orca Bot 单独新建机器人；此处仅用于覆盖当前应用的 App ID 与 Secret。
        </Text>
        <Collapsible
          title="展开：一键新建并替换当前飞书应用"
          open={isOpen}
          onChange={(next) => set(replaceDisclosureOpenAtom, next)}
        >
          <Stack gap="sm">
            {showResultHere ? renderOneClickWaitingOrResult(reg, retryOpts, busy) : null}
            {!waiting ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  只申请插件用到的权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。改用一键新建的应用会替换当前 App ID / Secret，并重置该应用的 Owner 认主。
                </Text>
                <Row gap="xs">
                  <Button
                    size="sm"
                    variant="outline"
                    tone="warning"
                    disabled={busy !== null}
                    onPress={() => void handleStartRegistration(retryOpts)}
                  >
                    一键新建并替换当前应用
                  </Button>
                </Row>
              </Stack>
            ) : null}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function renderAppCard(
  snap: BridgeSnapshot,
  app: BridgeAppSnapshot,
  isSelected: boolean,
  busy: string | null
): OrcaNode {
  const conn = app.connection
  const owner = app.ownerPairing
  const confirmingDelete = read(confirmDeleteAppIdAtom) === app.appId
  const inlineDraft = read(inlineWebhooksAtom)[app.appId] ?? ''
  const botInfoNeedsAttention = conn.botInfoStatus === 'retrying' || conn.botInfoStatus === 'error'
  const showQuickPaste = !app.webhookConfigured

  return (
    <Box key={app.appId} border={isSelected ? 'accent' : true} radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center" wrap>
            <Text weight="semibold" size="sm">
              {app.targetBot}
            </Text>
            <Code>{app.appId}</Code>
            {app.legacyPrimary ? <Badge tone="neutral">主应用</Badge> : null}
          </Row>
          <Row gap="xs" align="center">
            <Badge tone={connectionTone(conn.state)}>{connectionLabel(conn.state)}</Badge>
          </Row>
        </Row>

        <Row gap="xs" align="center" wrap>
          <Badge tone={botInfoTone(conn.botInfoStatus, conn.state)}>{botInfoLabel(conn)}</Badge>
          <Badge tone={owner.ownerOpenId ? 'success' : owner.expectedOwnerOpenId || owner.expectedOwnerUnionId ? 'accent' : 'warning'}>
            {owner.ownerOpenId
              ? owner.ownerName
                ? `Owner: ${owner.ownerName}`
                : `Owner: ${owner.ownerOpenId}`
              : owner.expectedOwnerOpenId || owner.expectedOwnerUnionId
                ? 'Awaiting First DM'
                : 'Unpaired'}
          </Badge>
          <Badge tone={app.webhookConfigured ? 'success' : 'warning'}>
            {app.webhookConfigured ? `Webhook: ${app.webhookUrlPreview}` : 'Webhook 未配置'}
          </Badge>
          <Badge tone="neutral">{`白名单群 ${app.allowedChatIds.length}`}</Badge>
          {app.routes.length > 1 ? <Badge tone="accent">{`+${app.routes.length - 1} 路由`}</Badge> : null}
        </Row>

        {botInfoNeedsAttention ? (
          <Callout
            tone={conn.botInfoStatus === 'error' ? 'danger' : 'warning'}
            icon="warning"
            title="Bot Open ID 获取异常"
          >
            <Stack gap="xs">
              <Text size="xs">
                {conn.botInfoError ?? 'bot/v3/info 请求超时或失败，正在自动重试。'}
                {conn.botInfoRetryCount > 0 ? `（已重试 ${conn.botInfoRetryCount} 次）` : ''}
              </Text>
              {conn.botInfoLastAttemptAt ? (
                <Text size="xs" muted>
                  最近尝试：<RelativeTime at={conn.botInfoLastAttemptAt} /> · 获取成功前群聊 @机器人 暂不可用，私聊正常。
                </Text>
              ) : null}
              <Row gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={busy !== null}
                  onPress={() => void handleRetryBotInfo(snap, app.appId)}
                >
                  重试 Bot ID
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : null}

        {conn.error ? (
          <Callout tone="danger" icon="error" title="连接异常">
            <Text size="xs">{conn.error}</Text>
          </Callout>
        ) : null}

        {showQuickPaste ? (
          <Row gap="xs" align="end">
            <Box grow>
              <Input
                label={`快速粘贴 ${app.targetBot} Webhook URL`}
                type="password"
                placeholder="粘贴该 Bot 自动化卡片的 Copy URL"
                value={inlineDraft}
                onChange={(val) =>
                  set(inlineWebhooksAtom, { ...read(inlineWebhooksAtom), [app.appId]: val })
                }
                onSubmit={() => void handleSaveInlineWebhook(app)}
              />
            </Box>
            <Button
              size="sm"
              variant="solid"
              disabled={busy !== null}
              onPress={() => void handleSaveInlineWebhook(app)}
            >
              保存
            </Button>
          </Row>
        ) : null}

        <Row gap="xs" wrap align="center" justify="between">
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant={isSelected ? 'solid' : 'outline'}
              onPress={() => selectApp(app, snap)}
            >
              {isSelected ? '当前管理' : '管理'}
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={busy !== null}
              onPress={() => void handleReconnect(snap, app.appId)}
            >
              Reconnect
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon="stop"
              disabled={busy !== null || conn.state === 'offline' || conn.state === 'unconfigured'}
              onPress={() => void handleDisconnect(snap, app.appId)}
            >
              Disconnect
            </Button>
          </Row>

          {confirmingDelete ? (
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                disabled={busy !== null}
                onPress={() => void handleDeleteApp(app.appId)}
              >
                确认删除
              </Button>
              <Button size="xs" variant="ghost" onPress={() => set(confirmDeleteAppIdAtom, null)}>
                取消
              </Button>
            </Row>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              disabled={busy !== null}
              onPress={() => set(confirmDeleteAppIdAtom, app.appId)}
            >
              删除
            </Button>
          )}
        </Row>
      </Stack>
    </Box>
  )
}

function renderSetupWizard(snap: BridgeSnapshot, app: BridgeAppSnapshot | undefined, busy: string | null): OrcaNode {
  const targetApp: Pick<
    BridgeAppSnapshot,
    'appId' | 'targetBot' | 'hasAppSecret' | 'connection' | 'webhookConfigured' | 'webhookUrlPreview' | 'ownerPairing'
  > = app ?? {
    appId: snap.appId,
    targetBot: snap.targetBot,
    hasAppSecret: snap.hasAppSecret,
    connection: snap.connection,
    webhookConfigured: snap.webhookConfigured,
    webhookUrlPreview: snap.webhookUrlPreview,
    ownerPairing: snap.ownerPairing
  }
  const steps = buildAppSetupChecklist(targetApp, snap.setup)
  const remaining = steps.filter((step) => !step.done).length
  const mcpDone = steps.some((step) => step.id === 'mcp' && step.done)
  const webhookDone = targetApp.webhookConfigured
  const setupInfo = snap.setup
  return (
    <Card
      title={`接入向导 (${targetApp.targetBot})`}
      description={remaining === 0 ? '全部完成，可以在飞书里聊了' : `还差 ${remaining} 项：插件做不了的两步给出了现成命令`}
    >
      <Stack gap="sm">
        <List label="接入检查清单">
          {steps.map((step) => (
            <ListItem
              key={step.id}
              icon={step.done ? 'check' : 'warning'}
              title={step.label}
              description={step.hint}
            >
              <Badge tone={step.done ? 'success' : 'warning'}>{step.done ? '完成' : '待完成'}</Badge>
            </ListItem>
          ))}
        </List>
        <Collapsible title="第 2 步：给 Bot 挂回传工具（一次性，所有 Bot 共用）" defaultOpen={!mcpDone}>
          <Stack gap="xs">
            <Text size="xs" muted>
              在终端执行（插件目录和 Bot 名已填好）：
            </Text>
            <CodeView
              code={buildMcpToolCommand(setupInfo.mcpBridgePath, targetApp.targetBot)}
              language="bash"
              label="挂载 MCP 工具命令"
              wrap
            />
            {setupInfo.pluginDir ? (
              <Text size="xs" muted>
                插件目录：<Code>{setupInfo.pluginDir}</Code>
              </Text>
            ) : (
              <Callout tone="warning" icon="warning" title="没能确认插件安装目录">
                <Text size="xs">
                  命令里用了占位符 &lt;PLUGIN_DIR&gt;，请换成插件的安装目录（里面有 scripts/mcp-bridge.mjs 和 orca-plugin.json）。
                </Text>
              </Callout>
            )}
            <Text size="xs" muted>
              执行后，Bot 下次运行时 MCP 工具会自动上报，清单里的「MCP 工具」会变成完成。
            </Text>
          </Stack>
        </Collapsible>
        <Collapsible title="第 3 步：创建 webhook 自动化并粘贴 URL（一次性）" defaultOpen={!webhookDone}>
          <Stack gap="xs">
            <Text size="xs" muted>
              在终端执行，给 {targetApp.targetBot} 建一条 webhook.call 自动化：
            </Text>
            <CodeView code={buildAutomationCommand(targetApp.targetBot)} language="bash" label="创建自动化命令" wrap />
            <Text size="xs" muted>
              然后在 Orca 里打开这条自动化的卡片，点 Copy URL，粘贴到这里。Orca 没有命令能打印这个 URL，只能手动复制。
            </Text>
            <Input
              label="粘贴 Webhook URL"
              type="password"
              placeholder={webhookDone ? `已配置（${targetApp.webhookUrlPreview}），粘贴新地址可替换` : 'https://…'}
              value={read(wizardWebhookDraftAtom)}
              onChange={(val) => set(wizardWebhookDraftAtom, val)}
              onSubmit={() => void handleSaveWizardWebhook(snap, targetApp.appId || undefined)}
            />
            <Row gap="xs">
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onPress={() => void handleSaveWizardWebhook(snap, targetApp.appId || undefined)}
              >
                保存 Webhook URL
              </Button>
            </Row>
          </Stack>
        </Collapsible>
        <Text size="xs" muted>
          最后私聊机器人发一句话：一键创建或复用 Owner 核对一致会自动认主；否则在「Owner 认主配对」里生成配对码并发送 /pair。
        </Text>
      </Stack>
    </Card>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.snapshot', (snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
      syncDraftsFromSnapshot(snap)
    })
  )
  void refreshSnapshot()
}

export default function LarkBotPanel() {
  const loading = read(loadingAtom)
  const snap = read(snapshotAtom)
  const busy = read(busyActionAtom)
  const notice = read(noticeAtom)

  if (loading && !snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Loading Lark Bot Bridge status" />
        <Text muted size="sm">
          正在连接插件 Worker…
        </Text>
      </Stack>
    )
  }

  if (!snap) {
    return (
      <EmptyState
        icon="warning"
        title="无法获取桥接状态"
        description={notice?.text ?? '请稍后重试或重新加载插件。'}
      >
        <Button icon="refresh" onPress={() => void refreshSnapshot()}>
          重试
        </Button>
      </EmptyState>
    )
  }

  const apps = resolvedApps(snap)
  const selected = getSelectedApp(snap)
  const conn = selected?.connection ?? snap.connection
  const owner = selected?.ownerPairing ?? snap.ownerPairing
  const targetBot = selected?.targetBot ?? snap.targetBot
  const appId = selected?.appId ?? snap.appId
  const hasAppSecret = selected?.hasAppSecret ?? snap.hasAppSecret
  const webhookConfigured = selected?.webhookConfigured ?? snap.webhookConfigured
  const webhookUrlPreview = selected?.webhookUrlPreview ?? snap.webhookUrlPreview
  const routes = selected?.routes ?? snap.routes
  const allowGroupPrefixWithoutMention =
    selected?.allowGroupPrefixWithoutMention ?? snap.allowGroupPrefixWithoutMention
  const groupReplyMode = selected?.groupReplyMode ?? snap.groupReplyMode
  const pendingCode = owner.pendingCode
  const expectedOwner = !owner.ownerOpenId ? owner.expectedOwnerOpenId ?? owner.expectedOwnerUnionId : undefined
  const configured = Boolean(appId && hasAppSecret)
  const headerBadge = aggregatedStatusBadge(snap)
  const isAddRegistration =
    snap.registration.mode === 'add' || (!snap.registration.mode && !snap.registration.targetAppId)
  const showAddCard = apps.length === 0 || read(addingAppAtom)
  const addMoreRegistrationVisible =
    apps.length > 0 &&
    !showAddCard &&
    isAddRegistration &&
    ((snap.registration.state === 'waiting' && Boolean(snap.registration.verificationUrl)) ||
      registrationResultVisible(snap.registration))
  const copyCandidates = apps.filter((a) => a.appId !== appId && Boolean(a.ownerPairing.ownerOpenId))
  const rawFilterAppId = read(requestFilterAppIdAtom)
  const filterAppId =
    rawFilterAppId === 'all' || apps.some((a) => a.appId === rawFilterAppId) ? rawFilterAppId : 'all'
  const filteredRequests =
    filterAppId === 'all'
      ? snap.recentRequests
      : snap.recentRequests.filter((r) => r.appId === filterAppId)
  const appLabelById = new Map(apps.map((a) => [a.appId, a.targetBot]))

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Lark Bot</Heading>
          <Badge tone={headerBadge.tone}>{headerBadge.label}</Badge>
        </Row>
        {apps.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            icon="add"
            disabled={busy !== null}
            onPress={() => set(addingAppAtom, !read(addingAppAtom))}
          >
            {read(addingAppAtom) ? '收起添加' : '添加应用'}
          </Button>
        ) : null}
      </Row>

      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'info'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}

      {apps.length > 0 ? (
        <Card
          title={`飞书应用列表 (${apps.length})`}
          description="每个飞书自建应用独立长连接，1 对 1 绑定本机 Orca Bot（点击「管理」编辑详情）"
        >
          <Stack gap="sm">
            {apps.length > 1 ? (
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={busy !== null}
                  onPress={() => void handleReconnectAll()}
                >
                  全部重连
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="stop"
                  disabled={busy !== null}
                  onPress={() => void handleDisconnectAll()}
                >
                  全部断开
                </Button>
              </Row>
            ) : null}
            {apps.map((app) => renderAppCard(snap, app, app.appId === selected?.appId, busy))}
          </Stack>
        </Card>
      ) : null}

      {apps.length > 0 ? renderAddMoreBotsCard(snap, busy, addMoreRegistrationVisible) : null}

      {showAddCard ? renderAddAppCard(snap, busy, apps.length === 0) : null}

      {renderSetupWizard(snap, selected, busy)}

      <Card
        title={selected ? `连接与目标 Bot (${targetBot})` : '连接与目标 Bot'}
        description="飞书官方长连接（免公网域名）+ /<BotName> 次要路径路由"
      >
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              默认 Orca Bot
            </Text>
            <Badge tone="accent">{targetBot}</Badge>
          </Row>
          <Row justify="between" align="center">
            <Text size="sm" muted>
              Bot Open ID 状态
            </Text>
            <Row gap="xs" align="center">
              <Badge tone={botInfoTone(conn.botInfoStatus, conn.state)}>{botInfoLabel(conn)}</Badge>
              {conn.botInfoStatus === 'retrying' || conn.botInfoStatus === 'error' ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={busy !== null}
                  onPress={() => void handleRetryBotInfo(snap, appId || undefined)}
                >
                  重试
                </Button>
              ) : null}
            </Row>
          </Row>
          <Row justify="between" align="center">
            <Text size="sm" muted>
              Webhook 通道
            </Text>
            <Badge tone={webhookConfigured ? 'success' : 'warning'}>
              {webhookConfigured ? 'Configured' : 'Not Set'}
            </Badge>
          </Row>
          <Row justify="between" align="center" wrap>
            <Text size="sm" muted>
              已配置路由 ({routes.length})
            </Text>
            <Row gap="xs" wrap>
              {routes.map((route) => (
                <Badge key={route.name} tone={route.webhookConfigured ? 'success' : 'warning'}>
                  {`/${route.name}`}
                </Badge>
              ))}
            </Row>
          </Row>
          <Text size="xs" muted>
            白名单群请使用 <Code>{`@${targetBot} <需求>`}</Code> 或{' '}
            <Code>{`@机器人 /${targetBot} <需求>`}</Code>
            {allowGroupPrefixWithoutMention ? '（Owner 可省略 @机器人）' : ''}；私聊默认直通。
          </Text>
          <Row justify="between" align="center">
            <Text size="sm" muted>
              传输模式 / 回调服务
            </Text>
            <Text size="xs" muted>
              {conn.transportKind} · {conn.callbackUrl ? 'Loopback Ready' : 'Idle'}
            </Text>
          </Row>
          {conn.lastEventAt ? (
            <Row justify="between" align="center">
              <Text size="sm" muted>
                最近入站事件
              </Text>
              <RelativeTime at={conn.lastEventAt} muted />
            </Row>
          ) : null}
          {conn.error ? (
            <Callout tone="danger" icon="error" title="连接异常">
              <Text size="xs">{conn.error}</Text>
            </Callout>
          ) : null}
          <Row gap="xs">
            <Button
              size="sm"
              icon="refresh"
              disabled={busy !== null}
              onPress={() => void handleReconnect(snap, appId || undefined)}
            >
              Reconnect
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon="stop"
              disabled={busy !== null || conn.state === 'offline' || conn.state === 'unconfigured'}
              onPress={() => void handleDisconnect(snap, appId || undefined)}
            >
              Disconnect
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="群聊触发与回复" description="仅对当前应用白名单群生效；私聊行为不受影响">
        <Stack gap="sm">
          <Switch
            label="Owner 免 @机器人 直接 /<BotName> 触发"
            checked={allowGroupPrefixWithoutMention}
            disabled={busy !== null}
            onChange={(checked) =>
              void handleGroupSetting(
                snap,
                appId || undefined,
                { allowGroupPrefixWithoutMention: checked },
                checked ? '已开启：白名单群内 Owner 可直接发送 /<BotName> 触发。' : '已关闭：白名单群需 @机器人 触发。'
              )
            }
          />
          <Text size="xs" muted>
            需飞书敏感权限 <Code>im:message.group_msg</Code>（接收群内全部消息）；非 Owner 未 @ 的消息一律静默忽略。
          </Text>
          <Select
            label="群聊回复方式"
            value={groupReplyMode}
            disabled={busy !== null}
            options={[
              { value: 'in-place', label: '群内回复（默认）' },
              { value: 'owner-dm', label: '私密回复到 Owner 私聊' }
            ]}
            onChange={(value) => {
              if (!isGroupReplyMode(value) || value === groupReplyMode) return
              void handleGroupSetting(
                snap,
                appId || undefined,
                { groupReplyMode: value },
                value === 'owner-dm' ? '群聊请求的进度与结果将私信给 Owner。' : '群聊请求将在群内回复。'
              )
            }}
          />
          <Text size="xs" muted>
            私密回复时群内不加表情、不发卡片；私聊卡片附带「回到来源群聊」跳转按钮。
          </Text>
          <Text size="xs" muted>
            群聊「引用消息」上下文同样依赖 <Code>im:message.group_msg</Code>：仅开通 @ 消息权限时，引用内容降级为一行提示；私聊引用与合并转发不受影响。
          </Text>
        </Stack>
      </Card>

      <Card title="Owner 认主配对" description="每个飞书应用独立配对或一键复用已有应用的 Owner，未配对前不会唤醒本机 Bot">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              Owner 绑定状态
            </Text>
            <Badge tone={owner.ownerOpenId ? 'success' : expectedOwner ? 'accent' : 'warning'}>
              {owner.ownerOpenId ? 'Paired' : expectedOwner ? 'Awaiting First DM' : 'Unpaired'}
            </Badge>
          </Row>
          {expectedOwner ? (
            <Text size="xs" muted>
              {owner.copiedFromAppId
                ? `已复用来自 ${owner.copiedFromAppId} 的 Owner 身份（${expectedOwner}）：Owner 第一次私聊本机器人核对一致后即自动认主。`
                : `一键创建者 open_id：${expectedOwner}。只有该账号第一次私聊机器人时才会自动认主，此前不算已认主。`}
            </Text>
          ) : null}
          {expectedOwner && owner.expectedOwnerMismatchAt ? (
            <Callout tone="warning" icon="warning" title="私聊账号与预绑定 Owner 不一致">
              <Text size="xs">
                <RelativeTime at={owner.expectedOwnerMismatchAt} /> 有其他飞书账号私聊了机器人，已保持未认主。如需绑定该账号，请点「生成配对码」，再在私聊里发送 /pair 配对码。
              </Text>
            </Callout>
          ) : null}
          {owner.ownerOpenId ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                Owner open_id（已脱敏）: <Code>{owner.ownerOpenId}</Code>
                {owner.ownerName ? ` · 备注：${owner.ownerName}` : ''}
              </Text>
              {owner.pairedAt ? (
                <Text size="xs" muted>
                  配对时间：<RelativeTime at={owner.pairedAt} muted />
                </Text>
              ) : null}
            </Stack>
          ) : null}
          {!owner.ownerOpenId && copyCandidates.length > 0 && appId ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                快速复用已有应用的 Owner（通过同租户 union_id 核对首条私聊自动认主）：
              </Text>
              <Row gap="xs" wrap>
                {copyCandidates.map((src) => {
                  const hasUnion = Boolean(src.ownerPairing.ownerUnionId)
                  return (
                    <Button
                      key={src.appId}
                      size="xs"
                      variant="outline"
                      disabled={busy !== null || !hasUnion}
                      onPress={() => void handleCopyOwnerFromApp(src.appId, appId)}
                    >
                      {hasUnion ? `复用 ${src.targetBot} 的 Owner` : `复用 ${src.targetBot} 的 Owner（待同步 union_id）`}
                    </Button>
                  )
                })}
              </Row>
              {copyCandidates.some((src) => !src.ownerPairing.ownerUnionId) ? (
                <Text size="xs" muted>
                  若源应用按钮为「待同步 union_id」，请先用 Owner 账号向该机器人发一条消息以同步 union_id，或直接使用下方配对码。
                </Text>
              ) : null}
            </Stack>
          ) : null}
          {owner.ownerOpenId && appId ? (
            <Row gap="xs" align="end">
              <Box grow>
                <Input
                  label="Owner 备注名称（可选）"
                  placeholder="例如：张三"
                  value={read(ownerNameDraftAtom)}
                  onChange={(v) => set(ownerNameDraftAtom, v)}
                  onSubmit={() => void handleSaveOwnerName(appId)}
                />
              </Box>
              <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveOwnerName(appId)}>
                保存备注
              </Button>
            </Row>
          ) : null}
          {pendingCode ? (
            <Callout tone="accent" icon="bot" title="当前 6 位配对码">
              <Stack gap="xs">
                <Text size="sm" weight="semibold">
                  <Code>{pendingCode.code}</Code>
                </Text>
                <Text size="xs" muted>
                  私聊机器人发送 <Code>{`/pair ${pendingCode.code}`}</Code>（剩余尝试{' '}
                  {pendingCode.maxAttempts - pendingCode.attempts} 次，过期时间{' '}
                  <RelativeTime at={pendingCode.expiresAt} />）
                </Text>
              </Stack>
            </Callout>
          ) : null}
          <Row gap="xs">
            <Button
              size="sm"
              variant="solid"
              disabled={busy !== null}
              onPress={() => void handleGeneratePairingCode(snap, appId || undefined)}
            >
              生成配对码
            </Button>
            <Button
              size="sm"
              variant="outline"
              tone="danger"
              disabled={busy !== null || (!owner.ownerOpenId && !pendingCode && !expectedOwner)}
              onPress={() => void handleRevokePairing(snap, appId || undefined)}
            >
              核销配对
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="飞书凭证与基础配置" description="App Secret 加密保存在 Orca secrets:own，不落盘明文">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              App Secret
            </Text>
            <Badge tone={hasAppSecret ? 'success' : 'warning'}>
              {hasAppSecret ? 'Saved in Keyring' : 'Missing'}
            </Badge>
          </Row>
          <Input
            label="Feishu App Secret"
            type="password"
            placeholder="输入自建应用 App Secret（保存后自动清空输入框）"
            value={read(secretDraftAtom)}
            onChange={(val) => set(secretDraftAtom, val)}
            onSubmit={() => void handleSaveSecret(snap, appId || undefined)}
          />
          <Row gap="xs">
            <Button
              size="sm"
              disabled={busy !== null}
              onPress={() => void handleSaveSecret(snap, appId || undefined)}
            >
              保存 Secret
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={busy !== null || !hasAppSecret}
              onPress={() => void handleClearSecret(snap, appId || undefined)}
            >
              清除 Secret
            </Button>
          </Row>

          <Input
            label="Feishu App ID"
            placeholder="cli_xxxxxxxxxxxx"
            value={read(appIdDraftAtom)}
            onChange={(val) => set(appIdDraftAtom, val)}
          />
          <Select
            label="Feishu Open API Domain"
            value={read(domainDraftAtom)}
            options={[
              { value: 'https://open.feishu.cn', label: 'Feishu (open.feishu.cn)' },
              { value: 'https://open.larksuite.com', label: 'Lark (open.larksuite.com)' }
            ]}
            onChange={(val) => set(domainDraftAtom, val)}
          />
          <Input
            label="Target Orca Bot"
            placeholder="MyBot"
            value={read(targetBotDraftAtom)}
            onChange={(val) => set(targetBotDraftAtom, val)}
          />
          <Input
            label="Orca Bot Webhook URL"
            type="password"
            placeholder={
              webhookConfigured
                ? `已配置（${webhookUrlPreview}），留空保持不变`
                : '粘贴 Bot 自动化卡片 Copy URL'
            }
            value={read(webhookDraftAtom)}
            onChange={(val) => set(webhookDraftAtom, val)}
          />
          <Input
            label="Allowed Group Chat IDs"
            placeholder="oc_xxxx, oc_yyyy"
            value={read(allowedChatIdsDraftAtom)}
            onChange={(val) => set(allowedChatIdsDraftAtom, val)}
          />
          <Collapsible title="次要选项：/<BotName> 额外 Bot 路由（可选）">
            <Stack gap="xs">
              <Text size="xs" muted>
                仅当同一飞书机器人还需通过 /BotName 分发给多个 Orca Bot 时填写；格式为 BotName=https://...（每行一条）。留空保持原配置不变。
              </Text>
              <Input
                label="Additional Bot Routes"
                type="password"
                placeholder="留空保持不变；例如 Coder=https://..."
                value={read(botRoutesDraftAtom)}
                onChange={(val) => set(botRoutesDraftAtom, val)}
              />
            </Stack>
          </Collapsible>
          <Input
            label="Request Timeout (s)"
            placeholder="600"
            value={read(timeoutDraftAtom)}
            onChange={(val) => set(timeoutDraftAtom, val)}
          />
          <Text size="xs" muted>
            Bot 未回调时超过该秒数即标记超时并更新飞书卡片（5–3600，默认 600 秒 = 10 分钟；仅对新请求生效）。
          </Text>
          <Row gap="xs">
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onPress={() => void handleSaveQuickConfig(snap, appId || undefined)}
            >
              保存基础配置
            </Button>
          </Row>
        </Stack>
      </Card>

      {configured && selected
        ? renderOneClickReplaceCard(
            snap,
            selected,
            busy,
            !isAddRegistration && (!snap.registration.targetAppId || snap.registration.targetAppId === selected.appId)
          )
        : null}

      <Card
        title="最近飞书请求"
        description={`共 ${snap.stats.totalRequests} 条 · 进行中 ${snap.stats.inFlight} · 主动推送 ${snap.stats.notifications} 条 · 已去重消息 ${snap.stats.dedupedMessages} 条`}
      >
        <Stack gap="sm">
          {apps.length > 1 ? (
            <Select
              label="按应用筛选"
              value={filterAppId}
              options={[
                { value: 'all', label: `全部应用 (${snap.recentRequests.length})` },
                ...apps.map((a) => ({ value: a.appId, label: `${a.targetBot} (${a.appId})` }))
              ]}
              onChange={(v) => set(requestFilterAppIdAtom, v)}
            />
          ) : null}
          {filteredRequests.length === 0 ? (
            <EmptyState
              icon="activity"
              title="暂无飞书请求"
              description="完成配对并连上飞书长连接后，来自私聊或白名单群的请求（以及 Bot 通过 lark_bridge_notify 主动推送的消息）会显示在这里。"
            />
          ) : (
            <List label="Recent Feishu requests">
              {filteredRequests.slice(0, 12).map((req) => (
                <ListItem
                  key={req.requestId}
                  icon={req.chatType === 'p2p' ? 'bot' : 'agent'}
                  title={req.promptSummary}
                  description={req.deliveryError ?? req.errorMessage ?? req.answerPreview ?? req.requestId}
                >
                  <Row gap="xs" align="center" justify="between">
                    <Row gap="xs" align="center" wrap>
                      <Badge tone={requestTone(req)}>{requestLabel(req)}</Badge>
                      {req.kind === 'notify' ? <Badge tone="accent">Notify</Badge> : null}
                      {req.deliveredLate ? <Badge tone="warning">Late</Badge> : null}
                      <Badge tone="accent">{req.targetBot}</Badge>
                      {apps.length > 1 && req.appId ? (
                        <Badge tone="neutral">{`${appLabelById.get(req.appId) ?? req.appId} (${maskFeishuId(req.appId)})`}</Badge>
                      ) : null}
                      <Badge tone="neutral">
                        {req.chatType === 'p2p' ? 'DM' : req.repliedToOwnerDm ? 'Group → DM' : 'Group'}
                      </Badge>
                    </Row>
                    <RelativeTime at={req.createdAt} muted />
                  </Row>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
