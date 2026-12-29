import { PersonalWebChatBindingRegistry } from './chat-binding'
import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CallbackOutcome, ChatHistoryInput } from '../bot/callback-server'
import type { BotDispatcher } from '../bot/webhook-dispatcher'
import type { BridgeSettings, PersonalWebLogin, PersonalWebStatus } from '../types'
import { PersonalDeliveryLedger } from './ledger'
import type { OfficialYield } from './official-yield'
import { personalUnavailable, PersonalRequests, type PersonalCallbacks } from './requests'
import { SidecarLog } from './sidecar-log'
import { isFrame, SidecarError, SidecarProcess, startPython, type Frame } from './sidecar-process'
import { YieldTombstones } from './yield-tombstones'

export interface SidecarOptions {
  userReadBroker?: import('../lark/user-read-broker').UserReadBroker
  bindings?: PersonalWebChatBindingRegistry
  warn?: (message: string) => void
  officialYield: OfficialYield
  pluginDir: () => string | null
  settings: () => BridgeSettings
  ownerDmChatId: () => string | undefined
  historyRedactor: () => (text: string) => string
  now: () => number
  dispatcher: BotDispatcher
  ensureCallbacks: () => Promise<void>
  dataDir?: string
  spawn?: typeof startPython
}

type ErrorCode = NonNullable<PersonalWebStatus['error']>
const RESTART_DELAYS = [1000, 2000, 5000, 10_000, 30_000]

/** A separate lifetime from the official Feishu transport. Only enable() starts a process. */
export class SidecarManager implements PersonalCallbacks {
  readonly bindings: PersonalWebChatBindingRegistry
  private current: PersonalWebStatus = { enabled: false, state: 'disabled' }
  private child?: SidecarProcess
  private requests?: PersonalRequests
  private openingState?: 'connected' | 'reconnecting'
  private starting?: Promise<void>
  private loggingIn?: Promise<PersonalWebLogin>
  private pollTimer?: ReturnType<typeof setTimeout>
  private restartTimer?: ReturnType<typeof setTimeout>
  private restartAttempt = 0
  private closing = Promise.resolve()
  private readonly dir: string

  constructor(private readonly options: SidecarOptions) {
    this.dir = options.dataDir ?? join(homedir(), '.orca-lark-bot-bridge', 'personal-web')
    this.bindings = options.bindings ?? new PersonalWebChatBindingRegistry(options.now, this.dir, options.warn)
  }

  status(): PersonalWebStatus {
    return { ...this.current }
  }

  private async checkParent(): Promise<void> {
    const parent = dirname(this.dir)
    if (!(await lstat(parent)).isDirectory()) throw new Error('Unsafe personal runtime parent')
  }

  enable(): void {
    if (this.current.enabled && this.current.state !== 'error') return
    clearTimeout(this.restartTimer)
    this.restartAttempt = 0
    this.launch()
  }

  private launch(): void {
    this.current = { enabled: true, state: 'starting' }
    const start = this.current
    this.starting = this.start(start)
  }

  private async start(start: PersonalWebStatus): Promise<void> {
    let phase: ErrorCode = 'sidecar'
    let child: SidecarProcess | undefined
    try {
      await this.closing
      if (this.current !== start) return
      const pluginDir = this.options.pluginDir()
      if (!pluginDir) throw new Error()
      await mkdir(dirname(this.dir), { recursive: true, mode: 0o700 })
      await this.checkParent()
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      if (!(await lstat(this.dir)).isDirectory()) throw new Error()
      await chmod(this.dir, 0o700)
      if (this.current !== start) return
      phase = 'python'
      const spawned = (this.options.spawn ?? startPython)(pluginDir, this.dir)
      const startedAt = this.options.now()
      child = this.child = new SidecarProcess(spawned, (frame) => {
        if (!child || this.child !== child) return
        if (frame.event === 'message') {
          void this.requests?.accept(frame).catch(() => {})
        }
        if (frame.event === 'reconnecting' || frame.event === 'connected') {
          // The socket can change state before the connect response identifies the account.
          if (!this.requests) this.openingState = frame.event
          else this.current = { enabled: true, state: frame.event }
        }
        if (frame.event === 'disconnected' && frame.reason === 'logout') this.bindings.clear()
        if (frame.event === 'disconnected' || frame.event === 'error') this.fault(child, 'sidecar')
      }, (reason) => {
        if (!child || this.child !== child) return
        this.fault(child, reason)
        // Only unexpected process/pipe failures get a restart. Never replay pending sends.
        if (reason !== 'sidecar' || !this.current.enabled) return
        if (this.options.now() - startedAt >= 60_000) this.restartAttempt = 0
        const delay = RESTART_DELAYS[this.restartAttempt++]
        if (delay !== undefined) {
          this.restartTimer = setTimeout(() => {
            if (this.current.enabled) this.launch()
          }, delay)
        }
      }, new SidecarLog(join(this.dir, 'sidecar.log')))
      phase = 'install'
      const install = await child.request('install', {}, 90_000)
      if (install.installed !== true) throw new Error()
      const status = await child.request('status')
      if (typeof status.logged_in !== 'boolean') throw new Error()
      if (this.child !== child) return
      if (status.logged_in === true) await this.connect(child)
      else {
        this.bindings.clear()
        this.current = { enabled: true, state: 'signed_out' }
      }
    } catch {
      if (this.current === start) {
        if (child) this.fault(child, phase)
        else this.current = { enabled: true, state: 'error', error: phase }
      }
    }
  }

  async login(): Promise<PersonalWebLogin> {
    await this.starting
    if (this.loggingIn) return this.loggingIn
    if (!this.child || this.current.state !== 'signed_out') return this.status()
    const run = this.startLogin(this.child)
    this.loggingIn = run
    try { return await run } finally {
      if (this.loggingIn === run) this.loggingIn = undefined
    }
  }

  private async startLogin(child: SidecarProcess): Promise<PersonalWebLogin> {
    try {
      const result = await child.request('login_start')
      if (this.child !== child) return this.status()
      const qr = result.ascii_qr
      if (typeof qr !== 'string' || !qr.trim() || qr.length > 32_768 || /[^ ▄▀█\n]/u.test(qr)) throw new Error()
      this.current = { enabled: true, state: 'waiting_for_scan' }
      this.schedulePoll(child, Date.now() + 120_000)
      return { ...this.current, qr }
    } catch {
      this.fault(child, 'login')
      return this.status()
    }
  }

  private schedulePoll(child: SidecarProcess, deadline: number): void {
    this.pollTimer = setTimeout(async () => {
      if (this.child !== child) return
      try {
        const result = await child.request('login_poll', {}, 60_000)
        if (this.child !== child) return
        if (result.poll_state === 'done') await this.connect(child)
        else if (result.poll_state !== 'waiting') this.fault(child, 'login')
        else if (Date.now() < deadline) this.schedulePoll(child, deadline)
        else this.fault(child, 'login')
      } catch {
        this.fault(child, 'login')
      }
    }, 1500)
  }

  private async connect(child: SidecarProcess): Promise<void> {
    let phase: ErrorCode = 'callback'
    try {
      await this.options.ensureCallbacks()
      if (this.child !== child) return
      phase = 'connect'
      const result = await child.request('connect', {}, 60_000)
      if (this.child !== child) return
      const self = result.user_id
      if (typeof self !== 'string' || !self.trim() ||
          (result.connected !== true && result.reconnecting !== true)) throw new Error()
      this.bindings.checkAccount(self)
      this.requests = new PersonalRequests({
        ...this.options, self, bindings: this.bindings,
        ledger: new PersonalDeliveryLedger(join(this.dir, 'ledger.json')),
        tombstones: new YieldTombstones(join(this.dir, 'yielded.json'), this.options.now),
        read: async (params) => {
          if (this.child !== child) throw new Error()
          const page = await child.request('chat_history', params, params.light ? 2500 : 21_000)
          if (this.child !== child) throw new Error()
          if (typeof params.chat_id === 'string' && (page.foreign_chat === true ||
              (isFrame(page.quoted) && page.quoted.chat_id && page.quoted.chat_id !== params.chat_id) ||
              (Array.isArray(page.messages) && page.messages.some(row => row?.chat_id && row.chat_id !== params.chat_id)))) {
            this.bindings.invalidate(self, params.chat_id)
          }
          return page
        },
        send: async (params: Frame) => {
          if (this.child !== child) throw new SidecarError('SIDECAR_UNAVAILABLE', 'command was not written', true)
          const result = await child.request('send_reply', params, 20_000)
          if (result.sent !== true || typeof result.message_id !== 'string' || !result.message_id.trim()) {
            throw new SidecarError('INVALID_RESPONSE', 'send response has no message id')
          }
        }
      })
      const state = this.openingState ?? (result.reconnecting === true ? 'reconnecting' : 'connected')
      this.current = { enabled: true, state }
    } catch {
      this.fault(child, phase)
    }
  }

  private fault(child: SidecarProcess, error: ErrorCode): void {
    if (this.child !== child) return
    this.current = { enabled: true, state: 'error', error }
    this.detach()
  }

  private detach(): void {
    clearTimeout(this.restartTimer)
    clearTimeout(this.pollTimer)
    this.openingState = undefined
    this.loggingIn = undefined
    this.bindings.disconnect()
    this.requests?.close()
    this.requests = undefined
    if (this.child) this.closing = this.child.stop()
    this.child = undefined
  }

  async stop(logout = false): Promise<void> {
    this.current = { enabled: false, state: 'disabled' }
    if (logout && !this.bindings.clear()) this.current = { enabled: false, state: 'error', error: 'logout' }
    this.detach()
    await this.closing
    if (!logout) return
    // The writer has exited. This works even with missing Python or a broken installation.
    try {
      await this.checkParent()
      if (!(await lstat(this.dir)).isDirectory()) throw new Error()
      for (const name of await readdir(this.dir)) {
        // The process might have been interrupted between staging and replacing the session.
        if (name === 'session.json' || (name.startsWith('.session-') && name.endsWith('.tmp'))) {
          await rm(join(this.dir, name), { force: true })
        }
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        this.current = { enabled: false, state: 'error', error: 'logout' }
      }
    }
  }

  readTarget(id: string) { return this.requests?.readTarget(id) }

  async history(input: ChatHistoryInput, signal?: AbortSignal): Promise<CallbackOutcome> {
    return this.requests?.history(input, signal) ?? personalUnavailable()
  }

  progress(id: string): CallbackOutcome {
    return this.requests?.progress(id) ?? personalUnavailable()
  }

  fail(id: string): CallbackOutcome {
    return this.requests?.fail(id) ?? personalUnavailable()
  }

  async complete(id: string, answer: string): Promise<CallbackOutcome> {
    return this.requests?.complete(id, answer) ?? personalUnavailable()
  }
}
