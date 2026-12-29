import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isGroupChatId } from '../guard'
import { historyQueryParams, parseRawMessageItems } from './message-content'
import { checkRateLimit } from './rate-limit'
import type { HistoryParams, LarkMessageItem, LarkMessagePage } from './types'

const endpoints = {
  search: ['POST', '/open-apis/im/v1/messages/search'],
  list: ['GET', '/open-apis/im/v1/messages'],
  mget: ['GET', '/open-apis/im/v1/messages/mget'],
  chats: ['GET', '/open-apis/im/v1/chats/search']
} as const

export interface UserScope {
  chatId: string
  selfId: string
  signal: AbortSignal
  check(): void
  foreign(): void
}
export interface SearchPage {
  query: string
  sender?: string
  since: number
  until: number
  pageToken?: string
}
export interface BindingProof {
  code: string
  issued: number
  expires: number
}
export interface UserReadBroker {
  search(scope: UserScope, params: SearchPage): Promise<LarkMessagePage>
  list(scope: UserScope, params: HistoryParams): Promise<LarkMessagePage>
  mget(scope: UserScope, ids: string[]): Promise<LarkMessageItem[]>
  chats(query: string, signal: AbortSignal, pageToken?: string): Promise<{ ids: string[]; hasMore: boolean; pageToken?: string }>
  /** Only one-time proof discovery can cross groups. No message leaves this method. */
  proofGroups(proof: BindingProof, signal: AbortSignal): Promise<{ selfId: string; ids: string[] }>
}

type Json = Record<string, unknown>
function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}
export class AccountMismatch extends Error {}

function invalid(): never { throw new Error('User read unavailable') }

function page(data: Json) {
  const pageToken = typeof data.page_token === 'string' && data.page_token || undefined
  return { hasMore: data.has_more === true, pageToken }
}

function launch(args: string[]) {
  const { HOME, PATH, LANG, TMPDIR } = process.env
  return spawn('lark-cli', args, {
    shell: false, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    env: { HOME, PATH, LANG, TMPDIR }
  })
}

/** Only paging parameters may appear in argv. Queries, filters and IDs always travel over stdin. */
export class LarkCliUserReadBroker implements UserReadBroker {
  constructor(private readonly start: (args: string[]) => ChildProcessWithoutNullStreams = launch) {}

  private async call(op: keyof typeof endpoints, input: Json, signal: AbortSignal, expected?: string, pageToken?: string) {
    signal.throwIfAborted()
    const [method, path] = endpoints[op]
    const result = await new Promise<Json>((resolve, reject) => {
      // The CLI accepts only one stdin stream. Search uses it for the entire request body.
      const args = ['api', method, path, '--as', 'user']
      if (op === 'search') args.push('--params', JSON.stringify({ page_size: 20, page_token: pageToken }), '--data', '-')
      else args.push('--params', '-')
      const child = this.start(args)
      let stdout = '', stderr = '', done = false
      const finish = () => {
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
      }
      const abort = () => {
        if (done) return
        finish()
        // The npm launcher synchronously waits for a native child. Stop its whole process group.
        try {
          if (this.start === launch && process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch { child.kill('SIGKILL') }
        reject(new Error('User read interrupted'))
      }
      const timer = setTimeout(abort, op === 'list' ? 15_000 : 10_000)
      signal.addEventListener('abort', abort, { once: true })
      child.on('error', abort)
      child.stdin.on('error', abort)
      child.stdout.setEncoding('utf8')
      child.stdout.on('error', abort)
      child.stdout.on('data', chunk => {
        stdout += chunk
        if (stdout.length > 8_000_000) abort()
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('error', abort)
      child.stderr.on('data', chunk => {
        stderr += chunk
        if (stderr.length > 64_000) abort()
      })
      child.on('close', code => {
        if (done) return
        finish()
        try {
          const body = object(JSON.parse(code === 0 ? stdout : stderr))
          const error = object(body.error)
          checkRateLimit(error.status, error.code ?? body.code, error.headers ?? body.headers)
          if (code !== 0 || body.ok !== true || body.identity !== 'user') invalid()
          resolve(body)
        } catch (e) {
          reject(e instanceof SyntaxError ? new Error('Invalid user read response') : e)
        }
      })
      if (signal.aborted) return abort()
      child.stdin.write(JSON.stringify(input))
      child.stdin.end()
    })
    signal.throwIfAborted()
    // identity=user is a token kind, never proof of which account owns it.
    const selfId = object(result.meta).user_open_id ?? result.user_open_id
    if (typeof selfId !== 'string' || !/^ou_[\w-]+$/.test(selfId) || (expected && expected !== selfId)) {
      throw new AccountMismatch('Unverified CLI user')
    }
    return { selfId, data: object(result.data) }
  }

  private filter(scope: UserScope, rows: LarkMessageItem[]) {
    scope.check()
    return rows.filter(row => {
      if (row.chatId && row.chatId === scope.chatId) return true
      if (row.chatId) scope.foreign()
      return false
    })
  }

  async list(scope: UserScope, params: HistoryParams) {
    scope.check()
    if (params.container.type !== 'chat' || params.container.chatId !== scope.chatId) invalid()
    const { data } = await this.call('list', historyQueryParams(params), scope.signal, scope.selfId)
    if (!Array.isArray(data.items)) invalid()
    return { ...page(data), items: this.filter(scope, parseRawMessageItems(data.items)) }
  }

  private async byId(ids: string[], signal: AbortSignal, selfId: string) {
    if (!ids.length || ids.length > 50 || ids.some(id => !/^om_[\w-]{1,120}$/.test(id))) invalid()
    const { data } = await this.call('mget', { message_ids: ids }, signal, selfId)
    if (!Array.isArray(data.items)) invalid()
    return parseRawMessageItems(data.items).filter(row => ids.includes(row.messageId))
  }

  async mget(scope: UserScope, ids: string[]) {
    scope.check()
    return this.filter(scope, await this.byId(ids, scope.signal, scope.selfId))
  }

  private async find(p: SearchPage, signal: AbortSignal, scope?: UserScope) {
    scope?.check()
    const { data, selfId } = await this.call('search', {
      query: p.query,
      filter: {
        chat_type: 'group', chat_ids: scope ? [scope.chatId] : undefined,
        from_ids: p.sender ? [p.sender] : undefined,
        time_range: { start_time: new Date(p.since).toISOString(), end_time: new Date(p.until).toISOString() }
      }
    }, signal, scope?.selfId, p.pageToken)
    scope?.check()
    const hits = data.items ?? data.message_ids
    if (!Array.isArray(hits) || hits.length > 20) invalid()
    const ids = hits.map(hit => typeof hit === 'string' ? hit : object(hit).message_id)
    if (ids.some(id => typeof id !== 'string')) invalid()
    const items = !ids.length ? [] : await this.byId(ids as string[], signal, selfId)
    return { ...page(data), items, selfId, expectedCount: new Set(ids).size }
  }

  async search(scope: UserScope, params: SearchPage) {
    const { items, hasMore, pageToken } = await this.find(params, scope.signal, scope)
    return { items: this.filter(scope, items), hasMore, pageToken }
  }

  async chats(query: string, signal: AbortSignal, pageToken?: string) {
    const { data } = await this.call('chats', { query, page_token: pageToken, page_size: 20 }, signal)
    if (!Array.isArray(data.items)) invalid()
    return { ...page(data), ids: data.items.map(row => object(row).chat_id).filter(isGroupChatId) }
  }

  async proofGroups({ code, issued, expires }: BindingProof, signal: AbortSignal) {
    if (!/^[a-f0-9]{24}$/.test(code) || expires - issued !== 120_000) invalid()
    const result = await this.find({ query: code, since: issued, until: expires }, signal)
    // Incomplete evidence cannot prove uniqueness.
    if (result.hasMore || result.pageToken || new Set(result.items.map(i => i.messageId)).size !== result.expectedCount) invalid()
    const ids = new Set<string>()
    for (const row of result.items) {
      if (!isGroupChatId(row.chatId)) invalid()
      if (row.deleted || row.msgType !== 'text' || row.senderType !== 'user' || row.senderId !== result.selfId ||
          row.createTimeMs < issued || row.createTimeMs >= expires) continue
      let text: unknown
      try { text = object(JSON.parse(row.content)).text } catch { invalid() }
      if (text === code) ids.add(row.chatId)
    }
    return { selfId: result.selfId, ids: [...ids] }
  }
}
