import { assert, test } from 'orca/testing'
import type { CallbackOutcome } from '../bot/callback-server'
import { OwnerReads, type ReadScope } from './owner-reads'
import { RateLimited } from './rate-limit'
import { redactSecrets } from './redact'
import type { LarkMessageItem } from './types'
import type { UserReadBroker } from './user-read-broker'

function harness(pollMs?: number) {
  let clock = 1_800_000_000_000
  const ctrl = new AbortController()
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected broker operation') }
  const broker: UserReadBroker = { search: unexpected, mget: unexpected, chats: unexpected, proofGroups: unexpected, list: unexpected }
  const reads = new OwnerReads(broker, () => clock, pollMs)
  const s: ReadScope = {
    key: 'scope', chatId: 'oc_current', selfId: 'ou_owner', requestId: 'r', signal: ctrl.signal,
    deadline: clock + 3_600_000, trigger: clock, check: () => ctrl.signal.throwIfAborted(),
    list: unexpected, get: unexpected, foreign: () => {}, redact: text => redactSecrets(text)
  }
  const row = (n: number, body: string): LarkMessageItem => ({
    chatId: s.chatId, senderId: 'ou_' + (n % 2), messageId: 'om_' + n, createTimeMs: s.trigger - n,
    msgType: 'text', content: JSON.stringify({ text: body })
  })
  return { reads, s, row, broker, ctrl, advance: (ms: number) => { clock += ms } }
}

test('5,000 long messages fit in ten fenced slices, deduplicated and redacted before shortening', async () => {
  const { reads, s, row, advance } = harness()
  let pages = 0
  const long = 'z'.repeat(30_000)
  s.list = async params => {
    assert.equal(params.pageToken, pages === 0 ? undefined : 'p' + pages)
    assert.equal(params.pageSize, 50)
    const items = Array.from({ length: 50 }, (_, i) => {
      const n = 1 + 50 * pages + i
      return row(n, n + ' token=CANARY' + long + ' tail')
    })
    advance(110)
    return { items, hasMore: true, pageToken: 'p' + ++pages }
  }
  try {
    let result = await reads.digest(s, { mode: 'digest' })
    assert.equal(result.fetched, 5000)
    assert.equal(result.shown, 5000)
    assert.equal(result.shortened, 5000)
    assert.equal(result.covered_from, s.trigger - 5000)
    assert.equal(result.covered_to, s.trigger - 1)
    assert.equal(result.complete, true)
    assert.equal(pages, 100)
    assert.ok(result.next_cursor)
    const replay = result.next_cursor
    assert.equal((await reads.digest({ ...s, key: 'other' }, { cursor: replay })).code, 'forbidden')
    const slices: string[] = []
    for (;;) {
      const text = result.text!
      assert.ok(text.length <= 16_000)
      assert.ok(!text.includes('CANARY'))
      slices.push(text)
      if (!result.next_cursor) break
      result = await reads.digest(s, { cursor: result.next_cursor })
    }
    assert.ok(slices.length <= 10 && slices.join('').length <= 160_000)
    assert.ok(slices[0].includes('5000 token='))
    assert.ok(slices.at(-1)!.includes(' 1 token='))
    assert.equal((await reads.digest(s, { cursor: replay })).code, 'forbidden')
  } finally { reads.revoke() }
})

test('polling is bounded, concurrent digests are rejected, and only one copy of repeated text survives', async () => {
  const { reads, s, row } = harness(5)
  let finish!: () => void
  s.list = async () => {
    await new Promise<void>(resolve => { finish = resolve })
    return { items: [
      row(1, 'newest'), row(3, 'same'), row(3, 'same'), row(5, 'same'),
      { ...row(7, 'hidden'), deleted: true }, { ...row(8, 'hidden'), msgType: 'sticker' },
      { ...row(9, 'hidden'), msgType: 'system' }, { ...row(10, 'hidden'), chatId: undefined }
    ], hasMore: false }
  }
  try {
    const waiting = await reads.digest(s, {})
    assert.equal(waiting.status, 'collecting')
    assert.equal((await reads.digest(s, {})).code, 'unavailable')
    finish()
    const result = await reads.digest(s, { cursor: waiting.cursor })
    assert.equal(result.shown, 3)
    assert.match(result.text!, /same x2 \| newest/)
    assert.ok(!result.text!.includes('hidden'))
  } finally { reads.revoke() }
})

test('digest abort, revocation and rate limit discard state without blind retries', async () => {
  const { reads, s, ctrl, advance } = harness(10)
  let calls = 0
  s.list = async () => { calls++; throw new RateLimited(30) }
  try {
    const result = await reads.digest(s, {})
    assert.equal(result.retryAfterSec, 30)
    assert.equal(calls, 1)
    const waiting = await reads.digest(s, {})
    assert.equal(waiting.status, 'collecting')
    assert.equal(calls, 1)
    reads.revoke()
    assert.equal((await reads.digest(s, { cursor: waiting.cursor })).code, 'forbidden')
    advance(31_000)
    let killed = false
    s.list = (_, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { killed = true; reject(new Error()) })
    })
    const pending = reads.digest(s, {}).catch((): CallbackOutcome => ({ ok: false }))
    ctrl.abort()
    assert.equal((await pending).ok, false)
    assert.equal(killed, true)
  } finally { reads.revoke() }
})

test('expired and evicted handles refuse before I/O', async () => {
  const { reads, s, broker, row, advance } = harness()
  let searches = 0
  broker.search = async () => {
    searches++
    return { items: Array.from({ length: 20 }, (_, i) => row(i + 1, 'match')), hasMore: true, pageToken: 'token' }
  }
  const first = await reads.search(s, { requestId: 'r', query: 'match' })
  for (let n = 0; n < 13; n++) {
    await reads.search({ ...s, key: 'other' + n, requestId: 'other' + n }, { requestId: 'other' + n, query: 'match' })
  }
  assert.equal((await reads.around(s, { around: first.matches![0].around })).code, 'forbidden')
  const last = await reads.search(s, { requestId: 'r', query: 'match' })
  advance(600_000)
  assert.equal((await reads.search(s, { requestId: 'r', query: 'match', cursor: last.next_cursor })).code, 'forbidden')
  assert.equal((await reads.around(s, { around: last.matches![0].around })).code, 'forbidden')
  assert.equal(searches, 15)
})
