// The panel <-> worker contract, declared once so src/panel.tsx and src/worker.ts stay typed.
import type { AppRegistrationSnapshot, BridgeSettings, BridgeSnapshot, ConnectionState, SelfCheckSnapshot } from './types'
import type { PersonalWebLogin, PersonalWebStatus } from './types'

/** What the group-item features need from the Feishu developer console, as a link and as steps. */
export interface ScopeHelper {
  /** Launcher link adding `scopes` + `callbacks` to the configured app; absent without an App ID. */
  url?: string
  /** Developer console page of the app. */
  consoleUrl?: string
  scopes: string[]
  callbacks: string[]
  manualSteps: string[]
}

export type SettingsPatch = Partial<
  Pick<
    BridgeSettings,
    | 'appId'
    | 'domain'
    | 'targetBot'
    | 'webhookUrl'
    | 'botRoutes'
    | 'allowedChatIds'
    | 'requestTimeoutSec'
    | 'allowGroupPrefixWithoutMention'
    | 'groupReplyMode'
    | 'cardReadingMode'
    | 'groupRecentContextMessages'
    | 'groupRecentContextOverrides'
    | 'contextImages'
    | 'groupMemberChatIds'
    | 'groupMemberAllowlist'
    | 'allowOwnerInUnlistedGroups'
  >
>

/**
 * Result of a panel route edit: the new snapshot, or the form field to flag (`Field.error`) with
 * the settings left untouched, so the panel keeps what was typed.
 */
export type RouteEditResult =
  | { ok: true; snapshot: BridgeSnapshot }
  | { ok: false; field: 'botName' | 'webhookUrl'; error: string }

declare module 'orca' {
  interface PluginRequests {
    'personalWeb.enable': { output: PersonalWebStatus }
    'personalWeb.login': { output: PersonalWebLogin }
    'personalWeb.status': { output: PersonalWebStatus }
    'personalWeb.disable': { output: PersonalWebStatus }
    'personalWeb.logout': { output: PersonalWebStatus }
    /** Full bridge snapshot for rendering the right-sidebar panel. */
    'bridge.getSnapshot': { output: BridgeSnapshot }
    /** Persists Feishu App Secret in Orca secrets:own without echoing it back. */
    'bridge.saveSecret': {
      input: { appSecret: string }
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Clears stored Feishu App Secret from secrets:own. */
    'bridge.clearSecret': { output: { ok: true; hasAppSecret: boolean } }
    /** Generates a 6-digit random pairing code (10m TTL, max 5 failed attempts). */
    'bridge.generatePairingCode': {
      output: { code: string; expiresAt: number }
    }
    /** Revokes the currently paired Owner open_id and any pending pairing code. */
    'bridge.revokePairing': { output: { ok: true } }
    /** Reconnects the Feishu persistent WebSocket transport using current settings & secret. */
    'bridge.reconnect': {
      output: { ok: boolean; state: ConnectionState; error?: string }
    }
    /** Disconnects the active Feishu transport cleanly. */
    'bridge.disconnect': { output: { ok: true } }
    /**
     * Updates basic bridge settings from the sidebar panel.
     * `cardReadingMode` must be `smart`, `compact` or `expanded`,
     * `requestTimeoutSec` must be an integer in 5..3600, `groupReplyMode` one of `in-place` | `owner-dm`,
     * `allowGroupPrefixWithoutMention` a boolean, `groupRecentContextMessages` an integer in 0..100,
     * `groupRecentContextOverrides` lines of `oc_xxx = <0-100>`, `contextImages` an integer in 0..20;
     * anything else is rejected without persisting.
     */
    'bridge.updateSettings': {
      input: SettingsPatch
      output: BridgeSnapshot
    }
    /** Sweeps overdue in-flight requests and transitions them to timeout -> posted. */
    'bridge.sweepTimeouts': {
      output: { timedOutIds: string[] }
    }
    /**
     * Starts one-click Feishu app creation (least-privilege scopes + im.message.receive_v1) and
     * returns at once with the confirmation link; progress arrives in `bridge.snapshot`. When
     * credentials already exist it is refused with `conflict` unless `replaceExisting` is true.
     * While a creation is waiting, returns that one instead of starting another.
     */
    'bridge.startAppRegistration': {
      input: { replaceExisting?: boolean }
      output: AppRegistrationSnapshot
    }
    /** Cancels a waiting one-click creation (no-op otherwise). */
    'bridge.cancelAppRegistration': {
      output: AppRegistrationSnapshot
    }
    /**
     * Appends a discovered group's chat_id to `allowedChatIds` (own line, default webhook) and
     * drops it from the discovery list. Only `oc_...` ids are accepted.
     */
    'bridge.allowDiscoveredGroup': {
      input: { chatId: string }
      output: BridgeSnapshot
    }
    /** Removes a group from the discovery list without allowlisting it. */
    'bridge.dismissDiscoveredGroup': {
      input: { chatId: string }
      output: BridgeSnapshot
    }
    /**
     * Pre-filled developer-console link (`/page/launcher?clientID=...&addons=...`) that adds the
     * group-item scopes and the card callback, plus the equivalent manual steps.
     */
    'bridge.getScopeHelper': {
      output: ScopeHelper
    }
    /**
     * Adds a Bot route (`originalName` absent; `webhookUrl` required) or edits one (rename and/or
     * a new URL; an empty `webhookUrl` keeps the current one). Editing the default Bot writes
     * `targetBot` / `webhookUrl`. `botRoutes` is written back one `Name=URL` per line; lines that
     * never took effect are kept as `# 无效（...）：` comments. URLs are never echoed back.
     */
    'bridge.upsertRoute': {
      input: { originalName?: string; botName: string; webhookUrl?: string }
      output: RouteEditResult
    }
    /** Removes a `botRoutes` Bot (never the default Bot). */
    'bridge.removeRoute': {
      input: { botName: string }
      output: RouteEditResult
    }
    /**
     * Makes a `botRoutes` Bot the default: swaps `targetBot` / `webhookUrl` with its `botRoutes`
     * line in one settings patch, inside the worker (the panel never sees the URLs).
     */
    'bridge.setDefaultRoute': {
      input: { botName: string }
      output: RouteEditResult
    }
    /**
     * Sends a self-check card to the paired Owner's DM. Pressing its button comes back through
     * `card.action.trigger` and records the round trip in `snapshot.selfCheck`; no Bot is woken.
     * `ok: false` carries a hint (not paired / not connected / send failed).
     */
    'bridge.probeDm': {
      output: { ok: true; selfCheck: SelfCheckSnapshot } | { ok: false; error: string; selfCheck?: SelfCheckSnapshot }
    }
    /**
     * Per-group opt-in of read-only non-Owner `@bot` requests (`groupMemberChatIds`, default empty =
     * all groups Owner-only). `chatId` must match `oc_...`; `enabled: true` requires the group to be
     * in `allowedChatIds` already (else `invalid_params`). Hot-applied without reconnecting Feishu;
     * removing the group from `allowedChatIds` revokes it as well. Returns the new snapshot.
     */
    'bridge.setGroupMemberAccess': {
      input: { chatId: string; enabled: boolean }
      output: BridgeSnapshot
    }
    /**
     * Per-member opt-in of read-only non-Owner `@bot` requests in one group (`groupMemberAllowlist`).
     * `chatId` must be an `oc_...` group in `allowedChatIds` and not the Owner DM; `openIds` an array
     * of at most 500 `ou_...` open_ids (trimmed, deduplicated, sorted); anything else is refused with
     * `invalid_params` and nothing is written. A non-empty list replaces the group's members AND
     * removes the group from `groupMemberChatIds` (narrowing never leaves whole-group access on);
     * `[]` clears both. These are two single-key settings writes, not one host transaction, ordered
     * to fail closed: `groupMemberChatIds` is cleared first, then `groupMemberAllowlist` is written,
     * so no intermediate state is wider than before or after. If the second write fails, the call
     * rejects, and live state is resynced from what persisted (and revoked accordingly) first.
     * Requests in flight from members no longer covered are
     * revoked for good. Hot-applied without reconnecting Feishu; returns the new snapshot (member
     * open_ids masked there, like every open_id the panel receives).
     */
    'bridge.setGroupMemberAllowlist': {
      input: { chatId: string; openIds: string[] }
      output: BridgeSnapshot
    }
    /**
     * Turns `allowOwnerInUnlistedGroups` on or off (default off): the paired Owner's own explicit
     * `@bot` in a group outside `allowedChatIds` becomes a single-shot Owner request. `enabled` must
     * be a boolean (else `invalid_params`). Writes only that setting, hot-applied without connecting
     * or reconnecting Feishu; turning it off revokes unlisted-group requests in flight for good.
     */
    'bridge.setOwnerUnlistedGroupAccess': {
      input: { enabled: boolean }
      output: BridgeSnapshot
    }
  }

  interface PluginPanelEvents {
    /** Pushed to every open panel whenever connection, pairing, or request state changes. */
    'bridge.snapshot': BridgeSnapshot
  }
}
