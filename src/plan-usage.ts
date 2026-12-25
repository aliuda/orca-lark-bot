// `/plan-usage`: subscription quota overview for the paired Owner's DM, without waking any Bot.
// Built-in sources need no credentials (a loopback HTTP endpoint, a local CLI and local session
// logs); more can be plugged in through `~/.orca-lark-bot-bridge/plan-usage-sources.json`.
// Every text that came from a source is redacted and capped before it can reach a snapshot.

import { spawn } from 'node:child_process'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { cardSummary, fitCardTexts } from './lark/cards'
import { truncateRunes } from './lark/message-content'
import { redactSecrets } from './lark/redact'

export const DEFAULT_CACHE_TTL_MS = 45_000
export const OVERALL_DEADLINE_MS = 12_000
export const MAX_EXTERNAL_SOURCES = 8
export const MAX_SOURCE_TIMEOUT_MS = 8_000
const DEFAULT_SOURCE_TIMEOUT_MS = 6_000
const MAX_EXTERNAL_BYTES = 1024 * 1024

const MAGPIE_URL = 'http://127.0.0.1:3425/v1/magpie/quotas'
const MAGPIE_TIMEOUT_MS = 5_000
const MAGPIE_MAX_BYTES = 4 * 1024 * 1024
const AGY_TIMEOUT_MS = 7_000
const KILL_GRACE_MS = 1_000

const CODEX_MAX_FILES = 12
const CODEX_TAIL_BYTES = 512 * 1024

/** A sample older than this is marked stale on the card. */
const STALE_AFTER_MS = 60 * 60 * 1000
const MAX_ACCOUNTS_PER_SOURCE = 20
const MAX_WINDOWS_PER_ACCOUNT = 20
const MAX_ERROR_RUNES = 160
const MAX_LABEL_RUNES = 60

const PACK_LABELS = { periodic: '周期包', monthly: '月度包', addon: '加量包' } as const
export type PackKind = keyof typeof PACK_LABELS

/** One quota window: a percentage window, an amount / pack window, or both. Times are epoch ms. */
export interface UsageWindow {
  name?: string
  model?: string
  usedPercent?: number
  windowMinutes?: number
  usedAmount?: number
  limitAmount?: number
  unit?: string
  packKind?: PackKind
  resetsAt?: number
}

export interface UsageAccount {
  id: string
  provider: string
  label: string
  plan?: string
  sampledAt?: number
  stale?: boolean
  error?: string
  windows: UsageWindow[]
}

export interface PlanUsageSnapshot {
  fetchedAt: number
  cached: boolean
  accounts: UsageAccount[]
  sourceErrors: { source: string; message: string }[]
}

export interface PlanUsageOptions {
  forceRefresh: boolean
  /** Stops the collection this call starts; a call that joins a running one shares its fate. */
  signal?: AbortSignal
}

export interface CommandSpec {
  command: string
  args: readonly string[]
  env: Record<string, string | undefined>
  cwd: string
  timeoutMs: number
  maxBytes: number
  signal?: AbortSignal
}

export interface PlanUsageDeps {
  now: () => number
  fetch: typeof fetch
  runCommand: (spec: CommandSpec) => Promise<{ code: number | null; stdout: string }>
  homeDir: string
  env: Record<string, string | undefined>
  /** Undefined where the platform has no uids: `command` sources are then refused. */
  uid: number | undefined
  deadlineMs: number
  cacheTtlMs: number
}

type Json = Record<string, unknown>

/** A failure whose message was written here (never raw source output). */
class SourceError extends Error {}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorCode(err: unknown): string | undefined {
  const code = isObject(err) ? err.code : undefined
  return typeof code === 'string' ? code : undefined
}

// ---- Sanitizing ------------------------------------------------------------------------------

/** One line without credentials, account emails or URLs, at most `maxRunes`. */
function safeText(value: unknown, maxRunes: number, secrets: readonly string[] = []): string {
  if (typeof value !== 'string') return ''
  const text = redactSecrets(value.slice(0, 8_000), secrets)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[链接]')
    .replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, '[账号]')
    .replace(/(?<![A-Za-z0-9])(?:sk|pk|rk|key|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{12,}/gi, '[redacted]')
    .replace(/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9_-]{40,}/g, '[redacted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateRunes(text, maxRunes)
}

function describeError(err: unknown, secrets: readonly string[] = []): string {
  if (err instanceof SourceError) return safeText(err.message, MAX_ERROR_RUNES, secrets)
  if (err instanceof SyntaxError) return '返回内容不是有效 JSON'
  // `fetch` wraps the real reason in `cause`.
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined
  const code = errorCode(cause) ?? errorCode(err)
  if (code === 'ECONNREFUSED') return '连接被拒绝（服务未运行）'
  if (code) return `读取失败（${safeText(code, 40)}）`
  if (cause instanceof Error && /redirect/i.test(cause.message)) return '拒绝 HTTP 重定向'
  return safeText(err instanceof Error ? err.message : '', MAX_ERROR_RUNES, secrets) || '读取失败'
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegative(value: unknown): number | undefined {
  const n = finite(value)
  return n === undefined ? undefined : Math.max(0, n)
}

/** ISO text, epoch seconds or epoch milliseconds, as epoch ms. */
function parseTime(value: unknown): number | undefined {
  const n = finite(value)
  const ms = n !== undefined ? (n < 1e11 ? n * 1000 : n) : typeof value === 'string' ? Date.parse(value) : NaN
  return ms > 0 && ms < 8.64e15 ? ms : undefined
}

/** `5h`, `5 hours`, `7 days`, `weekly` ... as minutes. */
function parseWindowMinutes(name: unknown): number | undefined {
  if (typeof name !== 'string') return undefined
  const text = name.trim().toLowerCase()
  if (text === 'weekly') return 7 * 1440
  if (text === 'daily') return 1440
  const match = /^(\d{1,4})\s*(m|min|minutes?|h|hours?|d|days?|w|weeks?)$/.exec(text)
  if (!match) return undefined
  const unit = { m: 1, h: 60, d: 1440, w: 7 * 1440 }[match[2][0] as 'm' | 'h' | 'd' | 'w']
  return Number(match[1]) * unit || undefined
}

function isStale(sampledAt: number | undefined, now: number): boolean {
  return sampledAt !== undefined && now - sampledAt > STALE_AFTER_MS
}

// ---- Transport helpers -----------------------------------------------------------------------

function unref(timer: unknown): void {
  ;(timer as { unref?: () => void }).unref?.()
}

/** Settles with `promise`, or rejects as soon as `signal` aborts (whatever `promise` still does). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SourceError('查询超时'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function fetchJson(
  deps: PlanUsageDeps,
  request: { url: string; headers?: Record<string, string>; timeoutMs: number; maxBytes: number; signal: AbortSignal }
): Promise<unknown> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (request.signal.aborted) abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, request.timeoutMs)
  const read = async (): Promise<unknown> => {
    const response = await deps.fetch(request.url, {
      headers: { accept: 'application/json', ...request.headers },
      redirect: 'error',
      signal: controller.signal
    })
    if (!response.ok) throw new SourceError(`HTTP ${response.status}`)
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = response.body?.getReader()
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > request.maxBytes) throw new SourceError('响应过大，已拒绝')
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  try {
    return await untilAborted(read(), controller.signal)
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', abort)
    abort() // Drops the connection when the body was refused or left unread.
  }
}

/**
 * Runs a program without a shell in its own process group. On timeout, abort or oversized output
 * it rejects at once and the whole group gets SIGTERM, then SIGKILL. stderr is never surfaced.
 */
export function runCommand(spec: CommandSpec): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    if (spec.signal?.aborted) return reject(new SourceError('查询超时'))
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd, env: spec.env, detached: true, stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let size = 0
    let code: number | null = null
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      spec.signal?.removeEventListener('abort', onAbort)
      settle()
    }
    const killGroup = (signal: string) => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, signal)
      } catch {
        // The group is already gone.
      }
    }
    const stop = (message: string) => finish(() => {
      killGroup('SIGTERM')
      // Not cancelled when the leader exits: a descendant may have ignored SIGTERM.
      unref(setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS))
      reject(new SourceError(message))
    })
    const onAbort = () => stop('查询超时')
    const timer = setTimeout(() => stop('命令执行超时'), spec.timeoutMs)
    spec.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => finish(() => reject(err)))
    child.on('exit', (exitCode) => { code = exitCode })
    child.on('close', () => finish(() => resolve({ code, stdout })))
    child.stdin.on('error', () => undefined)
    child.stdout.on('error', () => undefined)
    child.stderr.on('error', () => undefined)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => undefined) // Drained and dropped: it may carry credentials.
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (settled) return
      size += Buffer.byteLength(chunk)
      if (size > spec.maxBytes) stop('输出过大，已拒绝')
      else stdout += chunk
    })
    child.stdin.end()
  })
}

/** Only what a CLI needs to find itself and its own config; never the plugin's full environment. */
function minimalEnv(deps: PlanUsageDeps, allow: readonly string[] = []): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const key of ['USER', 'LANG', 'TZ', ...allow]) {
    if (deps.env[key] !== undefined) env[key] = deps.env[key]
  }
  env.HOME = deps.homeDir
  // A desktop app often starts with a bare PATH: add the usual user-level install folders.
  env.PATH = [
    deps.env.PATH || '/usr/bin:/bin',
    join(deps.homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'
  ].join(':')
  return env
}

// ---- Built-in sources ------------------------------------------------------------------------
// Readers for optional external tools (Magpie, agy, Codex). None of them ships with the plugin.

async function collectMagpie(deps: PlanUsageDeps, signal: AbortSignal): Promise<UsageAccount[]> {
  const body = await fetchJson(deps, {
    url: MAGPIE_URL, timeoutMs: MAGPIE_TIMEOUT_MS, maxBytes: MAGPIE_MAX_BYTES, signal
  })
  return parseMagpieQuotas(body, deps.now())
}

/** `{ data: [{ provider, plan?, readAt?, error?, windows: [{ name, used (0-100), resetsAt? }] }] }`. */
export function parseMagpieQuotas(body: unknown, now: number): UsageAccount[] {
  if (!isObject(body) || !Array.isArray(body.data)) throw new SourceError('返回格式无法识别')
  const accounts: UsageAccount[] = []
  for (const [index, item] of body.data.entries()) {
    if (!isObject(item)) continue
    // `name` and `user` can carry the account email: only the provider id is ever shown.
    const provider = safeText(item.provider, MAX_LABEL_RUNES) || 'magpie'
    const windows: UsageWindow[] = []
    let unread = false
    for (const w of Array.isArray(item.windows) ? item.windows : []) {
      // An unlimited key has no quota to report.
      if (!isObject(w) || w.unlimited === true) continue
      const usedPercent = nonNegative(w.used)
      if (usedPercent === undefined) continue
      if (w.notReadSince) unread = true
      windows.push({
        name: safeText(w.name, MAX_LABEL_RUNES) || undefined,
        usedPercent,
        windowMinutes: parseWindowMinutes(w.name),
        resetsAt: parseTime(w.resetsAt)
      })
    }
    const error = safeText(item.error, MAX_ERROR_RUNES) || safeText(item.readError, MAX_ERROR_RUNES) || undefined
    if (!windows.length && !error) continue
    const sampledAt = parseTime(item.readAt)
    accounts.push({
      id: `magpie:${index}`,
      provider,
      label: provider,
      plan: safeText(item.plan, MAX_LABEL_RUNES) || undefined,
      sampledAt,
      stale: unread || isStale(sampledAt, now),
      error,
      windows: windows.slice(0, MAX_WINDOWS_PER_ACCOUNT)
    })
  }
  return accounts
}

async function collectAgy(deps: PlanUsageDeps, signal: AbortSignal): Promise<UsageAccount[]> {
  let result: { code: number | null; stdout: string }
  try {
    result = await deps.runCommand({
      command: 'agy', args: ['usage', '--json'], env: minimalEnv(deps), cwd: deps.homeDir,
      timeoutMs: AGY_TIMEOUT_MS, maxBytes: MAX_EXTERNAL_BYTES, signal
    })
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return [] // Not installed.
    throw err
  }
  if (result.code !== 0) throw new SourceError(`命令退出码 ${result.code ?? '未知'}`)
  return parseAgyUsage(JSON.parse(result.stdout), deps.now())
}

/** `command.data.groups[].buckets[]` with `remaining_fraction` (0-1), `window` and `reset_time?`. */
export function parseAgyUsage(body: unknown, now: number): UsageAccount[] {
  const command = isObject(body) && isObject(body.command) ? body.command : undefined
  const data = command && isObject(command.data) ? command.data : undefined
  if (!data || !Array.isArray(data.groups)) throw new SourceError('返回格式无法识别')
  const windows: UsageWindow[] = []
  for (const group of data.groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue
    for (const bucket of group.buckets) {
      const remaining = isObject(bucket) ? nonNegative(bucket.remaining_fraction) : undefined
      if (!isObject(bucket) || remaining === undefined) continue
      windows.push({
        name: safeText(bucket.window, MAX_LABEL_RUNES) || undefined,
        model: safeText(group.name, MAX_LABEL_RUNES) || undefined,
        usedPercent: Math.max(0, (1 - remaining) * 100),
        windowMinutes: parseWindowMinutes(bucket.window),
        resetsAt: parseTime(bucket.reset_time)
      })
    }
  }
  if (!windows.length) throw new SourceError('没有可用的额度数据')
  return [{
    id: 'agy', provider: 'agy', label: 'agy', sampledAt: now, windows: windows.slice(0, MAX_WINDOWS_PER_ACCOUNT)
  }]
}

/** Latest Codex rate-limit sample in a rollout tail (JSON lines, oldest first). */
export function parseCodexTail(tail: string, now: number): UsageAccount | undefined {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue
    let event: unknown
    try {
      event = JSON.parse(lines[i])
    } catch {
      continue // A partial first or last line.
    }
    const payload = isObject(event) && isObject(event.payload) ? event.payload : undefined
    const limits = payload?.type === 'token_count' && isObject(payload.rate_limits) ? payload.rate_limits : undefined
    if (!isObject(event) || !limits || (limits.limit_id && limits.limit_id !== 'codex')) continue
    const windows: UsageWindow[] = []
    for (const w of [limits.primary, limits.secondary]) {
      const usedPercent = isObject(w) ? nonNegative(w.used_percent) : undefined
      if (!isObject(w) || usedPercent === undefined) continue
      windows.push({
        usedPercent,
        windowMinutes: nonNegative(w.window_minutes) || undefined,
        resetsAt: parseTime(w.resets_at)
      })
    }
    if (!windows.length) continue
    const sampledAt = parseTime(event.timestamp)
    return {
      id: 'codex', provider: 'codex', label: 'Codex',
      plan: safeText(limits.plan_type, MAX_LABEL_RUNES) || undefined,
      sampledAt, stale: isStale(sampledAt, now), windows
    }
  }
  return undefined
}

async function readTail(path: string): Promise<string> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const length = Math.min(size, CODEX_TAIL_BYTES)
    const buffer = new Uint8Array(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await file.read(buffer, filled, length - filled, size - length + filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    return Buffer.from(buffer.subarray(0, filled)).toString('utf8')
  } finally {
    await file.close()
  }
}

async function collectCodex(deps: PlanUsageDeps, signal: AbortSignal): Promise<UsageAccount[]> {
  const root = join(deps.homeDir, '.codex', 'sessions')
  let names: string[]
  try {
    names = await readdir(root, { recursive: true })
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return []
    throw err
  }
  // By mtime, not by dated folder: a resumed session keeps writing into its original folder.
  const files: { path: string; mtimeMs: number }[] = []
  const rollouts = names.filter((name) => /^rollout-.*\.jsonl$/.test(basename(name)))
  for (let i = 0; i < rollouts.length && !signal.aborted; i += 64) {
    await Promise.all(rollouts.slice(i, i + 64).map(async (name) => {
      const path = join(root, name)
      const info = await lstat(path).catch(() => undefined)
      if (info?.isFile()) files.push({ path, mtimeMs: info.mtimeMs })
    }))
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let latest: UsageAccount | undefined
  for (const { path } of files.slice(0, CODEX_MAX_FILES)) {
    if (signal.aborted) break
    const sample = parseCodexTail(await readTail(path).catch(() => ''), deps.now())
    if (sample && (!latest || (sample.sampledAt ?? 0) > (latest.sampledAt ?? 0))) latest = sample
  }
  return latest ? [latest] : []
}

// ---- Pluggable sources -----------------------------------------------------------------------

interface ExternalBase {
  id: string
  name: string
  timeoutMs: number
}
export type ExternalSource =
  | (ExternalBase & { type: 'http_json'; url: string; headers: Record<string, string> })
  | (ExternalBase & { type: 'command'; command: string; args: string[]; envAllowlist: string[] })

const COMMON_KEYS = ['type', 'id', 'name', 'timeoutMs']
const SOURCE_KEYS: Record<ExternalSource['type'], string[]> = {
  http_json: [...COMMON_KEYS, 'url', 'headers'],
  command: [...COMMON_KEYS, 'command', 'args', 'envAllowlist']
}

function stringList(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max || !value.every((v) => typeof v === 'string' && !v.includes('\0'))) {
    throw new SourceError(`${field} 必须是字符串数组（最多 ${max} 项）`)
  }
  return value as string[]
}

/** Validates one entry of `sources`; messages name the field, never its value. */
export function parseExternalSource(raw: unknown): ExternalSource {
  if (!isObject(raw)) throw new SourceError('来源必须是对象')
  if (raw.type !== 'http_json' && raw.type !== 'command') throw new SourceError('type 只支持 http_json / command')
  const allowed = SOURCE_KEYS[raw.type]
  if (Object.keys(raw).some((key) => !allowed.includes(key))) throw new SourceError(`含未知字段，只支持 ${allowed.join(' / ')}`)
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][\w-]{0,31}$/.test(raw.id)) throw new SourceError('id 格式不正确')
  const name = safeText(raw.name, MAX_LABEL_RUNES)
  if (!name) throw new SourceError('缺少 name')
  const timeoutMs = raw.timeoutMs === undefined ? DEFAULT_SOURCE_TIMEOUT_MS : finite(raw.timeoutMs)
  if (timeoutMs === undefined || timeoutMs < 1 || timeoutMs > MAX_SOURCE_TIMEOUT_MS) {
    throw new SourceError(`timeoutMs 必须在 1 到 ${MAX_SOURCE_TIMEOUT_MS} 之间`)
  }
  const base = { id: raw.id, name, timeoutMs }

  if (raw.type === 'http_json') {
    let url: URL | undefined
    try {
      url = new URL(typeof raw.url === 'string' ? raw.url : '')
    } catch {
      // Reported below.
    }
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
      throw new SourceError('url 必须是不含账号密码的 http(s) 地址')
    }
    const headers = raw.headers ?? {}
    if (!isObject(headers) || Object.keys(headers).length > 20 ||
        !Object.values(headers).every((v) => typeof v === 'string')) {
      throw new SourceError('headers 必须是字符串键值（最多 20 项）')
    }
    return { ...base, type: 'http_json', url: url.href, headers: headers as Record<string, string> }
  }

  if (typeof raw.command !== 'string' || !isAbsolute(raw.command) || raw.command.includes('\0')) {
    throw new SourceError('command 必须是绝对路径')
  }
  const envAllowlist = stringList(raw.envAllowlist, 'envAllowlist', 16)
  if (!envAllowlist.every((key) => /^[A-Za-z_]\w*$/.test(key))) throw new SourceError('envAllowlist 只能写环境变量名')
  return { ...base, type: 'command', command: raw.command, args: stringList(raw.args, 'args', 32), envAllowlist }
}

/** Refuses anything another local user could have replaced; returns the resolved path to run. */
async function verifyCommandFile(command: string, uid: number | undefined): Promise<string> {
  const path = await realpath(command).catch(() => {
    throw new SourceError('command 文件不存在')
  })
  const info = await lstat(path)
  if (!info.isFile()) throw new SourceError('command 不是普通文件')
  if (uid === undefined || info.uid !== uid) throw new SourceError('command 文件不属于当前用户')
  if ((info.mode & 0o022) !== 0) throw new SourceError('command 文件可被其他用户改写（需去掉 group/other 写权限）')
  if (((await lstat(dirname(path))).mode & 0o002) !== 0) throw new SourceError('command 所在目录可被任何用户改写')
  return path
}

/** Configured values that must never show up in a message, whole or as the `Bearer <x>` part. */
function sourceSecrets(source: ExternalSource, env: Record<string, string | undefined>): string[] {
  const query: string[] = []
  if (source.type === 'http_json') new URL(source.url).searchParams.forEach((value) => query.push(value))
  const parts = (values: string[]) => values.flatMap((value) => [value, ...value.split(/[\s=]+/)])
  const [secret, plain] = source.type === 'http_json'
    ? [Object.values(source.headers), query]
    : [source.envAllowlist.map((key) => env[key] ?? ''), source.args]
  // Arguments and query values are mostly plain words (`openrouter`): only long ones count.
  return [...parts(secret), ...parts(plain).filter((value) => value.length >= 16)]
}

/** Normalizes the `{ accounts: [...] }` a pluggable source returns. */
export function parseExternalAccounts(
  body: unknown,
  source: Pick<ExternalSource, 'id' | 'name'>,
  now: number,
  secrets: readonly string[] = []
): UsageAccount[] {
  if (!isObject(body) || !Array.isArray(body.accounts)) throw new SourceError('返回格式不符合 { accounts: [...] }')
  const text = (value: unknown, max = MAX_LABEL_RUNES) => safeText(value, max, secrets) || undefined
  return body.accounts.slice(0, MAX_ACCOUNTS_PER_SOURCE).filter(isObject).map((item, index) => {
    const windows: UsageWindow[] = []
    for (const w of Array.isArray(item.windows) ? item.windows : []) {
      if (!isObject(w) || windows.length >= MAX_WINDOWS_PER_ACCOUNT) continue
      const usedAmount = nonNegative(w.usedAmount)
      const limitAmount = nonNegative(w.limitAmount)
      const usedPercent = nonNegative(w.usedPercent) ??
        (usedAmount !== undefined && limitAmount ? (usedAmount / limitAmount) * 100 : undefined)
      if (usedPercent === undefined && usedAmount === undefined) continue
      windows.push({
        name: text(w.name),
        model: text(w.model),
        usedPercent,
        windowMinutes: nonNegative(w.windowMinutes) || undefined,
        usedAmount,
        limitAmount,
        unit: text(w.unit, 16),
        packKind: typeof w.packKind === 'string' && Object.prototype.hasOwnProperty.call(PACK_LABELS, w.packKind)
          ? w.packKind as PackKind
          : undefined,
        resetsAt: parseTime(w.resetsAt)
      })
    }
    const sampledAt = parseTime(item.sampledAt)
    const error = text(item.error, MAX_ERROR_RUNES)
    return {
      id: `${source.id}:${index}`,
      provider: text(item.provider) ?? source.name,
      label: text(item.label) ?? source.name,
      plan: text(item.plan),
      sampledAt,
      stale: item.stale === true || isStale(sampledAt, now),
      error: error ?? (windows.length ? undefined : '没有可用的额度数据'),
      windows
    }
  })
}

async function collectExternal(
  source: ExternalSource,
  deps: PlanUsageDeps,
  signal: AbortSignal,
  secrets: readonly string[]
): Promise<UsageAccount[]> {
  let body: unknown
  if (source.type === 'http_json') {
    body = await fetchJson(deps, {
      url: source.url, headers: source.headers, timeoutMs: source.timeoutMs, maxBytes: MAX_EXTERNAL_BYTES, signal
    })
  } else {
    const { code, stdout } = await deps.runCommand({
      command: await verifyCommandFile(source.command, deps.uid),
      args: source.args, env: minimalEnv(deps, source.envAllowlist), cwd: deps.homeDir,
      timeoutMs: source.timeoutMs, maxBytes: MAX_EXTERNAL_BYTES, signal
    })
    if (code !== 0) throw new SourceError(`命令退出码 ${code ?? '未知'}`)
    body = JSON.parse(stdout)
  }
  return parseExternalAccounts(body, source, deps.now(), secrets)
}

/** Raw `sources` entries; empty when the optional config file does not exist. */
async function readExternalConfig(deps: PlanUsageDeps): Promise<unknown[]> {
  const path = join(deps.homeDir, '.orca-lark-bot-bridge', 'plan-usage-sources.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
    // The file names programs to run, so it gets the same ownership rule as those programs.
    const info = await lstat(await realpath(path))
    if (deps.uid !== undefined && (info.uid !== deps.uid || (info.mode & 0o022) !== 0)) {
      throw new SourceError('配置文件必须属于当前用户，且 group/other 不可写')
    }
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return []
    throw err
  }
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch {
    throw new SourceError('配置文件不是有效 JSON')
  }
  if (!isObject(config) || !Array.isArray(config.sources)) throw new SourceError('配置文件需为 { "sources": [...] }')
  if (config.sources.length > MAX_EXTERNAL_SOURCES) throw new SourceError(`最多配置 ${MAX_EXTERNAL_SOURCES} 个来源`)
  return config.sources
}

// ---- Collection ------------------------------------------------------------------------------

type Collected = Pick<PlanUsageSnapshot, 'accounts' | 'sourceErrors'>

/** One source's outcome; never rejects. */
async function settle(
  source: string,
  run: () => Promise<UsageAccount[]>,
  signal: AbortSignal,
  secrets: readonly string[] = []
): Promise<Collected> {
  try {
    return { accounts: await untilAborted(run(), signal), sourceErrors: [] }
  } catch (err) {
    return { accounts: [], sourceErrors: [{ source, message: describeError(err, secrets) }] }
  }
}

async function collectAllExternal(deps: PlanUsageDeps, signal: AbortSignal): Promise<Collected[]> {
  let entries: unknown[]
  try {
    entries = await untilAborted(readExternalConfig(deps), signal)
  } catch (err) {
    return [{ accounts: [], sourceErrors: [{ source: '自定义来源', message: describeError(err) }] }]
  }
  const seen = new Set<string>()
  return Promise.all(entries.map((raw, index) => {
    try {
      const source = parseExternalSource(raw)
      if (seen.has(source.id)) throw new SourceError('id 重复')
      seen.add(source.id)
      const secrets = sourceSecrets(source, deps.env)
      return settle(source.name, () => collectExternal(source, deps, signal, secrets), signal, secrets)
    } catch (err) {
      return Promise.resolve<Collected>({
        accounts: [], sourceErrors: [{ source: `自定义来源 #${index + 1}`, message: describeError(err) }]
      })
    }
  }))
}

function resolveDeps(overrides: Partial<PlanUsageDeps>): PlanUsageDeps {
  return {
    now: () => Date.now(),
    fetch: (...args) => fetch(...args),
    runCommand,
    homeDir: homedir(),
    env: process.env,
    uid: process.getuid?.(),
    deadlineMs: OVERALL_DEADLINE_MS,
    cacheTtlMs: DEFAULT_CACHE_TTL_MS,
    ...overrides
  }
}

/** Queries every source once. A failing or hanging source only adds a `sourceErrors` line. */
export async function collectPlanUsage(
  overrides: Partial<PlanUsageDeps> = {},
  signal?: AbortSignal
): Promise<PlanUsageSnapshot> {
  const deps = resolveDeps(overrides)
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, deps.deadlineMs)
  try {
    const settled = await Promise.allSettled([
      settle('Magpie', () => collectMagpie(deps, controller.signal), controller.signal),
      settle('agy', () => collectAgy(deps, controller.signal), controller.signal),
      settle('Codex', () => collectCodex(deps, controller.signal), controller.signal),
      collectAllExternal(deps, controller.signal)
    ])
    const results = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
    return {
      fetchedAt: deps.now(),
      cached: false,
      accounts: results.flatMap((r) => r.accounts),
      sourceErrors: results.flatMap((r) => r.sourceErrors)
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

/**
 * `collectPlanUsage` behind a one-snapshot cache. Concurrent normal calls share the running
 * collection; `forceRefresh` always starts a new one, which later normal calls then join.
 */
export function createPlanUsageCollector(
  overrides: Partial<PlanUsageDeps> = {}
): (options: PlanUsageOptions) => Promise<PlanUsageSnapshot> {
  const { now, cacheTtlMs } = resolveDeps(overrides)
  let cache: PlanUsageSnapshot | undefined
  let inFlight: Promise<PlanUsageSnapshot> | undefined
  return ({ forceRefresh, signal }) => {
    if (!forceRefresh) {
      if (inFlight) return inFlight
      if (cache && now() - cache.fetchedAt < cacheTtlMs) return Promise.resolve({ ...cache, cached: true })
    }
    const run: Promise<PlanUsageSnapshot> = collectPlanUsage(overrides, signal).then(
      (snapshot) => {
        // A slower, older collection must not replace the result of a newer refresh.
        if (inFlight === run) {
          inFlight = undefined
          if (!signal?.aborted) cache = snapshot
        }
        return snapshot
      },
      (err) => {
        if (inFlight === run) inFlight = undefined
        throw err
      }
    )
    inFlight = run
    return run
  }
}

// ---- Card ------------------------------------------------------------------------------------

/** Source text as literal card markdown: no links, tags, emphasis or code. */
function literal(text: string): string {
  return text
    .replace(/</g, '‹').replace(/>/g, '›')
    .replace(/\[/g, '［').replace(/\]/g, '］')
    .replace(/[*`\\|]|~~|__/g, '')
}

function progressBar(percent: number): string {
  const filled = Math.min(10, Math.round(percent / 10))
  return '█'.repeat(filled) + '░'.repeat(10 - filled)
}

function formatPercent(percent: number): string {
  return `${Math.round(percent)}%`
}

function formatAmount(value: number, unit: string | undefined): string {
  const symbol = { USD: '$', $: '$', CNY: '¥', '¥': '¥' }[unit?.toUpperCase() ?? '']
  if (symbol) return symbol + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 }) + (unit ? ` ${literal(unit)}` : '')
}

function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

function formatSampleTime(at: number, now: number): string {
  const date = new Date(at)
  return sameDay(at, now) ? clock(at) : `${date.getMonth() + 1}/${date.getDate()} ${clock(at)}`
}

export function formatReset(resetsAt: number, now: number): string {
  const minutes = Math.floor((resetsAt - now) / 60_000)
  if (resetsAt <= now) return '即将重置'
  if (minutes < 60) return `${Math.max(1, minutes)}m 后重置`
  if (sameDay(resetsAt, now)) return `今日 ${clock(resetsAt)} 重置`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h 后重置` : `${Math.floor(hours / 24)}d ${hours % 24}h 后重置`
}

/** Usage against an even burn of the window, as of when the usage was sampled. */
export function formatPace(w: UsageWindow, sampledAt: number | undefined, now: number): string {
  if (w.usedPercent === undefined || !w.windowMinutes || !w.resetsAt || w.resetsAt <= now) return ''
  const at = Math.min(sampledAt ?? now, now)
  const elapsed = (1 - (w.resetsAt - at) / (w.windowMinutes * 60_000)) * 100
  if (elapsed <= 5 || elapsed > 100) return ''
  const delta = Math.round(w.usedPercent - elapsed)
  if (delta > 10) return `超前 ${delta}%`
  return delta < -10 ? `偏慢 ${-delta}%` : '正常'
}

function windowTitle(w: UsageWindow): string {
  const minutes = w.windowMinutes
  const span = !minutes ? literal(w.name ?? '')
    : minutes % 1440 === 0 ? `${minutes / 1440} 天`
      : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`
  return [w.model && literal(w.model), w.packKind && PACK_LABELS[w.packKind], span].filter(Boolean).join(' · ') || '额度'
}

function windowLines(w: UsageWindow, account: UsageAccount, now: number): string {
  const percent = w.usedPercent
  let usage = percent === undefined ? '' : `${progressBar(percent)} ${formatPercent(percent)}`
  if (w.usedAmount !== undefined) {
    const amount = formatAmount(w.usedAmount, w.unit) +
      (w.limitAmount !== undefined ? ` / ${formatAmount(w.limitAmount, w.unit)}` : '')
    usage = percent === undefined ? amount : `${progressBar(percent)} ${amount} (${formatPercent(percent)})`
  }
  if (percent !== undefined && percent >= 80) usage += ' ⚠️'
  const pace = formatPace(w, account.sampledAt, now)
  const details = [pace && `进度${pace}`, w.resetsAt && formatReset(w.resetsAt, now)].filter(Boolean).join(' · ')
  return `${windowTitle(w)}\n${usage}${details ? `\n<font color="grey">${details}</font>` : ''}`
}

function accountSection(account: UsageAccount, now: number): string {
  const notes = [
    account.plan && literal(account.plan),
    account.sampledAt && `采样 ${formatSampleTime(account.sampledAt, now)}`,
    account.stale && '数据较旧'
  ].filter(Boolean).join(' · ')
  return [
    `**${literal(account.label)}**${notes ? ` <font color="grey">${notes}</font>` : ''}`,
    ...account.windows.map((w) => windowLines(w, account, now)),
    ...(account.error ? [`⚠️ ${literal(account.error)}`] : [])
  ].join('\n')
}

/** Owner-DM quota card. Like every plugin notice it carries no Bot tag. */
export function buildPlanUsageCard(snapshot: PlanUsageSnapshot, now: number = Date.now()): Record<string, unknown> {
  const { accounts, sourceErrors } = snapshot
  const peak = Math.max(-1, ...accounts.flatMap((a) => a.windows.map((w) => w.usedPercent ?? -1)))
  const summary = cardSummary('Orca 助手：', [peak >= 0 ? `额度概览，最高已用 ${formatPercent(peak)}` : '额度概览'], '额度概览')
  const body = accounts.length
    ? accounts.map((account) => accountSection(account, now)).join('\n\n')
    : '没有读到任何额度数据。'
  const errors = sourceErrors.map((e) => `⚠️ ${literal(e.source)}：${literal(e.message)}`).join('\n')
  const footer = `<font color="grey">${formatSampleTime(snapshot.fetchedAt, now)} 查询 · ` +
    `${snapshot.cached ? '缓存' : '实时'} · 发送 /plan-usage refresh 强制刷新</font>`
  return fitCardTexts([body], ([content]) => ({
    schema: '2.0',
    config: { update_multi: true, summary: { content: summary } },
    body: {
      elements: [
        { tag: 'markdown', content: `**订阅额度**\n\n${content}` },
        ...(errors ? [{ tag: 'markdown', content: errors }] : []),
        { tag: 'hr' },
        { tag: 'markdown', content: footer }
      ]
    }
  }))
}
