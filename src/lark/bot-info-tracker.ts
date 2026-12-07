import type { BotInfoStatus } from '../types'
import type { LarkBotInfo } from './types'

export interface BotInfoSnapshot {
  botOpenId?: string
  botName?: string
  botInfoStatus: BotInfoStatus
  botInfoError?: string
  botInfoLastAttemptAt?: number
  botInfoRetryCount: number
}

export interface BotInfoTrackerOptions {
  fetchBotInfo: () => Promise<LarkBotInfo>
  onUpdate: (state: BotInfoSnapshot) => void
  log?: (msg: string) => void
  redactValues?: readonly (string | undefined)[]
  initialDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  errorThreshold?: number
  lazyThrottleMs?: number
  now?: () => number
  random?: () => number
}

const DEFAULT_INITIAL_DELAY_MS = 2_000
const DEFAULT_MAX_DELAY_MS = 60_000
const DEFAULT_JITTER_RATIO = 0.25
const DEFAULT_ERROR_THRESHOLD = 5
const DEFAULT_LAZY_THROTTLE_MS = 5_000

function redactBotInfoError(err: unknown, redactValues: readonly (string | undefined)[]): string {
  const raw = err instanceof Error ? err.message : String(err)
  let out = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b[tu]-[A-Za-z0-9_-]{16,}/g, '[redacted-token]')
  for (const secret of redactValues) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]')
    }
  }
  return out.trim().slice(0, 240) || 'bot/v3/info failed'
}

/**
 * Manages resilient `GET /open-apis/bot/v3/info` resolution with exponential backoff + jitter,
 * error threshold tracking, WS-connect triggers, and throttled/coalesced lazy refresh for group
 * `@mention` messages when `botOpenId` is not yet known.
 */
export class BotInfoTracker {
  private readonly fetchBotInfo: () => Promise<LarkBotInfo>
  private readonly onUpdate: (state: BotInfoSnapshot) => void
  private readonly log: (msg: string) => void
  private readonly redactValues: readonly (string | undefined)[]
  private readonly initialDelayMs: number
  private readonly maxDelayMs: number
  private readonly jitterRatio: number
  private readonly errorThreshold: number
  private readonly lazyThrottleMs: number
  private readonly now: () => number
  private readonly random: () => number

  private state: BotInfoSnapshot = {
    botInfoStatus: 'idle',
    botInfoRetryCount: 0
  }
  private active = false
  private generation = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<LarkBotInfo> | null = null

  constructor(options: BotInfoTrackerOptions) {
    this.fetchBotInfo = options.fetchBotInfo
    this.onUpdate = options.onUpdate
    this.log = options.log ?? (() => undefined)
    this.redactValues = options.redactValues ?? []
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO
    this.errorThreshold = options.errorThreshold ?? DEFAULT_ERROR_THRESHOLD
    this.lazyThrottleMs = options.lazyThrottleMs ?? DEFAULT_LAZY_THROTTLE_MS
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
  }

  getSnapshot(): BotInfoSnapshot {
    return { ...this.state }
  }

  async start(): Promise<LarkBotInfo> {
    this.active = true
    this.clearRetryTimer()
    return this.runAttempt()
  }

  stop(): void {
    this.active = false
    this.generation++
    this.clearRetryTimer()
    this.inFlight = null
    if (this.state.botInfoStatus !== 'ok' && this.state.botInfoStatus !== 'idle') {
      this.state = {
        ...this.state,
        botInfoStatus: 'idle'
      }
      this.onUpdate(this.getSnapshot())
    }
  }

  /** Called when the WebSocket connection opens or reconnects so failed startup fetches recover immediately. */
  triggerOnConnect(): void {
    if (!this.active) return
    if (this.state.botInfoStatus === 'ok' && this.state.botOpenId) return
    this.clearRetryTimer()
    void this.runAttempt()
  }

  /**
   * Resolves `botOpenId` lazily (throttled and coalesced) or immediately (`force: true`).
   */
  async refresh(options?: { force?: boolean }): Promise<LarkBotInfo> {
    if (this.state.botInfoStatus === 'ok' && this.state.botOpenId && !options?.force) {
      return { openId: this.state.botOpenId, appName: this.state.botName }
    }
    if (this.inFlight) {
      return this.inFlight
    }
    if (
      !options?.force &&
      this.state.botInfoLastAttemptAt !== undefined &&
      this.now() - this.state.botInfoLastAttemptAt < this.lazyThrottleMs
    ) {
      return { openId: this.state.botOpenId, appName: this.state.botName }
    }
    if (options?.force) {
      this.clearRetryTimer()
    }
    return this.runAttempt()
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleRetry(attemptGeneration: number): void {
    if (!this.active || attemptGeneration !== this.generation) return
    this.clearRetryTimer()
    const exponent = Math.max(0, this.state.botInfoRetryCount - 1)
    const base = Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** exponent)
    const jitter = Math.floor(base * this.jitterRatio * this.random())
    const delay = Math.max(10, base + jitter)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.active || attemptGeneration !== this.generation) return
      void this.runAttempt()
    }, delay)
    const maybeUnref = this.retryTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  private runAttempt(): Promise<LarkBotInfo> {
    if (this.inFlight) return this.inFlight
    this.clearRetryTimer()
    const attemptGeneration = this.generation

    let run: Promise<LarkBotInfo> | null = null
    run = (async (): Promise<LarkBotInfo> => {
      const attemptAt = this.now()
      try {
        const info = await this.fetchBotInfo()
        if (attemptGeneration !== this.generation) {
          return { openId: this.state.botOpenId, appName: this.state.botName }
        }
        const openId = info.openId?.trim() || undefined
        const appName = info.appName?.trim() || undefined
        if (!openId) {
          throw new Error('bot/v3/info returned empty open_id')
        }
        this.state = {
          botOpenId: openId,
          botName: appName ?? this.state.botName,
          botInfoStatus: 'ok',
          botInfoError: undefined,
          botInfoLastAttemptAt: attemptAt,
          botInfoRetryCount: 0
        }
        this.onUpdate(this.getSnapshot())
        return { openId, appName: this.state.botName }
      } catch (err) {
        if (attemptGeneration !== this.generation) {
          return { openId: this.state.botOpenId, appName: this.state.botName }
        }
        const retryCount = this.state.botInfoRetryCount + 1
        const errorMessage = redactBotInfoError(err, this.redactValues)
        const nextStatus: BotInfoStatus = retryCount >= this.errorThreshold ? 'error' : 'retrying'
        this.state = {
          ...this.state,
          botInfoStatus: nextStatus,
          botInfoError: errorMessage,
          botInfoLastAttemptAt: attemptAt,
          botInfoRetryCount: retryCount
        }
        this.log(`feishu bot info warning (attempt=${retryCount}, status=${nextStatus}): ${errorMessage}`)
        this.onUpdate(this.getSnapshot())
        this.scheduleRetry(attemptGeneration)
        return { openId: this.state.botOpenId, appName: this.state.botName }
      } finally {
        if (this.inFlight === run) {
          this.inFlight = null
        }
      }
    })()

    this.inFlight = run
    return run
  }
}
