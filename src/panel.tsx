// Orca right-sidebar components panel for Lark Bot Bridge.
// No hooks, no DOM, no external network: all state lives in atoms and talks to the
// plugin worker via plugin.request / plugin.on.
import {
  atom,
  Box,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type KeyValueItem,
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import { normalizeBotNameKey } from './routes'
import { buildAppSetupChecklist, buildAutomationCommand, buildMcpToolCommand } from './setup-guide'
import {
  isGroupReplyMode,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BotRouteSummary,
  type BridgeAppSnapshot,
  type BridgeSnapshot,
  type ConnectionState,
  type GroupReplyMode,
  type RequestSummary
} from './types'
import type { SettingsPatch } from './protocol'

const snapshotAtom = atom<BridgeSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const noticeAtom = atom<{ tone: 'success' | 'danger' | 'warning' | 'neutral'; text: string } | null>(
  null
)

const activeTabAtom = atom<'apps' | 'requests' | 'settings'>('activeTab', 'apps')
const selectedAppIdAtom = atom<string | null>('selectedAppId', null)
const draftSyncedAppIdAtom = atom<string | null>('draftSyncedAppId', null)
const addingAppAtom = atom<boolean>('addingApp', false)
const addTabAtom = atom<'oneclick' | 'manual'>('addTab', 'oneclick')
const addInheritChatsAtom = atom<boolean>('addInheritChats', true)
const requestFilterAppIdAtom = atom<string>('requestFilterAppId', 'all')

// Settings tab read-only / edit & two-step confirmation states
const editingBasicAtom = atom<boolean>('editingBasic', false)
const editingOwnerNameAtom = atom<boolean>('editingOwnerName', false)
const confirmRevokeAppIdAtom = atom<string | null>('confirmRevokeAppId', null)
const editingCredentialsAtom = atom<boolean>('editingCredentials', false)
const replaceDisclosureOpenAtom = atom<boolean>('replaceDisclosureOpen', false)
const confirmDeleteAppIdAtom = atom<string | null>('confirmDeleteAppId', null)

// Settings Section 1 drafts (basic & group config)
const targetBotDraftAtom = atom('targetBotDraft', '')
const webhookDraftAtom = atom('webhookDraft', '')
const allowedChatIdsDraftAtom = atom('allowedChatIdsDraft', '')
const botRoutesDraftAtom = atom('botRoutesDraft', '')
const timeoutDraftAtom = atom('timeoutDraft', '')
const allowGroupPrefixDraftAtom = atom<boolean>('allowGroupPrefixDraft', false)
const groupReplyModeDraftAtom = atom<GroupReplyMode>('groupReplyModeDraft', 'in-place')

// Settings Section 2 draft (owner note)
const ownerNameDraftAtom = atom('ownerNameDraft', '')

// Settings Section 3 drafts (credentials)
const appIdDraftAtom = atom('appIdDraft', '')
const domainDraftAtom = atom('domainDraft', 'https://open.feishu.cn')
const secretDraftAtom = atom('secretDraft', '')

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

const MINIMAL_SCOPE_SUMMARY =
  'im:message、im:message:send_as_bot、im:message.p2p_msg:readonly、im:message.group_at_msg:readonly、im:message.reactions:write_only'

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

function resetEditAndConfirmStates(): void {
  set(editingBasicAtom, false)
  set(editingOwnerNameAtom, false)
  set(confirmRevokeAppIdAtom, null)
  set(editingCredentialsAtom, false)
  set(replaceDisclosureOpenAtom, false)
  set(confirmDeleteAppIdAtom, null)
}

function loadBasicDrafts(app: BridgeAppSnapshot | undefined, snap: BridgeSnapshot): void {
  set(targetBotDraftAtom, app?.targetBot ?? snap.targetBot ?? '')
  set(webhookDraftAtom, '')
  set(allowedChatIdsDraftAtom, (app ? app.allowedChatIds : snap.allowedChatIds).join(', '))
  set(botRoutesDraftAtom, '')
  set(timeoutDraftAtom, snap.requestTimeoutSec ? String(snap.requestTimeoutSec) : '600')
  set(allowGroupPrefixDraftAtom, app?.allowGroupPrefixWithoutMention ?? snap.allowGroupPrefixWithoutMention)
  set(groupReplyModeDraftAtom, app?.groupReplyMode ?? snap.groupReplyMode)
}

function loadCredentialDrafts(app: BridgeAppSnapshot | undefined, snap: BridgeSnapshot): void {
  set(appIdDraftAtom, app?.appId ?? snap.appId ?? '')
  set(domainDraftAtom, app?.domain ?? snap.domain ?? 'https://open.feishu.cn')
  set(secretDraftAtom, '')
}

function loadAppDrafts(app: BridgeAppSnapshot | undefined, snap: BridgeSnapshot): void {
  loadBasicDrafts(app, snap)
  set(ownerNameDraftAtom, app?.ownerPairing.ownerName ?? snap.ownerPairing.ownerName ?? '')
  loadCredentialDrafts(app, snap)
}

function syncDraftsFromSnapshot(snap: BridgeSnapshot): void {
  const apps = resolvedApps(snap)
  const currentSelectedId = read(selectedAppIdAtom)
  const reg = snap.registration
  let selected = apps.find((a) => a.appId === currentSelectedId)
  if (!selected && reg.mode === 'replace' && reg.targetAppId) {
    selected = apps.find((a) => a.appId === reg.targetAppId)
  }
  if (!selected) {
    selected = apps[0]
  }
  const nextSelectedId = selected?.appId ?? null
  if (nextSelectedId !== currentSelectedId) {
    set(selectedAppIdAtom, nextSelectedId)
    resetEditAndConfirmStates()
  }

  const targetKey = selected?.appId ?? (snap.appId || null)
  if (read(draftSyncedAppIdAtom) !== targetKey) {
    loadAppDrafts(selected, snap)
    set(draftSyncedAppIdAtom, targetKey)
  }
}

function selectApp(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  set(selectedAppIdAtom, app.appId)
  set(draftSyncedAppIdAtom, app.appId)
  resetEditAndConfirmStates()
  loadAppDrafts(app, snap)
}

function openAppSettings(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  selectApp(app, snap)
  set(activeTabAtom, 'settings')
}

function beginEditBasic(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  loadBasicDrafts(app, snap)
  set(confirmRevokeAppIdAtom, null)
  set(confirmDeleteAppIdAtom, null)
  set(editingBasicAtom, true)
}

function cancelEditBasic(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  loadBasicDrafts(app, snap)
  set(confirmRevokeAppIdAtom, null)
  set(confirmDeleteAppIdAtom, null)
  set(editingBasicAtom, false)
}

function beginEditOwnerName(app: BridgeAppSnapshot): void {
  set(ownerNameDraftAtom, app.ownerPairing.ownerName ?? '')
  set(confirmRevokeAppIdAtom, null)
  set(editingOwnerNameAtom, true)
}

function cancelEditOwnerName(app: BridgeAppSnapshot): void {
  set(ownerNameDraftAtom, app.ownerPairing.ownerName ?? '')
  set(editingOwnerNameAtom, false)
}

function beginEditCredentials(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  loadCredentialDrafts(app, snap)
  set(confirmDeleteAppIdAtom, null)
  set(replaceDisclosureOpenAtom, false)
  set(editingCredentialsAtom, true)
}

function cancelEditCredentials(app: BridgeAppSnapshot, snap: BridgeSnapshot): void {
  loadCredentialDrafts(app, snap)
  set(confirmDeleteAppIdAtom, null)
  set(replaceDisclosureOpenAtom, false)
  set(editingCredentialsAtom, false)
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

async function handleClearSecret(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction('clearSecret', async () => {
    await plugin.request('bridge.clearSecret', scopedAppArg(snap, appId))
    set(secretDraftAtom, '')
    set(confirmDeleteAppIdAtom, null)
    set(replaceDisclosureOpenAtom, false)
    set(editingCredentialsAtom, false)
    set(noticeAtom, { tone: 'neutral', text: '已清除 App Secret 并断开长连接。' })
    await refreshSnapshot()
  })
}

async function handleSaveCredentials(snap: BridgeSnapshot, selected: BridgeAppSnapshot): Promise<void> {
  const nextAppId = read(appIdDraftAtom).trim()
  const nextDomain = read(domainDraftAtom).trim() || selected.domain
  const nextSecret = read(secretDraftAtom).trim()

  if (!nextAppId) {
    set(noticeAtom, { tone: 'warning', text: '请输入 Feishu App ID（如 cli_xxxx）。' })
    return
  }

  const apps = resolvedApps(snap)
  const idChanged = nextAppId !== selected.appId
  const domainChanged = nextDomain !== selected.domain

  if (!idChanged && !domainChanged && !nextSecret) {
    set(confirmDeleteAppIdAtom, null)
    set(replaceDisclosureOpenAtom, false)
    set(editingCredentialsAtom, false)
    set(noticeAtom, { tone: 'neutral', text: '凭证配置未变更。' })
    return
  }

  await runAction('saveCredentials', async () => {
    if (!idChanged && !domainChanged && nextSecret) {
      await plugin.request('bridge.saveSecret', {
        ...scopedAppArg(snap, selected.appId),
        appSecret: nextSecret
      })
      set(secretDraftAtom, '')
      set(confirmDeleteAppIdAtom, null)
      set(replaceDisclosureOpenAtom, false)
      set(editingCredentialsAtom, false)
      set(noticeAtom, {
        tone: 'success',
        text: 'App Secret 已安全写入 Orca secrets:own，凭证就绪后将自动连接。'
      })
      await refreshSnapshot()
      return
    }

    if (apps.length > 1) {
      const nextSnap = await plugin.request('bridge.upsertApp', {
        mode: 'edit',
        previousAppId: selected.appId,
        appId: nextAppId,
        domain: nextDomain,
        ...(nextSecret ? { appSecret: nextSecret } : {})
      })
      set(snapshotAtom, nextSnap)
      const updatedApp = resolvedApps(nextSnap).find((a) => a.appId === nextAppId)
      set(selectedAppIdAtom, nextAppId)
      set(draftSyncedAppIdAtom, nextAppId)
      loadAppDrafts(updatedApp, nextSnap)
    } else {
      const patch: SettingsPatch & { appId?: string } = {}
      if (idChanged) patch.appId = nextAppId
      if (domainChanged) patch.domain = nextDomain
      const nextSnap = await plugin.request('bridge.updateSettings', patch)
      set(snapshotAtom, nextSnap)
      const updatedApp = resolvedApps(nextSnap).find((a) => a.appId === nextAppId)
      set(selectedAppIdAtom, nextAppId)
      set(draftSyncedAppIdAtom, nextAppId)
      loadAppDrafts(updatedApp, nextSnap)
      if (nextSecret) {
        await plugin.request('bridge.saveSecret', {
          ...scopedAppArg(nextSnap, nextAppId),
          appSecret: nextSecret
        })
        await refreshSnapshot()
      }
    }

    set(secretDraftAtom, '')
    set(confirmDeleteAppIdAtom, null)
    set(replaceDisclosureOpenAtom, false)
    set(editingCredentialsAtom, false)
    set(noticeAtom, {
      tone: 'success',
      text: '应用凭证已保存，凭证就绪后将自动连接。'
    })
  })
}

async function handleSaveBasicConfig(snap: BridgeSnapshot, selected: BridgeAppSnapshot): Promise<void> {
  const timeoutRaw = read(timeoutDraftAtom).trim()
  let requestTimeoutSec: number | undefined
  if (timeoutRaw) {
    const checked = validateRequestTimeoutSec(timeoutRaw)
    if (!checked.ok) {
      set(noticeAtom, {
        tone: 'warning',
        text: '请求超时需为 5–3600 之间的整数秒（默认 600 秒 = 10 分钟）。'
      })
      return
    }
    requestTimeoutSec = checked.value
  }

  const webhookUrl = read(webhookDraftAtom).trim()
  if (webhookUrl && !/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: 'Webhook URL 需为有效的 https:// 地址（或留空保持不变）。' })
    return
  }

  await runAction('saveBasicConfig', async () => {
    const targetBot = read(targetBotDraftAtom).trim()
    const allowedChatIds = read(allowedChatIdsDraftAtom).trim()
    const botRoutes = read(botRoutesDraftAtom).trim()
    const allowGroupPrefixWithoutMention = read(allowGroupPrefixDraftAtom)
    const groupReplyMode = read(groupReplyModeDraftAtom)
    const apps = resolvedApps(snap)

    if (apps.length > 1) {
      const nextSnap = await plugin.request('bridge.upsertApp', {
        mode: 'edit',
        previousAppId: selected.appId,
        appId: selected.appId,
        ...(targetBot ? { targetBot } : {}),
        ...(webhookUrl ? { webhookUrl } : {}),
        allowedChatIds,
        ...(botRoutes ? { botRoutes } : {}),
        allowGroupPrefixWithoutMention,
        groupReplyMode
      })
      if (requestTimeoutSec !== undefined && requestTimeoutSec !== snap.requestTimeoutSec) {
        const withTimeout = await plugin.request('bridge.updateSettings', { requestTimeoutSec })
        set(snapshotAtom, withTimeout)
        set(timeoutDraftAtom, String(withTimeout.requestTimeoutSec))
      } else {
        set(snapshotAtom, nextSnap)
      }
    } else {
      const patch: SettingsPatch & { targetAppId?: string } = {
        ...scopedTargetAppArg(snap, selected.appId),
        allowGroupPrefixWithoutMention,
        groupReplyMode
      }
      if (targetBot) patch.targetBot = targetBot
      if (webhookUrl) patch.webhookUrl = webhookUrl
      if (allowedChatIds !== selected.allowedChatIds.join(', ')) patch.allowedChatIds = allowedChatIds
      if (botRoutes) patch.botRoutes = botRoutes
      if (requestTimeoutSec !== undefined) patch.requestTimeoutSec = requestTimeoutSec
      const nextSnap = await plugin.request('bridge.updateSettings', patch)
      set(snapshotAtom, nextSnap)
      set(timeoutDraftAtom, String(nextSnap.requestTimeoutSec))
    }

    set(webhookDraftAtom, '')
    set(botRoutesDraftAtom, '')
    set(editingBasicAtom, false)
    set(noticeAtom, {
      tone: 'success',
      text: '基础与群聊配置已保存。'
    })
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
      set(addTabAtom, 'oneclick')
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

async function handleSaveInlineWebhook(snap: BridgeSnapshot, app: BridgeAppSnapshot): Promise<void> {
  const drafts = read(inlineWebhooksAtom)
  const webhookUrl = (drafts[app.appId] ?? '').trim()
  if (!/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: '请粘贴有效的 https:// Webhook URL。' })
    return
  }
  await runAction(`inlineWebhook:${app.appId}`, async () => {
    const apps = resolvedApps(snap)
    const nextSnap =
      apps.length > 1
        ? await plugin.request('bridge.upsertApp', {
            mode: 'edit',
            appId: app.appId,
            webhookUrl
          })
        : await plugin.request('bridge.updateSettings', {
            webhookUrl,
            ...scopedTargetAppArg(snap, app.appId)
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
    resetEditAndConfirmStates()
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
    resetEditAndConfirmStates()
    if (read(requestFilterAppIdAtom) === appId) {
      set(requestFilterAppIdAtom, 'all')
    }
    set(snapshotAtom, nextSnap)
    set(draftSyncedAppIdAtom, null)
    syncDraftsFromSnapshot(nextSnap)
    if (read(activeTabAtom) === 'settings') {
      set(activeTabAtom, 'apps')
    }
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
    set(editingOwnerNameAtom, false)
    set(noticeAtom, {
      tone: 'success',
      text: ownerName ? `已更新 Owner 备注名：${ownerName}` : '已清除 Owner 备注名。'
    })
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
    set(confirmRevokeAppIdAtom, null)
    set(editingOwnerNameAtom, false)
    set(noticeAtom, { tone: 'warning', text: '已核销当前 Owner 绑定与待配对码。' })
    await refreshSnapshot()
  })
}

async function handleReconnect(snap: BridgeSnapshot, appId?: string): Promise<void> {
  await runAction(`reconnect:${appId ?? 'all'}`, async () => {
    const res = await plugin.request('bridge.reconnect', scopedAppArg(snap, appId))
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: `飞书长连接状态：${connectionLabel(res.state)}` })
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
      set(noticeAtom, { tone: 'warning', text: res.error ?? '部分应用重连失败，请查看各应用状态。' })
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

function connectionTone(state: ConnectionState): Tone | undefined {
  switch (state) {
    case 'connected':
      return 'success'
    case 'connecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return undefined
  }
}

function connectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return '在线'
    case 'connecting':
      return '连接中'
    case 'error':
      return '异常'
    case 'offline':
      return '离线'
    case 'unconfigured':
      return '待配置'
  }
}

function headerSummaryText(snap: BridgeSnapshot): string {
  const apps = resolvedApps(snap)
  if (apps.length === 0) return '未配置'
  if (apps.length === 1) return connectionLabel(apps[0].connection.state)
  const enabled = apps.filter((a) => a.enabled)
  const pool = enabled.length > 0 ? enabled : apps
  const online = pool.filter((a) => a.connection.state === 'connected').length
  return `${online}/${pool.length} 在线`
}

function requestTone(req: RequestSummary): Tone {
  if (req.outcome === 'completed') return 'success'
  if (req.outcome === 'timeout' || req.status === 'timeout') return 'warning'
  if (req.outcome === 'failed' || req.status === 'failed') return 'danger'
  if (req.status === 'completed') return 'success'
  return 'accent'
}

function requestLabel(req: RequestSummary): string {
  if (req.kind === 'notify') {
    return req.outcome === 'failed' || req.status === 'failed' ? '失败' : '已发送'
  }
  if (req.status === 'posted' && req.outcome) {
    return req.outcome === 'completed'
      ? '已完成'
      : req.outcome === 'timeout'
        ? '已超时'
        : '失败'
  }
  switch (req.status) {
    case 'completed':
      return '已完成'
    case 'timeout':
      return '已超时'
    case 'failed':
      return '失败'
    default:
      return '执行中'
  }
}

function requestChannelLabel(req: RequestSummary): string {
  if (req.chatType === 'p2p') return '私聊'
  return req.repliedToOwnerDm ? '群聊→私聊' : '群聊'
}

function formatDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function joinWithSeparators(items: ReadonlyArray<{ key: string; node: OrcaNode }>): OrcaNode[] {
  const out: OrcaNode[] = []
  items.forEach((item, idx) => {
    if (idx > 0) out.push(<Separator key={`sep-${item.key}`} />)
    out.push(item.node)
  })
  return out
}

function joinWithDots(items: ReadonlyArray<{ key: string; node: OrcaNode } | null>): OrcaNode[] {
  const present = items.filter((item): item is { key: string; node: OrcaNode } => item !== null)
  const out: OrcaNode[] = []
  present.forEach((item, idx) => {
    if (idx > 0) {
      out.push(
        <Text key={`dot-${item.key}`} size="xs" muted>
          ·
        </Text>
      )
    }
    out.push(item.node)
  })
  return out
}

function isReplaceRegistration(reg: AppRegistrationSnapshot): boolean {
  return reg.mode === 'replace' || (!reg.mode && Boolean(reg.targetAppId))
}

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
              : '没有拿到创建者账号，请在「设置」Tab 的「Owner 认主配对」里生成配对码并发送 /pair。'}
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

function renderAddAppCard(
  snap: BridgeSnapshot,
  busy: string | null,
  isInitialEmpty: boolean,
  showRegistrationHere: boolean
): OrcaNode {
  const apps = resolvedApps(snap)
  const reg = snap.registration
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  const ownerOptions = pairedOwnerOptions(apps)
  const useAddNew = apps.length > 0

  return (
    <Card
      title="添加飞书应用"
      description="每个飞书自建应用独立长连接，1 对 1 绑定本机 Orca Bot"
    >
      <Stack gap="sm">
        {!isInitialEmpty && !waiting ? (
          <Row justify="between" align="center">
            <Text size="xs" muted>
              支持一键创建或手动填写凭证，自动继承白名单群与已有 Owner。
            </Text>
            <Button size="xs" variant="ghost" onPress={() => set(addingAppAtom, false)}>
              收起
            </Button>
          </Row>
        ) : null}

        <Tabs
          label="添加方式"
          value={read(addTabAtom)}
          onChange={(v) => set(addTabAtom, v === 'manual' ? 'manual' : 'oneclick')}
        >
          <Tab value="oneclick" label="一键创建" icon="rocket">
            <Stack gap="sm">
              {showRegistrationHere
                ? renderOneClickWaitingOrResult(
                    reg,
                    useAddNew ? { addNew: true } : { replaceExisting: false },
                    busy
                  )
                : null}
              {!waiting ? (
                <Stack gap="xs">
                  <Text size="xs" muted>
                    只申请插件用到的权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。需要你在飞书里确认一次，企业可能还要管理员审核。
                  </Text>
                  {useAddNew ? (
                    <Stack gap="xs">
                      <Input
                        label="绑定 Orca Bot"
                        placeholder="例如：Coder / 开发专家（将自动匹配已有 Webhook 路由）"
                        value={read(addOneClickTargetBotAtom)}
                        onChange={(v) => set(addOneClickTargetBotAtom, v)}
                      />
                      <Input
                        label="Webhook URL（可选）"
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
                      onPress={() =>
                        void handleStartRegistration(useAddNew ? { addNew: true } : { replaceExisting: false })
                      }
                    >
                      {useAddNew ? '一键创建新飞书机器人' : '一键创建飞书机器人'}
                    </Button>
                  </Row>
                </Stack>
              ) : null}
            </Stack>
          </Tab>

          <Tab value="manual" label="手动填凭证" icon="wrench">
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
                label="新应用绑定 Orca Bot"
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

function renderAppSetupGuide(snap: BridgeSnapshot, app: BridgeAppSnapshot, appCount: number): OrcaNode {
  const steps = buildAppSetupChecklist(app, snap.setup)
  const remaining = steps.filter((step) => !step.done).length
  if (remaining === 0) return null

  const mcpDone = steps.some((step) => step.id === 'mcp' && step.done)
  const webhookDone = app.webhookConfigured
  const ownerDone = Boolean(app.ownerPairing.ownerOpenId)
  const setupInfo = snap.setup

  return (
    <Collapsible title={`接入向导（还差 ${remaining} 项）`} defaultOpen={appCount === 1}>
      <Stack gap="sm">
        <Stack gap="xs">
          {steps.map((step) => (
            <Row key={step.id} justify="between" align="start" gap="xs">
              <Stack gap="none">
                <Text size="xs" weight="medium">
                  {step.label}
                </Text>
                <Text size="xs" muted>
                  {step.hint}
                </Text>
              </Stack>
              <Text size="xs" weight="medium" tone={step.done ? 'success' : 'warning'}>
                {step.done ? '已完成' : '待完成'}
              </Text>
            </Row>
          ))}
        </Stack>

        {!mcpDone || !setupInfo.pluginDir ? (
          <Stack gap="xs">
            <Text size="xs" weight="medium">
              给 Bot 挂载 MCP 回传工具（一次性，所有 Bot 共用）
            </Text>
            <CodeView
              code={buildMcpToolCommand(setupInfo.mcpBridgePath, app.targetBot)}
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
          </Stack>
        ) : null}

        {!webhookDone ? (
          <Stack gap="xs">
            <Text size="xs" weight="medium">
              创建 Webhook 自动化并粘贴 URL
            </Text>
            <CodeView
              code={buildAutomationCommand(app.targetBot)}
              language="bash"
              label="创建自动化命令"
              wrap
            />
            <Text size="xs" muted>
              在 Orca 中打开该自动化卡片点 Copy URL，再粘贴到上方 Webhook 输入框保存。
            </Text>
          </Stack>
        ) : null}

        {!ownerDone ? (
          <Text size="xs" muted>
            私聊机器人发一句话即可核对认主；若需配对码，请点右上角齿轮进入「设置」生成。
          </Text>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

function renderAppRow(
  snap: BridgeSnapshot,
  app: BridgeAppSnapshot,
  appCount: number,
  busy: string | null
): OrcaNode {
  const conn = app.connection
  const owner = app.ownerPairing
  const inlineDraft = read(inlineWebhooksAtom)[app.appId] ?? ''
  const botInfoNeedsAttention = conn.botInfoStatus === 'retrying' || conn.botInfoStatus === 'error'
  const ownerDone = Boolean(owner.ownerOpenId)
  const expectedOwner = !ownerDone ? owner.expectedOwnerOpenId ?? owner.expectedOwnerUnionId : undefined
  const hasIssues =
    botInfoNeedsAttention ||
    !ownerDone ||
    !app.webhookConfigured ||
    !app.hasAppSecret ||
    Boolean(conn.error)
  const connTone = connectionTone(conn.state)
  const connMuted = conn.state === 'offline' || conn.state === 'unconfigured'
  const routeSuffix = app.routes.length > 1 ? ` · +${app.routes.length - 1} 路由` : ''
  const ownerLabel = owner.ownerName || owner.ownerOpenId || ''

  return (
    <Stack key={app.appId} gap="xs">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold" size="sm">
            {app.targetBot}
          </Text>
          <Text size="xs" muted>
            {app.appId}
          </Text>
        </Row>
        <Row gap="xs" align="center">
          <Text size="xs" weight="medium" tone={connTone} muted={connMuted}>
            {connectionLabel(conn.state)}
          </Text>
          <IconButton
            icon="refresh"
            label={`重连 ${app.targetBot}`}
            tooltip="重连"
            variant="ghost"
            size="xs"
            disabled={busy !== null}
            onPress={() => void handleReconnect(snap, app.appId)}
          />
          <IconButton
            icon="stop"
            label={`断开 ${app.targetBot}`}
            tooltip="断开"
            variant="ghost"
            size="xs"
            disabled={busy !== null || connMuted}
            onPress={() => void handleDisconnect(snap, app.appId)}
          />
          <IconButton
            icon="settings"
            label={`设置 ${app.targetBot}`}
            tooltip="设置"
            variant="ghost"
            size="xs"
            onPress={() => openAppSettings(app, snap)}
          />
        </Row>
      </Row>

      {!hasIssues ? (
        <Text size="xs" muted>
          {`Owner: ${ownerLabel} · 白名单群 ${app.allowedChatIds.length}${routeSuffix}`}
          {conn.lastEventAt ? (
            <>
              {' · 最近事件 '}
              <RelativeTime at={conn.lastEventAt} format="short" muted />
            </>
          ) : null}
        </Text>
      ) : (
        <Stack gap="xs">
          <Row gap="xs" align="center" wrap>
            {joinWithDots([
              !app.hasAppSecret
                ? {
                    key: 'secret',
                    node: (
                      <Text key="secret" size="xs" weight="medium" tone="warning">
                        Secret 未配置
                      </Text>
                    )
                  }
                : null,
              !ownerDone
                ? {
                    key: 'owner',
                    node: (
                      <Text key="owner" size="xs" weight="medium" tone={expectedOwner ? 'accent' : 'warning'}>
                        {expectedOwner ? '待首条私聊认主' : '未配对'}
                      </Text>
                    )
                  }
                : null,
              !app.webhookConfigured
                ? {
                    key: 'webhook',
                    node: (
                      <Text key="webhook" size="xs" weight="medium" tone="warning">
                        Webhook 未配置
                      </Text>
                    )
                  }
                : null,
              botInfoNeedsAttention
                ? {
                    key: 'botinfo',
                    node: (
                      <Text
                        key="botinfo"
                        size="xs"
                        weight="medium"
                        tone={conn.botInfoStatus === 'error' ? 'danger' : 'warning'}
                      >
                        {conn.botInfoStatus === 'error'
                          ? `Bot ID 获取失败 (${conn.botInfoRetryCount})`
                          : `Bot ID 重试中 (${conn.botInfoRetryCount})`}
                      </Text>
                    )
                  }
                : null,
              {
                key: 'summary',
                node: (
                  <Text key="summary" size="xs" muted>
                    {`${ownerDone ? `Owner: ${ownerLabel} · ` : ''}白名单群 ${app.allowedChatIds.length}${routeSuffix}`}
                  </Text>
                )
              }
            ])}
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
                    重试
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

          {!ownerDone && expectedOwner && owner.expectedOwnerMismatchAt ? (
            <Callout tone="warning" icon="warning" title="私聊账号与预绑定 Owner 不一致">
              <Text size="xs">
                <RelativeTime at={owner.expectedOwnerMismatchAt} /> 有其他飞书账号私聊了机器人，已保持未认主。可点右上角设置生成配对码绑定新账号。
              </Text>
            </Callout>
          ) : null}

          {!app.webhookConfigured ? (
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
                  onSubmit={() => void handleSaveInlineWebhook(snap, app)}
                />
              </Box>
              <Button
                size="sm"
                variant="solid"
                disabled={busy !== null}
                onPress={() => void handleSaveInlineWebhook(snap, app)}
              >
                保存
              </Button>
            </Row>
          ) : null}
        </Stack>
      )}

      {renderAppSetupGuide(snap, app, appCount)}
    </Stack>
  )
}

function renderUnboundBotsCollapsible(
  snap: BridgeSnapshot,
  defaultOpen: boolean,
  busy: string | null
): OrcaNode {
  const unboundBots = getUnboundDiscoveredBots(snap)
  if (unboundBots.length === 0) return null
  const reg = snap.registration
  const waitingAny = reg.state === 'waiting' && Boolean(reg.verificationUrl)

  return (
    <Collapsible title={`未接入飞书的本地 Bot (${unboundBots.length})`} defaultOpen={defaultOpen}>
      <Stack gap="xs">
        {joinWithSeparators(
          unboundBots.map((bot) => ({
            key: bot.name,
            node: (
              <Row key={bot.name} justify="between" align="center" wrap gap="xs">
                <Stack gap="none">
                  <Text weight="semibold" size="sm">
                    {bot.name}
                  </Text>
                  <Text size="xs" muted>
                    {bot.webhookConfigured
                      ? `已匹配路由（${bot.webhookUrlPreview}）· 自动继承群与 Owner`
                      : '待配置 Webhook · 自动继承群与 Owner'}
                  </Text>
                </Stack>
                <Row gap="xs">
                  <Button
                    size="xs"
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
                      if (resolvedApps(snap).length > 0) set(addingAppAtom, true)
                    }}
                  >
                    手动
                  </Button>
                </Row>
              </Row>
            )
          }))
        )}
      </Stack>
    </Collapsible>
  )
}

function renderAppsTab(snap: BridgeSnapshot, apps: BridgeAppSnapshot[], busy: string | null): OrcaNode {
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap gap="xs">
        <Text size="xs" muted>
          {`已配置 ${apps.length} 个飞书应用`}
        </Text>
        {apps.length > 1 ? (
          <Row gap="xs">
            <Button
              size="xs"
              variant="ghost"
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
      </Row>

      <Box border radius="md" padding="sm">
        <Stack gap="sm">
          {joinWithSeparators(
            apps.map((app) => ({
              key: app.appId,
              node: renderAppRow(snap, app, apps.length, busy)
            }))
          )}
        </Stack>
      </Box>

      {renderUnboundBotsCollapsible(snap, false, busy)}
    </Stack>
  )
}

function renderRequestsTab(snap: BridgeSnapshot, apps: BridgeAppSnapshot[]): OrcaNode {
  const rawFilterAppId = read(requestFilterAppIdAtom)
  const filterAppId =
    rawFilterAppId === 'all' || apps.some((a) => a.appId === rawFilterAppId) ? rawFilterAppId : 'all'
  const filteredRequests =
    filterAppId === 'all'
      ? snap.recentRequests
      : snap.recentRequests.filter((r) => r.appId === filterAppId)

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap gap="xs">
        <Text size="xs" muted>
          {`共 ${snap.stats.totalRequests} 条 · 进行中 ${snap.stats.inFlight} · 推送 ${snap.stats.notifications}`}
        </Text>
        {apps.length > 1 ? (
          <Select
            label="按应用筛选"
            labelHidden
            value={filterAppId}
            options={[
              { value: 'all', label: `全部应用 (${snap.recentRequests.length})` },
              ...apps.map((a) => ({ value: a.appId, label: `${a.targetBot} (${a.appId})` }))
            ]}
            onChange={(v) => set(requestFilterAppIdAtom, v)}
          />
        ) : null}
      </Row>

      {filteredRequests.length === 0 ? (
        <EmptyState
          icon="activity"
          title="暂无飞书请求"
          description="完成配对并连上飞书长连接后，来自私聊或白名单群的请求（以及 Bot 通过 lark_bridge_notify 主动推送的消息）会显示在这里。"
        />
      ) : (
        <Box border radius="md" padding="sm">
          <Stack gap="sm">
            {joinWithSeparators(
              filteredRequests.slice(0, 12).map((req) => {
                const detail = req.deliveryError ?? req.errorMessage ?? req.answerPreview
                const isErrorDetail = Boolean(req.deliveryError || req.errorMessage)
                const metaParts = [
                  req.kind === 'notify' ? '主动推送' : null,
                  req.deliveredLate ? '延迟送达' : null,
                  req.targetBot,
                  requestChannelLabel(req)
                ].filter((part): part is string => Boolean(part))

                return {
                  key: req.requestId,
                  node: (
                    <Stack key={req.requestId} gap="xs">
                      <Row justify="between" align="start" gap="xs">
                        <Text weight="medium" size="sm">
                          {req.promptSummary}
                        </Text>
                        <RelativeTime at={req.createdAt} format="short" muted />
                      </Row>
                      {detail ? (
                        <Text
                          size="xs"
                          tone={isErrorDetail ? 'danger' : undefined}
                          muted={!isErrorDetail}
                        >
                          {detail}
                        </Text>
                      ) : null}
                      <Row gap="xs" align="center" wrap>
                        <Text size="xs" weight="medium" tone={requestTone(req)}>
                          {requestLabel(req)}
                        </Text>
                        <Text size="xs" muted>
                          {metaParts.map((part) => `· ${part}`).join(' ')}
                        </Text>
                      </Row>
                    </Stack>
                  )
                }
              })
            )}
          </Stack>
        </Box>
      )}
    </Stack>
  )
}

function renderSettingsTab(
  snap: BridgeSnapshot,
  apps: BridgeAppSnapshot[],
  selected: BridgeAppSnapshot,
  busy: string | null
): OrcaNode {
  const conn = selected.connection
  const owner = selected.ownerPairing
  const pendingCode = owner.pendingCode
  const expectedOwner = !owner.ownerOpenId
    ? owner.expectedOwnerOpenId ?? owner.expectedOwnerUnionId
    : undefined
  const editingBasic = read(editingBasicAtom)
  const editingOwnerName = read(editingOwnerNameAtom)
  const confirmingRevoke = read(confirmRevokeAppIdAtom) === selected.appId
  const editingCredentials = read(editingCredentialsAtom)
  const confirmingDelete = read(confirmDeleteAppIdAtom) === selected.appId
  const copyCandidates = apps.filter(
    (a) => a.appId !== selected.appId && Boolean(a.ownerPairing.ownerOpenId)
  )

  const extraRoutes = selected.routes.filter((r) => !r.isDefault)
  const extraRoutesLabel =
    extraRoutes.length > 0
      ? `${extraRoutes.length} 条（${extraRoutes.map((r) => `/${r.name}`).join('、')}）`
      : '无'

  const basicItems: KeyValueItem[] = [
    { label: '绑定 Orca Bot', value: selected.targetBot },
    {
      label: 'Webhook 通道',
      value: selected.webhookConfigured ? `已配置（${selected.webhookUrlPreview}）` : '未配置',
      tone: selected.webhookConfigured ? 'success' : 'warning'
    },
    {
      label: '白名单群',
      value: selected.allowedChatIds.length > 0 ? selected.allowedChatIds.join(', ') : '未配置'
    },
    {
      label: '群聊免 @ 触发',
      value: selected.allowGroupPrefixWithoutMention ? '已开启（仅 Owner）' : '已关闭（需 @机器人）'
    },
    {
      label: '群聊回复方式',
      value: selected.groupReplyMode === 'owner-dm' ? '私密回复到 Owner 私聊' : '群内回复（默认）'
    },
    { label: '请求超时', value: `${snap.requestTimeoutSec} 秒` },
    { label: '额外 Bot 路由', value: extraRoutesLabel }
  ]

  const ownerStatusLabel = owner.ownerOpenId ? '已配对' : expectedOwner ? '待首条私聊' : '未配对'
  const ownerStatusTone: Tone = owner.ownerOpenId ? 'success' : expectedOwner ? 'accent' : 'warning'

  const domainLabel =
    selected.domain === 'https://open.larksuite.com'
      ? 'Lark 国际版 (open.larksuite.com)'
      : '飞书 (open.feishu.cn)'
  const loopbackText = conn.callbackUrl ? 'Loopback 就绪' : 'Loopback 空闲'
  const lastEventText = conn.lastEventAt ? `最近入站 ${formatDateTime(conn.lastEventAt)}` : '暂无入站'
  const credentialItems: KeyValueItem[] = [
    { label: 'Feishu App ID', value: selected.appId, code: true },
    {
      label: 'App Secret',
      value: selected.hasAppSecret ? '已存于钥匙串' : '未配置',
      tone: selected.hasAppSecret ? 'success' : 'warning'
    },
    { label: 'Open API 域名', value: domainLabel },
    { label: '传输状态', value: `${conn.transportKind} · ${loopbackText} · ${lastEventText}` }
  ]
  if (conn.botOpenId) {
    credentialItems.push({ label: 'Bot Open ID', value: conn.botOpenId, code: true })
  }

  const replaceRegistration = isReplaceRegistration(snap.registration)
  const replaceRegActive =
    replaceRegistration &&
    (!snap.registration.targetAppId || snap.registration.targetAppId === selected.appId) &&
    ((snap.registration.state === 'waiting' && Boolean(snap.registration.verificationUrl)) ||
      registrationResultVisible(snap.registration))
  const replaceWaiting =
    snap.registration.state === 'waiting' && Boolean(snap.registration.verificationUrl) && replaceRegActive
  const replaceRetryOpts = { replaceExisting: true, replaceAppId: selected.appId }

  return (
    <Stack gap="sm">
      {apps.length > 1 ? (
        <Select
          label="当前配置应用"
          value={selected.appId}
          options={apps.map((a) => ({ value: a.appId, label: `${a.targetBot} (${a.appId})` }))}
          onChange={(nextId) => {
            const next = apps.find((a) => a.appId === nextId)
            if (next) selectApp(next, snap)
          }}
        />
      ) : (
        <Row justify="between" align="center">
          <Text size="xs" muted>
            当前配置应用
          </Text>
          <Text size="xs" weight="medium">
            {`${selected.targetBot} · ${selected.appId}`}
          </Text>
        </Row>
      )}

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>基础与群聊配置</Heading>
            {!editingBasic ? (
              <Button
                size="xs"
                variant="outline"
                icon="edit"
                disabled={busy !== null}
                onPress={() => beginEditBasic(selected, snap)}
              >
                编辑
              </Button>
            ) : null}
          </Row>

          {!editingBasic ? (
            <KeyValue label="基础与群聊配置" items={basicItems} />
          ) : (
            <Stack gap="xs">
              <Input
                label="绑定 Orca Bot"
                placeholder="MyBot"
                value={read(targetBotDraftAtom)}
                onChange={(v) => set(targetBotDraftAtom, v)}
              />
              <Input
                label="Webhook URL"
                type="password"
                placeholder={
                  selected.webhookConfigured
                    ? `已配置（${selected.webhookUrlPreview}），留空保持不变`
                    : '粘贴 Bot 自动化卡片 Copy URL'
                }
                value={read(webhookDraftAtom)}
                onChange={(v) => set(webhookDraftAtom, v)}
              />
              <Input
                label="白名单群"
                placeholder="oc_xxxx, oc_yyyy"
                value={read(allowedChatIdsDraftAtom)}
                onChange={(v) => set(allowedChatIdsDraftAtom, v)}
              />
              <Switch
                label="Owner 免 @机器人 直接 /<BotName> 触发"
                checked={read(allowGroupPrefixDraftAtom)}
                disabled={busy !== null}
                onChange={(checked) => set(allowGroupPrefixDraftAtom, checked)}
              />
              <Select
                label="群聊回复方式"
                value={read(groupReplyModeDraftAtom)}
                disabled={busy !== null}
                options={[
                  { value: 'in-place', label: '群内回复（默认）' },
                  { value: 'owner-dm', label: '私密回复到 Owner 私聊' }
                ]}
                onChange={(v) => {
                  if (isGroupReplyMode(v)) set(groupReplyModeDraftAtom, v)
                }}
              />
              <Input
                label="请求超时（秒）"
                placeholder="600"
                value={read(timeoutDraftAtom)}
                onChange={(v) => set(timeoutDraftAtom, v)}
              />
              <Collapsible title="次要选项：/<BotName> 额外 Bot 路由（可选）">
                <Stack gap="xs">
                  <Text size="xs" muted>
                    仅当同一飞书机器人还需通过 /BotName 分发给多个 Orca Bot 时填写；格式为 BotName=https://...（每行一条）。留空保持原配置不变。
                  </Text>
                  <Input
                    label="额外 Bot 路由"
                    type="password"
                    placeholder="留空保持不变；例如 Coder=https://..."
                    value={read(botRoutesDraftAtom)}
                    onChange={(v) => set(botRoutesDraftAtom, v)}
                  />
                </Stack>
              </Collapsible>
              <Text size="xs" muted>
                免 @ 触发与群聊「引用消息」上下文均依赖飞书敏感权限 <Code>im:message.group_msg</Code>（非 Owner 未 @ 消息静默忽略）；私密回复时群内不发卡片且私聊附带来源群跳转；超时范围 5–3600 秒（仅对新请求生效）。
              </Text>
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="solid"
                  disabled={busy !== null}
                  onPress={() => void handleSaveBasicConfig(snap, selected)}
                >
                  保存
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onPress={() => cancelEditBasic(selected, snap)}
                >
                  取消
                </Button>
              </Row>
            </Stack>
          )}
        </Stack>
      </Card>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>Owner 认主配对</Heading>
            <Text size="xs" weight="medium" tone={ownerStatusTone}>
              {ownerStatusLabel}
            </Text>
          </Row>

          {owner.ownerOpenId ? (
            <Stack gap="xs">
              <KeyValue
                label="Owner 认主配对"
                items={[
                  { label: 'Owner 备注', value: owner.ownerName || '未设置' },
                  { label: 'Open ID（已脱敏）', value: owner.ownerOpenId, code: true },
                  {
                    label: '配对时间',
                    value: owner.pairedAt ? formatDateTime(owner.pairedAt) : '未知'
                  }
                ]}
              />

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

              {editingOwnerName ? (
                <Row gap="xs" align="end">
                  <Box grow>
                    <Input
                      label="Owner 备注名称"
                      placeholder="例如：张三"
                      value={read(ownerNameDraftAtom)}
                      onChange={(v) => set(ownerNameDraftAtom, v)}
                      onSubmit={() => void handleSaveOwnerName(selected.appId)}
                    />
                  </Box>
                  <Button
                    size="sm"
                    variant="solid"
                    disabled={busy !== null}
                    onPress={() => void handleSaveOwnerName(selected.appId)}
                  >
                    保存备注
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    onPress={() => cancelEditOwnerName(selected)}
                  >
                    取消
                  </Button>
                </Row>
              ) : confirmingRevoke ? (
                <Row gap="xs" align="center" wrap>
                  <Text size="xs" tone="danger">
                    确认核销当前 Owner 绑定与待配对码？
                  </Text>
                  <Button
                    size="xs"
                    variant="solid"
                    tone="danger"
                    disabled={busy !== null}
                    onPress={() => void handleRevokePairing(snap, selected.appId)}
                  >
                    确认核销
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy !== null}
                    onPress={() => set(confirmRevokeAppIdAtom, null)}
                  >
                    取消
                  </Button>
                </Row>
              ) : (
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="edit"
                    disabled={busy !== null}
                    onPress={() => beginEditOwnerName(selected)}
                  >
                    改备注
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    disabled={busy !== null}
                    onPress={() => set(confirmRevokeAppIdAtom, selected.appId)}
                  >
                    核销重配
                  </Button>
                </Row>
              )}
            </Stack>
          ) : (
            <Stack gap="xs">
              <Text size="xs" muted>
                {expectedOwner
                  ? owner.copiedFromAppId
                    ? `已复用来自 ${owner.copiedFromAppId} 的 Owner 身份（${expectedOwner}）：该账号首次私聊机器人核对一致后即自动认主。`
                    : `一键创建者 open_id：${expectedOwner}。仅该账号首次私聊机器人时才会自动认主，此前不算已认主。`
                  : '每个飞书应用独立配对或一键复用已有应用的 Owner，未配对前不会唤醒本机 Bot。'}
              </Text>

              {expectedOwner && owner.expectedOwnerMismatchAt ? (
                <Callout tone="warning" icon="warning" title="私聊账号与预绑定 Owner 不一致">
                  <Text size="xs">
                    <RelativeTime at={owner.expectedOwnerMismatchAt} /> 有其他飞书账号私聊了机器人，已保持未认主。如需绑定该账号，请点「生成配对码」，再在私聊里发送 /pair 配对码。
                  </Text>
                </Callout>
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

              {copyCandidates.length > 0 ? (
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
                          onPress={() => void handleCopyOwnerFromApp(src.appId, selected.appId)}
                        >
                          {hasUnion
                            ? `复用 ${src.targetBot} 的 Owner`
                            : `复用 ${src.targetBot} 的 Owner（待同步 union_id）`}
                        </Button>
                      )
                    })}
                  </Row>
                </Stack>
              ) : null}

              {confirmingRevoke ? (
                <Row gap="xs" align="center" wrap>
                  <Text size="xs" tone="danger">
                    {expectedOwner ? '确认取消预绑定并清除待配对码？' : '确认作废当前配对码？'}
                  </Text>
                  <Button
                    size="xs"
                    variant="solid"
                    tone="danger"
                    disabled={busy !== null}
                    onPress={() => void handleRevokePairing(snap, selected.appId)}
                  >
                    确认取消
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy !== null}
                    onPress={() => set(confirmRevokeAppIdAtom, null)}
                  >
                    返回
                  </Button>
                </Row>
              ) : (
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    variant="solid"
                    disabled={busy !== null}
                    onPress={() => void handleGeneratePairingCode(snap, selected.appId)}
                  >
                    生成配对码
                  </Button>
                  {expectedOwner || pendingCode ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      disabled={busy !== null}
                      onPress={() => set(confirmRevokeAppIdAtom, selected.appId)}
                    >
                      {expectedOwner ? '取消预绑定' : '作废配对码'}
                    </Button>
                  ) : null}
                </Row>
              )}
            </Stack>
          )}
        </Stack>
      </Card>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>应用凭证与连接诊断</Heading>
            {!editingCredentials ? (
              <Button
                size="xs"
                variant="outline"
                icon="edit"
                disabled={busy !== null}
                onPress={() => beginEditCredentials(selected, snap)}
              >
                修改凭证
              </Button>
            ) : null}
          </Row>

          {!editingCredentials ? (
            <Stack gap="xs">
              <KeyValue label="应用凭证与连接诊断" items={credentialItems} />
              {conn.error ? (
                <Callout tone="danger" icon="error" title="连接异常">
                  <Text size="xs">{conn.error}</Text>
                </Callout>
              ) : null}
              {replaceRegActive
                ? renderOneClickWaitingOrResult(snap.registration, replaceRetryOpts, busy)
                : null}
            </Stack>
          ) : (
            <Stack gap="xs">
              <Input
                label="Feishu App ID"
                placeholder="cli_xxxxxxxxxxxx"
                value={read(appIdDraftAtom)}
                onChange={(v) => set(appIdDraftAtom, v)}
              />
              <Select
                label="Open API 域名"
                value={read(domainDraftAtom)}
                options={[
                  { value: 'https://open.feishu.cn', label: '飞书 (open.feishu.cn)' },
                  { value: 'https://open.larksuite.com', label: 'Lark 国际版 (open.larksuite.com)' }
                ]}
                onChange={(v) => set(domainDraftAtom, v)}
              />
              <Input
                label="Feishu App Secret"
                type="password"
                placeholder={
                  selected.hasAppSecret
                    ? '留空保持当前 Secret 不变'
                    : '输入自建应用 App Secret（保存后自动清空）'
                }
                value={read(secretDraftAtom)}
                onChange={(v) => set(secretDraftAtom, v)}
                onSubmit={() => void handleSaveCredentials(snap, selected)}
              />
              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant="solid"
                  disabled={busy !== null}
                  onPress={() => void handleSaveCredentials(snap, selected)}
                >
                  保存凭证
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  disabled={busy !== null || !selected.hasAppSecret}
                  onPress={() => void handleClearSecret(snap, selected.appId)}
                >
                  清除 Secret
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onPress={() => cancelEditCredentials(selected, snap)}
                >
                  取消
                </Button>
              </Row>

              <Separator />

              <Collapsible
                title="一键新建并替换当前飞书应用"
                open={replaceRegActive || read(replaceDisclosureOpenAtom)}
                onChange={(next) => set(replaceDisclosureOpenAtom, next)}
              >
                <Stack gap="xs">
                  {replaceRegActive
                    ? renderOneClickWaitingOrResult(snap.registration, replaceRetryOpts, busy)
                    : null}
                  {!replaceWaiting ? (
                    <Stack gap="xs">
                      <Text size="xs" muted>
                        只申请插件用到的权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。改用一键新建会替换当前 App ID / Secret，并重置该应用的 Owner 认主。
                      </Text>
                      <Row gap="xs">
                        <Button
                          size="sm"
                          variant="outline"
                          tone="warning"
                          disabled={busy !== null}
                          onPress={() => void handleStartRegistration(replaceRetryOpts)}
                        >
                          一键新建并替换当前应用
                        </Button>
                      </Row>
                    </Stack>
                  ) : null}
                </Stack>
              </Collapsible>
            </Stack>
          )}

          <Separator />

          {confirmingDelete ? (
            <Row gap="xs" align="center" wrap>
              <Text size="xs" tone="danger">
                {`确认删除 ${selected.targetBot} (${selected.appId})？将清除密钥与配对状态。`}
              </Text>
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                disabled={busy !== null}
                onPress={() => void handleDeleteApp(selected.appId)}
              >
                确认删除
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== null}
                onPress={() => set(confirmDeleteAppIdAtom, null)}
              >
                取消
              </Button>
            </Row>
          ) : (
            <Row justify="between" align="center">
              <Text size="xs" muted>
                删除应用将断开长连接并清除密钥与配对状态。
              </Text>
              <Button
                size="xs"
                variant="ghost"
                tone="danger"
                icon="delete"
                disabled={busy !== null}
                onPress={() => set(confirmDeleteAppIdAtom, selected.appId)}
              >
                删除应用
              </Button>
            </Row>
          )}
        </Stack>
      </Card>
    </Stack>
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
        <Spinner label="正在加载 Lark Bot 桥接状态" />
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
  const addingOpen = read(addingAppAtom)
  const showAddCard = apps.length === 0 || addingOpen
  const replaceRegistration = isReplaceRegistration(snap.registration)
  const addRegActive =
    !replaceRegistration &&
    ((snap.registration.state === 'waiting' && Boolean(snap.registration.verificationUrl)) ||
      registrationResultVisible(snap.registration))

  const currentTab = read(activeTabAtom)
  const requestsTabLabel = snap.stats.inFlight > 0 ? `请求 (${snap.stats.inFlight})` : '请求'

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Lark Bot</Heading>
          <Text size="xs" muted>
            {headerSummaryText(snap)}
          </Text>
        </Row>
        {apps.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            icon={addingOpen ? undefined : 'add'}
            disabled={busy !== null}
            onPress={() => set(addingAppAtom, !read(addingAppAtom))}
          >
            {addingOpen ? '收起添加' : '添加应用'}
          </Button>
        ) : null}
      </Row>

      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'info'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}

      {showAddCard ? renderAddAppCard(snap, busy, apps.length === 0, addRegActive) : null}

      {apps.length === 0 ? renderUnboundBotsCollapsible(snap, true, busy) : null}

      {apps.length > 0 && !showAddCard && addRegActive
        ? renderOneClickWaitingOrResult(
            snap.registration,
            snap.registration.targetBot
              ? { addNew: true, targetBot: snap.registration.targetBot, quickAdd: true }
              : { addNew: true },
            busy
          )
        : null}

      {apps.length > 0 && selected ? (
        <Tabs
          label="主导航"
          value={currentTab}
          onChange={(v) => {
            const nextTab = v === 'requests' || v === 'settings' ? v : 'apps'
            if (read(activeTabAtom) === 'settings' && nextTab !== 'settings') {
              resetEditAndConfirmStates()
            }
            set(activeTabAtom, nextTab)
          }}
        >
          <Tab value="apps" label={`应用 (${apps.length})`} icon="bot">
            {renderAppsTab(snap, apps, busy)}
          </Tab>
          <Tab value="requests" label={requestsTabLabel} icon="activity">
            {renderRequestsTab(snap, apps)}
          </Tab>
          <Tab value="settings" label="设置" icon="settings">
            {renderSettingsTab(snap, apps, selected, busy)}
          </Tab>
        </Tabs>
      ) : null}
    </Stack>
  )
}
