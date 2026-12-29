// Orca trusted-worker entry for Lark Bot Bridge.
// Runs persistent Feishu WebSocket transport + authenticated loopback Bot callback server,
// persists dedupe/bindings/owner state in orca.storage, stores App Secret in orca.secrets,
// updates Orca's status bar, and answers the right-sidebar TSX panel via orca.panels.handle.

import type { Disposable, JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { writeBoundedValue } from './bounded-storage'
import { LocalCallbackServer, type CallbackHandlers } from './bot/callback-server'
import { OrcaWebhookDispatcher, type BotDispatcher } from './bot/webhook-dispatcher'
import { BridgeEngine } from './bridge-engine'
import {
  AppRegistrationClient,
  AppRegistrationError,
  buildGroupItemAddons,
  buildMinimalAddons,
  GROUP_ITEM_CALLBACKS,
  GROUP_ITEM_TENANT_SCOPES,
  buildPrefillUrl,
  openBaseForBrand,
  type AppRegistrationClientOptions,
  type AppRegistrationResult,
  type PendingAppRegistration
} from './lark/app-registration'
import { createLarkTransport } from './lark/node-sdk-transport'
import {
  isWatchTextMode,
  BindingRevoker,
  OwnerMentionWatch,
  watchIdentityValid,
  parseWatchChatIds,
  resolveWatchInboxDir,
  type WatchClock,
  type WatchConfig
} from './lark/owner-watch'
import { LarkCliUserReadBroker, type UserReadBroker } from './lark/user-read-broker'
import type { LarkTransport, LarkTransportStatus } from './lark/types'
import { currentModuleUrl, resolvePluginDir, UNRESOLVED_PLUGIN_DIR, type PluginDirInfo } from './plugin-dir'
import { createPlanUsageCollector, type PlanUsageOptions, type PlanUsageSnapshot } from './plan-usage'
import { SidecarManager, type SidecarOptions } from './personal/sidecar-manager'
import { OfficialYield } from './personal/official-yield'
import type { RouteEditResult, ScopeHelper, SettingsPatch } from './protocol'
import {
  appendAllowedChatId,
  findBotRouteByName,
  isHttpWebhookUrl,
  parseAllowedGroups,
  planRemoveRoute,
  planSetDefaultRoute,
  planUpsertRoute,
  resolveBotRoutes,
  WEBHOOK_URL_HELP,
  type RouteEditPlan
} from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'
import {
  DEFAULT_CONTEXT_IMAGES,
  DEFAULT_GROUP_RECENT_CONTEXT_MESSAGES,
  DEFAULT_REQUEST_TIMEOUT_SEC,
  GROUP_CHAT_ID_PATTERN,
  isCardReadingMode,
  isGroupReplyMode,
  MAX_CONTEXT_IMAGES,
  MAX_GROUP_MEMBER_ALLOWLIST,
  MAX_GROUP_RECENT_CONTEXT_MESSAGES,
  MEMBER_OPEN_ID_PATTERN,
  parseGroupMemberAllowlist,
  parseGroupMemberAllowlistLines,
  parseGroupMemberChatIds,
  serializeGroupMemberAllowlist,
  parseRecentContextOverrides,
  validateContextImages,
  validateGroupRecentContextMessages,
  MAX_REQUEST_TIMEOUT_SEC,
  MIN_REQUEST_TIMEOUT_SEC,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type SetupSnapshot,
  type TransportMode
} from './types'

export const SECRET_APP_SECRET = 'feishu.appSecret'
const STATUS_BAR_ID = 'lark-bridge-status'
/** `lastEventAt`-only status changes (every delivered group message) are coalesced into one push. */
const EVENT_SNAPSHOT_COALESCE_MS = 2_000

export interface WorkerTestOverrides {
  userReadBroker?: UserReadBroker
  personalWeb?: Pick<SidecarOptions, 'dataDir' | 'spawn' | 'bindings'>
  yieldWindowMs?: number
  createTransport?: (settings: BridgeSettings, appSecret: string) => Promise<LarkTransport>
  createDispatcher?: (getSettings: () => BridgeSettings) => BotDispatcher
  runtimeFilePath?: string | null
  startCallbackServer?: boolean
  now?: () => number
  /** Follow-up PATCH delay after a card button press (`RECEIPT_PATCH_DELAY_MS` by default). */
  receiptPatchDelayMs?: number
  /** Clock for the read-only @Owner watch (fake timers in tests). */
  watchClock?: WatchClock
  /** Temporary stand-ins for the trees the watch must never write into. */
  watchProtectedDirs?: string[]
  /** Mock fetch/sleep/clock for the one-click app creation client. */
  registrationClient?: AppRegistrationClientOptions
  /** Stands in for the `/plan-usage` sources (local HTTP, subprocess, session logs). */
  getPlanUsage?: (options: PlanUsageOptions) => Promise<PlanUsageSnapshot>
  /** Skips on-disk plugin folder detection. */
  pluginDir?: PluginDirInfo
}

/** Pre-filled on the Feishu confirmation page; `{user}` becomes the confirming user's name. */
const REGISTRATION_APP_NAME = '{user} 的 Orca Bot'
const REGISTRATION_APP_DESC = '把飞书私聊/白名单群消息桥接到本机 Orca Bot（Lark Bot Bridge 插件一键创建）'
/** Persist MCP liveness at most this often; the wizard only needs "seen recently". */
const MCP_SEEN_PERSIST_INTERVAL_MS = 60_000

function describeRegistrationError(err: unknown): { code: string; message: string } {
  if (err instanceof AppRegistrationError) {
    switch (err.code) {
      case 'access_denied':
        return { code: err.code, message: '你在飞书确认页拒绝了创建应用，插件配置没有任何改动。' }
      case 'expired':
        return { code: err.code, message: '确认链接已过期（10 分钟内有效），请重新点「一键创建飞书机器人」。' }
      case 'cancelled':
        return { code: err.code, message: '已取消一键创建，插件配置没有任何改动。' }
      case 'network':
        return { code: err.code, message: `无法连接飞书账号服务：${err.message}` }
      case 'invalid_response':
        return { code: err.code, message: `飞书返回了无法识别的响应：${err.message}` }
      case 'server_error':
        return { code: err.code, message: `飞书拒绝了创建请求：${err.message}` }
    }
  }
  return { code: 'failed', message: `一键创建失败：${err instanceof Error ? err.message : String(err)}` }
}

let testOverrides: WorkerTestOverrides | null = null
let activeController: BridgeWorkerController | null = null

/** Test-only injection hook used by `mountWorker` unit tests. */
export function setWorkerTestOverrides(overrides: WorkerTestOverrides | null): void {
  testOverrides = overrides
}

/** Exposes the active worker controller for deterministic testing with `mountWorker`. */
export function getActiveBridgeController(): BridgeWorkerController | null {
  return activeController
}

function readString(map: Record<string, JsonValue>, key: string, fallback: string): string {
  const val = map[key]
  return typeof val === 'string' ? val : fallback
}

function readNumber(map: Record<string, JsonValue>, key: string, fallback: number): number {
  const val = map[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function readBoolean(map: Record<string, JsonValue>, key: string, fallback: boolean): boolean {
  const val = map[key]
  return typeof val === 'boolean' ? val : fallback
}

function parseSettings(raw: Record<string, JsonValue>): BridgeSettings {
  const modeRaw = readString(raw, 'transportMode', 'auto')
  const transportMode: TransportMode =
    modeRaw === 'direct' || modeRaw === 'node-sdk' ? modeRaw : 'auto'
  return {
    chatSearchEnabled: readBoolean(raw, 'chatSearchEnabled', false),
    personalWebUserReadEnabled: readBoolean(raw, 'personalWebUserReadEnabled', false),
    personalWebEnabled: readBoolean(raw, 'personalWebEnabled', false),
    personalWebTriggerPrefix: readString(raw, 'personalWebTriggerPrefix', '').trim(),
    appId: readString(raw, 'appId', '').trim(),
    domain: readString(raw, 'domain', 'https://open.feishu.cn').trim() || 'https://open.feishu.cn',
    targetBot: readString(raw, 'targetBot', 'MyBot').trim() || 'MyBot',
    webhookUrl: readString(raw, 'webhookUrl', '').trim(),
    botRoutes: readString(raw, 'botRoutes', ''),
    allowedChatIds: readString(raw, 'allowedChatIds', ''),
    transportMode,
    callbackPort: readNumber(raw, 'callbackPort', 0),
    requestTimeoutSec: Math.min(
      MAX_REQUEST_TIMEOUT_SEC,
      Math.max(
        MIN_REQUEST_TIMEOUT_SEC,
        Math.round(readNumber(raw, 'requestTimeoutSec', DEFAULT_REQUEST_TIMEOUT_SEC))
      )
    ),
    autoConnect: readBoolean(raw, 'autoConnect', true),
    allowGroupPrefixWithoutMention: readBoolean(raw, 'allowGroupPrefixWithoutMention', false),
    cardReadingMode: isCardReadingMode(raw.cardReadingMode) ? raw.cardReadingMode : 'smart',
    groupReplyMode: isGroupReplyMode(raw.groupReplyMode) ? raw.groupReplyMode : 'in-place',
    groupRecentContextMessages: Math.min(
      MAX_GROUP_RECENT_CONTEXT_MESSAGES,
      Math.max(0, Math.round(readNumber(raw, 'groupRecentContextMessages', DEFAULT_GROUP_RECENT_CONTEXT_MESSAGES)))
    ),
    groupRecentContextOverrides: readString(raw, 'groupRecentContextOverrides', ''),
    contextImages: Math.min(MAX_CONTEXT_IMAGES, Math.max(0, Math.round(readNumber(raw, 'contextImages', DEFAULT_CONTEXT_IMAGES)))),
    watchChatIds: readString(raw, 'watchChatIds', ''),
    watchTextMode: isWatchTextMode(raw.watchTextMode) ? raw.watchTextMode : 'full',
    watchInboxDir: readString(raw, 'watchInboxDir', '').trim(),
    // Default '' = every group stays Owner-only.
    groupMemberChatIds: readString(raw, 'groupMemberChatIds', ''),
    // Default '' = no per-member opt-in anywhere (parsed fail closed where it is used).
    groupMemberAllowlist: readString(raw, 'groupMemberAllowlist', ''),
    // Default false: groups outside `allowedChatIds` stay silent for everyone, the Owner included.
    allowOwnerInUnlistedGroups: readBoolean(raw, 'allowOwnerInUnlistedGroups', false)
  }
}

export class BridgeWorkerController {
  readonly store: BridgeStore
  readonly engine: BridgeEngine
  private readonly personal: SidecarManager
  private readonly orca: OrcaWorkerApi
  private readonly overrides: WorkerTestOverrides | null
  private readonly disposables: Disposable[] = []

  private settings: BridgeSettings = parseSettings({})
  private appSecret: string | null = null
  private transport: LarkTransport | null = null
  /** Bumped by every connect/disconnect: a factory result from an older generation is discarded. */
  private connectGeneration = 0
  private callbackServer: LocalCallbackServer | null = null
  private stopped = false
  private updatingSettingsFromPanel = false
  /** Serializes settings changes from route edits, the sidebar and Orca Settings. */
  private routeEditChain: Promise<unknown> = Promise.resolve()
  private reconnectInFlight: Promise<{
    ok: boolean
    state: ConnectionSnapshot['state']
    error?: string
  }> | null = null
  private reconnectQueued = false
  private transportStatus: LarkTransportStatus = {
    state: 'unconfigured',
    since: Date.now(),
    transportKind: 'none'
  }
  private dispatcher: BotDispatcher
  private coalescedSnapshotTimer: ReturnType<typeof setTimeout> | null = null

  private registration: AppRegistrationSnapshot = { state: 'idle' }
  /** Abort handle of the one-click creation in flight; replaced (never reused) per attempt. */
  private registrationAbort: AbortController | null = null
  private registrationRun: Promise<void> | null = null
  private pluginDirInfo: PluginDirInfo = UNRESOLVED_PLUGIN_DIR
  private mcpLastSeenAt: number | undefined
  private mcpLastPersistedAt = 0

  constructor(orca: OrcaWorkerApi, overrides: WorkerTestOverrides | null) {
    this.orca = orca
    this.overrides = overrides
    this.store = new BridgeStore(orca.storage)
    this.dispatcher =
      overrides?.createDispatcher?.(() => this.settings) ??
      new OrcaWebhookDispatcher({
        getWebhookUrl: (targetBot) => {
          const { defaultRoute, routes } = resolveBotRoutes({
            targetBot: this.settings.targetBot,
            webhookUrl: this.settings.webhookUrl,
            botRoutes: this.settings.botRoutes
          })
          if (targetBot) {
            const matched = findBotRouteByName(routes, targetBot)
            if (matched) return matched.webhookUrl
          }
          return defaultRoute.webhookUrl
        },
        log: (msg) => this.orca.log(msg)
      })

    const officialYield = new OfficialYield(
      () => !this.stopped && this.transportStatus.state === 'connected',
      () => this.nowMs(),
      overrides?.yieldWindowMs
    )
    const userReadBroker = overrides?.userReadBroker ?? new LarkCliUserReadBroker()
    this.personal = new SidecarManager({
      userReadBroker,
      ...overrides?.personalWeb,
      officialYield,
      pluginDir: () => this.pluginDirInfo.pluginDir,
      settings: () => this.settings,
      ownerDmChatId: () => this.store.getOwnerState().ownerDmChatId,
      historyRedactor: () => this.engine.memberRedactor(),
      now: () => this.nowMs(),
      dispatcher: this.dispatcher,
      ensureCallbacks: async () => {
        if (this.hasAnyWebhookConfigured() && !this.callbackServer) await this.ensureCallbackServer()
      }
    })
    this.engine = new BridgeEngine({
      userReadBroker,
      personal: this.personal,
      officialYield,
      store: this.store,
      getSettings: () => this.settings,
      hasAppSecret: () => Boolean(this.appSecret && this.appSecret.trim().length > 0),
      getAppSecret: () => this.appSecret,
      getCallbackToken: () => this.callbackServer?.getToken(),
      getTransport: () => this.transport,
      getDispatcher: () => this.dispatcher,
      getConnectionSnapshot: () => this.buildConnectionSnapshot(),
      getRegistrationSnapshot: () => this.registration,
      getSetupSnapshot: () => this.buildSetupSnapshot(),
      getPlanUsage: overrides?.getPlanUsage ?? createPlanUsageCollector(),
      onSnapshotChanged: (snapshot) => {
        this.pushSnapshot(snapshot)
        void this.syncStatusBar(snapshot)
        this.syncOwnerWatchBinding()
      },
      onNotify: (title, body) => {
        void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
      },
      now: overrides?.now,
      receiptPatchDelayMs: overrides?.receiptPatchDelayMs,
      log: (msg) => this.orca.log(msg)
    })
  }

  getCallbackServer(): LocalCallbackServer | null {
    return this.callbackServer
  }

  getTransport(): LarkTransport | null {
    return this.transport
  }

  private hasAnyWebhookConfigured(): boolean {
    const { routes } = resolveBotRoutes({
      targetBot: this.settings.targetBot,
      webhookUrl: this.settings.webhookUrl,
      botRoutes: this.settings.botRoutes
    })
    // A group's own webhook (`oc_xxx = https://...` in allowedChatIds) also needs the callback server.
    return (
      routes.some((r) => r.webhookUrl.trim().length > 0) ||
      parseAllowedGroups(this.settings.allowedChatIds).some((g) => Boolean(g.webhookUrl))
    )
  }

  private hasCredentialsReady(): boolean {
    return Boolean(this.settings.appId.trim() && this.appSecret && this.appSecret.trim())
  }

  /** Compare the normalized, flat settings and the separately stored credential on both edit paths. */
  private configChange(previous: BridgeSettings, previousSecret: string | null) {
    const current = this.settings
    const credentialsChanged =
      previousSecret !== this.appSecret || previous.appId !== current.appId || previous.domain !== current.domain
    const readingOnly = !credentialsChanged &&
      (Object.keys(current) as (keyof BridgeSettings)[]).every((key) =>
        key === 'cardReadingMode' || previous[key] === current[key]
      )
    return { credentialsChanged, readingOnly }
  }

  private shouldAutoReconnect(credentialsOrDomainChanged: boolean): boolean {
    if (this.stopped || !this.hasCredentialsReady()) return false
    const state = this.transportStatus.state
    if (state === 'unconfigured' || state === 'offline' || state === 'error') {
      return true
    }
    return credentialsOrDomainChanged
  }

  /**
   * Triggers a non-blocking reconnect in the background, coalescing back-to-back calls
   * (for example saving App ID immediately followed by saving App Secret).
   */
  private triggerAutoReconnect(): void {
    if (this.stopped || !this.hasCredentialsReady()) return
    if (this.reconnectInFlight) {
      this.reconnectQueued = true
      return
    }
    const run = async (): Promise<{
      ok: boolean
      state: ConnectionSnapshot['state']
      error?: string
    }> => {
      try {
        return await this.connectTransport()
      } finally {
        this.reconnectInFlight = null
        if (this.reconnectQueued && !this.stopped && this.hasCredentialsReady()) {
          this.reconnectQueued = false
          this.triggerAutoReconnect()
        } else {
          this.reconnectQueued = false
        }
      }
    }
    this.reconnectInFlight = run()
    void this.reconnectInFlight.catch(() => undefined)
  }

  /** Test helper to await any pending background auto-reconnect. */
  async waitForReconnect(): Promise<void> {
    while (this.reconnectInFlight) {
      await this.reconnectInFlight.catch(() => undefined)
    }
  }

  private nowMs(): number {
    return (this.overrides?.now ?? Date.now)()
  }

  private buildSetupSnapshot(): SetupSnapshot {
    return { ...this.pluginDirInfo, mcpLastSeenAt: this.mcpLastSeenAt }
  }

  /** Authenticated MCP activity is tracked once for the bridge, shared across all Bots. */
  private markMcpActivity(): void {
    const now = this.nowMs()
    const first = this.mcpLastSeenAt === undefined
    this.mcpLastSeenAt = now
    if (first || now - this.mcpLastPersistedAt >= MCP_SEEN_PERSIST_INTERVAL_MS) {
      this.mcpLastPersistedAt = now
      void writeBoundedValue(this.orca.storage, STORAGE_KEYS.setup, { mcpLastSeenAt: now }).catch(() => undefined)
      this.engine.emitSnapshot()
    }
  }

  private async loadSetupState(): Promise<void> {
    try {
      this.pluginDirInfo =
        this.overrides?.pluginDir ??
        (await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: process.cwd() }))
    } catch {
      this.pluginDirInfo = UNRESOLVED_PLUGIN_DIR
    }
    try {
      const raw = await this.orca.storage.get(STORAGE_KEYS.setup)
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.mcpLastSeenAt === 'number') {
        this.mcpLastSeenAt = raw.mcpLastSeenAt
        this.mcpLastPersistedAt = raw.mcpLastSeenAt
      }
    } catch {
      // Missing setup facts only affect the wizard checklist.
    }
  }

  private buildConnectionSnapshot(): ConnectionSnapshot {
    return {
      ...this.transportStatus,
      callbackUrl: this.callbackServer?.getCallbackUrl() ?? undefined,
      runtimeFilePath: this.callbackServer?.getRuntimeFilePath() ?? undefined
    }
  }

  private pushSnapshot(snapshot: BridgeSnapshot): void {
    this.orca.panels.post('bridge.snapshot', snapshot)
  }

  private async syncStatusBar(snapshot: BridgeSnapshot): Promise<void> {
    const state = snapshot.connection.state
    const inFlight = snapshot.stats.inFlight
    let text = 'Lark: Offline'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'

    if (state === 'unconfigured') {
      text = 'Lark: Setup'
      tone = 'neutral'
    } else if (state === 'connecting') {
      text = 'Lark: Connecting…'
      tone = 'warning'
    } else if (state === 'connected') {
      text = inFlight > 0 ? `Lark: ${inFlight} running` : `Lark: ${snapshot.targetBot}`
      tone = inFlight > 0 ? 'accent' : 'success'
    } else if (state === 'error') {
      text = 'Lark: Error'
      tone = 'danger'
    }

    const tooltip = snapshot.connection.error
      ? `Lark Bot Bridge (${state}): ${snapshot.connection.error}`
      : `Lark Bot Bridge → ${snapshot.targetBot} (${state})`

    await this.orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip
      })
      .catch(() => undefined)
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.reloadConfig()
    await this.loadSetupState()
    await this.engine.initialize()

    this.registerHandlers()
    this.registerCommands()

    this.disposables.push(
      this.orca.settings.onDidChange(({ key }) => {
        if (key === 'personalWebUserReadEnabled' || key === 'chatSearchEnabled') {
          void this.withRouteLock(async () => {
            this.settings[key] = await this.orca.settings.get(key).catch(() => false) === true
            if (key === 'personalWebUserReadEnabled' && !this.settings[key]) this.personal.bindings.clear()
            await this.engine.closeRevokedScopedRequests()
          })
          return
        }
        if (key === 'personalWebTriggerPrefix') {
          void this.withRouteLock(async () => {
            const prefix = await this.orca.settings.get(key)
            this.settings.personalWebTriggerPrefix = typeof prefix === 'string' ? prefix.trim() : ''
          }).catch(() => { this.settings.personalWebTriggerPrefix = '' })
          return
        }
        if (key === 'personalWebEnabled') {
          void this.withRouteLock(async () => {
            const enabled = await this.orca.settings.get(key) === true
            if (this.stopped) return
            this.settings.personalWebEnabled = enabled
            if (enabled === this.personal.status().enabled) return
            if (enabled) void this.personal.enable()
            else await this.personal.stop()
          }).catch(() => this.personal.stop())
          return
        }
        if (this.updatingSettingsFromPanel) return
        void this.withRouteLock(async () => {
          const previous = this.settings
          const previousSecret = this.appSecret
          if (!(await this.reloadConfig())) return
          await this.engine.closeRevokedScopedRequests()
          const change = this.configChange(previous, previousSecret)
          if (change.readingOnly) return this.engine.emitSnapshot()
          if (this.hasAnyWebhookConfigured() && !this.callbackServer) {
            await this.ensureCallbackServer()
          }
          if (this.settings.autoConnect && this.shouldAutoReconnect(change.credentialsChanged)) {
            this.triggerAutoReconnect()
          } else {
            this.engine.emitSnapshot()
          }
        })
      })
    )

    // Start local loopback callback server when autoConnect is enabled and any webhook is configured
    // (skipping autoConnect: false prevents offline `orca plugin check` runs from clobbering a live runtime.json).
    if (
      this.overrides?.startCallbackServer === true ||
      (this.settings.autoConnect && this.hasAnyWebhookConfigured())
    ) {
      await this.ensureCallbackServer()
    }

    if (this.settings.autoConnect && this.hasCredentialsReady()) {
      await this.connectTransport()
    } else {
      this.transportStatus = {
        state: this.hasCredentialsReady() ? 'offline' : 'unconfigured',
        since: (this.overrides?.now ?? Date.now)(),
        transportKind: 'none'
      }
      this.engine.emitSnapshot()
    }
    if (!this.stopped && this.settings.personalWebEnabled) void this.personal.enable()
  }

  async stop(): Promise<void> {
    this.stopped = true
    const personalStopped = this.personal.stop()
    this.reconnectQueued = false
    if (this.registrationAbort) {
      this.registrationAbort.abort()
      this.registrationAbort = null
    }
    for (const d of this.disposables) {
      d.dispose()
    }
    this.disposables.length = 0
    if (this.coalescedSnapshotTimer) {
      clearTimeout(this.coalescedSnapshotTimer)
      this.coalescedSnapshotTimer = null
    }
    this.engine.dispose()
    // Outstanding cold-path revocations stay persisted in storage and are retried on the next start.
    this.revoker?.dispose()
    this.revoker = null
    // A progress PATCH already on the wire must land before a replacement worker delivers results.
    await this.engine.drainProgressFlushes()
    if (this.transport) {
      await this.transport.stop().catch(() => undefined)
      this.transport = null
    }
    if (this.callbackServer) {
      await this.callbackServer.stop().catch(() => undefined)
      this.callbackServer = null
    }
    await personalStopped
  }

  /**
   * (Re)builds the read-only @Owner watch from the current settings. An unchanged configuration
   * keeps the running instance; any change disposes it (timers, readers and batches are cancelled)
   * and starts a new generation. Empty `watchChatIds` = no watch at all (zero behavior change).
   */
  private applyOwnerWatch(): void {
    if (this.stopped) return
    const { ids, invalid } = parseWatchChatIds(this.settings.watchChatIds ?? '')
    const current = this.engine.getOwnerWatch()
    if (ids.length === 0) {
      // Switched off: the old instance publishes an inactive binding, so the Broker holds its work.
      this.engine.setOwnerWatch(null, undefined, { revoke: true })
      if (current) this.watchBindingTail = current.bindingSettled()
      // Cold path (e.g. disabled while the worker was stopped): every persisted root is revoked.
      else this.watchBindingTail = this.reconcileWatchRoots(null)
      return
    }
    const config: WatchConfig = {
      appId: this.settings.appId,
      watchChatIdsRaw: this.settings.watchChatIds ?? '',
      textMode: this.settings.watchTextMode ?? 'full',
      inboxRoot: resolveWatchInboxDir(this.settings.watchInboxDir)
    }
    const info = { inboxDir: config.inboxRoot, invalidChatIds: invalid.length }
    if (current && current.enabled && current.sameConfig(config)) {
      // Unchanged configuration: keep the running instance and its batches.
      this.engine.setOwnerWatch(current, info)
      return
    }
    // Replacement: descriptor writes are serialized across instances. The old instance first
    // DEACTIVATES its root (inactive descriptor, retried until it lands) when the root moves or
    // when the successor has no valid identity to publish (e.g. the App ID was cleared while chats
    // stay watched); the new instance publishes only after that revocation succeeded.
    if (current) {
      current.dispose({ revoke: current.inboxRoot !== config.inboxRoot || !watchIdentityValid(config) })
      this.watchBindingTail = current.bindingSettled()
    } else {
      // Cold path (start, re-enable): any persisted root other than the one this instance will
      // publish for is revoked first (a cleared App ID publishes for none).
      this.watchBindingTail = this.reconcileWatchRoots(watchIdentityValid(config) ? config.inboxRoot : null)
    }
    const watch = new OwnerMentionWatch({
      config,
      predecessor: this.watchBindingTail,
      getTransport: () => this.transport,
      getOwnerState: () => this.store.getOwnerState(),
      names: this.engine.watchNameLookup(),
      clock: this.overrides?.watchClock,
      onStatusChanged: () => this.engine.emitSnapshot(),
      onEpochNeeded: () => this.syncOwnerWatchBinding(),
      log: (msg) => this.orca.log(msg),
      beforeActivate: (root) => this.store.addWatchRoot(root),
      afterDeactivate: (root) => void this.store.removeWatchRoot(root).catch(() => undefined),
      ...(this.overrides?.watchProtectedDirs ? { protectedDirs: this.overrides.watchProtectedDirs } : {})
    })
    this.engine.setOwnerWatch(watch, info)
    void watch.startMaintenance()
    this.syncOwnerWatchBinding()
  }

  /**
   * Revokes (retrying until durable) every persisted watch root except `keep`. Never creates a
   * directory: an installation that never enabled the watch has no persisted root at all.
   */
  private reconcileWatchRoots(keep: string | null): Promise<void> {
    const tail = this.watchBindingTail
    return (async () => {
      await tail.catch(() => undefined)
      if (this.stopped) return
      const revoker = this.ensureRevoker()
      const roots = await this.store.listWatchRoots().catch(() => [] as string[])
      await Promise.all(roots.filter((r) => r !== keep).map((r) => revoker.revoke(r)))
    })()
  }

  private revoker: BindingRevoker | null = null
  private ensureRevoker(): BindingRevoker {
    if (!this.revoker) {
      this.revoker = new BindingRevoker({
        clock: this.overrides?.watchClock,
        log: (msg) => this.orca.log(msg),
        onRevoked: (root) => void this.store.removeWatchRoot(root).catch(() => undefined),
        ...(this.overrides?.watchProtectedDirs ? { protectedDirs: this.overrides.watchProtectedDirs } : {})
      })
    }
    return this.revoker
  }

  private bindingSync: Promise<void> | null = null
  /** Binding-descriptor writes of the most recently replaced or removed watch. */
  private watchBindingTail: Promise<void> = Promise.resolve()

  /**
   * Keeps the watch's app-scoped pairing epoch and the Broker-facing binding descriptor current
   * (pair, unpair, App ID or privacy-mode change). Asynchronous, off every command path, coalesced.
   */
  private syncOwnerWatchBinding(): void {
    const watch = this.engine.getOwnerWatch()
    if (!watch || !watch.enabled || this.stopped) return
    if (this.bindingSync) return
    const appId = this.settings.appId
    const owner = this.store.getOwnerState()
    const needsEpoch = Boolean(owner.ownerOpenId) && (!owner.pairingEpoch || owner.pairingAppId !== appId)
    if (!needsEpoch) {
      watch.syncBinding()
      return
    }
    this.bindingSync = this.engine
      .ensurePairingEpoch(appId)
      .then(
        () => undefined,
        (err: unknown) => {
          this.orca.log(`owner watch: pairing epoch init failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      )
      .finally(() => {
        this.bindingSync = null
        if (this.engine.getOwnerWatch() === watch) watch.syncBinding()
      })
  }

  /** Bumped by every reload and every direct credential write; a read commits only if current. */
  private reloadGeneration = 0

  /**
   * Reads settings and credentials into LOCALS and commits them together (settings, secret, watch)
   * only if no newer reload or credential write started meanwhile: a slow, stale read can never
   * restore an older privacy mode or App ID. Returns whether this read was committed.
   */
  private async reloadConfig(): Promise<boolean> {
    const generation = ++this.reloadGeneration
    const rawSettings = await this.orca.settings.get()
    const appSecret = await this.orca.secrets.get(SECRET_APP_SECRET)
    if (generation !== this.reloadGeneration || this.stopped) return false
    this.settings = parseSettings(rawSettings)
    this.appSecret = appSecret
    // All reloads follow the watch configuration, keeping the instance when unchanged.
    this.applyOwnerWatch()
    return true
  }

  async ensureCallbackServer(): Promise<{ callbackUrl: string; token: string } | null> {
    if (this.overrides?.startCallbackServer === false || this.stopped) {
      return null
    }
    if (this.callbackServer && this.callbackServer.getCallbackUrl()) {
      return {
        callbackUrl: this.callbackServer.getCallbackUrl()!,
        token: this.callbackServer.getToken()
      }
    }
    const handlers: CallbackHandlers = {
      onProgress: (input) => this.engine.handleBotProgress(input),
      onComplete: (input) => this.engine.handleBotComplete(input),
      onFail: (input) => this.engine.handleBotFail(input),
      onNotify: (input) => this.engine.handleBotNotify(input),
      onGroupTargets: (input) => this.engine.handleBotGroupTargets(input),
      onOpenThread: (input) => this.engine.handleBotOpenThread(input),
      onItemCard: (input) => this.engine.handleBotItemCard(input),
      onAsk: (input) => this.engine.handleBotAsk(input),
      onBindChat: (requestId, action) => this.engine.handleBotBindChat(requestId, action),
      onChatSearch: (input, signal) => this.engine.handleBotChatSearch(input, signal),
      onChatHistory: (input, signal) => this.engine.handleBotChatHistory(input, signal),
      onGetImage: (input) => this.engine.handleBotGetImage(input),
      onGetImages: (input) => this.engine.handleBotGetImages(input),
      onReadFile: (input) => this.engine.handleBotReadFile(input),
      onSendImage: (input) => this.engine.handleBotSendImage(input)
    }
    const server = new LocalCallbackServer({
      port: this.settings.callbackPort,
      runtimeFilePath: this.overrides?.runtimeFilePath,
      handlers,
      log: (msg) => this.orca.log(msg),
      onActivity: () => this.markMcpActivity()
    })
    const info = await server.start()
    if (this.stopped) {
      await server.stop().catch(() => undefined)
      return null
    }
    this.callbackServer = server
    this.engine.emitSnapshot()
    return { callbackUrl: info.callbackUrl, token: info.token }
  }

  async connectTransport(): Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> {
    const generation = ++this.connectGeneration
    const superseded = () => ({ ok: false, state: this.transportStatus.state, error: 'Superseded by a newer connection' })
    await this.reloadConfig()
    if (this.stopped) {
      return { ok: false, state: 'offline', error: 'Worker stopped' }
    }
    // Checked after EVERY await: a losing (older) connect never touches the winning transport.
    if (generation !== this.connectGeneration) return superseded()
    if (!this.hasCredentialsReady()) {
      this.transportStatus = {
        state: 'unconfigured',
        since: (this.overrides?.now ?? Date.now)(),
        transportKind: 'none',
        error: '请先填写 Feishu App ID 并保存 App Secret'
      }
      this.engine.emitSnapshot()
      return { ok: false, state: 'unconfigured', error: this.transportStatus.error }
    }

    // Tear down only the transport this generation found, and detach it BEFORE awaiting its stop.
    const previous = this.transport
    if (previous) {
      this.transport = null
      await previous.stop().catch(() => undefined)
      if (generation !== this.connectGeneration) return superseded()
    }

    if (this.hasAnyWebhookConfigured() || this.overrides?.startCallbackServer === true) {
      await this.ensureCallbackServer()
      if (generation !== this.connectGeneration) return superseded()
    }

    try {
      // The credentials this transport authenticates with, captured together with the connection
      // generation BEFORE the (asynchronous) factory runs. Mutable settings are never re-read to
      // label the result: a transport is always bound to the snapshot it was built from.
      const secret = this.appSecret!
      const snapshot = {
        settings: this.settings,
        appId: this.settings.appId,
        domain: this.settings.domain,
        transportMode: this.settings.transportMode,
        secret
      }
      if (generation !== this.connectGeneration) return superseded()
      const transport = this.overrides?.createTransport
        ? await this.overrides.createTransport(snapshot.settings, snapshot.secret)
        : await createLarkTransport(snapshot.transportMode, {
            appId: snapshot.appId,
            appSecret: snapshot.secret,
            domain: snapshot.domain,
            log: (msg) => this.orca.log(msg)
          })

      if (this.stopped) {
        await transport.stop().catch(() => undefined)
        return { ok: false, state: 'offline', error: 'Worker stopped' }
      }
      const stale =
        generation !== this.connectGeneration ||
        this.settings.appId !== snapshot.appId ||
        this.settings.domain !== snapshot.domain ||
        this.settings.transportMode !== snapshot.transportMode ||
        this.appSecret !== snapshot.secret
      if (stale) {
        // Settings or a newer connect changed while the factory was pending: this transport never
        // becomes live and never gets a message callback (it cannot emit under any App ID).
        await transport.stop().catch(() => undefined)
        return superseded()
      }

      this.transport = transport
      this.transportStatus = {
        state: 'connecting',
        since: (this.overrides?.now ?? Date.now)(),
        transportKind: transport.kind
      }
      this.engine.emitSnapshot()

      // The read-only watch accepts events only from THIS transport while it is the live one,
      // authenticated for this App ID (a stopping transport can never relabel traffic).
      const origin = {
        appId: snapshot.appId,
        live: () => this.transport === transport && !this.stopped && generation === this.connectGeneration
      }
      await transport.start(
        // Resolves after durable acceptance (Phase 1) so the transport can ACK; `completion`
        // carries the asynchronous Phase 2.
        (msg) => this.engine.acceptIncomingMessage(msg, origin),
        (status) => {
          if (this.transport === transport) this.applyTransportStatus(status)
        },
        // Card button callbacks: answered (toast / updated card) inside the ACK.
        (action) => this.engine.acceptCardAction(action)
      )
      if (generation !== this.connectGeneration) return superseded() // a newer connect owns the status now

      this.transportStatus = transport.getStatus()
      this.engine.emitSnapshot()
      // Terminal results that could not be posted while offline (e.g. timeouts recovered during
      // startup, before any transport existed) are flushed by `applyTransportStatus` when the
      // transport reports its first real handshake (`connected`), which may be after `start()`.
      return { ok: true, state: this.transportStatus.state }
    } catch (err) {
      if (generation !== this.connectGeneration) return superseded()
      const error = err instanceof Error ? err.message : String(err)
      this.transportStatus = {
        state: 'error',
        since: (this.overrides?.now ?? Date.now)(),
        transportKind: 'none',
        error
      }
      this.engine.emitSnapshot()
      return { ok: false, state: 'error', error }
    }
  }

  /** Connection-state changes push immediately; `lastEventAt`-only churn is coalesced. */
  private applyTransportStatus(status: LarkTransportStatus): void {
    const prev = this.transportStatus
    this.transportStatus = status
    // Any recovery into `connected` (incl. transport-managed reconnects, not only an explicit
    // `transport.start()`) retries terminal results that could not be delivered while offline.
    if (prev.state !== 'connected' && status.state === 'connected' && !this.stopped) {
      void this.engine.flushPendingDeliveries().catch((err) => {
        this.orca.log(`pending delivery flush failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      // Allowlisted group names for the panel (best-effort; needs im:chat:readonly).
      void this.engine.refreshAllowedGroupNames().catch(() => undefined)
    }
    const significant =
      prev.state !== status.state ||
      prev.error !== status.error ||
      prev.since !== status.since ||
      prev.transportKind !== status.transportKind ||
      prev.botOpenId !== status.botOpenId ||
      prev.botName !== status.botName
    if (significant) {
      this.engine.emitSnapshot()
      return
    }
    if (this.coalescedSnapshotTimer || this.stopped) return
    this.coalescedSnapshotTimer = setTimeout(() => {
      this.coalescedSnapshotTimer = null
      if (!this.stopped) this.engine.emitSnapshot()
    }, EVENT_SNAPSHOT_COALESCE_MS)
    const maybeUnref = this.coalescedSnapshotTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  async disconnectTransport(): Promise<void> {
    const generation = ++this.connectGeneration // a connect awaiting its factory is discarded when it returns
    const previous = this.transport
    if (previous) {
      this.transport = null
      await previous.stop().catch(() => undefined)
    }
    // A newer reconnect that won while the old transport was stopping owns the status (and the
    // bot identity) now: a late disconnect publishes nothing.
    if (generation !== this.connectGeneration) return
    this.transportStatus = {
      state: this.hasCredentialsReady() ? 'offline' : 'unconfigured',
      since: (this.overrides?.now ?? Date.now)(),
      transportKind: 'none'
    }
    this.engine.emitSnapshot()
  }

  /**
   * Persists panel-editable settings (validated first, so a bad timeout never half-applies).
   * Shared by the panel's "save" and one-click app creation.
   */
  private async writeSettingsPatch(patch: SettingsPatch): Promise<void> {
    const keys = ['appId', 'domain', 'targetBot', 'webhookUrl', 'botRoutes', 'allowedChatIds', 'cardReadingMode'] as const
    let requestTimeoutSec: number | undefined
    if (patch.requestTimeoutSec !== undefined) {
      const checked = validateRequestTimeoutSec(patch.requestTimeoutSec)
      if (!checked.ok) throw new Error(checked.error)
      requestTimeoutSec = checked.value
    }
    // Validate before persisting anything so a bad value never leaves a half-applied patch.
    if (
      patch.webhookUrl !== undefined &&
      (typeof patch.webhookUrl !== 'string' || (patch.webhookUrl.trim() && !isHttpWebhookUrl(patch.webhookUrl)))
    ) {
      throw new Error(WEBHOOK_URL_HELP)
    }
    if (patch.cardReadingMode !== undefined && !isCardReadingMode(patch.cardReadingMode)) {
      throw new Error('cardReadingMode must be "smart", "compact" or "expanded"')
    }
    if (patch.groupReplyMode !== undefined && !isGroupReplyMode(patch.groupReplyMode)) {
      throw new Error('groupReplyMode must be "in-place" or "owner-dm"')
    }
    if (
      patch.allowGroupPrefixWithoutMention !== undefined &&
      typeof patch.allowGroupPrefixWithoutMention !== 'boolean'
    ) {
      throw new Error('allowGroupPrefixWithoutMention must be a boolean')
    }
    if (patch.allowOwnerInUnlistedGroups !== undefined && typeof patch.allowOwnerInUnlistedGroups !== 'boolean') {
      throw new Error('allowOwnerInUnlistedGroups must be a boolean')
    }
    let groupRecentContextMessages: number | undefined
    if (patch.groupRecentContextMessages !== undefined) {
      const checked = validateGroupRecentContextMessages(patch.groupRecentContextMessages)
      if (!checked.ok) throw new Error(checked.error)
      groupRecentContextMessages = checked.value
    }
    let contextImages: number | undefined
    if (patch.contextImages !== undefined) {
      const checked = validateContextImages(patch.contextImages)
      if (!checked.ok) throw new Error(checked.error)
      contextImages = checked.value
    }
    if (patch.groupMemberChatIds !== undefined) {
      const raw = patch.groupMemberChatIds
      const tokens = typeof raw === 'string' ? raw.split(/[\s,;]+/).filter(Boolean) : null
      if (!tokens || tokens.some((t) => !GROUP_CHAT_ID_PATTERN.test(t))) {
        throw new Error('groupMemberChatIds must list Feishu group chat_ids (oc_...), one per line')
      }
    }
    if (patch.groupMemberAllowlist !== undefined) {
      if (typeof patch.groupMemberAllowlist !== 'string') throw new Error('groupMemberAllowlist must be a string')
      const { invalid } = parseGroupMemberAllowlistLines(patch.groupMemberAllowlist)
      if (invalid.length > 0) {
        throw new Error(
          `groupMemberAllowlist: each line must be "oc_xxx = ou_a, ou_b" with at most ${MAX_GROUP_MEMBER_ALLOWLIST} valid open_ids (${invalid.length} invalid line(s))`
        )
      }
    }
    if (patch.groupRecentContextOverrides !== undefined) {
      if (typeof patch.groupRecentContextOverrides !== 'string') {
        throw new Error('groupRecentContextOverrides must be a string')
      }
      const { invalid } = parseRecentContextOverrides(patch.groupRecentContextOverrides)
      if (invalid.length > 0) {
        throw new Error(
          `groupRecentContextOverrides: each line must be "oc_xxx = <0-${MAX_GROUP_RECENT_CONTEXT_MESSAGES}>" (bad line: ${invalid[0].slice(0, 60)})`
        )
      }
    }
    this.updatingSettingsFromPanel = true
    // Orca settings are written one key at a time, so a later write may fail after earlier keys
    // persisted. The failure path still resyncs from what is on disk and closes revoked requests
    // before rethrowing, so memory never stays wider than disk.
    let writeFailed = false
    let writeError: unknown
    try {
      for (const key of keys) {
        const val = patch[key]
        if (typeof val === 'string') {
          await this.orca.settings.set(key, val)
        }
      }
      if (requestTimeoutSec !== undefined) {
        await this.orca.settings.set('requestTimeoutSec', requestTimeoutSec)
      }
      if (patch.groupReplyMode !== undefined) {
        await this.orca.settings.set('groupReplyMode', patch.groupReplyMode)
      }
      if (patch.allowGroupPrefixWithoutMention !== undefined) {
        await this.orca.settings.set('allowGroupPrefixWithoutMention', patch.allowGroupPrefixWithoutMention)
      }
      if (patch.allowOwnerInUnlistedGroups !== undefined) {
        await this.orca.settings.set('allowOwnerInUnlistedGroups', patch.allowOwnerInUnlistedGroups)
      }
      if (groupRecentContextMessages !== undefined) {
        await this.orca.settings.set('groupRecentContextMessages', groupRecentContextMessages)
      }
      if (patch.groupRecentContextOverrides !== undefined) {
        await this.orca.settings.set('groupRecentContextOverrides', patch.groupRecentContextOverrides)
      }
      if (contextImages !== undefined) {
        await this.orca.settings.set('contextImages', contextImages)
      }
      // Group-member opt-ins are pruned against the FINAL allowlist of this patch (after every other
      // field), so a group dropped from `allowedChatIds` never keeps access, even when the same patch
      // also lists it in `groupMemberChatIds`, and allowlisting it again later starts Owner-only.
      // (Reads intersect with the allowlist anyway: fail closed.)
      const finalAllowed = new Set(
        parseAllowedGroups(typeof patch.allowedChatIds === 'string' ? patch.allowedChatIds : this.settings.allowedChatIds)
          .map((g) => g.chatId)
      )
      const requestedMembers = parseGroupMemberChatIds(patch.groupMemberChatIds ?? this.settings.groupMemberChatIds)
      const keptMembers = requestedMembers.filter((id) => finalAllowed.has(id))
      if (patch.groupMemberChatIds !== undefined || keptMembers.length !== requestedMembers.length) {
        await this.orca.settings.set('groupMemberChatIds', keptMembers.join('\n'))
      }
      // Per-member opt-ins are pruned the same way, and written AFTER `groupMemberChatIds` (two
      // single-key writes, not one transaction): narrowing whole group -> listed members first
      // clears the whole-group opt-in, so if this second write fails the group is left with less
      // access than before (fail closed), never more.
      const storedAllowlist = typeof patch.groupMemberAllowlist === 'string'
        ? patch.groupMemberAllowlist
        : this.settings.groupMemberAllowlist ?? ''
      const requestedAllowlist = parseGroupMemberAllowlist(storedAllowlist)
      const keptAllowlist = Object.fromEntries(
        Object.entries(requestedAllowlist).filter(([chatId]) => finalAllowed.has(chatId))
      )
      const nextAllowlist = serializeGroupMemberAllowlist(keptAllowlist)
      if (patch.groupMemberAllowlist !== undefined || nextAllowlist !== serializeGroupMemberAllowlist(requestedAllowlist)) {
        await this.orca.settings.set('groupMemberAllowlist', nextAllowlist)
      }
    } catch (err) {
      writeFailed = true
      writeError = err
    } finally {
      this.updatingSettingsFromPanel = false
    }
    if (writeFailed) {
      // Partial write: adopt whatever persisted (e.g. the whole-group opt-in already cleared) and
      // revoke accordingly; the original error is what the caller sees.
      await this.reloadConfig().catch(() => undefined)
      await this.engine.closeRevokedScopedRequests().catch(() => undefined)
      throw writeError
    }
    await this.reloadConfig()
    // Revoked group-member / unlisted-group requests are closed now, so a re-enable never replays them.
    await this.engine.closeRevokedScopedRequests()
  }

  /** Stores the App Secret in `secrets:own` only. Returns whether it changed. */
  private async writeAppSecret(appSecret: string): Promise<boolean> {
    const secretChanged = this.appSecret !== appSecret
    await this.orca.secrets.set(SECRET_APP_SECRET, appSecret)
    this.reloadGeneration++ // an in-flight reload read the previous secret: it must not commit
    this.appSecret = appSecret
    if (this.transportStatus.state === 'unconfigured' && this.settings.appId) {
      this.transportStatus = {
        ...this.transportStatus,
        state: 'offline',
        error: undefined
      }
    }
    return secretChanged
  }

  /** After credentials/settings were written: start callbacks if needed, push state, reconnect. */
  private async applyConfigChange(credentialsChanged: boolean, readingOnly = false): Promise<BridgeSnapshot> {
    if (readingOnly) {
      this.engine.emitSnapshot()
      return this.engine.getSnapshot()
    }
    if (this.hasAnyWebhookConfigured() && !this.callbackServer) {
      await this.ensureCallbackServer()
    }
    void this.engine.refreshAllowedGroupNames().catch(() => undefined)
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    // `autoConnect: false` keeps an offline worker offline on ordinary settings saves (allowlist,
    // group-member access, ...); only new credentials still trigger the connect as before.
    if ((this.settings.autoConnect || credentialsChanged) && this.shouldAutoReconnect(credentialsChanged)) {
      this.triggerAutoReconnect()
    }
    return snap
  }

  /**
   * Applies a planned route edit (`planUpsertRoute` / `planRemoveRoute` / `planSetDefaultRoute`)
   * as one settings patch. Routing switches only when the worker reloads the settings after the
   * whole patch is written, so no message is ever routed by a half-applied swap. Planned against
   * freshly read settings, so an edit made in Orca Settings meanwhile is not overwritten blindly.
   */
  private async applyRouteEdit(plan: (settings: BridgeSettings) => RouteEditPlan): Promise<RouteEditResult> {
    return this.withRouteLock(async () => {
      await this.reloadConfig()
      const planned = plan(this.settings)
      if (!planned.ok) return planned
      await this.writeRouteSettings(planned)
      return { ok: true, snapshot: await this.applyConfigChange(false) }
    })
  }

  /** Each edit compares against the settings committed by the previous one. */
  private withRouteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.routeEditChain.then(fn, fn)
    this.routeEditChain = run.catch(() => undefined)
    return run
  }

  /**
   * Writes a planned route edit key by key, in an order where every intermediate state still holds
   * every webhook URL: the staged `botRoutes` (set as default: the old default's line added), then
   * `webhookUrl`, `targetBot`, and the final `botRoutes`. When a write fails, the keys already
   * written are restored best-effort (`botRoutes` last, so the old default's line survives a
   * failed restore) and the edit is reported as failed.
   */
  private async writeRouteSettings(planned: Extract<RouteEditPlan, { ok: true }>): Promise<void> {
    const steps: Array<['targetBot' | 'webhookUrl' | 'botRoutes', string]> = []
    if (planned.stagedBotRoutes !== undefined) steps.push(['botRoutes', planned.stagedBotRoutes])
    if (planned.patch.webhookUrl !== undefined) steps.push(['webhookUrl', planned.patch.webhookUrl])
    if (planned.patch.targetBot !== undefined) steps.push(['targetBot', planned.patch.targetBot])
    if (planned.patch.botRoutes !== undefined) steps.push(['botRoutes', planned.patch.botRoutes])
    if (steps.length === 0) return
    if (planned.patch.webhookUrl && !isHttpWebhookUrl(planned.patch.webhookUrl)) throw new Error(WEBHOOK_URL_HELP)

    const raw = await this.orca.settings.get()
    const previous = (key: 'targetBot' | 'webhookUrl' | 'botRoutes'): string => {
      const value = raw[key]
      return typeof value === 'string' ? value : this.settings[key]
    }
    const written: Array<'targetBot' | 'webhookUrl' | 'botRoutes'> = []
    this.updatingSettingsFromPanel = true
    try {
      for (const [key, value] of steps) {
        await this.orca.settings.set(key, value)
        if (!written.includes(key)) written.push(key)
      }
    } catch (err) {
      // botRoutes is restored last and only when the keys before it were: if putting webhookUrl back
      // failed, the staged botRoutes still holds the only other copy of the old default URL.
      let restoreFailed = false
      for (const key of [...written].reverse()) {
        if (key === 'botRoutes' && restoreFailed) continue
        await this.orca.settings.set(key, previous(key)).catch(() => {
          restoreFailed = true
        })
      }
      const reason = err instanceof Error ? err.message : String(err)
      this.orca.log(`route edit could not be saved; previous settings restored best-effort: ${reason}`)
      throw new Error(`路由没有保存成功，已尽量恢复原来的设置：${reason}`)
    } finally {
      this.updatingSettingsFromPanel = false
      await this.reloadConfig()
    }
  }

  private setRegistration(next: AppRegistrationSnapshot): void {
    this.registration = next
    this.engine.emitSnapshot()
  }

  /** Test helper: resolves once the background one-click creation has settled. */
  async waitForRegistration(): Promise<void> {
    while (this.registrationRun) {
      await this.registrationRun
    }
  }

  async startAppRegistration(input: { replaceExisting?: boolean } | undefined): Promise<AppRegistrationSnapshot> {
    if (this.registrationAbort && this.registration.state === 'waiting') {
      return this.registration
    }
    if (this.hasCredentialsReady() && input?.replaceExisting !== true) {
      throw Object.assign(
        new Error('已配置飞书凭证；如要改用新创建的应用，请确认替换当前的 App ID / Secret。'),
        { code: 'conflict' }
      )
    }
    this.registrationAbort?.abort()
    const abort = new AbortController()
    this.registrationAbort = abort
    const client = new AppRegistrationClient({
      ...this.overrides?.registrationClient,
      now: this.overrides?.registrationClient?.now ?? this.overrides?.now,
      log: (msg) => this.orca.log(msg)
    })

    let pending: PendingAppRegistration
    try {
      pending = await client.begin({
        addons: buildMinimalAddons(),
        appName: REGISTRATION_APP_NAME,
        appDescription: REGISTRATION_APP_DESC,
        createOnly: true,
        signal: abort.signal
      })
    } catch (err) {
      if (this.registrationAbort === abort) {
        this.registrationAbort = null
        const { code, message } = describeRegistrationError(err)
        this.orca.log(`one-click Feishu app creation could not start: ${code}`)
        this.setRegistration({
          state: code === 'cancelled' ? 'cancelled' : 'failed',
          errorCode: code,
          error: message,
          finishedAt: this.nowMs()
        })
      }
      return this.registration
    }
    if (this.registrationAbort !== abort) {
      return this.registration
    }

    const startedAt = this.nowMs()
    this.orca.log(
      `one-click Feishu app creation: waiting for confirmation (link valid ${Math.round(
        (pending.expiresAt - startedAt) / 1000
      )}s)`
    )
    this.setRegistration({
      state: 'waiting',
      verificationUrl: pending.verificationUrl,
      startedAt,
      expiresAt: pending.expiresAt
    })
    const run = this.runRegistration(pending, abort).finally(() => {
      if (this.registrationRun === run) this.registrationRun = null
    })
    this.registrationRun = run
    return this.registration
  }

  private async runRegistration(pending: PendingAppRegistration, abort: AbortController): Promise<void> {
    let result: AppRegistrationResult
    try {
      result = await pending.waitForResult()
    } catch (err) {
      if (this.registrationAbort !== abort) return
      this.registrationAbort = null
      const { code, message } = describeRegistrationError(err)
      this.orca.log(`one-click Feishu app creation ended: ${code}`)
      this.setRegistration({
        state: code === 'cancelled' ? 'cancelled' : 'failed',
        errorCode: code,
        error: message,
        finishedAt: this.nowMs()
      })
      return
    }
    if (this.registrationAbort !== abort || this.stopped) return
    this.registrationAbort = null
    await this.applyRegistrationResult(result)
  }

  /**
   * Same persistence and reconnect path as saving App ID/domain and App Secret from the panel,
   * written in one go so the transport never dials with a mismatched App ID / Secret pair.
   */
  private async applyRegistrationResult(result: AppRegistrationResult): Promise<void> {
    const domain = openBaseForBrand(result.brand)
    try {
      const prevAppId = this.settings.appId
      const prevDomain = this.settings.domain
      await this.writeSettingsPatch({ appId: result.appId, domain })
      const secretChanged = await this.writeAppSecret(result.appSecret)
      await this.engine.prebindOwner(result.openId, result.appId)
      this.registration = {
        state: 'succeeded',
        appId: result.appId,
        brand: result.brand,
        ownerPrebound: Boolean(result.openId),
        followUpUrl: buildPrefillUrl(domain, result.appId),
        consoleUrl: `${domain}/app/${encodeURIComponent(result.appId)}`,
        finishedAt: this.nowMs()
      }
      this.orca.log(
        `one-click Feishu app created: app_id=${result.appId} brand=${result.brand} owner_prebound=${Boolean(
          result.openId
        )}`
      )
      await this.applyConfigChange(
        secretChanged || this.settings.appId !== prevAppId || this.settings.domain !== prevDomain
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.orca.log(`one-click Feishu app created but saving credentials failed: ${reason}`)
      this.setRegistration({
        state: 'failed',
        appId: result.appId,
        brand: result.brand,
        errorCode: 'save_failed',
        error: `应用已创建（App ID ${result.appId}），但保存凭证失败：${reason}。请在下方手动填写 App ID 与 App Secret（可在飞书开发者后台查看）。`,
        consoleUrl: `${domain}/app/${encodeURIComponent(result.appId)}`,
        finishedAt: this.nowMs()
      })
    }
  }

  cancelAppRegistration(): AppRegistrationSnapshot {
    const abort = this.registrationAbort
    if (!abort) return this.registration
    this.registrationAbort = null
    abort.abort()
    this.orca.log('one-click Feishu app creation cancelled')
    this.setRegistration({
      state: 'cancelled',
      errorCode: 'cancelled',
      error: describeRegistrationError(new AppRegistrationError('cancelled', 'cancelled')).message,
      finishedAt: this.nowMs()
    })
    return this.registration
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('personalWeb.status', () => this.personal.status()),
      this.orca.panels.handle('personalWeb.enable', () => this.setPersonalWeb(true)),
      this.orca.panels.handle('personalWeb.login', () => this.personal.login()),
      this.orca.panels.handle('personalWeb.disable', () => this.setPersonalWeb(false)),
      this.orca.panels.handle('personalWeb.logout', () => this.setPersonalWeb(false, true)),
      this.orca.panels.handle('bridge.getSnapshot', async () => {
        // Readers wait for queued settings edits without superseding their reloads.
        await this.routeEditChain
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.saveSecret', async ({ appSecret }) => {
        const trimmed = appSecret.trim()
        if (!trimmed) {
          throw Object.assign(new Error('App Secret cannot be empty'), { code: 'invalid_params' })
        }
        const secretChanged = await this.writeAppSecret(trimmed)
        await this.applyConfigChange(secretChanged)
        return { ok: true as const, hasAppSecret: true }
      }),

      this.orca.panels.handle('bridge.clearSecret', async () => {
        await this.orca.secrets.delete(SECRET_APP_SECRET)
        this.reloadGeneration++
        this.appSecret = null
        await this.disconnectTransport()
        return { ok: true as const, hasAppSecret: false }
      }),

      this.orca.panels.handle('bridge.generatePairingCode', async () => {
        return this.engine.createPairingCode()
      }),

      this.orca.panels.handle('bridge.revokePairing', async () => {
        await this.engine.revokeOwnerPairing()
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.reconnect', async () => {
        return this.connectTransport()
      }),

      this.orca.panels.handle('bridge.disconnect', async () => {
        await this.disconnectTransport()
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.updateSettings', async (patch: SettingsPatch) =>
        // Same lock as route edits: it can write targetBot / webhookUrl / botRoutes too.
        this.withRouteLock(async () => {
          const previous = this.settings
          const previousSecret = this.appSecret
          await this.writeSettingsPatch(patch)
          const change = this.configChange(previous, previousSecret)
          const modeOnly = patch.cardReadingMode !== undefined && Object.keys(patch).length === 1
          return this.applyConfigChange(change.credentialsChanged, modeOnly && change.readingOnly)
        })
      ),

      this.orca.panels.handle('bridge.sweepTimeouts', async () => {
        const timedOutIds = await this.engine.sweepTimeouts()
        return { timedOutIds }
      }),

      this.orca.panels.handle('bridge.startAppRegistration', async (input) => {
        return this.startAppRegistration(input)
      }),

      this.orca.panels.handle('bridge.cancelAppRegistration', async () => {
        return this.cancelAppRegistration()
      }),

      this.orca.panels.handle('bridge.allowDiscoveredGroup', async ({ chatId }) => {
        const id = typeof chatId === 'string' ? chatId.trim() : ''
        if (!/^oc_[A-Za-z0-9_-]+$/.test(id)) {
          throw Object.assign(new Error('chatId must be a Feishu group chat_id (oc_...)'), { code: 'invalid_params' })
        }
        await this.writeSettingsPatch({ allowedChatIds: appendAllowedChatId(this.settings.allowedChatIds, id) })
        await this.engine.dismissDiscoveredGroup(id)
        return this.applyConfigChange(false)
      }),

      this.orca.panels.handle('bridge.dismissDiscoveredGroup', async ({ chatId }) => {
        await this.engine.dismissDiscoveredGroup(typeof chatId === 'string' ? chatId.trim() : '')
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.getScopeHelper', async () => {
        await this.routeEditChain
        return this.buildScopeHelper()
      }),

      this.orca.panels.handle('bridge.upsertRoute', async (input) =>
        this.applyRouteEdit((settings) =>
          planUpsertRoute(settings, {
            originalName: input?.originalName,
            botName: input?.botName,
            webhookUrl: input?.webhookUrl
          })
        )
      ),

      this.orca.panels.handle('bridge.removeRoute', async (input) =>
        this.applyRouteEdit((settings) => planRemoveRoute(settings, input?.botName))
      ),

      this.orca.panels.handle('bridge.setDefaultRoute', async (input) =>
        this.applyRouteEdit((settings) => planSetDefaultRoute(settings, input?.botName))
      ),

      this.orca.panels.handle('bridge.probeDm', async () => this.engine.sendSelfCheck()),

      this.orca.panels.handle('bridge.setGroupMemberAccess', async (input) =>
        this.withRouteLock(() => this.setGroupMemberAccess(input))
      ),

      this.orca.panels.handle('bridge.setGroupMemberAllowlist', async (input) =>
        this.withRouteLock(() => this.setGroupMemberAllowlist(input))
      ),

      this.orca.panels.handle('bridge.setOwnerUnlistedGroupAccess', async (input) =>
        this.withRouteLock(() => this.setOwnerUnlistedGroupAccess(input))
      )
    )
  }

  private async setPersonalWeb(enabled: boolean, logout = false) {
    // Serialize just the setting + transition. Downloads and QR polling never hold the Bot lock.
    await this.withRouteLock(async () => {
      if (this.stopped) return
      if (!enabled) await this.personal.stop(logout)
      await this.orca.settings.set('personalWebEnabled', enabled)
      this.settings.personalWebEnabled = enabled
      if (enabled && !this.stopped) void this.personal.enable()
    })
    return this.personal.status()
  }

  /**
   * Turns the paired Owner's single-shot `@bot` in groups outside `allowedChatIds` on or off. Only
   * `allowOwnerInUnlistedGroups` is written (`allowedChatIds` / `groupMemberChatIds` untouched);
   * like `setGroupMemberAccess` it never connects or reconnects Feishu. Turning it off closes the
   * unlisted-group requests in flight for good (inside `writeSettingsPatch`).
   */
  private async setOwnerUnlistedGroupAccess(input: { enabled?: unknown } | undefined): Promise<BridgeSnapshot> {
    if (typeof input?.enabled !== 'boolean') {
      throw Object.assign(new Error('enabled must be a boolean'), { code: 'invalid_params' })
    }
    await this.writeSettingsPatch({ allowOwnerInUnlistedGroups: input.enabled })
    this.orca.log(`owner @bot in non-allowlisted groups ${input.enabled ? 'enabled' : 'disabled'}`)
    this.engine.emitSnapshot()
    return this.engine.getSnapshot()
  }

  /**
   * Opts one allowlisted group in to (or out of) read-only non-Owner `@bot` requests for EVERY
   * member. Enabling requires the group to be in `allowedChatIds` already and drops its narrower
   * `groupMemberAllowlist` entry; disabling clears both `groupMemberChatIds` and
   * `groupMemberAllowlist` for the group (no per-member opt-in is left behind) and always works,
   * also for a group no longer allowlisted. Only those two settings are written (every other
   * setting, `allowedChatIds` included, is left untouched) and the change applies at once without
   * connecting or reconnecting Feishu.
   */
  private async setGroupMemberAccess(input: { chatId?: unknown; enabled?: unknown } | undefined): Promise<BridgeSnapshot> {
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!GROUP_CHAT_ID_PATTERN.test(chatId)) {
      throw Object.assign(new Error('chatId must be a Feishu group chat_id (oc_...)'), { code: 'invalid_params' })
    }
    if (typeof input?.enabled !== 'boolean') {
      throw Object.assign(new Error('enabled must be a boolean'), { code: 'invalid_params' })
    }
    // Decide against freshly read settings, so an edit made in Orca Settings meanwhile is kept.
    await this.reloadConfig()
    const current = parseGroupMemberChatIds(this.settings.groupMemberChatIds)
    let next: string[]
    if (input.enabled) {
      if (!parseAllowedGroups(this.settings.allowedChatIds).some((g) => g.chatId === chatId)) {
        throw Object.assign(
          new Error('This group is not in allowedChatIds; allowlist it first, then enable group-member access.'),
          { code: 'invalid_params' }
        )
      }
      next = current.includes(chatId) ? current : [...current, chatId]
    } else {
      next = current.filter((id) => id !== chatId)
    }
    const allowlist = parseGroupMemberAllowlist(this.settings.groupMemberAllowlist)
    delete allowlist[chatId]
    await this.writeSettingsPatch({
      groupMemberChatIds: next.join('\n'),
      groupMemberAllowlist: serializeGroupMemberAllowlist(allowlist)
    })
    this.orca.log(`group-member access ${input.enabled ? 'enabled' : 'disabled'} for one allowlisted group`)
    // Only the snapshot changes: no transport (re)connect and no callback server start, whatever
    // the connection state or `autoConnect`.
    this.engine.emitSnapshot()
    return this.engine.getSnapshot()
  }

  /**
   * Sets the members (`ou_...` open_ids) of one allowlisted group whose explicit `@bot` is accepted
   * as a read-only group-member request; everyone else there stays Owner-only. A non-empty list
   * replaces the group's entry in `groupMemberAllowlist` AND drops the group from
   * `groupMemberChatIds` in the same settings write (narrowing never leaves whole-group access
   * on); an empty list clears both. Members no longer covered have their requests in flight revoked
   * for good. `chatId` must be allowlisted and not the Owner DM; `openIds` must be an array of at
   * most `MAX_GROUP_MEMBER_ALLOWLIST` valid open_ids (else `invalid_params`, nothing written). Never
   * connects or reconnects Feishu.
   */
  private async setGroupMemberAllowlist(input: { chatId?: unknown; openIds?: unknown } | undefined): Promise<BridgeSnapshot> {
    const invalid = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!GROUP_CHAT_ID_PATTERN.test(chatId)) throw invalid('chatId must be a Feishu group chat_id (oc_...)')
    const raw = input?.openIds
    if (!Array.isArray(raw)) throw invalid('openIds must be an array of Feishu open_ids (ou_...)')
    if (raw.length > MAX_GROUP_MEMBER_ALLOWLIST) {
      throw invalid(`openIds may list at most ${MAX_GROUP_MEMBER_ALLOWLIST} open_ids per group`)
    }
    const openIds = new Set<string>()
    for (const item of raw) {
      const id = typeof item === 'string' ? item.trim() : ''
      if (!MEMBER_OPEN_ID_PATTERN.test(id)) throw invalid('openIds must only contain Feishu open_ids (ou_...)')
      openIds.add(id)
    }
    // Decide against freshly read settings, so an edit made in Orca Settings meanwhile is kept.
    await this.reloadConfig()
    if (!parseAllowedGroups(this.settings.allowedChatIds).some((g) => g.chatId === chatId)) {
      throw invalid('This group is not in allowedChatIds; allowlist it first, then set its member allowlist.')
    }
    if (chatId === this.store.getOwnerState().ownerDmChatId) {
      throw invalid('chatId is the Owner DM, not a group.')
    }
    const allowlist = parseGroupMemberAllowlist(this.settings.groupMemberAllowlist)
    if (openIds.size > 0) allowlist[chatId] = [...openIds].sort()
    else delete allowlist[chatId]
    await this.writeSettingsPatch({
      groupMemberChatIds: parseGroupMemberChatIds(this.settings.groupMemberChatIds).filter((id) => id !== chatId).join('\n'),
      groupMemberAllowlist: serializeGroupMemberAllowlist(allowlist)
    })
    this.orca.log(`group-member allowlist ${openIds.size > 0 ? `set (${openIds.size} member(s))` : 'cleared'} for one allowlisted group`)
    this.engine.emitSnapshot()
    return this.engine.getSnapshot()
  }

  /** Launcher link + manual console steps for the group-item scopes and the card callback. */
  buildScopeHelper(): ScopeHelper {
    const appId = this.settings.appId.trim()
    const domain = this.settings.domain.replace(/\/+$/, '')
    return {
      url: appId ? buildPrefillUrl(domain, appId, buildGroupItemAddons()) : undefined,
      consoleUrl: appId ? `${domain}/app/${encodeURIComponent(appId)}` : undefined,
      scopes: [...GROUP_ITEM_TENANT_SCOPES],
      callbacks: [...GROUP_ITEM_CALLBACKS],
      manualSteps: [
        '开发者后台 → 你的应用 → 权限管理：开通 im:message.group_msg（获取群组中所有消息，敏感权限；用于话题粘性、群里的引用消息和最近群聊上下文）和 im:chat:readonly（获取群组信息；群名和发言人名字都靠它。只想要发言人名字时，开 im:chat.members:read 也行，但群名仍要 im:chat:readonly）。看图片用已有的 im:message，不用另开权限。',
        '事件与回调 → 回调配置：订阅方式选「使用长连接接收回调」，添加回调「卡片回传交互」card.action.trigger（决策卡和事项卡按钮要用）。',
        '版本管理与发布：创建新版本并发布；企业开启了审核时需要管理员通过。',
        '回到 Lark Bot 面板点右上角「重连」，让长连接按新配置重连。'
      ]
    }
  }

  private registerCommands(): void {
    this.disposables.push(
      this.orca.commands.register('lark-bot-bridge.reconnect', async () => {
        const res = await this.connectTransport()
        return res.ok ? `Lark Bot Bridge connected (${res.state})` : `Reconnect failed: ${res.error}`
      }),

      this.orca.commands.register('lark-bot-bridge.generate-pairing-code', async () => {
        const { code } = await this.engine.createPairingCode()
        return `Pairing code (valid 10m): ${code} — send "/pair ${code}" to the bot in Feishu DM.`
      }),

      this.orca.commands.register('lark-bot-bridge.status', async () => {
        const snap = this.engine.getSnapshot()
        return `State=${snap.connection.state}, Bot=${snap.targetBot}, Routes=${snap.routes.length}, Owner=${
          snap.ownerPairing.ownerOpenId ?? 'unpaired'
        }, Requests=${snap.stats.totalRequests}, Notifications=${snap.stats.notifications}`
      })
    )
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeController) {
    await activeController.stop()
  }
  const controller = new BridgeWorkerController(orca, testOverrides)
  activeController = controller
  await controller.start()
}

export async function deactivate(): Promise<void> {
  if (activeController) {
    const ctrl = activeController
    activeController = null
    await ctrl.stop()
  }
}
