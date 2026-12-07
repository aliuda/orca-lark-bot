// Orca trusted-worker entry for Lark Bot Bridge.
// Runs concurrent per-app persistent Feishu WebSocket transports + one shared authenticated loopback
// Bot callback server, persists apps/dedupe/bindings/owner state in orca.storage, stores per-app
// App Secrets in orca.secrets, updates Orca's status bar, and answers the right-sidebar TSX panel.

import type { Disposable, JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { writeBoundedValue } from './bounded-storage'
import { LocalCallbackServer, type CallbackHandlers } from './bot/callback-server'
import { OrcaWebhookDispatcher, type BotDispatcher } from './bot/webhook-dispatcher'
import { BridgeEngine } from './bridge-engine'
import {
  AppRegistrationClient,
  AppRegistrationError,
  buildMinimalAddons,
  buildPrefillUrl,
  openBaseForBrand,
  type AppRegistrationClientOptions,
  type AppRegistrationResult,
  type PendingAppRegistration
} from './lark/app-registration'
import { createLarkTransport } from './lark/node-sdk-transport'
import type { LarkTransport, LarkTransportStatus } from './lark/types'
import { currentModuleUrl, resolvePluginDir, UNRESOLVED_PLUGIN_DIR, type PluginDirInfo } from './plugin-dir'
import type { SettingsPatch, UpsertAppInput } from './protocol'
import { findBotRouteByName, lookupWebhookByBotName, resolveBotRoutes, type RouteConfigSource } from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'
import {
  DEFAULT_REQUEST_TIMEOUT_SEC,
  isGroupReplyMode,
  maskFeishuId,
  MAX_REQUEST_TIMEOUT_SEC,
  MIN_REQUEST_TIMEOUT_SEC,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BridgeAppConfig,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type SetupSnapshot,
  type TransportMode
} from './types'

export const SECRET_APP_SECRET = 'feishu.appSecret'
export function appSecretKey(appId: string): string {
  return `${SECRET_APP_SECRET}:${appId}`
}

const STATUS_BAR_ID = 'lark-bridge-status'
/** `lastEventAt`-only status changes (every delivered group message) are coalesced into one push. */
const EVENT_SNAPSHOT_COALESCE_MS = 2_000

export interface WorkerTestOverrides {
  createTransport?: (settings: BridgeSettings, appSecret: string) => Promise<LarkTransport>
  createDispatcher?: (getSettings: () => BridgeSettings) => BotDispatcher
  runtimeFilePath?: string | null
  startCallbackServer?: boolean
  now?: () => number
  /** Mock fetch/sleep/clock for the one-click app creation client. */
  registrationClient?: AppRegistrationClientOptions
  /** Skips on-disk plugin folder detection. */
  pluginDir?: PluginDirInfo
}

/** Pre-filled on the Feishu confirmation page; `{user}` becomes the confirming user's name. */
const REGISTRATION_APP_NAME = '{user} 的 Orca Bot'
const REGISTRATION_APP_DESC = '把飞书私聊/白名单群消息桥接到本机 Orca Bot（Lark Bot Bridge 插件一键创建）'
/** Persist MCP liveness at most this often; the wizard only needs "seen recently". */
const MCP_SEEN_PERSIST_INTERVAL_MS = 60_000

interface AppRuntime {
  appId: string
  appSecret: string | null
  transport: LarkTransport | null
  status: LarkTransportStatus
  connectSeq: number
  reconnectInFlight: Promise<{
    ok: boolean
    state: ConnectionSnapshot['state']
    error?: string
  }> | null
  reconnectQueued: boolean
  coalescedSnapshotTimer: ReturnType<typeof setTimeout> | null
}

interface RegistrationIntent {
  mode: 'primary' | 'replace' | 'add'
  replaceAppId?: string
  targetBot?: string
  webhookUrl?: string
  allowedChatIds?: string
  copyOwnerFromAppId?: string
  inheritAllowedChatIds?: boolean
  inheritOwner?: boolean
}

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
    groupReplyMode: isGroupReplyMode(raw.groupReplyMode) ? raw.groupReplyMode : 'in-place'
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePersistedApps(raw: JsonValue | null, fallbackNow: number): BridgeAppConfig[] | null {
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  const parsed: BridgeAppConfig[] = []
  let hasPrimary = false
  for (const item of raw) {
    if (!isObject(item)) continue
    const appId = typeof item.appId === 'string' ? item.appId.trim() : ''
    if (!appId || seen.has(appId)) continue
    seen.add(appId)
    const legacyPrimary = item.legacyPrimary === true && !hasPrimary
    if (legacyPrimary) hasPrimary = true
    parsed.push({
      appId,
      domain:
        typeof item.domain === 'string' && item.domain.trim()
          ? item.domain.trim()
          : 'https://open.feishu.cn',
      targetBot:
        typeof item.targetBot === 'string' && item.targetBot.trim()
          ? item.targetBot.trim()
          : 'MyBot',
      webhookUrl: typeof item.webhookUrl === 'string' ? item.webhookUrl.trim() : '',
      botRoutes: typeof item.botRoutes === 'string' ? item.botRoutes : '',
      allowedChatIds: typeof item.allowedChatIds === 'string' ? item.allowedChatIds : '',
      allowGroupPrefixWithoutMention: item.allowGroupPrefixWithoutMention === true,
      groupReplyMode: isGroupReplyMode(item.groupReplyMode) ? item.groupReplyMode : 'in-place',
      enabled: item.enabled !== false,
      legacyPrimary: legacyPrimary || undefined,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined,
      createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : fallbackNow,
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : fallbackNow
    })
  }
  return parsed
}

function idleTransportStatus(state: ConnectionSnapshot['state'], since: number, error?: string): LarkTransportStatus {
  return {
    state,
    since,
    ...(error ? { error } : {}),
    transportKind: 'none',
    botInfoStatus: 'idle',
    botInfoRetryCount: 0
  }
}

export class BridgeWorkerController {
  readonly store: BridgeStore
  readonly engine: BridgeEngine
  private readonly orca: OrcaWorkerApi
  private readonly overrides: WorkerTestOverrides | null
  private readonly disposables: Disposable[] = []

  private settings: BridgeSettings = parseSettings({})
  private apps: BridgeAppConfig[] = []
  private readonly runtimes = new Map<string, AppRuntime>()
  private callbackServer: LocalCallbackServer | null = null
  private callbackServerStarting: Promise<{ callbackUrl: string; token: string } | null> | null = null
  private configChain: Promise<unknown> = Promise.resolve()
  private configLoaded = false
  private stopped = false
  private updatingSettingsFromPanel = false
  private dispatcher: BotDispatcher

  private registration: AppRegistrationSnapshot = { state: 'idle' }
  private registrationIntent: RegistrationIntent = { mode: 'primary' }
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
          for (const app of this.apps) {
            const { defaultRoute, routes } = resolveBotRoutes({
              targetBot: app.targetBot,
              webhookUrl: app.webhookUrl,
              botRoutes: app.botRoutes
            })
            if (targetBot) {
              const matched = findBotRouteByName(routes, targetBot)
              if (matched) return matched.webhookUrl
            } else if (defaultRoute.webhookUrl) {
              return defaultRoute.webhookUrl
            }
          }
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

    this.engine = new BridgeEngine({
      store: this.store,
      getSettings: () => this.settings,
      getApps: () => this.apps,
      hasAppSecret: (appId) => {
        const target = this.resolveAppId(appId)
        if (!target) return false
        const rt = this.runtimes.get(target)
        return Boolean(rt?.appSecret && rt.appSecret.trim().length > 0)
      },
      getTransport: (appId) => {
        const target = this.resolveAppId(appId)
        return target ? this.runtimes.get(target)?.transport ?? null : null
      },
      getDispatcher: () => this.dispatcher,
      getConnectionSnapshot: (appId) => this.buildConnectionSnapshot(appId),
      getRegistrationSnapshot: () => this.registration,
      getSetupSnapshot: () => this.buildSetupSnapshot(),
      onSnapshotChanged: (snapshot) => {
        this.pushSnapshot(snapshot)
        void this.syncStatusBar(snapshot)
      },
      onNotify: (title, body) => {
        void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
      },
      now: overrides?.now,
      log: (msg) => this.orca.log(msg)
    })
  }

  getCallbackServer(): LocalCallbackServer | null {
    return this.callbackServer
  }

  getTransport(appId?: string): LarkTransport | null {
    const target = this.resolveAppId(appId)
    return target ? this.runtimes.get(target)?.transport ?? null : null
  }

  private getPrimaryApp(): BridgeAppConfig | undefined {
    return this.apps.find((a) => a.legacyPrimary) ?? this.apps[0]
  }

  private getLegacyPrimaryApp(): BridgeAppConfig | undefined {
    return this.apps.find((a) => a.legacyPrimary)
  }

  private withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.configChain.then(fn, fn)
    this.configChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private resolveAppId(appId?: string): string | undefined {
    if (appId !== undefined) return appId
    return this.getPrimaryApp()?.appId
  }

  private ensureRuntime(appId: string): AppRuntime {
    let rt = this.runtimes.get(appId)
    if (!rt) {
      rt = {
        appId,
        appSecret: null,
        transport: null,
        status: idleTransportStatus('unconfigured', this.nowMs()),
        connectSeq: 0,
        reconnectInFlight: null,
        reconnectQueued: false,
        coalescedSnapshotTimer: null
      }
      this.runtimes.set(appId, rt)
    }
    return rt
  }

  private buildSettingsForApp(app: BridgeAppConfig): BridgeSettings {
    return {
      ...this.settings,
      appId: app.appId,
      domain: app.domain,
      targetBot: app.targetBot,
      webhookUrl: app.webhookUrl,
      botRoutes: app.botRoutes,
      allowedChatIds: app.allowedChatIds,
      allowGroupPrefixWithoutMention: app.allowGroupPrefixWithoutMention,
      groupReplyMode: app.groupReplyMode
    }
  }

  private hasAnyWebhookConfigured(): boolean {
    for (const app of this.apps) {
      const { routes } = resolveBotRoutes({
        targetBot: app.targetBot,
        webhookUrl: app.webhookUrl,
        botRoutes: app.botRoutes
      })
      if (routes.some((r) => r.webhookUrl.trim().length > 0)) return true
    }
    const { routes } = resolveBotRoutes({
      targetBot: this.settings.targetBot,
      webhookUrl: this.settings.webhookUrl,
      botRoutes: this.settings.botRoutes
    })
    return routes.some((r) => r.webhookUrl.trim().length > 0)
  }

  private hasCredentialsReady(appId?: string): boolean {
    const app = appId ? this.apps.find((a) => a.appId === appId) : this.getPrimaryApp()
    if (!app || !app.appId.trim()) return false
    const rt = this.runtimes.get(app.appId)
    return Boolean(rt?.appSecret && rt.appSecret.trim())
  }

  private shouldAutoReconnect(appId: string, credentialsOrDomainChanged: boolean): boolean {
    if (this.stopped) return false
    const app = this.apps.find((a) => a.appId === appId)
    if (!app || !app.enabled || !this.hasCredentialsReady(appId)) return false
    const state = this.runtimes.get(appId)?.status.state ?? 'unconfigured'
    if (state === 'unconfigured' || state === 'offline' || state === 'error') {
      return true
    }
    return credentialsOrDomainChanged
  }

  /**
   * Triggers a non-blocking reconnect for one app in the background, coalescing back-to-back calls
   * (for example saving App ID immediately followed by saving App Secret).
   */
  private triggerAutoReconnect(appId: string): void {
    if (this.stopped || !this.hasCredentialsReady(appId)) return
    const app = this.apps.find((a) => a.appId === appId)
    if (!app || !app.enabled) return
    const rt = this.ensureRuntime(appId)
    if (rt.reconnectInFlight) {
      rt.reconnectQueued = true
      return
    }
    const run = async (): Promise<{
      ok: boolean
      state: ConnectionSnapshot['state']
      error?: string
    }> => {
      try {
        return await this.connectApp(appId)
      } finally {
        rt.reconnectInFlight = null
        const latestApp = this.apps.find((a) => a.appId === appId)
        if (rt.reconnectQueued && !this.stopped && latestApp?.enabled && this.hasCredentialsReady(appId)) {
          rt.reconnectQueued = false
          this.triggerAutoReconnect(appId)
        } else {
          rt.reconnectQueued = false
        }
      }
    }
    rt.reconnectInFlight = run()
    void rt.reconnectInFlight.catch(() => undefined)
  }

  /** Test helper to await any pending background auto-reconnect(s). */
  async waitForReconnect(appId?: string): Promise<void> {
    if (appId) {
      const rt = this.runtimes.get(appId)
      while (rt?.reconnectInFlight) {
        await rt.reconnectInFlight.catch(() => undefined)
      }
      return
    }
    for (;;) {
      const pending = Array.from(this.runtimes.values())
        .map((rt) => rt.reconnectInFlight)
        .filter((p): p is NonNullable<AppRuntime['reconnectInFlight']> => p !== null)
      if (pending.length === 0) break
      await Promise.allSettled(pending)
    }
  }

  private nowMs(): number {
    return (this.overrides?.now ?? Date.now)()
  }

  private buildSetupSnapshot(): SetupSnapshot {
    return { ...this.pluginDirInfo, mcpLastSeenAt: this.mcpLastSeenAt }
  }

  /** Any authenticated request from the Bot's MCP bridge proves the tool is wired up. */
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

  private buildConnectionSnapshot(appId?: string): ConnectionSnapshot {
    const target = this.resolveAppId(appId)
    const status =
      (target ? this.runtimes.get(target)?.status : undefined) ??
      idleTransportStatus('unconfigured', this.nowMs())
    return {
      ...status,
      callbackUrl: this.callbackServer?.getCallbackUrl() ?? undefined,
      runtimeFilePath: this.callbackServer?.getRuntimeFilePath() ?? undefined
    }
  }

  private pushSnapshot(snapshot: BridgeSnapshot): void {
    this.orca.panels.post('bridge.snapshot', snapshot)
  }

  private async syncStatusBar(snapshot: BridgeSnapshot): Promise<void> {
    const apps = snapshot.apps
    let text = 'Lark: Offline'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'Lark Bot Bridge'

    if (apps.length <= 1) {
      const state = snapshot.connection.state
      const inFlight = snapshot.stats.inFlight
      const botInfoProblem =
        state === 'connected' &&
        (snapshot.connection.botInfoStatus === 'retrying' || snapshot.connection.botInfoStatus === 'error')
      if (state === 'unconfigured') {
        text = 'Lark: Setup'
        tone = 'neutral'
      } else if (state === 'connecting') {
        text = 'Lark: Connecting…'
        tone = 'warning'
      } else if (state === 'connected') {
        text = inFlight > 0 ? `Lark: ${inFlight} running` : `Lark: ${snapshot.targetBot}`
        tone = inFlight > 0 ? 'accent' : botInfoProblem ? 'warning' : 'success'
      } else if (state === 'error') {
        text = 'Lark: Error'
        tone = 'danger'
      }
      tooltip = snapshot.connection.error
        ? `Lark Bot Bridge (${state}): ${snapshot.connection.error}`
        : botInfoProblem
          ? `Lark Bot Bridge → ${snapshot.targetBot} (bot open_id ${snapshot.connection.botInfoStatus})`
          : `Lark Bot Bridge → ${snapshot.targetBot} (${state})`
    } else {
      const enabledApps = apps.filter((a) => a.enabled)
      const connectedCount = enabledApps.filter((a) => a.connection.state === 'connected').length
      const errorCount = enabledApps.filter((a) => a.connection.state === 'error').length
      const connectingCount = enabledApps.filter((a) => a.connection.state === 'connecting').length
      const botInfoIssues = enabledApps.filter(
        (a) =>
          a.connection.state === 'connected' &&
          (a.connection.botInfoStatus === 'retrying' || a.connection.botInfoStatus === 'error')
      ).length
      const inFlight = snapshot.stats.inFlight

      if (inFlight > 0) {
        text = `Lark: ${inFlight} running (${connectedCount}/${enabledApps.length})`
        tone = 'accent'
      } else if (connectedCount === enabledApps.length && enabledApps.length > 0) {
        text = `Lark: ${connectedCount}/${enabledApps.length} online`
        tone = botInfoIssues > 0 ? 'warning' : 'success'
      } else if (connectingCount > 0 || connectedCount > 0) {
        text = `Lark: ${connectedCount}/${enabledApps.length} online`
        tone = 'warning'
      } else if (errorCount > 0) {
        text = `Lark: ${errorCount} error`
        tone = 'danger'
      }
      tooltip = apps
        .map((a) => `${a.targetBot} (${a.appId}): ${a.connection.state}`)
        .join(' | ')
    }

    await this.orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip
      })
      .catch(() => undefined)
  }

  private async persistApps(): Promise<void> {
    await writeBoundedValue(this.orca.storage, STORAGE_KEYS.apps, this.apps)
  }

  private async mirrorPrimaryToSettings(app: BridgeAppConfig): Promise<void> {
    this.updatingSettingsFromPanel = true
    try {
      await this.orca.settings.set('appId', app.appId)
      await this.orca.settings.set('domain', app.domain)
      await this.orca.settings.set('targetBot', app.targetBot)
      await this.orca.settings.set('webhookUrl', app.webhookUrl)
      await this.orca.settings.set('botRoutes', app.botRoutes)
      await this.orca.settings.set('allowedChatIds', app.allowedChatIds)
      await this.orca.settings.set('allowGroupPrefixWithoutMention', app.allowGroupPrefixWithoutMention)
      await this.orca.settings.set('groupReplyMode', app.groupReplyMode)
      this.settings = {
        ...this.settings,
        appId: app.appId,
        domain: app.domain,
        targetBot: app.targetBot,
        webhookUrl: app.webhookUrl,
        botRoutes: app.botRoutes,
        allowedChatIds: app.allowedChatIds,
        allowGroupPrefixWithoutMention: app.allowGroupPrefixWithoutMention,
        groupReplyMode: app.groupReplyMode
      }
    } finally {
      this.updatingSettingsFromPanel = false
    }
  }

  /**
   * Loads `orca.settings`, `bridge:apps:v1` from `storage:own`, and per-app secrets from
   * `secrets:own`. Automatically migrates legacy single-app installations on first load.
   * Must be called while holding `withConfigLock`.
   */
  private async reloadConfigUnlocked(): Promise<void> {
    const rawSettings = await this.orca.settings.get()
    const nextSettings = parseSettings(rawSettings)
    const now = this.nowMs()
    const rawApps = await this.orca.storage.get(STORAGE_KEYS.apps)
    let apps = parsePersistedApps(rawApps, now)

    if (apps === null) {
      if (nextSettings.appId) {
        const migrated: BridgeAppConfig = {
          appId: nextSettings.appId,
          domain: nextSettings.domain,
          targetBot: nextSettings.targetBot,
          webhookUrl: nextSettings.webhookUrl,
          botRoutes: nextSettings.botRoutes,
          allowedChatIds: nextSettings.allowedChatIds,
          allowGroupPrefixWithoutMention: nextSettings.allowGroupPrefixWithoutMention,
          groupReplyMode: nextSettings.groupReplyMode,
          enabled: true,
          legacyPrimary: true,
          createdAt: now,
          updatedAt: now
        }
        apps = [migrated]
        await writeBoundedValue(this.orca.storage, STORAGE_KEYS.apps, apps)
        this.orca.log(
          `[migration] auto-migrated legacy single-app config (${migrated.appId} -> ${migrated.targetBot}) into multi-app storage`
        )
      } else {
        apps = []
      }
    }

    this.settings = nextSettings
    this.apps = apps

    // Clean up runtimes for apps that were deleted.
    const activeAppIds = new Set(this.apps.map((a) => a.appId))
    for (const [id, rt] of this.runtimes) {
      if (!activeAppIds.has(id)) {
        rt.connectSeq++
        rt.reconnectQueued = false
        if (rt.coalescedSnapshotTimer) {
          clearTimeout(rt.coalescedSnapshotTimer)
          rt.coalescedSnapshotTimer = null
        }
        const prevTransport = rt.transport
        rt.transport = null
        this.runtimes.delete(id)
        if (prevTransport) {
          await prevTransport.stop().catch(() => undefined)
        }
      }
    }

    // Load per-app secrets from secrets:own (with legacy SECRET_APP_SECRET fallback for legacyPrimary).
    for (const app of this.apps) {
      const rt = this.ensureRuntime(app.appId)
      let secret = await this.orca.secrets.get(appSecretKey(app.appId))
      if (!secret && app.legacyPrimary) {
        const legacySecret = await this.orca.secrets.get(SECRET_APP_SECRET)
        if (legacySecret) {
          secret = legacySecret
          await this.orca.secrets.set(appSecretKey(app.appId), legacySecret).catch(() => undefined)
        }
      }
      rt.appSecret = secret
      if (rt.status.state === 'unconfigured' && app.appId && secret) {
        rt.status = idleTransportStatus('offline', now)
      } else if (!secret && rt.status.state === 'offline') {
        rt.status = idleTransportStatus('unconfigured', now)
      }
    }
    this.configLoaded = true
  }

  private async syncSettingsChangeIntoPrimaryAppUnlocked(): Promise<
    Array<{ appId: string; endpointChanged: boolean }>
  > {
    const prevSettings = this.settings
    const prevLegacyPrimary = this.getLegacyPrimaryApp()
    const rawSettings = await this.orca.settings.get()
    const nextSettings = parseSettings(rawSettings)
    this.settings = nextSettings

    const primaryChanged =
      nextSettings.appId !== prevSettings.appId ||
      nextSettings.domain !== prevSettings.domain ||
      nextSettings.targetBot !== prevSettings.targetBot ||
      nextSettings.webhookUrl !== prevSettings.webhookUrl ||
      nextSettings.botRoutes !== prevSettings.botRoutes ||
      nextSettings.allowedChatIds !== prevSettings.allowedChatIds ||
      nextSettings.allowGroupPrefixWithoutMention !== prevSettings.allowGroupPrefixWithoutMention ||
      nextSettings.groupReplyMode !== prevSettings.groupReplyMode

    if (primaryChanged) {
      const now = this.nowMs()
      if (prevLegacyPrimary) {
        const nextAppId = nextSettings.appId || prevLegacyPrimary.appId
        const endpointChanged =
          nextAppId !== prevLegacyPrimary.appId || nextSettings.domain !== prevLegacyPrimary.domain
        const updated: BridgeAppConfig = {
          ...prevLegacyPrimary,
          appId: nextAppId,
          domain: nextSettings.domain,
          targetBot: nextSettings.targetBot,
          webhookUrl: nextSettings.webhookUrl,
          botRoutes: nextSettings.botRoutes,
          allowedChatIds: nextSettings.allowedChatIds,
          allowGroupPrefixWithoutMention: nextSettings.allowGroupPrefixWithoutMention,
          groupReplyMode: nextSettings.groupReplyMode,
          updatedAt: now
        }
        this.apps = this.apps.map((a) => (a.appId === prevLegacyPrimary.appId ? updated : a))
        await this.persistApps()
        await this.reloadConfigUnlocked()
        return [{ appId: updated.appId, endpointChanged }]
      } else if (this.apps.length === 0 && nextSettings.appId) {
        const created: BridgeAppConfig = {
          appId: nextSettings.appId,
          domain: nextSettings.domain,
          targetBot: nextSettings.targetBot,
          webhookUrl: nextSettings.webhookUrl,
          botRoutes: nextSettings.botRoutes,
          allowedChatIds: nextSettings.allowedChatIds,
          allowGroupPrefixWithoutMention: nextSettings.allowGroupPrefixWithoutMention,
          groupReplyMode: nextSettings.groupReplyMode,
          enabled: true,
          legacyPrimary: true,
          createdAt: now,
          updatedAt: now
        }
        this.apps = [created]
        await this.persistApps()
        await this.reloadConfigUnlocked()
        return [{ appId: created.appId, endpointChanged: true }]
      }
    }

    await this.reloadConfigUnlocked()
    return prevLegacyPrimary ? [{ appId: prevLegacyPrimary.appId, endpointChanged: false }] : []
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.withConfigLock(() => this.reloadConfigUnlocked())
    await this.loadSetupState()
    await this.engine.initialize()

    this.registerHandlers()
    this.registerCommands()

    this.disposables.push(
      this.orca.settings.onDidChange(() => {
        if (this.updatingSettingsFromPanel) return
        void (async () => {
          const updates = await this.withConfigLock(() => this.syncSettingsChangeIntoPrimaryAppUnlocked())
          if (this.hasAnyWebhookConfigured() && !this.callbackServer) {
            await this.ensureCallbackServer()
          }
          let reconnectedAny = false
          if (this.settings.autoConnect) {
            for (const { appId, endpointChanged } of updates) {
              if (this.shouldAutoReconnect(appId, endpointChanged)) {
                this.triggerAutoReconnect(appId)
                reconnectedAny = true
              }
            }
          }
          if (!reconnectedAny) {
            this.engine.emitSnapshot()
          }
        })()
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

    const enabledWithCreds = this.apps.filter((a) => a.enabled && this.hasCredentialsReady(a.appId))
    if (this.settings.autoConnect && enabledWithCreds.length > 0) {
      await Promise.allSettled(enabledWithCreds.map((app) => this.connectApp(app.appId)))
    } else {
      for (const app of this.apps) {
        const rt = this.ensureRuntime(app.appId)
        rt.status = idleTransportStatus(
          this.hasCredentialsReady(app.appId) ? 'offline' : 'unconfigured',
          this.nowMs()
        )
      }
      this.engine.emitSnapshot()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.registrationAbort) {
      this.registrationAbort.abort()
      this.registrationAbort = null
    }
    for (const d of this.disposables) {
      d.dispose()
    }
    this.disposables.length = 0
    for (const rt of this.runtimes.values()) {
      rt.connectSeq++
      rt.reconnectQueued = false
      if (rt.coalescedSnapshotTimer) {
        clearTimeout(rt.coalescedSnapshotTimer)
        rt.coalescedSnapshotTimer = null
      }
    }
    this.engine.dispose()
    await Promise.allSettled(
      Array.from(this.runtimes.values()).map(async (rt) => {
        const prev = rt.transport
        rt.transport = null
        if (prev) {
          await prev.stop().catch(() => undefined)
        }
      })
    )
    if (this.callbackServerStarting) {
      await this.callbackServerStarting.catch(() => undefined)
    }
    if (this.callbackServer) {
      await this.callbackServer.stop().catch(() => undefined)
      this.callbackServer = null
    }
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
    if (this.callbackServerStarting) {
      return this.callbackServerStarting
    }
    const handlers: CallbackHandlers = {
      onProgress: (input) => this.engine.handleBotProgress(input),
      onComplete: (input) => this.engine.handleBotComplete(input),
      onFail: (input) => this.engine.handleBotFail(input),
      onNotify: (input) => this.engine.handleBotNotify(input)
    }
    const run = (async (): Promise<{ callbackUrl: string; token: string } | null> => {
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
    })().finally(() => {
      if (this.callbackServerStarting === run) {
        this.callbackServerStarting = null
      }
    })
    this.callbackServerStarting = run
    return run
  }

  async connectTransport(appId?: string): Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> {
    await this.withConfigLock(() => this.reloadConfigUnlocked())
    if (this.stopped) {
      return { ok: false, state: 'offline', error: 'Worker stopped' }
    }
    if (appId) {
      return this.connectApp(appId)
    }
    const enabled = this.apps.filter((a) => a.enabled)
    if (enabled.length === 0) {
      const primary = this.getPrimaryApp()
      if (primary) return this.connectApp(primary.appId)
      this.engine.emitSnapshot()
      return {
        ok: false,
        state: 'unconfigured',
        error: '请先填写 Feishu App ID 并保存 App Secret'
      }
    }
    const results = await Promise.all(enabled.map((a) => this.connectApp(a.appId)))
    if (results.length === 1) return results[0]
    const allOk = results.every((r) => r.ok)
    const anyConnected = results.some((r) => r.state === 'connected' || r.state === 'connecting')
    const firstError = results.find((r) => !r.ok)?.error
    return {
      ok: allOk,
      state: allOk ? 'connected' : anyConnected ? 'connected' : 'error',
      error: firstError
    }
  }

  async connectApp(appId: string): Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> {
    if (this.stopped) {
      return { ok: false, state: 'offline', error: 'Worker stopped' }
    }
    const app = this.apps.find((a) => a.appId === appId)
    if (!app || !app.appId.trim()) {
      this.engine.emitSnapshot()
      return { ok: false, state: 'unconfigured', error: '请先填写 Feishu App ID 并保存 App Secret' }
    }
    const rt = this.ensureRuntime(app.appId)
    const myGen = ++rt.connectSeq
    const isStale = (): boolean =>
      this.stopped ||
      this.runtimes.get(app.appId) !== rt ||
      rt.connectSeq !== myGen ||
      !this.apps.some((a) => a.appId === app.appId && a.enabled)

    if (!app.enabled) {
      await this.disconnectApp(app.appId)
      return { ok: false, state: 'offline', error: '该应用已禁用' }
    }
    if (!this.hasCredentialsReady(app.appId)) {
      rt.status = idleTransportStatus(
        'unconfigured',
        this.nowMs(),
        '请先填写 Feishu App ID 并保存 App Secret'
      )
      this.engine.emitSnapshot()
      return { ok: false, state: 'unconfigured', error: rt.status.error }
    }

    const prevTransport = rt.transport
    rt.transport = null
    if (prevTransport) {
      await prevTransport.stop().catch(() => undefined)
    }
    if (isStale()) {
      return { ok: false, state: 'offline', error: 'Connection superseded' }
    }

    if (this.hasAnyWebhookConfigured() || this.overrides?.startCallbackServer === true) {
      await this.ensureCallbackServer()
      if (isStale()) {
        return { ok: false, state: 'offline', error: 'Connection superseded' }
      }
    }

    let transport: LarkTransport | null = null
    try {
      const secret = rt.appSecret!
      const appSettings = this.buildSettingsForApp(app)
      transport = this.overrides?.createTransport
        ? await this.overrides.createTransport(appSettings, secret)
        : await createLarkTransport(this.settings.transportMode, {
            appId: app.appId,
            appSecret: secret,
            domain: app.domain,
            log: (msg) => this.orca.log(msg)
          })

      if (isStale()) {
        await transport.stop().catch(() => undefined)
        return { ok: false, state: 'offline', error: 'Connection superseded' }
      }

      rt.transport = transport
      rt.status = {
        state: 'connecting',
        since: this.nowMs(),
        transportKind: transport.kind,
        botInfoStatus: 'idle',
        botInfoRetryCount: 0
      }
      this.engine.emitSnapshot()

      const ownedTransport = transport
      await transport.start(
        // Resolves after durable acceptance (Phase 1) so the transport can ACK; `completion`
        // carries the asynchronous Phase 2.
        (msg) => this.engine.acceptIncomingMessage(msg, app.appId),
        (status) => {
          if (
            this.runtimes.get(app.appId) === rt &&
            rt.transport === ownedTransport &&
            rt.connectSeq === myGen
          ) {
            this.applyTransportStatus(app.appId, status)
          }
        }
      )

      if (isStale() || rt.transport !== transport) {
        await transport.stop().catch(() => undefined)
        return { ok: false, state: 'offline', error: 'Connection superseded' }
      }

      rt.status = transport.getStatus()
      this.engine.emitSnapshot()
      return { ok: true, state: rt.status.state }
    } catch (err) {
      if (isStale()) {
        if (transport) {
          await transport.stop().catch(() => undefined)
        }
        return { ok: false, state: 'offline', error: 'Connection superseded' }
      }
      if (transport && rt.transport === transport) {
        rt.transport = null
      }
      const error = err instanceof Error ? err.message : String(err)
      rt.status = idleTransportStatus('error', this.nowMs(), error)
      this.engine.emitSnapshot()
      return { ok: false, state: 'error', error }
    }
  }

  /** Connection-state changes push immediately; `lastEventAt`-only churn is coalesced. */
  private applyTransportStatus(appId: string, status: LarkTransportStatus): void {
    const rt = this.runtimes.get(appId)
    if (!rt || this.stopped) return
    const prev = rt.status
    rt.status = status
    // Any recovery into `connected` (incl. transport-managed reconnects) retries undelivered terminal cards for this app.
    if (prev.state !== 'connected' && status.state === 'connected' && !this.stopped) {
      void this.engine.flushPendingDeliveries(appId).catch((err) => {
        this.orca.log(`[${appId}] pending delivery flush failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    const significant =
      prev.state !== status.state ||
      prev.error !== status.error ||
      prev.since !== status.since ||
      prev.transportKind !== status.transportKind ||
      prev.botOpenId !== status.botOpenId ||
      prev.botName !== status.botName ||
      prev.botInfoStatus !== status.botInfoStatus ||
      prev.botInfoError !== status.botInfoError ||
      prev.botInfoRetryCount !== status.botInfoRetryCount ||
      prev.botInfoLastAttemptAt !== status.botInfoLastAttemptAt
    if (significant) {
      this.engine.emitSnapshot()
      return
    }
    if (rt.coalescedSnapshotTimer || this.stopped) return
    rt.coalescedSnapshotTimer = setTimeout(() => {
      rt.coalescedSnapshotTimer = null
      if (!this.stopped) this.engine.emitSnapshot()
    }, EVENT_SNAPSHOT_COALESCE_MS)
    const maybeUnref = rt.coalescedSnapshotTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  async disconnectTransport(appId?: string): Promise<void> {
    if (appId) {
      await this.disconnectApp(appId)
      return
    }
    await Promise.all(Array.from(this.runtimes.keys()).map((id) => this.disconnectApp(id)))
  }

  private async disconnectApp(appId: string): Promise<void> {
    const rt = this.runtimes.get(appId)
    if (!rt) return
    rt.connectSeq++
    rt.reconnectQueued = false
    if (rt.coalescedSnapshotTimer) {
      clearTimeout(rt.coalescedSnapshotTimer)
      rt.coalescedSnapshotTimer = null
    }
    const prevTransport = rt.transport
    rt.transport = null
    if (prevTransport) {
      await prevTransport.stop().catch(() => undefined)
    }
    if (this.runtimes.get(appId) !== rt) return
    rt.status = idleTransportStatus(
      this.hasCredentialsReady(appId) ? 'offline' : 'unconfigured',
      this.nowMs()
    )
    this.engine.emitSnapshot()
  }

  /**
   * Persists panel-editable settings for `targetAppId` (or the primary app when omitted).
   * Validated first so a bad timeout or option never half-applies.
   * Must be called while holding `withConfigLock`.
   */
  private async writeSettingsPatchUnlocked(
    patch: SettingsPatch & { appId?: string },
    targetAppId?: string
  ): Promise<{ affectedAppId?: string; endpointChanged: boolean }> {
    let requestTimeoutSec: number | undefined
    if (patch.requestTimeoutSec !== undefined) {
      const checked = validateRequestTimeoutSec(patch.requestTimeoutSec)
      if (!checked.ok) throw new Error(checked.error)
      requestTimeoutSec = checked.value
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

    const explicitTarget = targetAppId?.trim()
    const targetApp = explicitTarget
      ? this.apps.find((a) => a.appId === explicitTarget)
      : this.getPrimaryApp()

    if (explicitTarget && !targetApp) {
      throw Object.assign(new Error(`未找到应用配置：${explicitTarget}`), { code: 'invalid_params' })
    }

    const now = this.nowMs()
    let endpointChanged = false
    let affectedAppId: string | undefined = targetApp?.appId

    if (requestTimeoutSec !== undefined) {
      this.updatingSettingsFromPanel = true
      try {
        await this.orca.settings.set('requestTimeoutSec', requestTimeoutSec)
        this.settings = { ...this.settings, requestTimeoutSec }
      } finally {
        this.updatingSettingsFromPanel = false
      }
    }

    let renamedFromOldId: string | null = null
    if (targetApp) {
      const newAppId = typeof patch.appId === 'string' && patch.appId.trim() ? patch.appId.trim() : targetApp.appId
      if (newAppId !== targetApp.appId && this.apps.some((a) => a.appId === newAppId)) {
        throw Object.assign(new Error(`App ID ${newAppId} 已存在，不能重复配置。`), { code: 'conflict' })
      }
      const newDomain =
        typeof patch.domain === 'string' && patch.domain.trim() ? patch.domain.trim() : targetApp.domain
      endpointChanged = newAppId !== targetApp.appId || newDomain !== targetApp.domain

      // If App ID changed on an existing app, migrate its secret and purge old app-scoped secret/owner state.
      if (newAppId !== targetApp.appId) {
        renamedFromOldId = targetApp.appId
        const oldRt = this.runtimes.get(targetApp.appId)
        if (oldRt?.appSecret) {
          await this.orca.secrets.set(appSecretKey(newAppId), oldRt.appSecret)
        }
        await this.disconnectApp(targetApp.appId)
        await this.orca.secrets.delete(appSecretKey(targetApp.appId)).catch(() => undefined)
        await this.store.deleteOwnerState(targetApp.appId, targetApp.legacyPrimary)
      }

      const updated: BridgeAppConfig = {
        ...targetApp,
        appId: newAppId,
        domain: newDomain,
        targetBot:
          typeof patch.targetBot === 'string' && patch.targetBot.trim()
            ? patch.targetBot.trim()
            : targetApp.targetBot,
        webhookUrl: typeof patch.webhookUrl === 'string' ? patch.webhookUrl.trim() : targetApp.webhookUrl,
        botRoutes: typeof patch.botRoutes === 'string' ? patch.botRoutes : targetApp.botRoutes,
        allowedChatIds: typeof patch.allowedChatIds === 'string' ? patch.allowedChatIds : targetApp.allowedChatIds,
        allowGroupPrefixWithoutMention:
          patch.allowGroupPrefixWithoutMention ?? targetApp.allowGroupPrefixWithoutMention,
        groupReplyMode: patch.groupReplyMode ?? targetApp.groupReplyMode,
        updatedAt: now
      }
      this.apps = this.apps.map((a) => (a.appId === targetApp.appId ? updated : a))
      await this.persistApps()
      if (updated.legacyPrimary) {
        await this.mirrorPrimaryToSettings(updated)
      }
      affectedAppId = updated.appId
    } else if (this.apps.length === 0) {
      // No app configured yet: write legacy settings; if patch provides appId, create the primary app entry.
      const keys = ['appId', 'domain', 'targetBot', 'webhookUrl', 'botRoutes', 'allowedChatIds'] as const
      this.updatingSettingsFromPanel = true
      try {
        for (const key of keys) {
          const val = patch[key]
          if (typeof val === 'string') {
            await this.orca.settings.set(key, val)
          }
        }
        if (patch.groupReplyMode !== undefined) {
          await this.orca.settings.set('groupReplyMode', patch.groupReplyMode)
        }
        if (patch.allowGroupPrefixWithoutMention !== undefined) {
          await this.orca.settings.set('allowGroupPrefixWithoutMention', patch.allowGroupPrefixWithoutMention)
        }
        const nextRaw = await this.orca.settings.get()
        this.settings = parseSettings(nextRaw)
      } finally {
        this.updatingSettingsFromPanel = false
      }
      if (this.settings.appId) {
        const created: BridgeAppConfig = {
          appId: this.settings.appId,
          domain: this.settings.domain,
          targetBot: this.settings.targetBot,
          webhookUrl: this.settings.webhookUrl,
          botRoutes: this.settings.botRoutes,
          allowedChatIds: this.settings.allowedChatIds,
          allowGroupPrefixWithoutMention: this.settings.allowGroupPrefixWithoutMention,
          groupReplyMode: this.settings.groupReplyMode,
          enabled: true,
          legacyPrimary: true,
          createdAt: now,
          updatedAt: now
        }
        this.apps = [created]
        await this.persistApps()
        affectedAppId = created.appId
        endpointChanged = true
      }
    }

    await this.reloadConfigUnlocked()
    if (renamedFromOldId && affectedAppId) {
      await this.engine.revokeOwnerPairing(affectedAppId)
    }
    return { affectedAppId, endpointChanged }
  }

  /** Stores the App Secret in `secrets:own` only. Returns whether it changed. */
  private async writeAppSecret(appSecret: string, appId?: string): Promise<boolean> {
    const targetApp = appId ? this.apps.find((a) => a.appId === appId) : this.getPrimaryApp()
    const resolvedId = appId ?? targetApp?.appId
    const rt = resolvedId ? this.ensureRuntime(resolvedId) : null
    const secretChanged = (rt?.appSecret ?? null) !== appSecret

    if (resolvedId) {
      await this.orca.secrets.set(appSecretKey(resolvedId), appSecret)
    }
    if (!resolvedId || targetApp?.legacyPrimary) {
      await this.orca.secrets.set(SECRET_APP_SECRET, appSecret)
    }
    if (rt) {
      rt.appSecret = appSecret
      if (rt.status.state === 'unconfigured' && resolvedId) {
        rt.status = idleTransportStatus('offline', this.nowMs())
      }
    }
    return secretChanged
  }

  /** After credentials/settings were written: start callbacks if needed, push state, reconnect. */
  private async applyConfigChange(appId: string | undefined, credentialsChanged: boolean): Promise<BridgeSnapshot> {
    if (this.hasAnyWebhookConfigured() && !this.callbackServer) {
      await this.ensureCallbackServer()
    }
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    if (appId && this.shouldAutoReconnect(appId, credentialsChanged)) {
      this.triggerAutoReconnect(appId)
    }
    return snap
  }

  private nextAutoBotName(): string {
    const used = new Set(this.apps.map((a) => a.targetBot.toLowerCase()))
    if (!used.has('mybot')) return 'MyBot'
    for (let i = 2; i < 100; i++) {
      const candidate = `Bot${i}`
      if (!used.has(candidate.toLowerCase())) return candidate
    }
    return `Bot-${Date.now()}`
  }

  private findConfiguredWebhookForBot(targetBot: string): string {
    const primaryApp = this.getPrimaryApp()
    const sources: RouteConfigSource[] = []
    if (primaryApp) sources.push(primaryApp)
    sources.push(this.settings)
    for (const app of this.apps) {
      if (app !== primaryApp) sources.push(app)
    }
    return lookupWebhookByBotName(sources, targetBot)
  }

  private findDefaultAllowedChatIds(): string {
    const primaryChats = this.getPrimaryApp()?.allowedChatIds.trim()
    if (primaryChats) return primaryChats
    for (const app of this.apps) {
      const chats = app.allowedChatIds.trim()
      if (chats) return chats
    }
    return this.settings.allowedChatIds.trim()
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

  async startAppRegistration(
    input:
      | {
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
      | undefined
  ): Promise<AppRegistrationSnapshot> {
    if (this.registrationAbort && this.registration.state === 'waiting') {
      return this.registration
    }
    const mode: RegistrationIntent['mode'] = input?.addNew
      ? 'add'
      : input?.replaceAppId
        ? 'replace'
        : 'primary'

    if (mode === 'primary' && this.hasCredentialsReady() && input?.replaceExisting !== true) {
      throw Object.assign(
        new Error('已配置飞书凭证；如要改用新创建的应用，请确认替换当前的 App ID / Secret。'),
        { code: 'conflict' }
      )
    }

    this.registrationIntent = {
      mode,
      replaceAppId:
        input?.replaceAppId?.trim() ||
        (mode === 'primary' && input?.replaceExisting ? this.getPrimaryApp()?.appId : undefined),
      targetBot: input?.targetBot?.trim() || undefined,
      webhookUrl: input?.webhookUrl?.trim() || undefined,
      allowedChatIds: input?.allowedChatIds,
      copyOwnerFromAppId: input?.copyOwnerFromAppId?.trim() || undefined,
      inheritAllowedChatIds: input?.inheritAllowedChatIds,
      inheritOwner: input?.inheritOwner
    }

    this.registrationAbort?.abort()
    const abort = new AbortController()
    this.registrationAbort = abort
    const client = new AppRegistrationClient({
      ...this.overrides?.registrationClient,
      now: this.overrides?.registrationClient?.now ?? this.overrides?.now,
      log: (msg) => this.orca.log(msg)
    })

    const appName = this.registrationIntent.targetBot
      ? `{user} 的 ${this.registrationIntent.targetBot}`
      : REGISTRATION_APP_NAME

    let pending: PendingAppRegistration
    try {
      pending = await client.begin({
        addons: buildMinimalAddons(),
        appName,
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
          mode: this.registrationIntent.mode,
          targetAppId: this.registrationIntent.replaceAppId,
          targetBot: this.registrationIntent.targetBot,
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
      mode: this.registrationIntent.mode,
      verificationUrl: pending.verificationUrl,
      startedAt,
      expiresAt: pending.expiresAt,
      targetAppId: this.registrationIntent.replaceAppId,
      targetBot: this.registrationIntent.targetBot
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
        mode: this.registrationIntent.mode,
        targetAppId: this.registrationIntent.replaceAppId,
        targetBot: this.registrationIntent.targetBot,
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
    const intent = this.registrationIntent
    const now = this.nowMs()
    try {
      const persisted = await this.withConfigLock(async () => {
        let targetAppId = result.appId
        let secretChanged = false
        let endpointChanged = true
        let isLegacyPrimary = false

        if (intent.mode === 'add' && this.apps.length > 0) {
          const botName = intent.targetBot || this.nextAutoBotName()
          const resolvedWebhookUrl =
            intent.webhookUrl?.trim() || this.findConfiguredWebhookForBot(botName)
          const resolvedAllowedChatIds =
            intent.allowedChatIds !== undefined
              ? intent.allowedChatIds.trim()
              : intent.inheritAllowedChatIds !== false
                ? this.findDefaultAllowedChatIds()
                : ''
          const newApp: BridgeAppConfig = {
            appId: result.appId,
            domain,
            targetBot: botName,
            webhookUrl: resolvedWebhookUrl,
            botRoutes: '',
            allowedChatIds: resolvedAllowedChatIds,
            allowGroupPrefixWithoutMention: false,
            groupReplyMode: 'in-place',
            enabled: true,
            createdAt: now,
            updatedAt: now
          }
          this.apps = [...this.apps.filter((a) => a.appId !== result.appId), newApp]
          await this.persistApps()
          await this.reloadConfigUnlocked()
          secretChanged = await this.writeAppSecret(result.appSecret, result.appId)
          const effectiveCopyOwnerFromAppId =
            intent.copyOwnerFromAppId ||
            (intent.inheritOwner !== false ? this.engine.findPairedOwnerSourceAppId(result.appId) : undefined)
          await this.engine.prebindOwner(result.openId, result.appId, {
            legacyPrimary: false,
            copyOwnerFromAppId: effectiveCopyOwnerFromAppId
          })
        } else {
          const replaceId = intent.mode === 'replace' ? intent.replaceAppId : this.getPrimaryApp()?.appId
          const existingApp = replaceId ? this.apps.find((a) => a.appId === replaceId) : undefined
          const prevDomain = existingApp?.domain ?? this.settings.domain
          if (existingApp) {
            isLegacyPrimary = Boolean(existingApp.legacyPrimary)
            const res = await this.writeSettingsPatchUnlocked(
              {
                appId: result.appId,
                domain,
                ...(intent.targetBot ? { targetBot: intent.targetBot } : {}),
                ...(intent.webhookUrl ? { webhookUrl: intent.webhookUrl } : {}),
                ...(intent.allowedChatIds !== undefined ? { allowedChatIds: intent.allowedChatIds } : {})
              },
              existingApp.appId
            )
            targetAppId = res.affectedAppId ?? result.appId
            endpointChanged = res.endpointChanged || domain !== prevDomain
          } else {
            isLegacyPrimary = true
            const res = await this.writeSettingsPatchUnlocked({
              appId: result.appId,
              domain,
              ...(intent.targetBot ? { targetBot: intent.targetBot } : {}),
              ...(intent.webhookUrl ? { webhookUrl: intent.webhookUrl } : {}),
              ...(intent.allowedChatIds !== undefined ? { allowedChatIds: intent.allowedChatIds } : {})
            })
            targetAppId = res.affectedAppId ?? result.appId
            endpointChanged = res.endpointChanged || domain !== prevDomain
          }
          secretChanged = await this.writeAppSecret(result.appSecret, targetAppId)
          await this.engine.prebindOwner(result.openId, targetAppId, {
            legacyPrimary: isLegacyPrimary,
            copyOwnerFromAppId: intent.copyOwnerFromAppId
          })
        }
        return {
          targetAppId,
          secretChanged,
          endpointChanged,
          isLegacyPrimary,
          resolvedBotName: this.apps.find((a) => a.appId === targetAppId)?.targetBot ?? intent.targetBot
        }
      })

      const savedOwner = this.store.getOwnerState(persisted.targetAppId, persisted.isLegacyPrimary)
      this.registration = {
        state: 'succeeded',
        mode: intent.mode,
        appId: result.appId,
        targetAppId: persisted.targetAppId,
        targetBot: persisted.resolvedBotName,
        brand: result.brand,
        ownerPrebound: Boolean(savedOwner.expectedOwnerOpenId || savedOwner.expectedOwnerUnionId),
        followUpUrl: buildPrefillUrl(domain, result.appId),
        consoleUrl: `${domain}/app/${encodeURIComponent(result.appId)}`,
        finishedAt: this.nowMs()
      }
      this.orca.log(
        `one-click Feishu app created: app_id=${result.appId} brand=${result.brand} mode=${intent.mode} owner_prebound=${Boolean(
          this.registration.ownerPrebound
        )}`
      )
      await this.applyConfigChange(persisted.targetAppId, persisted.secretChanged || persisted.endpointChanged)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.orca.log(`one-click Feishu app created but saving credentials failed: ${reason}`)
      this.setRegistration({
        state: 'failed',
        mode: intent.mode,
        appId: result.appId,
        targetAppId: intent.replaceAppId,
        targetBot: intent.targetBot,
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
      mode: this.registrationIntent.mode,
      targetAppId: this.registrationIntent.replaceAppId,
      targetBot: this.registrationIntent.targetBot,
      errorCode: 'cancelled',
      error: describeRegistrationError(new AppRegistrationError('cancelled', 'cancelled')).message,
      finishedAt: this.nowMs()
    })
    return this.registration
  }

  private async upsertAppUnlocked(input: UpsertAppInput): Promise<{
    snap: BridgeSnapshot
    appId: string
    reconnectNeeded: boolean
    shouldDisconnect: boolean
  }> {
    const appId = input.appId.trim()
    if (!appId) {
      throw Object.assign(new Error('Feishu App ID 不能为空'), { code: 'invalid_params' })
    }
    if (input.groupReplyMode !== undefined && !isGroupReplyMode(input.groupReplyMode)) {
      throw Object.assign(new Error('groupReplyMode must be "in-place" or "owner-dm"'), { code: 'invalid_params' })
    }
    if (
      input.allowGroupPrefixWithoutMention !== undefined &&
      typeof input.allowGroupPrefixWithoutMention !== 'boolean'
    ) {
      throw Object.assign(new Error('allowGroupPrefixWithoutMention must be a boolean'), { code: 'invalid_params' })
    }

    const now = this.nowMs()
    if (input.mode === 'add') {
      if (this.apps.some((a) => a.appId === appId)) {
        throw Object.assign(new Error(`App ID ${appId} 已配置，请勿重复添加。`), { code: 'conflict' })
      }
      const isPrimary = this.apps.length === 0
      const targetBot = input.targetBot?.trim() || this.nextAutoBotName()
      const resolvedWebhookUrl =
        input.webhookUrl !== undefined
          ? input.webhookUrl.trim()
          : this.findConfiguredWebhookForBot(targetBot)
      const resolvedAllowedChatIds =
        input.allowedChatIds !== undefined
          ? input.allowedChatIds.trim()
          : input.inheritAllowedChatIds !== false
            ? this.findDefaultAllowedChatIds()
            : ''
      const newApp: BridgeAppConfig = {
        appId,
        domain: input.domain?.trim() || 'https://open.feishu.cn',
        targetBot,
        webhookUrl: resolvedWebhookUrl,
        botRoutes: input.botRoutes ?? '',
        allowedChatIds: resolvedAllowedChatIds,
        allowGroupPrefixWithoutMention: input.allowGroupPrefixWithoutMention ?? false,
        groupReplyMode: input.groupReplyMode ?? 'in-place',
        enabled: input.enabled ?? true,
        legacyPrimary: isPrimary || undefined,
        label: input.label?.trim() || undefined,
        createdAt: now,
        updatedAt: now
      }
      this.apps = [...this.apps, newApp]
      await this.persistApps()
      if (isPrimary) {
        await this.mirrorPrimaryToSettings(newApp)
      }
      await this.reloadConfigUnlocked()
      if (input.appSecret?.trim()) {
        await this.writeAppSecret(input.appSecret.trim(), appId)
      }
      if (input.copyOwnerFromAppId) {
        await this.engine.copyOwnerFromApp(input.copyOwnerFromAppId, appId)
      } else if (input.inheritOwner !== false) {
        const autoOwnerSourceId = this.engine.findPairedOwnerSourceAppId(appId)
        if (autoOwnerSourceId) {
          await this.engine.copyOwnerFromApp(autoOwnerSourceId, appId)
        }
      }
      return { snap: this.engine.getSnapshot(), appId, reconnectNeeded: true, shouldDisconnect: !newApp.enabled }
    }

    // mode === 'edit'
    const lookupId = input.previousAppId?.trim() || appId
    const existing = this.apps.find((a) => a.appId === lookupId)
    if (!existing) {
      throw Object.assign(new Error(`未找到应用配置：${lookupId}`), { code: 'invalid_params' })
    }
    if (appId !== existing.appId && this.apps.some((a) => a.appId === appId)) {
      throw Object.assign(new Error(`App ID ${appId} 已存在。`), { code: 'conflict' })
    }

    const prevDomain = existing.domain
    const prevEnabled = existing.enabled
    const nextDomain = input.domain?.trim() || existing.domain
    const endpointChanged = appId !== existing.appId || nextDomain !== prevDomain

    if (appId !== existing.appId) {
      const oldRt = this.runtimes.get(existing.appId)
      if (oldRt?.appSecret && !input.appSecret?.trim()) {
        await this.orca.secrets.set(appSecretKey(appId), oldRt.appSecret)
      }
      await this.disconnectApp(existing.appId)
      await this.orca.secrets.delete(appSecretKey(existing.appId)).catch(() => undefined)
      await this.store.deleteOwnerState(existing.appId, existing.legacyPrimary)
    }

    const updated: BridgeAppConfig = {
      ...existing,
      appId,
      domain: nextDomain,
      targetBot: input.targetBot !== undefined ? input.targetBot.trim() || existing.targetBot : existing.targetBot,
      webhookUrl: input.webhookUrl !== undefined ? input.webhookUrl.trim() : existing.webhookUrl,
      botRoutes: input.botRoutes !== undefined ? input.botRoutes : existing.botRoutes,
      allowedChatIds: input.allowedChatIds !== undefined ? input.allowedChatIds : existing.allowedChatIds,
      allowGroupPrefixWithoutMention:
        input.allowGroupPrefixWithoutMention ?? existing.allowGroupPrefixWithoutMention,
      groupReplyMode: input.groupReplyMode ?? existing.groupReplyMode,
      enabled: input.enabled ?? existing.enabled,
      label: input.label !== undefined ? input.label.trim() || undefined : existing.label,
      updatedAt: now
    }
    this.apps = this.apps.map((a) => (a.appId === existing.appId ? updated : a))
    await this.persistApps()
    if (updated.legacyPrimary) {
      await this.mirrorPrimaryToSettings(updated)
    }
    await this.reloadConfigUnlocked()

    let secretChanged = false
    if (input.appSecret?.trim()) {
      secretChanged = await this.writeAppSecret(input.appSecret.trim(), appId)
    }
    if (appId !== existing.appId) {
      await this.engine.revokeOwnerPairing(appId)
    }
    if (input.copyOwnerFromAppId) {
      await this.engine.copyOwnerFromApp(input.copyOwnerFromAppId, appId)
    }
    if (!updated.enabled) {
      await this.disconnectApp(appId)
      return { snap: this.engine.getSnapshot(), appId, reconnectNeeded: false, shouldDisconnect: true }
    }
    return {
      snap: this.engine.getSnapshot(),
      appId,
      reconnectNeeded: secretChanged || endpointChanged || (!prevEnabled && updated.enabled),
      shouldDisconnect: false
    }
  }

  private async upsertApp(input: UpsertAppInput): Promise<BridgeSnapshot> {
    const res = await this.withConfigLock(() => this.upsertAppUnlocked(input))
    if (res.shouldDisconnect) {
      this.engine.emitSnapshot()
      return res.snap
    }
    return this.applyConfigChange(res.appId, res.reconnectNeeded)
  }

  private async deleteAppUnlocked(appId: string): Promise<BridgeSnapshot> {
    const cleanId = appId.trim()
    const target = this.apps.find((a) => a.appId === cleanId)
    if (!target) {
      throw Object.assign(new Error(`未找到应用配置：${cleanId}`), { code: 'invalid_params' })
    }
    this.apps = this.apps.filter((a) => a.appId !== cleanId)
    await this.disconnectApp(cleanId)
    await this.persistApps()
    await this.orca.secrets.delete(appSecretKey(cleanId)).catch(() => undefined)
    await this.store.deleteOwnerState(cleanId, target.legacyPrimary)
    if (target.legacyPrimary) {
      await this.orca.secrets.delete(SECRET_APP_SECRET).catch(() => undefined)
      this.updatingSettingsFromPanel = true
      try {
        await this.orca.settings.set('appId', '')
        await this.orca.settings.set('webhookUrl', '')
        const raw = await this.orca.settings.get()
        this.settings = parseSettings(raw)
      } finally {
        this.updatingSettingsFromPanel = false
      }
    }
    await this.reloadConfigUnlocked()
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async deleteApp(appId: string): Promise<BridgeSnapshot> {
    return this.withConfigLock(() => this.deleteAppUnlocked(appId))
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('bridge.getSnapshot', async () => {
        if (!this.configLoaded) {
          await this.withConfigLock(() => this.reloadConfigUnlocked())
        }
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.saveSecret', async ({ appId, appSecret }) => {
        const trimmed = appSecret.trim()
        if (!trimmed) {
          throw Object.assign(new Error('App Secret cannot be empty'), { code: 'invalid_params' })
        }
        const { resolvedId, secretChanged } = await this.withConfigLock(async () => {
          const id = this.resolveAppId(appId)
          const changed = await this.writeAppSecret(trimmed, id)
          return { resolvedId: id, secretChanged: changed }
        })
        await this.applyConfigChange(resolvedId, secretChanged)
        return { ok: true as const, hasAppSecret: true }
      }),

      this.orca.panels.handle('bridge.clearSecret', async (input) => {
        await this.withConfigLock(async () => {
          const resolvedId = this.resolveAppId(input?.appId)
          const target = resolvedId ? this.apps.find((a) => a.appId === resolvedId) : this.getPrimaryApp()
          if (resolvedId) {
            await this.orca.secrets.delete(appSecretKey(resolvedId)).catch(() => undefined)
            const rt = this.runtimes.get(resolvedId)
            if (rt) rt.appSecret = null
            await this.disconnectApp(resolvedId)
          }
          if (!resolvedId || target?.legacyPrimary) {
            await this.orca.secrets.delete(SECRET_APP_SECRET).catch(() => undefined)
          }
        })
        return { ok: true as const, hasAppSecret: false }
      }),

      this.orca.panels.handle('bridge.generatePairingCode', async (input) => {
        return this.engine.createPairingCode(input?.appId)
      }),

      this.orca.panels.handle('bridge.revokePairing', async (input) => {
        await this.engine.revokeOwnerPairing(input?.appId)
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.reconnect', async (input) => {
        return this.connectTransport(input?.appId)
      }),

      this.orca.panels.handle('bridge.disconnect', async (input) => {
        await this.disconnectTransport(input?.appId)
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.updateSettings', async (patch) => {
        const { targetAppId, ...settingsPatch } = patch
        const res = await this.withConfigLock(() => this.writeSettingsPatchUnlocked(settingsPatch, targetAppId))
        return this.applyConfigChange(res.affectedAppId, res.endpointChanged)
      }),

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

      this.orca.panels.handle('bridge.upsertApp', async (input) => {
        return this.upsertApp(input)
      }),

      this.orca.panels.handle('bridge.deleteApp', async ({ appId }) => {
        return this.deleteApp(appId)
      }),

      this.orca.panels.handle('bridge.retryBotInfo', async (input) => {
        const resolvedId = this.resolveAppId(input?.appId)
        const rt = resolvedId ? this.runtimes.get(resolvedId) : undefined
        if (!rt?.transport?.refreshBotInfo) {
          return {
            ok: false,
            botInfoStatus: rt?.status.botInfoStatus ?? ('idle' as const),
            error: '当前未连接到飞书长连接，无法刷新 Bot Open ID'
          }
        }
        const info = await rt.transport.refreshBotInfo({ force: true })
        const status = rt.transport.getStatus()
        this.applyTransportStatus(resolvedId!, status)
        const maskedOpenId = maskFeishuId(status.botOpenId)
        return {
          ok: Boolean(info.openId),
          botInfoStatus: status.botInfoStatus,
          ...(maskedOpenId ? { botOpenId: maskedOpenId } : {}),
          ...(status.botName ? { botName: status.botName } : {}),
          ...(status.botInfoError ? { error: status.botInfoError } : {})
        }
      }),

      this.orca.panels.handle('bridge.copyOwnerFromApp', async ({ fromAppId, toAppId }) => {
        await this.engine.copyOwnerFromApp(fromAppId, toAppId)
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.updateOwnerName', async ({ appId, ownerName }) => {
        await this.engine.updateOwnerName(appId, ownerName)
        return this.engine.getSnapshot()
      })
    )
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
        if (snap.apps.length > 1) {
          const summary = snap.apps
            .map(
              (a) =>
                `${a.targetBot}(${a.connection.state},bot=${a.connection.botInfoStatus},owner=${
                  a.ownerPairing.ownerOpenId ?? 'unpaired'
                })`
            )
            .join('; ')
          return `Apps=${snap.apps.length} [${summary}], Requests=${snap.stats.totalRequests}, Notifications=${snap.stats.notifications}`
        }
        return `State=${snap.connection.state}, Bot=${snap.targetBot}, BotInfo=${snap.connection.botInfoStatus}, Routes=${snap.routes.length}, Owner=${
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
