import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isGroupChatId } from '../guard'
import { historyQueryParams, parseRawMessageItems } from './message-content'
import { checkRateLimit } from './rate-limit'
import type { HistoryParams, LarkMessageItem, LarkMessagePage } from './types'

const endpoints = {
  self: ['GET', '/open-apis/authen/v1/user_info'],
  search: ['POST', '/open-apis/im/v1/messages/search'],
  list: ['GET', '/open-apis/im/v1/messages'],
  mget: ['GET', '/open-apis/im/v1/messages/mget'],
  chats: ['GET', '/open-apis/im/v1/chats/search']
} as const

export interface UserScope {
  /** Personal Web capability. Its CLI identity must never come from the page cache. */
  binding?: string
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
  verifyUser(expected: string, signal: AbortSignal): Promise<void>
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
export class SearchParametersRejected extends Error {}

function invalid(): never { throw new Error('User read unavailable') }

// Feishu rejects fractional seconds (99992402). Round outwards for discovery only.
// Proof and scoped reads enforce their original millisecond bounds after hydration.
function searchTimeRange(since: number, until: number) {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')
  return { start_time: iso(Math.floor(since / 1000)), end_time: iso(Math.ceil(until / 1000)) }
}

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
  private identity?: { id: string; expires: number }

  constructor(private readonly start: (args: string[]) => ChildProcessWithoutNullStreams = launch,
              private readonly now: () => number = Date.now) {}

  private async request(op: keyof typeof endpoints, input: Json, signal: AbortSignal, pageToken?: string) {
    signal.throwIfAborted()
    const [method, path] = endpoints[op]
    const result = await new Promise<Json>((resolve, reject) => {
      // The CLI accepts only one stdin stream. Search uses it for the entire request body.
      const args = ['api', method, path, '--as', 'user']
      if (op === 'search') args.push('--params', JSON.stringify({ page_size: 20, page_token: pageToken }), '--data', '-')
      else if (op !== 'self') args.push('--params', '-')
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
          if (op === 'search' && error.code === 99992402) throw new SearchParametersRejected()
          if (code !== 0 || body.ok !== true || body.identity !== 'user') invalid()
          resolve(body)
        } catch (e) {
          reject(e instanceof SyntaxError ? new Error('Invalid user read response') : e)
        }
      })
      if (signal.aborted) return abort()
      if (op !== 'self') child.stdin.write(JSON.stringify(input))
      child.stdin.end()
    })
    signal.throwIfAborted()
    if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) invalid()
    return object(result.data)
  }

  private async liveUser(signal: AbortSignal) {
    const { open_id } = await this.request('self', {}, signal)
    if (typeof open_id !== 'string' || !/^ou_[\w-]{1,128}$/.test(open_id)) throw new AccountMismatch('Unverified CLI user')
    return open_id
  }

  async verifyUser(expected: string, signal: AbortSignal) {
    this.identity = undefined
    if (await this.liveUser(signal) !== expected) throw new AccountMismatch('Unverified CLI user')
  }

  private async call(op: Exclude<keyof typeof endpoints, 'self'>, input: Json, signal: AbortSignal,
                     scope?: UserScope, pageToken?: string, expected = scope?.selfId) {
    try {
      signal.throwIfAborted()
      // identity=user is a token kind. Only user_info identifies the account.
      // Refresh on every Personal Web operation, including proof discovery and hydration.
      let selfId = this.identity?.id
      if (!this.identity || this.now() >= this.identity.expires || scope?.binding || (!scope && op !== 'chats')) {
        selfId = await this.liveUser(signal)
        this.identity = { id: selfId, expires: this.now() + 10_000 }
      }
      if (!selfId || (expected !== undefined && expected !== selfId)) throw new AccountMismatch('Unverified CLI user')
      scope?.check()
      const data = await this.request(op, input, signal, pageToken)
      if (op === 'search' && data.items == null) {
        data.items = []
        if (data.has_more === undefined) data.has_more = false
      }
      if (!Array.isArray(data.items)) invalid()
      // Check before parsing or filtering by message ID, which can discard a foreign row.
      if (scope?.binding) {
        for (const item of data.items) {
          const row = op === 'search' ? object(object(item).meta_data) : object(item)
          if (row.chat_id && row.chat_id !== scope.chatId) {
            scope.foreign()
            invalid()
          }
        }
      }
      return { selfId, data, items: data.items as unknown[] }
    } catch (error) {
      this.identity = undefined
      throw error
    }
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
    const { data, items } = await this.call('list', historyQueryParams(params), scope.signal, scope)
    return { ...page(data), items: this.filter(scope, parseRawMessageItems(items)) }
  }

  private async byId(ids: string[], signal: AbortSignal, selfId: string, scope?: UserScope) {
    if (!ids.length || ids.length > 50 || ids.some(id => !/^om_[\w-]{1,120}$/.test(id))) invalid()
    const { items } = await this.call('mget', { message_ids: ids }, signal, scope, undefined, selfId)
    return parseRawMessageItems(items).filter(row => ids.includes(row.messageId))
  }

  async mget(scope: UserScope, ids: string[]) {
    scope.check()
    return this.filter(scope, await this.byId(ids, scope.signal, scope.selfId, scope))
  }

  private async find(p: SearchPage, signal: AbortSignal, scope?: UserScope) {
    scope?.check()
    const { data, selfId, items: hits } = await this.call('search', {
      query: p.query,
      filter: {
        chat_type: 'group', chat_ids: scope ? [scope.chatId] : undefined,
        from_ids: p.sender ? [p.sender] : undefined,
        time_range: searchTimeRange(p.since, p.until)
      }
    }, signal, scope, p.pageToken)
    scope?.check()
    if (hits.length > 20 || typeof data.has_more !== 'boolean') invalid()
    // Search returns display snippets and an opaque hit id. Hydrate only verified message IDs.
    const groups = new Map<string, string>()
    for (const hit of hits) {
      const { message_id: id, chat_id: chat, is_p2p_chat } = object(object(hit).meta_data)
      if (scope && chat && chat !== scope.chatId) scope.foreign()
      if (!isGroupChatId(chat) || (scope && chat !== scope.chatId) || is_p2p_chat !== false ||
          typeof id !== 'string' || !/^om_[\w-]{1,120}$/.test(id)) {
        if (!scope) invalid() // Unverifiable proof candidates cannot establish uniqueness.
        continue
      }
      if (groups.has(id) && groups.get(id) !== chat) invalid()
      groups.set(id, chat)
    }
    scope?.check()
    const items = groups.size ? await this.byId([...groups.keys()], signal, selfId, scope) : []
    if (!scope && items.some(row => groups.get(row.messageId) !== row.chatId)) invalid()
    return { ...page(data), items, selfId, expectedCount: groups.size }
  }

  async search(scope: UserScope, params: SearchPage) {
    const { items, hasMore, pageToken } = await this.find(params, scope.signal, scope)
    return { items: this.filter(scope, items), hasMore, pageToken }
  }

  async chats(query: string, signal: AbortSignal, pageToken?: string) {
    const { data, items } = await this.call('chats', { query, page_token: pageToken, page_size: 20 }, signal)
    return { ...page(data), ids: items.map(row => object(row).chat_id).filter(isGroupChatId) }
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
