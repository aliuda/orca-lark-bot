// The panel <-> worker contract, declared once so src/panel.tsx and src/worker.ts stay typed.
import type {
  AppRegistrationSnapshot,
  BotInfoStatus,
  BridgeSettings,
  BridgeSnapshot,
  ConnectionState,
  GroupReplyMode
} from './types'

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
  >
>

export interface UpsertAppInput {
  mode: 'add' | 'edit'
  appId: string
  previousAppId?: string
  appSecret?: string
  domain?: string
  targetBot?: string
  webhookUrl?: string
  botRoutes?: string
  allowedChatIds?: string
  allowGroupPrefixWithoutMention?: boolean
  groupReplyMode?: GroupReplyMode
  enabled?: boolean
  label?: string
  copyOwnerFromAppId?: string
  /** Inherit `allowedChatIds` from existing apps when `allowedChatIds` is omitted (default true on add). */
  inheritAllowedChatIds?: boolean
  /** Auto-reuse existing paired `ownerUnionId` when `copyOwnerFromAppId` is omitted (default true on add). */
  inheritOwner?: boolean
}

declare module 'orca' {
  interface PluginRequests {
    /** Full bridge snapshot for rendering the right-sidebar panel. */
    'bridge.getSnapshot': { output: BridgeSnapshot }
    /** Persists Feishu App Secret in Orca secrets:own without echoing it back. */
    'bridge.saveSecret': {
      input: { appId?: string; appSecret: string }
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Clears stored Feishu App Secret from secrets:own. */
    'bridge.clearSecret': {
      input: { appId?: string } | undefined
      output: { ok: true; hasAppSecret: boolean }
    }
    /** Generates a 6-digit random pairing code (10m TTL, max 5 failed attempts). */
    'bridge.generatePairingCode': {
      input: { appId?: string } | undefined
      output: { code: string; expiresAt: number }
    }
    /** Revokes the currently paired Owner open_id and any pending pairing code. */
    'bridge.revokePairing': {
      input: { appId?: string } | undefined
      output: { ok: true }
    }
    /** Reconnects one (or all when `appId` omitted) Feishu persistent WebSocket transport(s). */
    'bridge.reconnect': {
      input: { appId?: string } | undefined
      output: { ok: boolean; state: ConnectionState; error?: string }
    }
    /** Disconnects one (or all when `appId` omitted) active Feishu transport(s) cleanly. */
    'bridge.disconnect': {
      input: { appId?: string } | undefined
      output: { ok: true }
    }
    /**
     * Updates bridge settings for `appId` (or the primary app when omitted) from the sidebar panel.
     * `requestTimeoutSec` must be an integer in 5..3600, `groupReplyMode` one of `in-place` | `owner-dm`,
     * `allowGroupPrefixWithoutMention` a boolean; anything else is rejected without persisting.
     */
    'bridge.updateSettings': {
      input: SettingsPatch & { targetAppId?: string }
      output: BridgeSnapshot
    }
    /** Sweeps overdue in-flight requests and transitions them to timeout -> posted. */
    'bridge.sweepTimeouts': {
      output: { timedOutIds: string[] }
    }
    /**
     * Starts one-click Feishu app creation (least-privilege scopes + im.message.receive_v1) and
     * returns at once with the confirmation link; progress arrives in `bridge.snapshot`.
     */
    'bridge.startAppRegistration': {
      input: {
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
      output: AppRegistrationSnapshot
    }
    /** Cancels a waiting one-click creation (no-op otherwise). */
    'bridge.cancelAppRegistration': {
      output: AppRegistrationSnapshot
    }
    /** Adds or updates a configured Feishu app binding (secret stored in `secrets:own` only). */
    'bridge.upsertApp': {
      input: UpsertAppInput
      output: BridgeSnapshot
    }
    /** Deletes a configured Feishu app binding, disconnects it, and clears its secret & owner state. */
    'bridge.deleteApp': {
      input: { appId: string }
      output: BridgeSnapshot
    }
    /** Manually retries fetching `bot/v3/info` (`bot open_id`) for an app (or primary app). */
    'bridge.retryBotInfo': {
      input: { appId?: string } | undefined
      output: {
        ok: boolean
        botInfoStatus: BotInfoStatus
        botOpenId?: string
        botName?: string
        error?: string
      }
    }
    /** Copies paired Owner identity (`union_id` + hint) from one app to another unpaired app. */
    'bridge.copyOwnerFromApp': {
      input: { fromAppId: string; toAppId: string }
      output: BridgeSnapshot
    }
    /** Sets or updates the display label (`ownerName`) for an app's Owner pairing. */
    'bridge.updateOwnerName': {
      input: { appId: string; ownerName: string }
      output: BridgeSnapshot
    }
  }

  interface PluginPanelEvents {
    /** Pushed to every open panel whenever connection, pairing, or request state changes. */
    'bridge.snapshot': BridgeSnapshot
  }
}
