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
  Field,
  Heading,
  Input,
  KeyValue,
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
  Table,
  Text,
  Textarea,
  type KeyValueItem,
  type OrcaNode,
  type PanelContext,
  type TableRow,
  type Tone
} from 'orca'
import { ITEM_ACTION_LABELS, ITEM_STATUS_META } from './lark/item-cards'
import { isHttpWebhookUrl, WEBHOOK_URL_HELP } from './routes'
import {
  buildAutomationCommand,
  buildGroupAutomationCommand,
  buildMcpToolCommand,
  buildSetupChecklist
} from './setup-guide'
import {
  isGroupReplyMode,
  MAX_GROUP_RECENT_CONTEXT_MESSAGES,
  parseRecentContextOverrides,
  validateGroupRecentContextMessages,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BotRouteSummary,
  type BridgeSnapshot,
  type FeishuSignals,
  type ConnectionState,
  type RequestSummary,
  type SelfCheckSnapshot
} from './types'
import type { RouteEditResult, ScopeHelper, SettingsPatch } from './protocol'

const snapshotAtom = atom<BridgeSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const noticeAtom = atom<{ tone: 'success' | 'danger' | 'warning' | 'neutral'; text: string } | null>(
  null
)
const secretDraftAtom = atom('secretDraft', '')
const appIdDraftAtom = atom('appIdDraft', '')
const webhookDraftAtom = atom('webhookDraft', '')
const targetBotDraftAtom = atom('targetBotDraft', '')
/** The default Bot the draft above was last filled from (route edits change it behind the form). */
const syncedTargetBotAtom = atom<string | null>(null)
const timeoutDraftAtom = atom('timeoutDraft', '')
const recentDraftAtom = atom('recentContextDraft', '')
/** Per-group overrides being edited; null until the first snapshot fills it. */
const recentOverridesDraftAtom = atom<string | null>(null)
const wizardWebhookDraftAtom = atom('wizardWebhookDraft', '')
/** `finishedAt` of the one-click result the user dismissed, so its callout stays hidden. */
const registrationDismissedAtom = atom<number | null>(null)
/** Launcher link + manual steps for the group-item scopes / card callback (fetched on demand). */
const scopeHelperAtom = atom<ScopeHelper | null>(null)

/** Route editor under the route table: add a new Bot, or edit the selected one (by name). */
type RouteEditor = { mode: 'add' } | { mode: 'edit'; name: string }
const routeEditorAtom = atom<RouteEditor | null>(null)
const routeNameDraftAtom = atom('')
/** A new webhook URL being pasted; never filled from the worker (URLs are never echoed). */
const routeUrlDraftAtom = atom('')
const routeErrorsAtom = atom<{ botName?: string; webhookUrl?: string }>({})
/** Panels have no dialogs: 删除 turns into 「再点一次确认删除」 for 3 seconds. */
const deleteArmedAtom = atom<{ name: string; until: number } | null>(null)
const DELETE_CONFIRM_MS = 3000
let deleteDisarmTimer: ReturnType<typeof setTimeout> | undefined

function syncDraftsFromSnapshot(snap: BridgeSnapshot): void {
  if (!read(appIdDraftAtom) && snap.appId) {
    set(appIdDraftAtom, snap.appId)
  }
  // Follow the default Bot unless the person typed another name that is not saved yet.
  const draft = read(targetBotDraftAtom)
  if (snap.targetBot && (!draft || draft === read(syncedTargetBotAtom))) {
    set(targetBotDraftAtom, snap.targetBot)
  }
  if (snap.targetBot) set(syncedTargetBotAtom, snap.targetBot)
  if (!read(timeoutDraftAtom) && snap.requestTimeoutSec) {
    set(timeoutDraftAtom, String(snap.requestTimeoutSec))
  }
  if (!read(recentDraftAtom) && typeof snap.groupRecentContextMessages === 'number') {
    set(recentDraftAtom, String(snap.groupRecentContextMessages))
  }
  if (read(recentOverridesDraftAtom) === null && typeof snap.groupRecentContextOverrides === 'string') {
    set(recentOverridesDraftAtom, snap.groupRecentContextOverrides)
  }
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

async function handleSaveSecret(): Promise<void> {
  const secret = read(secretDraftAtom).trim()
  if (!secret) {
    set(noticeAtom, { tone: 'warning', text: '请先输入 Feishu App Secret。' })
    return
  }
  await runAction('saveSecret', async () => {
    await plugin.request('bridge.saveSecret', { appSecret: secret })
    set(secretDraftAtom, '')
    set(noticeAtom, {
      tone: 'success',
      text: 'App Secret 已安全写入 Orca secrets:own，凭证就绪后将自动连接。'
    })
    await refreshSnapshot()
  })
}

async function handleClearSecret(): Promise<void> {
  await runAction('clearSecret', async () => {
    await plugin.request('bridge.clearSecret')
    set(secretDraftAtom, '')
    set(noticeAtom, { tone: 'neutral', text: '已清除 App Secret 并断开长连接。' })
    await refreshSnapshot()
  })
}

async function handleSaveQuickConfig(): Promise<void> {
  const timeoutRaw = read(timeoutDraftAtom).trim()
  const webhookUrl = read(webhookDraftAtom).trim()
  if (webhookUrl && !isHttpWebhookUrl(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: WEBHOOK_URL_HELP })
    return
  }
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
    const patch: SettingsPatch = {}
    const appId = read(appIdDraftAtom).trim()
    const targetBot = read(targetBotDraftAtom).trim()
    if (appId) patch.appId = appId
    // Only a changed name: a stale draft must never revert a default swapped in the route editor.
    if (targetBot && targetBot !== read(snapshotAtom)?.targetBot) patch.targetBot = targetBot
    if (webhookUrl) patch.webhookUrl = webhookUrl
    if (requestTimeoutSec !== undefined) patch.requestTimeoutSec = requestTimeoutSec
    const snap = await plugin.request('bridge.updateSettings', patch)
    set(snapshotAtom, snap)
    set(syncedTargetBotAtom, snap.targetBot)
    set(timeoutDraftAtom, String(snap.requestTimeoutSec))
    if (webhookUrl) set(webhookDraftAtom, '')
    set(noticeAtom, {
      tone: 'success',
      text: '基础配置已保存到插件设置，凭证就绪后将自动连接。'
    })
  })
}

/** Saves the recent-group-chat count and the per-group overrides (validated here and in the worker). */
async function handleSaveRecentContext(): Promise<void> {
  const checked = validateGroupRecentContextMessages(read(recentDraftAtom).trim())
  if (!checked.ok) {
    set(noticeAtom, {
      tone: 'warning',
      text: `最近群聊条数需为 0–${MAX_GROUP_RECENT_CONTEXT_MESSAGES} 之间的整数（0 表示关闭，默认 40）。`
    })
    return
  }
  const overrides = read(recentOverridesDraftAtom) ?? ''
  const { invalid } = parseRecentContextOverrides(overrides)
  if (invalid.length > 0) {
    set(noticeAtom, {
      tone: 'warning',
      text: `按群设置每行写成 oc_xxx = 条数（0–${MAX_GROUP_RECENT_CONTEXT_MESSAGES}），这一行不对：${invalid[0]}`
    })
    return
  }
  await runAction('recentContext', async () => {
    const snap = await plugin.request('bridge.updateSettings', {
      groupRecentContextMessages: checked.value,
      groupRecentContextOverrides: overrides
    })
    set(snapshotAtom, snap)
    set(recentDraftAtom, String(snap.groupRecentContextMessages))
    set(recentOverridesDraftAtom, snap.groupRecentContextOverrides)
    set(noticeAtom, {
      tone: 'success',
      text:
        checked.value === 0
          ? '已关闭最近群聊上下文（按群设置里写了条数的群仍会附上）。'
          : `群聊请求会附上触发消息之前最近 ${checked.value} 条群聊。`
    })
  })
}

/** Group trigger / reply-mode toggles apply immediately (no separate save button). */
async function handleGroupSetting(patch: SettingsPatch, okText: string): Promise<void> {
  await runAction('groupSetting', async () => {
    const snap = await plugin.request('bridge.updateSettings', patch)
    set(snapshotAtom, snap)
    set(noticeAtom, { tone: 'success', text: okText })
  })
}

function mergeRegistration(registration: AppRegistrationSnapshot): void {
  const snap = read(snapshotAtom)
  if (snap) set(snapshotAtom, { ...snap, registration })
}

async function handleStartRegistration(replaceExisting: boolean): Promise<void> {
  await runAction('startRegistration', async () => {
    const registration = await plugin.request('bridge.startAppRegistration', { replaceExisting })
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

async function handleSaveWizardWebhook(): Promise<void> {
  const webhookUrl = read(wizardWebhookDraftAtom).trim()
  if (!isHttpWebhookUrl(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: WEBHOOK_URL_HELP })
    return
  }
  await runAction('saveWebhook', async () => {
    const snap = await plugin.request('bridge.updateSettings', { webhookUrl })
    set(snapshotAtom, snap)
    set(wizardWebhookDraftAtom, '')
    set(noticeAtom, { tone: 'success', text: 'Webhook URL 已保存到插件设置（面板只显示脱敏预览）。' })
  })
}

async function handleAllowGroup(chatId: string): Promise<void> {
  await runAction('allowGroup', async () => {
    const snap = await plugin.request('bridge.allowDiscoveredGroup', { chatId })
    set(snapshotAtom, snap)
    set(noticeAtom, { tone: 'success', text: `已把 ${chatId} 加入群白名单：Owner 在群里 @机器人 即可使用。` })
  })
}

async function handleDismissGroup(chatId: string): Promise<void> {
  await runAction('dismissGroup', async () => {
    set(snapshotAtom, await plugin.request('bridge.dismissDiscoveredGroup', { chatId }))
  })
}

async function handleScopeHelper(): Promise<void> {
  await runAction('scopeHelper', async () => {
    set(scopeHelperAtom, await plugin.request('bridge.getScopeHelper'))
  })
}

async function handleGeneratePairingCode(): Promise<void> {
  await runAction('generateCode', async () => {
    const res = await plugin.request('bridge.generatePairingCode')
    set(noticeAtom, {
      tone: 'success',
      text: `配对码已生成：${res.code}（10 分钟内有效），请私聊机器人发送 /pair ${res.code}。`
    })
    await refreshSnapshot()
  })
}

async function handleRevokePairing(): Promise<void> {
  await runAction('revokePairing', async () => {
    await plugin.request('bridge.revokePairing')
    set(noticeAtom, { tone: 'warning', text: '已核销当前 Owner 绑定与待配对码。' })
    await refreshSnapshot()
  })
}

async function handleReconnect(): Promise<void> {
  await runAction('reconnect', async () => {
    const res = await plugin.request('bridge.reconnect')
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: `飞书长连接状态：${res.state}` })
    } else {
      set(noticeAtom, { tone: 'danger', text: res.error ?? '重连失败' })
    }
    await refreshSnapshot()
  })
}

async function handleDisconnect(): Promise<void> {
  await runAction('disconnect', async () => {
    await plugin.request('bridge.disconnect')
    set(noticeAtom, { tone: 'neutral', text: '已主动断开飞书长连接。' })
    await refreshSnapshot()
  })
}

function mergeSelfCheck(selfCheck: SelfCheckSnapshot | undefined): void {
  const snap = read(snapshotAtom)
  if (snap && selfCheck) set(snapshotAtom, { ...snap, selfCheck })
}

async function handleProbeDm(): Promise<void> {
  await runAction('probeDm', async () => {
    const res = await plugin.request('bridge.probeDm')
    mergeSelfCheck(res.selfCheck)
    set(
      noticeAtom,
      res.ok
        ? { tone: 'success', text: '自检卡已发到你的飞书私聊：点卡片上的「我收到了」，健康条会显示往返用时。' }
        : { tone: 'warning', text: res.error }
    )
  })
}

function disarmDelete(): void {
  if (deleteDisarmTimer !== undefined) clearTimeout(deleteDisarmTimer)
  deleteDisarmTimer = undefined
  set(deleteArmedAtom, null)
}

/** Opens the editor for a route (or closes it). The URL field always starts empty. */
function selectRoute(name: string | undefined): void {
  disarmDelete()
  set(routeErrorsAtom, {})
  set(routeUrlDraftAtom, '')
  set(routeEditorAtom, name ? { mode: 'edit', name } : null)
  set(routeNameDraftAtom, name ?? '')
}

function startAddRoute(): void {
  disarmDelete()
  set(routeErrorsAtom, {})
  set(routeUrlDraftAtom, '')
  set(routeNameDraftAtom, '')
  set(routeEditorAtom, { mode: 'add' })
}

/** A refused edit marks its field and keeps what was typed; an applied one takes the new snapshot. */
function applyRouteResult(res: RouteEditResult): res is Extract<RouteEditResult, { ok: true }> {
  if (!res.ok) {
    set(routeErrorsAtom, { [res.field]: res.error })
    return false
  }
  set(snapshotAtom, res.snapshot)
  syncDraftsFromSnapshot(res.snapshot)
  set(routeErrorsAtom, {})
  set(routeUrlDraftAtom, '')
  return true
}

async function handleSaveRoute(): Promise<void> {
  const editor = read(routeEditorAtom)
  if (!editor) return
  const botName = read(routeNameDraftAtom).trim()
  const webhookUrl = read(routeUrlDraftAtom).trim()
  disarmDelete()
  await runAction('route', async () => {
    // Request input must be plain JSON: absent keys are left out, never sent as `undefined`.
    const input: { originalName?: string; botName: string; webhookUrl?: string } = { botName }
    if (editor.mode === 'edit') input.originalName = editor.name
    if (webhookUrl) input.webhookUrl = webhookUrl
    const res = await plugin.request('bridge.upsertRoute', input)
    if (!applyRouteResult(res)) return
    set(routeEditorAtom, { mode: 'edit', name: botName })
    set(routeNameDraftAtom, botName)
    set(noticeAtom, {
      tone: 'success',
      text: editor.mode === 'add' ? `已添加 ${botName}：飞书里发 /${botName} <需求> 交给它。` : `已保存 ${botName}（面板只显示脱敏地址）。`
    })
  })
}

async function handleSetDefaultRoute(name: string): Promise<void> {
  disarmDelete()
  await runAction('route', async () => {
    if (!applyRouteResult(await plugin.request('bridge.setDefaultRoute', { botName: name }))) return
    set(routeEditorAtom, { mode: 'edit', name })
    set(routeNameDraftAtom, name)
    set(noticeAtom, { tone: 'success', text: `${name} 已设为默认 Bot，原默认 Bot 移到 botRoutes。私聊往返需要重新验证。` })
  })
}

/** First press arms (3 s), the second one within the window deletes. */
async function handleDeleteRoute(name: string): Promise<void> {
  const armed = read(deleteArmedAtom)
  if (!armed || armed.name !== name || Date.now() > armed.until) {
    disarmDelete()
    set(deleteArmedAtom, { name, until: Date.now() + DELETE_CONFIRM_MS })
    deleteDisarmTimer = setTimeout(() => {
      deleteDisarmTimer = undefined
      set(deleteArmedAtom, null)
    }, DELETE_CONFIRM_MS)
    return
  }
  disarmDelete()
  await runAction('route', async () => {
    if (!applyRouteResult(await plugin.request('bridge.removeRoute', { botName: name }))) return
    selectRoute(undefined)
    set(noticeAtom, { tone: 'neutral', text: `已删除 ${name} 的路由。` })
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

/** A settled request whose result has not reached Feishu yet (retried on reconnect). */
function deliveryPending(req: RequestSummary): boolean {
  return req.kind !== 'notify' && Boolean(req.outcome) && (req.status !== 'posted' || Boolean(req.deliveryError))
}

function requestTone(
  req: RequestSummary
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  // Never green before the Owner can actually see the result in Feishu.
  if (req.outcome === 'completed') return deliveryPending(req) ? 'warning' : 'success'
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

function renderRegistrationResult(reg: AppRegistrationSnapshot, configured: boolean, busy: string | null): OrcaNode {
  if (reg.state === 'succeeded') {
    return (
      <Callout tone="success" icon="check" title="飞书机器人已创建">
        <Stack gap="xs">
          <Text size="sm">
            App ID <Code>{reg.appId ?? ''}</Code>（{reg.brand === 'lark' ? 'Lark' : '飞书'}）已写入插件设置，App Secret
            已存入 Orca secrets:own，正在自动连接长连接。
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
            onPress={() => void handleStartRegistration(configured)}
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

function renderOneClickCard(snap: BridgeSnapshot, busy: string | null): OrcaNode {
  const reg = snap.registration
  const configured = Boolean(snap.appId && snap.hasAppSecret)
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  return (
    <Card
      title="一键创建飞书机器人"
      description="在飞书里确认一次：自动建应用、开机器人、只申请必需权限、订阅收消息事件，凭证自动写入并连接"
    >
      <Stack gap="sm">
        {waiting && reg.verificationUrl ? (
          <Callout tone="accent" icon="bot" title="等待在飞书中确认">
            <Stack gap="xs">
              <Text size="sm">
                在浏览器（已登录飞书）或飞书里打开确认页，核对应用名称和权限后点创建：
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
        {registrationResultVisible(reg) ? renderRegistrationResult(reg, configured, busy) : null}
        {!waiting ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              只申请插件用到的权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。需要你在飞书里确认一次，企业可能还要管理员审核。
            </Text>
            {configured ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  当前已配置 App ID <Code>{snap.appId}</Code>。改用一键新建的应用会替换当前 App ID / Secret，并重置 Owner 认主。
                </Text>
                <Row gap="xs">
                  <Button
                    size="sm"
                    variant="outline"
                    tone="warning"
                    disabled={busy !== null}
                    onPress={() => void handleStartRegistration(true)}
                  >
                    一键新建并替换当前应用
                  </Button>
                </Row>
              </Stack>
            ) : (
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="solid"
                  icon="rocket"
                  disabled={busy !== null}
                  onPress={() => void handleStartRegistration(false)}
                >
                  一键创建飞书机器人
                </Button>
              </Row>
            )}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function signalBadge(at: number | undefined, yes: string, no: string): OrcaNode {
  return <Badge tone={at ? 'success' : 'neutral'}>{at ? yes : no}</Badge>
}

const RECENT_CHAT_ERROR_LABELS: Record<NonNullable<FeishuSignals['recentChatError']>, string> = {
  permission: '缺少权限',
  not_in_chat: '机器人不在群里',
  timeout: '读取超时',
  unsupported: '连接不支持',
  error: '读取失败'
}

/** Latest outcome wins: a success after an earlier failure reads as working again. */
function latestOutcomeBadge(okAt: number | undefined, errorAt: number | undefined, okText: string, errorText: string): OrcaNode {
  if (okAt && (!errorAt || okAt >= errorAt)) return signalBadge(okAt, okText, '')
  if (errorAt) return <Badge tone="warning">{errorText}</Badge>
  return signalBadge(undefined, '', '未读取')
}

function renderScopeHelper(helper: ScopeHelper): OrcaNode {
  return (
    <Callout tone="accent" icon="link" title="补开权限与卡片回调">
      <Stack gap="xs">
        {helper.url ? (
          <Stack gap="xs">
            <Text size="xs">在已登录飞书的浏览器打开，确认后到「版本管理与发布」发布新版本：</Text>
            <Row gap="xs" wrap>
              <Button size="sm" icon="open-external" onPress={() => void handleOpenExternal(helper.url!)}>
                在浏览器打开
              </Button>
              {helper.consoleUrl ? <Link href={helper.consoleUrl}>打开开发者后台</Link> : null}
            </Row>
            <CodeView code={helper.url} label="补配置链接" wrap />
          </Stack>
        ) : (
          <Text size="xs">还没有 App ID：先完成飞书凭证配置，再生成补配置链接。</Text>
        )}
        <Text size="xs" muted>
          会加上权限 {helper.scopes.join('、')} 和回调 {helper.callbacks.join('、')}。如果链接打不开或没有带上回调，按下面的步骤在开发者后台手动配置：
        </Text>
        <List label="手动配置步骤">
          {helper.manualSteps.map((step, i) => (
            <ListItem key={`step-${i}`} title={`${i + 1}. ${step}`} />
          ))}
        </List>
      </Stack>
    </Callout>
  )
}

function renderGroupsCard(snap: BridgeSnapshot, busy: string | null): OrcaNode {
  const allowed = snap.allowedGroups ?? snap.allowedChatIds.map((chatId) => ({ chatId, ownWebhook: false }))
  const discovered = snap.discoveredGroups ?? []
  const signals = snap.signals ?? {}
  const helper = read(scopeHelperAtom)
  return (
    <Card
      title="群白名单与话题事项"
      description="每个群可绑定自己的 webhook（固定到一个 Orca 聊天）；Bot 开的话题就是事项的侧边栏"
    >
      <Stack gap="sm">
        <Text size="sm" weight="semibold">{`白名单群（${allowed.length}）`}</Text>
        {allowed.length === 0 ? (
          <Text size="xs" muted>
            还没有白名单群：把机器人拉进群并 @ 它一次，群会出现在下面的「发现的群」里，点「加入白名单」即可。
          </Text>
        ) : (
          <List label="白名单群">
            {allowed.map((group) => (
              <ListItem
                key={group.chatId}
                icon="agent"
                title={('name' in group && group.name) || '（未读到群名）'}
                description={group.chatId}
              >
                <Badge tone={group.ownWebhook ? 'accent' : 'neutral'}>
                  {group.ownWebhook
                    ? `独立 webhook${'webhookUrlPreview' in group && group.webhookUrlPreview ? ` ${group.webhookUrlPreview}` : ''}`
                    : '默认 webhook'}
                </Badge>
              </ListItem>
            ))}
          </List>
        )}
        <Text size="xs" muted>
          插件设置 allowedChatIds 每行一条：<Code>oc_xxx</Code> 用默认 webhook，<Code>oc_xxx = https://…</Code> 把该群发给默认 Bot
          的消息送到这个 webhook（每个群一个自动化）；<Code>{'/<BotName>'}</Code> 仍走 botRoutes。
        </Text>
        {discovered.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="semibold">{`发现的群（${discovered.length}）：@了机器人但不在白名单，飞书里没有回应`}</Text>
            {discovered.map((group) => (
              <Stack key={group.chatId} gap="xs">
                <Row justify="between" align="center" wrap>
                  <Text size="sm">{group.name || '（未读到群名，需要 im:chat:readonly）'}</Text>
                  <Row gap="xs" align="center">
                    {group.ownerMentioned ? <Badge tone="accent">Owner @过</Badge> : null}
                    <Badge tone="neutral">{`@ ${group.mentions} 次`}</Badge>
                  </Row>
                </Row>
                <Text size="xs" muted>
                  <Code>{group.chatId}</Code> · 最近 <RelativeTime at={group.lastSeenAt} />
                </Text>
                <Row gap="xs">
                  <Button size="sm" disabled={busy !== null} onPress={() => void handleAllowGroup(group.chatId)}>
                    加入白名单
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onPress={() => void handleDismissGroup(group.chatId)}
                  >
                    忽略
                  </Button>
                </Row>
              </Stack>
            ))}
          </Stack>
        ) : null}
        <Row justify="between" align="center">
          <Text size="sm" muted>
            话题粘性（im:message.group_msg）
          </Text>
          {signalBadge(signals.groupMsgSeenAt, '已检测到', '未检测到')}
        </Row>
        <Text size="xs" muted>
          Owner 在 Bot 开的话题里直接回复（不 @、不写 /Bot名）需要这个权限；没有它时话题里仍可用 @机器人 或 @机器人 /&lt;BotName&gt;。
          本次运行收到过未 @ 机器人的白名单群消息才算检测到。
        </Text>
        <Row justify="between" align="center">
          <Text size="sm" muted>
            卡片按钮回调（card.action.trigger）
          </Text>
          {signalBadge(signals.cardActionSeenAt, '收到过', '还没收到')}
        </Row>
        <Row justify="between" align="center">
          <Text size="sm" muted>
            群名（im:chat:readonly）
          </Text>
          {signals.chatNameReadAt
            ? signalBadge(signals.chatNameReadAt, '可读取', '')
            : signals.chatNameErrorAt
              ? <Badge tone="warning">读取失败</Badge>
              : signalBadge(undefined, '', '未读取')}
        </Row>
        <Row justify="between" align="center">
          <Text size="sm" muted>
            最近群聊上下文（im:message.group_msg）
          </Text>
          {latestOutcomeBadge(
            signals.recentChatReadAt,
            signals.recentChatErrorAt,
            '可读取',
            RECENT_CHAT_ERROR_LABELS[signals.recentChatError ?? 'error']
          )}
        </Row>
        {signals.recentChatError === 'permission' &&
        signals.recentChatErrorAt &&
        (!signals.recentChatReadAt || signals.recentChatErrorAt > signals.recentChatReadAt) ? (
          <Text size="xs" muted>
            最近一次读取群聊被飞书拒绝：请求里只附了一行说明。给应用开通 im:message.group_msg 并发布新版本（「生成补配置链接」可一次补齐）。
          </Text>
        ) : null}
        <Row justify="between" align="center">
          <Text size="sm" muted>
            发言人名字（im:chat:readonly）
          </Text>
          {latestOutcomeBadge(signals.memberNamesReadAt, signals.memberNamesErrorAt, '可读取', '读取失败，显示 User N')}
        </Row>
        <Row gap="xs">
          <Button size="sm" variant="outline" icon="link" disabled={busy !== null} onPress={() => void handleScopeHelper()}>
            生成补配置链接
          </Button>
        </Row>
        {helper ? renderScopeHelper(helper) : null}
      </Stack>
    </Card>
  )
}

function renderThreadsCard(snap: BridgeSnapshot): OrcaNode {
  const threads = snap.threads ?? []
  if (threads.length === 0) return null
  return (
    <Card title="话题事项" description={`Bot 开的话题 ${snap.stats.threadsCount ?? threads.length} 个（显示最近 10 个）`}>
      <List label="Bot 开的话题">
        {threads.map((thread) => (
          <ListItem
            key={thread.conversationKey}
            icon="flag"
            title={thread.title ?? '（还没有事项卡）'}
            description={`${thread.chatName || '群聊'} · ${thread.targetBot}`}
          >
            <Row gap="xs" align="center" justify="between">
              <Row gap="xs" align="center">
                {thread.status ? <Badge tone="accent">{ITEM_STATUS_META[thread.status].label}</Badge> : null}
                {thread.pendingAction ? (
                  <Badge tone="warning">{`等 Bot 处理：${ITEM_ACTION_LABELS[thread.pendingAction]}`}</Badge>
                ) : null}
              </Row>
              <RelativeTime at={thread.updatedAt} muted />
            </Row>
          </ListItem>
        ))}
      </List>
    </Card>
  )
}

function setupRemaining(snap: BridgeSnapshot): number {
  return buildSetupChecklist(snap).filter((step) => !step.done).length
}

/** Open on top while setup is incomplete; once complete it collapses into the bottom fold. */
function renderSetupWizard(snap: BridgeSnapshot, busy: string | null): OrcaNode {
  const steps = buildSetupChecklist(snap)
  const remaining = steps.filter((step) => !step.done).length
  const mcpDone = steps.some((step) => step.id === 'mcp' && step.done)
  const webhookDone = snap.defaultWebhookConfigured
  const setupInfo = snap.setup
  return (
    <Collapsible
      key={remaining === 0 ? 'wizard-done' : 'wizard-open'}
      title="接入向导"
      description={remaining === 0 ? '全部完成，可以在飞书里聊了' : `还差 ${remaining} 项`}
      defaultOpen={remaining > 0}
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
              {step.id === 'dmProbe' && step.done && snap.dmProbeVerifiedAt ? (
                <Row gap="xs" align="center">
                  <Badge tone="success">已验证</Badge>
                  <Text size="xs" muted>· <RelativeTime at={Date.parse(snap.dmProbeVerifiedAt)} /></Text>
                </Row>
              ) : (
                <Badge tone={step.done ? 'success' : 'warning'}>{step.done ? '完成' : '待完成'}</Badge>
              )}
            </ListItem>
          ))}
        </List>
        <Collapsible title="第 3 步：给 Bot 挂回传工具（一次性）" defaultOpen={!mcpDone}>
          <Stack gap="xs">
            <Text size="xs" muted>
              在终端执行（插件目录和 Bot 名已填好）：
            </Text>
            <CodeView
              code={buildMcpToolCommand(setupInfo.mcpBridgePath, snap.targetBot)}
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
              MCP 工具启动时会自动上报。新接 Bot 或升级工具后，请开新会话或重启该 Bot，再私聊发送「测试」。
            </Text>
          </Stack>
        </Collapsible>
        <Collapsible title="第 4 步：创建 webhook 自动化并粘贴 URL（一次性）" defaultOpen={!webhookDone}>
          <Stack gap="xs">
            <Text size="xs" muted>
              在终端执行，给 {snap.targetBot} 建一条 webhook.call 自动化：
            </Text>
            <CodeView
              code={buildAutomationCommand(snap.targetBot, setupInfo.pluginDir)}
              language="bash"
              label="创建自动化命令"
              wrap
            />
            <Text size="xs" muted>
              提示词很短：群聊、话题和按钮的完整规则在插件目录的 docs/bot-bridge-protocol.md，Bot 遇到时按需读取
              {setupInfo.pluginDir ? '。' : '（命令里的 <PLUGIN_DIR> 同样要换成插件目录）。'}
              {'--runs-in new（默认）每次运行新开一个会话（不记得上一轮，但仍在同一个 Bot 的目录里、用它的记忆和工具）；例外：在 Home Chat 以外的聊天或群房间里建的，会在那个聊天 / 房间里运行，在终端里执行这条命令没有这个问题。--runs-in chat 接着 Bot 的主聊天（Home Chat）运行；--runs-in chat:<CHAT_ID> 接着指定聊天运行（聊天关掉后运行会失败），见下面的按群自动化。'}
            </Text>
            <Text size="xs" muted>
              然后在 Orca 里打开这条自动化的卡片，点 Copy URL，粘贴到这里。Orca 没有命令能打印这个 URL，只能手动复制。
            </Text>
            <Input
              label="粘贴 Webhook URL"
              type="password"
              placeholder={webhookDone ? `当前默认路由（${snap.webhookUrlPreview}）` : 'https://…'}
              value={read(wizardWebhookDraftAtom)}
              onChange={(val) => set(wizardWebhookDraftAtom, val)}
              onSubmit={() => void handleSaveWizardWebhook()}
            />
            <Row gap="xs">
              <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveWizardWebhook()}>
                保存 Webhook URL
              </Button>
            </Row>
            <Text size="xs" muted>
              可选：每个群一个 Orca 聊天。给这个群单独建一条自动化，用 --runs-in chat:&lt;CHAT_ID&gt;（来自 orca bot chats）固定到该聊天，合并依据推荐
              subject-from=body.conversation_key（同一会话连发的消息并进正在跑的那一轮）；复制它的 URL，在群白名单里写成 oc_xxx = &lt;这条 URL&gt;。
              它的提示词在上面那段之后多了按群的约定（只接这个群；主人发“状态”时按协议文档列出这个聊天里挂着话题的未关闭事项），执行前把命令里两处
              &lt;群名&gt; 换成群名。{"群名里有 ' 时写成 '\\''（命令用单引号，手动替换时同样适用于 <PLUGIN_DIR>）。"}
            </Text>
            <CodeView
              code={buildGroupAutomationCommand(snap.targetBot, undefined, undefined, setupInfo.pluginDir)}
              language="bash"
              label="按群自动化命令"
              wrap
            />
          </Stack>
        </Collapsible>
        <Text size="xs" muted>
          一键创建者首次私聊会核对账号并认主。其他账号可在「Owner 认主」生成配对码，再发送 /pair。
        </Text>
      </Stack>
    </Collapsible>
  )
}

function connectionHealth(state: ConnectionState): { value: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { value: '● 在线', tone: 'success' }
    case 'connecting':
      return { value: '连接中…', tone: 'warning' }
    case 'error':
      return { value: '连接异常', tone: 'danger' }
    case 'offline':
      return { value: '未连接', tone: 'neutral' }
    case 'unconfigured':
      return { value: '待配置凭证', tone: 'neutral' }
  }
}

function selfCheckHealth(selfCheck: SelfCheckSnapshot | undefined): { value: string; tone: Tone } {
  if (!selfCheck) return { value: '未自检', tone: 'neutral' }
  switch (selfCheck.state) {
    case 'confirmed':
      return { value: `✓ ${((selfCheck.latencyMs ?? 0) / 1000).toFixed(1)} s`, tone: 'success' }
    case 'sent':
      return { value: '已发出，等你在飞书点「我收到了」', tone: 'accent' }
    case 'failed':
      return { value: `发送失败${selfCheck.error ? `：${selfCheck.error}` : ''}`, tone: 'danger' }
  }
}

/** Top fold: one muted box answering "does it work right now?". */
function renderHealthBar(snap: BridgeSnapshot, busy: string | null): OrcaNode {
  const conn = snap.connection
  const link = connectionHealth(conn.state)
  const selfCheck = selfCheckHealth(snap.selfCheck)
  const items: KeyValueItem[] = [
    { label: '飞书长连接', value: link.value, tone: link.tone },
    { label: '本地回环', value: conn.callbackUrl ? '● 就绪' : '未启动', tone: conn.callbackUrl ? 'success' : 'neutral' },
    {
      label: '默认 Bot',
      value: snap.defaultWebhookConfigured ? snap.targetBot : `${snap.targetBot} · 未配 Webhook`,
      tone: snap.defaultWebhookConfigured ? 'accent' : 'warning'
    },
    {
      label: 'Bot 回复验证',
      value: snap.dmProbeVerified ? '✓ 已验证' : '待验证（私聊发「测试」）',
      tone: snap.dmProbeVerified ? 'success' : 'warning'
    },
    { label: '私聊自检', value: selfCheck.value, tone: selfCheck.tone }
  ]
  const confirmedAt = snap.selfCheck?.state === 'confirmed' ? snap.selfCheck.confirmedAt : undefined
  const verifiedAt = snap.dmProbeVerified && snap.dmProbeVerifiedAt ? Date.parse(snap.dmProbeVerifiedAt) : undefined
  return (
    <Box background="muted" padding="sm" radius="md" gap="xs">
      <KeyValue label="健康状态" items={items} />
      {confirmedAt || verifiedAt ? (
        <Text size="xs" muted>
          {confirmedAt ? <>私聊自检 <RelativeTime at={confirmedAt} /></> : null}
          {confirmedAt && verifiedAt ? ' · ' : null}
          {verifiedAt ? <>Bot 回复验证 <RelativeTime at={verifiedAt} /></> : null}
        </Text>
      ) : null}
      {conn.error ? (
        <Callout tone="danger" icon="error" title="连接异常">
          <Text size="xs">{conn.error}</Text>
        </Callout>
      ) : null}
      <Row gap="xs" wrap>
        <Button size="sm" variant="outline" icon="bot" disabled={busy !== null} onPress={() => void handleProbeDm()}>
          发一张自检卡到我的私聊
        </Button>
      </Row>
    </Box>
  )
}

function routeStatus(route: BotRouteSummary): string {
  if (!route.webhookConfigured) return '— 未配置'
  if (route.webhookInvalid) return '⚠ 地址无效'
  return route.verifiedAt ? '✓ 已验证' : '⚠ 未打通'
}

const ROUTE_COLUMNS = [
  { key: 'bot', label: 'Bot', minWidth: 'xs' },
  { key: 'webhook', label: 'Webhook', hideBelow: 'sm' },
  { key: 'source', label: '来源', hideBelow: 'md' },
  { key: 'status', label: '状态', minWidth: 'xs' }
] as const

function routeRows(snap: BridgeSnapshot): TableRow[] {
  const rows: TableRow[] = snap.routes.map((route) => ({
    key: `route:${route.name}`,
    cells: {
      bot: route.isDefault ? `${route.name} ★` : route.name,
      webhook: route.webhookConfigured ? route.webhookUrlPreview : '未配置',
      source: route.provenance,
      status: routeStatus(route)
    }
  }))
  // A group's own webhook replaces the default Bot's URL in that group (edited with the allowlist).
  for (const group of snap.allowedGroups ?? []) {
    if (!group.ownWebhook) continue
    rows.push({
      key: `group:${group.chatId}`,
      disabled: true,
      cells: {
        bot: `${group.name || group.chatId} → ${snap.targetBot}`,
        webhook: group.webhookUrlPreview ?? '已配置',
        source: `群 ${group.chatId} 独立`,
        status: group.verifiedAt ? '✓ 已验证' : '—'
      }
    })
  }
  return rows
}

function findRoute(snap: BridgeSnapshot, name: string): BotRouteSummary | undefined {
  const target = name.toLowerCase()
  return snap.routes.find((route) => route.name.toLowerCase() === target)
}

function renderRouteEditor(snap: BridgeSnapshot, editor: RouteEditor, busy: string | null): OrcaNode {
  const route = editor.mode === 'edit' ? findRoute(snap, editor.name) : undefined
  if (editor.mode === 'edit' && !route) return null
  const errors = read(routeErrorsAtom)
  const armed = read(deleteArmedAtom)
  const deleteArmed = Boolean(route && armed && armed.name === route.name)
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Text size="sm" weight="semibold">
        {route ? `编辑 ${route.name}${route.isDefault ? '（默认 Bot）' : ''}` : '添加 Bot'}
      </Text>
      <Field
        label="Bot 名"
        description={route ? `来源：${route.provenance}` : '飞书里用 /<Bot名> 指定它，不能有空格'}
        error={errors.botName}
        required
      >
        <Input
          label="Bot 名"
          labelHidden
          placeholder="Rotta"
          value={read(routeNameDraftAtom)}
          invalid={Boolean(errors.botName)}
          onChange={(val) => set(routeNameDraftAtom, val)}
        />
      </Field>
      <Field
        label="Webhook URL"
        description={
          route
            ? route.webhookConfigured
              ? `当前 ${route.webhookUrlPreview}（原文不回显）`
              : '当前未配置'
            : 'Orca 里这个 Bot 的 webhook.call 自动化卡片上的 Copy URL'
        }
        error={errors.webhookUrl}
        required={!route}
      >
        <Input
          label="Webhook URL"
          labelHidden
          type="password"
          placeholder={route ? '粘贴新地址，留空不变' : '粘贴 Orca 自动化卡片的 Copy URL'}
          value={read(routeUrlDraftAtom)}
          invalid={Boolean(errors.webhookUrl)}
          onChange={(val) => set(routeUrlDraftAtom, val)}
          onSubmit={() => void handleSaveRoute()}
        />
      </Field>
      <Row gap="xs" wrap>
        <Button size="sm" disabled={busy !== null} onPress={() => void handleSaveRoute()}>
          保存
        </Button>
        {route && !route.isDefault ? (
          <Button
            size="sm"
            variant="outline"
            icon="star"
            disabled={busy !== null || !route.webhookConfigured || Boolean(route.webhookInvalid)}
            onPress={() => void handleSetDefaultRoute(route.name)}
          >
            设为默认
          </Button>
        ) : null}
        {route && !route.isDefault ? (
          <Button
            size="sm"
            variant={deleteArmed ? 'solid' : 'ghost'}
            tone="danger"
            icon="delete"
            disabled={busy !== null}
            onPress={() => void handleDeleteRoute(route.name)}
          >
            {deleteArmed ? '再点一次确认删除' : '删除'}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onPress={() => selectRoute(undefined)}>
          取消
        </Button>
      </Row>
    </Box>
  )
}

/** Middle fold: every effective route (with provenance and status), its diagnostics and editor. */
function renderRoutesZone(snap: BridgeSnapshot, busy: string | null): OrcaNode {
  const editor = read(routeEditorAtom)
  const selectedRoute = editor?.mode === 'edit' ? findRoute(snap, editor.name) : undefined
  const issues = snap.routeIssues ?? []
  return (
    <Stack gap="sm">
      <Heading level={3}>多 Bot 路由</Heading>
      <Table
        label="Bot 路由"
        columns={ROUTE_COLUMNS}
        rows={routeRows(snap)}
        selectionMode="single"
        selected={selectedRoute ? [`route:${selectedRoute.name}`] : []}
        maxHeight="sm"
        emptyText="还没有 Bot 路由"
        onSelectionChange={({ keys }) => {
          const key = keys[0]
          selectRoute(key?.startsWith('route:') ? key.slice('route:'.length) : undefined)
        }}
      />
      {issues.length > 0 ? (
        <Callout tone="warning" icon="warning" title={`botRoutes 有 ${issues.length} 行需要处理`}>
          <Stack gap="xs">
            {issues.map((issue) => (
              <Text key={`${issue.line}-${issue.kind}`} size="xs">
                第 {issue.line} 行 <Code>{issue.preview}</Code>：{issue.reason}
              </Text>
            ))}
            <Text size="xs" muted>
              在这里保存、设为默认或删除 Bot 时，botRoutes 会按每行 Bot名=地址 写回；没生效的行改成「# 无效（原因）：原文」注释留在设置里，不会被删掉。
            </Text>
          </Stack>
        </Callout>
      ) : null}
      {editor ? renderRouteEditor(snap, editor, busy) : null}
      <Row gap="xs" wrap>
        <Button size="sm" variant="outline" icon="add" disabled={busy !== null} onPress={() => startAddRoute()}>
          + 添加 Bot
        </Button>
      </Row>
      <Text size="xs" muted>
        选中一行即可编辑。私聊默认交给 {snap.targetBot}，发 <Code>{'/<Bot名> <需求>'}</Code> 指定 Bot；白名单群里 Owner 发{' '}
        <Code>{'@机器人 <需求>'}</Code>（群配了独立 webhook 时交给该群的自动化），<Code>{'@机器人 /<Bot名> <需求>'}</Code> 指定 Bot
        {snap.allowGroupPrefixWithoutMention ? '（Owner 可省略 @机器人）' : ''}。
      </Text>
    </Stack>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.snapshot', (snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
      syncDraftsFromSnapshot(snap)
    }),
    {
      dispose: () => {
        if (deleteDisarmTimer !== undefined) clearTimeout(deleteDisarmTimer)
        deleteDisarmTimer = undefined
      }
    }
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

  const conn = snap.connection
  const owner = snap.ownerPairing
  const pendingCode = owner.pendingCode
  const expectedOwner = !owner.ownerOpenId ? owner.expectedOwnerOpenId : undefined
  const configured = Boolean(snap.appId && snap.hasAppSecret)
  // Keep one-click creation on top while setting up or while it has something to show.
  const oneClickOnTop =
    !configured || snap.registration.state === 'waiting' || registrationResultVisible(snap.registration)

  const remaining = setupRemaining(snap)
  const groupsCount = (snap.allowedGroups ?? snap.allowedChatIds).length
  const appIdSummary = snap.appId ? `${snap.appId.slice(0, 7)}…` : '未填 App ID'
  const ownerSummary = owner.ownerOpenId
    ? '已配对'
    : pendingCode
      ? `配对码 ${pendingCode.code} 待使用`
      : expectedOwner
        ? '等创建者第一次私聊'
        : '未配对'

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading level={2}>Lark Bot</Heading>
        <Row gap="xs" align="center">
          <Badge tone={connectionTone(conn.state)}>{connectionLabel(conn.state)}</Badge>
          <Button size="xs" icon="refresh" disabled={busy !== null} onPress={() => void handleReconnect()}>
            Reconnect
          </Button>
          <Button
            size="xs"
            variant="outline"
            icon="stop"
            disabled={busy !== null || conn.state === 'offline' || conn.state === 'unconfigured'}
            onPress={() => void handleDisconnect()}
          >
            Disconnect
          </Button>
        </Row>
      </Row>

      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'info'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}

      {renderHealthBar(snap, busy)}

      {oneClickOnTop ? renderOneClickCard(snap, busy) : null}

      {remaining > 0 ? renderSetupWizard(snap, busy) : null}

      {renderRoutesZone(snap, busy)}

      <Collapsible
        key="credentials"
        title="飞书凭证与基础配置"
        description={`${appIdSummary} · Secret ${snap.hasAppSecret ? '已存' : '未存'} · 超时 ${snap.requestTimeoutSec}s`}
      >
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              App Secret
            </Text>
            <Badge tone={snap.hasAppSecret ? 'success' : 'warning'}>
              {snap.hasAppSecret ? 'Saved in Keyring' : 'Missing'}
            </Badge>
          </Row>
          <Input
            label="Feishu App Secret"
            type="password"
            placeholder="输入自建应用 App Secret（保存后自动清空输入框）"
            value={read(secretDraftAtom)}
            onChange={(val) => set(secretDraftAtom, val)}
            onSubmit={() => void handleSaveSecret()}
          />
          <Row gap="xs">
            <Button
              size="sm"
              disabled={busy !== null}
              onPress={() => void handleSaveSecret()}
            >
              保存 Secret
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={busy !== null || !snap.hasAppSecret}
              onPress={() => void handleClearSecret()}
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
              snap.defaultRouteOverriddenByBotRoutes
                ? '同名 botRoutes 当前优先，留空保持不变'
                : snap.defaultWebhookConfigured
                  ? `已配置（${snap.webhookUrlPreview}），留空保持不变`
                  : '粘贴 Bot 自动化卡片 Copy URL'
            }
            value={read(webhookDraftAtom)}
            onChange={(val) => set(webhookDraftAtom, val)}
          />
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
              onPress={() => void handleSaveQuickConfig()}
            >
              保存基础配置
            </Button>
          </Row>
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
          {!oneClickOnTop ? renderOneClickCard(snap, busy) : null}
        </Stack>
      </Collapsible>

      <Collapsible
        key="groups"
        title="群聊与话题事项"
        description={`${groupsCount} 个白名单群 · 免@ ${snap.allowGroupPrefixWithoutMention ? '开' : '关'} · ${
          snap.groupReplyMode === 'owner-dm' ? '私密回复' : '群内回复'
        } · 上下文 ${snap.groupRecentContextMessages} 条`}
      >
        <Stack gap="md">
            <Stack gap="sm">
              <Switch
                label="Owner 免 @机器人 直接 /<BotName> 触发"
                checked={snap.allowGroupPrefixWithoutMention}
                disabled={busy !== null}
                onChange={(checked) =>
                  void handleGroupSetting(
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
                value={snap.groupReplyMode}
                disabled={busy !== null}
                options={[
                  { value: 'in-place', label: '群内回复（默认）' },
                  { value: 'owner-dm', label: '私密回复到 Owner 私聊' }
                ]}
                onChange={(value) => {
                  if (!isGroupReplyMode(value) || value === snap.groupReplyMode) return
                  void handleGroupSetting(
                    { groupReplyMode: value },
                    value === 'owner-dm' ? '群聊请求的进度与结果将私信给 Owner。' : '群聊请求将在群内回复。'
                  )
                }}
              />
              <Text size="xs" muted>
                私密模式下，群聊请求的进度和结果只发到 Owner 私聊，卡片附「回到来源群聊」按钮。群内不加表情，notify、ask、open_thread 和 item_card 均不可向群聊或话题写入。
              </Text>
              <Text size="xs" muted>
                群聊「引用消息」上下文同样依赖 <Code>im:message.group_msg</Code>：仅开通 @ 消息权限时，引用内容降级为一行提示；私聊引用与合并转发不受影响。
              </Text>
              <Input
                label="最近群聊上下文（条，0 表示关闭）"
                placeholder="40"
                value={read(recentDraftAtom)}
                onChange={(val) => set(recentDraftAtom, val)}
              />
              <Textarea
                label="按群设置（可选，每行 oc_xxx = 条数）"
                placeholder={'oc_xxxx = 20\noc_yyyy = 0'}
                rows={3}
                value={read(recentOverridesDraftAtom) ?? ''}
                disabled={busy !== null}
                onChange={(val) => set(recentOverridesDraftAtom, val)}
              />
              <Row gap="xs">
                <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveRecentContext()}>
                  保存最近群聊设置
                </Button>
              </Row>
              <Text size="xs" muted>
                Owner 在白名单群（或话题）里触发 Bot 时，插件现拉触发消息之前最近 N 条群聊（不含触发消息本身，不限时间；在话题里只拉这个话题），作为 <Code>[Recent group chat]</Code> 参考区块附在请求里，Bot 不够时可用 <Code>lark_bridge_chat_history</Code> 往前翻。每条最多 500 字、整块最多 8000 字（超出先丢最老的）；读不到时只附一行说明，不耽误派发。群聊内容不缓存、不落盘。需要 <Code>im:message.group_msg</Code>；发言人显示飞书名字需要 <Code>im:chat:readonly</Code>，读不到时显示 User N。
              </Text>
            </Stack>
          {renderGroupsCard(snap, busy)}
          {renderThreadsCard(snap)}
        </Stack>
      </Collapsible>

      <Collapsible key="owner" title="Owner 认主" description={ownerSummary}>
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
              一键创建者 open_id：<Code>{expectedOwner}</Code>。只有该账号第一次私聊机器人时才会自动认主，此前不算已认主。
            </Text>
          ) : null}
          {expectedOwner && owner.expectedOwnerMismatchAt ? (
            <Callout tone="warning" icon="warning" title="私聊账号与一键创建者不一致">
              <Text size="xs">
                <RelativeTime at={owner.expectedOwnerMismatchAt} /> 有其他飞书账号私聊了机器人，已保持未认主。如需绑定该账号，请点「生成配对码」，再在私聊里发送 /pair 配对码。
              </Text>
            </Callout>
          ) : null}
          {owner.ownerOpenId ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                Owner open_id（已脱敏）: <Code>{owner.ownerOpenId}</Code>
              </Text>
              {owner.pairedAt ? (
                <Text size="xs" muted>
                  配对时间：<RelativeTime at={owner.pairedAt} muted />
                </Text>
              ) : null}
            </Stack>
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
              onPress={() => void handleGeneratePairingCode()}
            >
              生成配对码
            </Button>
            <Button
              size="sm"
              variant="outline"
              tone="danger"
              disabled={busy !== null || (!owner.ownerOpenId && !pendingCode && !expectedOwner)}
              onPress={() => void handleRevokePairing()}
            >
              核销配对
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      {remaining === 0 ? renderSetupWizard(snap, busy) : null}

      <Collapsible
        key="requests"
        title={`最近请求 (${snap.recentRequests.length})`}
        description={`共 ${snap.stats.totalRequests} 条 · 进行中 ${snap.stats.inFlight} · 主动推送 ${snap.stats.notifications} 条 · 已去重消息 ${snap.stats.dedupedMessages} 条`}
      >
        {snap.recentRequests.length === 0 ? (
          <EmptyState
            icon="activity"
            title="暂无飞书请求"
            description="完成配对并连上飞书长连接后，来自私聊或白名单群的请求（以及 Bot 通过 lark_bridge_notify 主动推送的消息）会显示在这里。"
          />
        ) : (
          <List label="Recent Feishu requests">
            {snap.recentRequests.slice(0, 12).map((req) => (
              <ListItem
                key={req.requestId}
                icon={req.chatType === 'p2p' ? 'bot' : 'agent'}
                title={req.promptSummary}
                description={req.deliveryError ?? req.errorMessage ?? req.answerPreview ?? req.requestId}
              >
                <Row gap="xs" align="center" justify="between">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={requestTone(req)}>{requestLabel(req)}</Badge>
                    {deliveryPending(req) ? <Badge tone="warning">待送达</Badge> : null}
                    {req.kind === 'notify' ? <Badge tone="accent">Notify</Badge> : null}
                    {req.deliveredLate ? <Badge tone="warning">Late</Badge> : null}
                    {req.cardAction ? <Badge tone="accent">按钮</Badge> : null}
                    {req.replyMode === 'thread' || req.threadBound ? (
                      <Badge tone="neutral">话题</Badge>
                    ) : req.replyMode === 'inline' ? (
                      <Badge tone="neutral">群内</Badge>
                    ) : null}
                    <Badge tone="accent">{req.targetBot}</Badge>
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
      </Collapsible>
    </Stack>
  )
}
