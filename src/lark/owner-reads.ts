import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { CallbackOutcome, ChatHistoryInput, ChatSearchInput } from '../bot/callback-server'
import { describeMessageContent, replaceMentionKeys, truncateRunes } from './message-content'
import { neutralizeReferenceText, UNTRUSTED_CONTEXT_CLOSE, UNTRUSTED_CONTEXT_OPEN } from './message-context'
import { RateLimited } from './rate-limit'
import type { HistoryParams, LarkMessageItem, LarkMessagePage } from './types'
import type { UserReadBroker, UserScope } from './user-read-broker'

export const denied: CallbackOutcome = { ok: false, code: 'forbidden', message: 'A live authorized Owner group request is required.' }
export const invalid: CallbackOutcome = { ok: false, code: 'invalid_params' }
const ttl = 600_000
const digestSize = 16_000
const threadPageCap = 8

export interface ReadScope extends UserScope {
  key: string
  requestId: string
  deadline: number
  trigger: number
  triggerId?: string
  threadId?: string
  redact(text: string): string
  list(params: HistoryParams, signal: AbortSignal): Promise<LarkMessagePage>
  get(id: string, signal: AbortSignal): Promise<LarkMessageItem[]>
}

function visible(s: ReadScope, i: LarkMessageItem, since = 0, until = s.trigger) {
  return !!i.chatId && i.chatId === s.chatId && !!i.messageId && i.messageId !== s.triggerId &&
    (!s.threadId || s.threadId === i.threadId) && !i.upperMessageId && !i.deleted &&
    i.msgType !== 'system' && i.createTimeMs > 0 && i.createTimeMs >= since && i.createTimeMs < until
}

function content(s: ReadScope, row: LarkMessageItem) {
  const text = replaceMentionKeys(describeMessageContent(row.msgType, row.content), row.mentions)
  return neutralizeReferenceText(s.redact(text)).replace(/\s+/g, ' ').trim()
}

function hash(text: string) { return createHash('sha256').update(text).digest('hex') }
function sender(row: LarkMessageItem) { return 'U' + hash(row.senderId || row.messageId).slice(0, 8) }
function frame(lines: string[]) { return [UNTRUSTED_CONTEXT_OPEN, ...lines, UNTRUSTED_CONTEXT_CLOSE].join('\n') }

function windowFor(s: ReadScope, p: ChatHistoryInput | ChatSearchInput) {
  const since = p.since ?? 0
  const until = Math.min(s.trigger, p.until ?? s.trigger)
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since >= until) return
  return { since, until }
}

type Handle = { kind: 'around'; id: string; time: number } | { kind: 'search'; token: string; filter: string }
interface CompactRow { time: number; sender: string; text: string; digest: string; clipped: boolean }

/** Bound retained text even while collecting. Compare the full redacted value before folding. */
function shorten(text: string, max: number) {
  if (text.length <= max) return text
  // Detach the retained prefix from the potentially very large source string.
  return Buffer.from(text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')).toString('utf8') + '…'
}

function compact(rows: CompactRow[]) {
  rows.sort((a, b) => a.time - b.time)
  const groups: Array<{ sender: string; text: string; repeats: number; digest: string; clipped: boolean }> = []
  for (const row of rows) {
    const last = groups.at(-1)
    if (last && row.sender === last.sender && row.digest === last.digest) last.repeats++
    else groups.push({ ...row, repeats: 1 })
  }
  const slices: string[] = []
  let shortened = 0
  const total = groups.reduce((sum, group) => sum + group.text.length + 20, 0)
  const perSlice = Math.max(1, Math.ceil(groups.length / Math.min(10, Math.max(1, Math.ceil(total / 15_700)))))
  // Use the entire budget for short transcripts, while reserving room for every remaining row.
  for (let i = 0; i < groups.length;) {
    const lines: string[] = []
    let left = digestSize - frame([]).length
    let previous: string | undefined
    const end = Math.min(groups.length, i + perSlice)
    while (i < end) {
      const group = groups[i]
      const prefix = group.sender === previous ? ' | ' : group.sender + ' '
      const suffix = group.repeats > 1 ? ' x' + group.repeats : ''
      const budget = Math.floor(left / (end - i)) - prefix.length - suffix.length - 1
      const text = shorten(group.text, budget)
      if (group.clipped || text !== group.text) shortened += group.repeats
      const line = prefix + text + suffix
      if (previous === group.sender) lines[lines.length - 1] += line
      else lines.push(line)
      previous = group.sender
      left -= line.length + 1
      i++
    }
    slices.push(frame(lines))
  }
  return { shortened, slices: slices.length ? slices : [frame([])] }
}

interface Digest {
  key: string
  cursor: string
  abort: AbortController
  timer: ReturnType<typeof setInterval>
  pending?: Promise<void>
  expires: number
  busy: boolean
  requested: number
  fetched: number
  since: number
  until: number
  slices: string[]
  result?: CallbackOutcome
}

export class OwnerReads {
  // One instance per bridge. Only the single digest may hold redacted text between tool calls.
  private readonly handles = new Map<string, { key: string; expires: number; value: Handle }>()
  private readonly calls = new Map<string, { count: number; expires: number }>()
  private job?: Digest
  private nextPageAt = 0

  constructor(private readonly broker: UserReadBroker, private readonly now: () => number, private readonly pollMs = 16_000) {}

  revoke() {
    this.handles.clear()
    if (this.job) this.discard(this.job)
  }

  private save(s: ReadScope, value: Handle) {
    const id = randomUUID()
    if (this.handles.size >= 256) this.handles.delete(this.handles.keys().next().value!)
    this.handles.set(id, { key: s.key, value, expires: Math.min(s.deadline, this.now() + ttl) })
    return id
  }

  private load(s: ReadScope, id: string) {
    const h = this.handles.get(id)
    if (h && h.key === s.key && this.now() < h.expires) return h.value
  }

  async search(s: ReadScope, input: ChatSearchInput): Promise<CallbackOutcome> {
    const query = (input.query ?? '').trim()
    const range = windowFor(s, input)
    if (!range || (!query && !input.sender) || Array.from(input.query ?? '').length > 100 ||
        (input.sender !== undefined && !/^ou_[\w-]{1,128}$/.test(input.sender))) return invalid
    const filter = hash(JSON.stringify([query, input.sender, range]))
    const h = input.cursor ? this.load(s, input.cursor) : undefined
    if (input.cursor !== undefined && (h?.kind !== 'search' || h.filter !== filter)) return denied
    for (const [key, record] of this.calls) if (record.expires <= this.now()) this.calls.delete(key)
    const counter = this.calls.get(s.requestId) ?? { count: 0, expires: s.deadline }
    if (counter.count >= 10) return { ...denied, stop_reason: 'call_limit' }
    this.calls.set(s.requestId, counter)
    counter.count++
    if (input.cursor) this.handles.delete(input.cursor)
    s.check()
    if (s.triggerId) {
      const trigger = await this.broker.mget(s, [s.triggerId])
      s.check()
      if (!trigger.some(i => i.messageId === s.triggerId && i.chatId === s.chatId &&
          !i.deleted && i.senderType === 'user' && i.senderId === s.selfId)) return denied
    }
    const page = await this.broker.search(s, {
      query, ...range, sender: input.sender, pageToken: h?.kind === 'search' ? h.token : undefined
    })
    s.check()
    const terms = query.toLowerCase().split(/\s+/)
    const lines: string[] = []
    const matches: NonNullable<CallbackOutcome['matches']> = []
    const seen = new Set<string>()
    for (const row of page.items) {
      if (row.chatId && row.chatId !== s.chatId) s.foreign()
      if (!visible(s, row, range.since, range.until) || seen.has(row.messageId) ||
          (input.sender && row.senderId !== input.sender)) continue
      const clean = content(s, row)
      if (!clean || !terms.every(term => clean.toLowerCase().includes(term))) continue
      seen.add(row.messageId)
      const sender_ref = sender(row)
      lines.push(sender_ref + ' ' + truncateRunes(clean, 550))
      matches.push({ sender_ref, create_time: row.createTimeMs,
        around: this.save(s, { kind: 'around', id: row.messageId, time: row.createTimeMs }) })
      if (matches.length >= 20) break
    }
    s.check()
    const next = page.hasMore && page.pageToken && counter.count < 10 && (h?.kind !== 'search' || h.token !== page.pageToken)
      ? this.save(s, { kind: 'search', token: page.pageToken, filter }) : undefined
    return {
      ok: true, text: frame(lines), matches, next_cursor: next, complete: !page.hasMore,
      stop_reason: !page.hasMore ? 'end' : next ? 'page' : counter.count >= 10 ? 'call_limit' : 'invalid_page'
    }
  }

  /** Thread containers ignore time filters. Only a contiguous descending scan proves adjacency. */
  private async threadWindow(s: ReadScope, threadId: string, anchor: LarkMessageItem, limit: number) {
    const rows = new Map<string, LarkMessageItem>()
    const tokens = new Set<string>()
    let pageToken: string | undefined
    let anchorIndex = -1
    for (let n = 0; n < threadPageCap; n++) {
      s.check()
      const page = await s.list({
        container: { type: 'thread', threadId }, pageToken, pageSize: 50, sortType: 'ByCreateTimeDesc'
      }, s.signal)
      s.check()
      for (const row of page.items) {
        if (!visible(s, row) || rows.has(row.messageId)) continue
        if (row.messageId === anchor.messageId) {
          if (row.createTimeMs !== anchor.createTimeMs) return
          anchorIndex = rows.size
        }
        rows.set(row.messageId, row)
      }
      // Near the newest end, use more older rows to fill the requested window.
      if (anchorIndex >= 0 && rows.size >= Math.max(limit, anchorIndex + 1 + Math.floor(limit / 2))) break
      if (!page.hasMore || !page.pageToken || tokens.has(page.pageToken)) break
      pageToken = page.pageToken
      tokens.add(pageToken)
    }
    if (anchorIndex >= 0) return [...rows.values()].reverse()
  }

  private async chatWindow(s: ReadScope, anchor: LarkMessageItem) {
    const second = Math.floor(anchor.createTimeMs / 1000)
    const rows = new Map([[anchor.messageId, anchor]])
    // Both directions include the anchor second. Deduplicate by ID and sort by the original ms.
    for (const older of [true, false]) {
      s.check()
      const page = await s.list({
        container: { type: 'chat', chatId: s.chatId },
        pageSize: 50, sortType: older ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
        startTimeSec: older ? undefined : second,
        endTimeSec: older ? second : Math.floor((s.trigger - 1) / 1000)
      }, s.signal)
      s.check()
      for (const row of page.items) if (visible(s, row) && !rows.has(row.messageId)) rows.set(row.messageId, row)
    }
    return [...rows.values()].sort((a, b) => a.createTimeMs - b.createTimeMs || a.messageId.localeCompare(b.messageId))
  }

  async around(s: ReadScope, p: ChatHistoryInput): Promise<CallbackOutcome> {
    const h = p.around && this.load(s, p.around)
    if (p.around !== undefined && (!h || h.kind !== 'around')) return denied
    const id = h && h.kind === 'around' ? h.id : p.aroundMessageId
    if (!id || !/^om_[\w-]{1,120}$/.test(id)) return invalid
    const limit = p.limit ?? 20
    s.check()
    const anchor = (await s.get(id, s.signal)).find(i => i.messageId === id && visible(s, i))
    s.check()
    if (!anchor || (h && h.kind === 'around' && h.time !== anchor.createTimeMs)) return denied
    const sorted = s.threadId ? await this.threadWindow(s, s.threadId, anchor, limit) : await this.chatWindow(s, anchor)
    s.check()
    if (!sorted) return { ok: false, code: 'unavailable', message: 'Could not locate the anchor in the bounded thread scan.' }
    const index = sorted.findIndex(row => row.messageId === id)
    const start = Math.max(0, Math.min(sorted.length - limit, index - Math.floor(limit / 2)))
    const lines = sorted.slice(start, start + limit).map(row =>
      row.createTimeMs + ' ' + sender(row) + ' ' + truncateRunes(content(s, row), 280))
    return { ok: true, text: frame(lines), count: lines.length }
  }

  private discard(job: Digest) {
    if (this.job === job) this.job = undefined
    clearInterval(job.timer)
    job.abort.abort()
    job.slices.length = 0
  }

  private async collect(s: ReadScope, job: Digest) {
    const signal = AbortSignal.any([s.signal, job.abort.signal])
    const rows: CompactRow[] = []
    const ids = new Set<string>()
    const tokens = new Set<string>()
    let pageToken: string | undefined
    let hasMore = true
    let stopReason = 'page_limit'
    let retryAfterSec: number | undefined
    for (let n = 0; n < 100; n++) {
      const wait = this.nextPageAt - this.now()
      if (wait > 0) await delay(wait, undefined, { signal })
      signal.throwIfAborted()
      s.check()
      this.nextPageAt = this.now() + 101
      let page: LarkMessagePage
      try {
        page = await s.list({
          container: s.threadId ? { type: 'thread', threadId: s.threadId } : { type: 'chat', chatId: s.chatId },
          pageSize: 50, pageToken, startTimeSec: Math.floor(job.since / 1000),
          endTimeSec: Math.floor((job.until - 1) / 1000)
        }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
      } catch (error) {
        if (!(error instanceof RateLimited)) throw error
        retryAfterSec = error.retryAfterSec ?? 1
        this.nextPageAt = this.now() + retryAfterSec * 1000
        stopReason = 'rate_limited'
        if (!job.fetched) {
          job.result = { ok: false, code: 'unavailable', retryAfterSec, stop_reason: stopReason }
          return
        }
        break
      }
      signal.throwIfAborted()
      s.check()
      hasMore = page.hasMore
      for (const row of page.items.slice(0, 50)) {
        if (!row.chatId || row.chatId !== s.chatId) {
          if (row.chatId) s.foreign()
          continue
        }
        if (!row.messageId || ids.has(row.messageId) || row.createTimeMs < job.since ||
            row.createTimeMs >= job.until || row.messageId === s.triggerId) continue
        // Even the final upstream page can contain additional in-range messages.
        if (job.fetched === job.requested) { hasMore = true; break }
        ids.add(row.messageId)
        job.fetched++
        if (visible(s, row, job.since, job.until) && !['sticker','emotion'].includes(row.msgType)) {
          const text = content(s, row)
          if (text) rows.push({ time: row.createTimeMs, sender: sender(row), text: shorten(text, 2000),
            digest: hash(text), clipped: text.length > 2000 })
        }
      }
      if (!hasMore) { stopReason = 'end'; break }
      if (job.fetched === job.requested) { stopReason = 'count_limit'; break }
      if (!page.pageToken || tokens.has(page.pageToken)) { stopReason = 'invalid_page'; break }
      pageToken = page.pageToken
      tokens.add(pageToken)
    }
    s.check()
    const { slices, shortened } = compact(rows)
    job.slices = slices
    job.result = { ok: true, status: 'ready', requested: job.requested, fetched: job.fetched, shown: rows.length,
      shortened, covered_from: rows[0]?.time, covered_to: rows.at(-1)?.time, threads_not_expanded: !s.threadId,
      complete: !hasMore, has_more: hasMore, stop_reason: stopReason, retryAfterSec }
  }

  async digest(s: ReadScope, p: ChatHistoryInput): Promise<CallbackOutcome> {
    let job = this.job
    if (p.cursor !== undefined) {
      if (!job || job.key !== s.key || job.cursor !== p.cursor) return denied
      if (this.now() >= job.expires) { this.discard(job); return denied }
      if ((p.count !== undefined && p.count !== job.requested) ||
          (p.since !== undefined && job.since !== p.since) ||
          (p.until !== undefined && job.until !== Math.min(s.trigger, p.until))) return invalid
    } else {
      const requested = p.count ?? 5000
      const range = windowFor(s, p)
      if (!range || !Number.isInteger(requested) || requested < 1 || requested > 5000) return invalid
      if (job) return { ok: false, code: 'unavailable', message: 'Another digest is active.' }
      const expires = this.now() + ttl
      const timer = setInterval(() => {
        try {
          s.check()
          if (this.now() >= expires) this.discard(current)
        } catch { this.discard(current) }
      }, 500)
      const current: Digest = { expires, key: s.key, cursor: randomUUID(), requested, fetched: 0, ...range,
        slices: [], busy: false, abort: new AbortController(), timer }
      this.job = job = current
      current.pending = this.collect(s, current).catch(() => {
        current.result = { ok: false, code: 'lookup_failed' }
      })
    }
    if (job.busy) return { ok: false, code: 'unavailable' }
    job.busy = true
    const cancel = () => this.discard(job)
    const budget = new AbortController()
    s.signal.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([job.pending, delay(this.pollMs, undefined, { signal: budget.signal })])
      s.check()
      if (job.abort.signal.aborted || this.now() >= job.expires) { this.discard(job); return denied }
      if (!job.result) return { ok: true, status: 'collecting', fetched: job.fetched, cursor: job.cursor }
      const text = job.slices.shift()
      const next_cursor = job.slices.length ? randomUUID() : undefined
      if (next_cursor) job.cursor = next_cursor
      if (!next_cursor) this.discard(job)
      return { ...job.result, text, next_cursor }
    } catch (error) {
      this.discard(job)
      throw error
    } finally {
      s.signal.removeEventListener('abort', cancel)
      budget.abort()
      job.busy = false
    }
  }
}
