import assert from 'node:assert/strict'
import { test } from 'node:test'
import { postCallback } from '../scripts/mcp-bridge.mjs'

const runtime = { callbackUrl: 'http://localhost.invalid', token: 'test-only' }
const route = '/callback/notify'

// Fire the deadline manually, and check that finally clears the exact handle it scheduled.
function deadline(t, ms) {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => ({}))
  const clear = t.mock.method(globalThis, 'clearTimeout', () => {})
  t.after(() => {
    assert.equal(schedule.mock.callCount(), 1)
    assert.equal(schedule.mock.calls[0].arguments[1], ms)
    assert.equal(clear.mock.callCount(), 1)
    assert.equal(clear.mock.calls[0].arguments[0], schedule.mock.calls[0].result)
  })
  return () => {
    assert.equal(clear.mock.callCount(), 0, 'deadline cleared before response settled')
    schedule.mock.calls[0].arguments[0]()
  }
}

function untilAborted(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

test('callback uses global fetch and clears its default deadline after reading the response', async (t) => {
  deadline(t, 30_000)
  const outer = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, runtime.callbackUrl + route)
    assert.equal(options.method, 'POST')
    assert.equal(options.body, '{}')
    assert.notEqual(options.signal, outer.signal)
    return { ok: true, text: async () => 'done' }
  })
  assert.deepEqual(await postCallback(runtime, route, {}, outer.signal), { ok: true, text: 'done' })
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(outer.signal.aborted, false)
})

for (const stage of ['headers', 'body']) {
  test(`a stalled callback (${stage}) times out once without cancelling its caller`, { timeout: 2000 }, async (t) => {
    const expire = deadline(t, 5)
    const outer = new AbortController()
    const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
      if (stage === 'headers') return untilAborted(signal)
      return { ok: true, text: () => untilAborted(signal) }
    })
    const result = postCallback(runtime, route, { text: 'body-canary' }, outer.signal, 5)
    await Promise.resolve() // Allow the response body read to start.
    expire()
    assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true)
    await assert.rejects(result, {
      message: 'Local bridge callback timed out after 5ms. Delivery is unknown. Check before retrying.'
    })
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(outer.signal.aborted, false)
  })
}

test('caller cancellation aborts the callback and clears the pending deadline', { timeout: 2000 }, async (t) => {
  deadline(t, 5)
  const outer = new AbortController()
  t.mock.method(globalThis, 'fetch', (_, { signal }) => untilAborted(signal))
  const result = postCallback(runtime, route, {}, outer.signal, 5)
  outer.abort()
  await assert.rejects(result, { name: 'AbortError' })
})

test('an already cancelled caller starts neither a timer nor a POST', async (t) => {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => ({}))
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected POST'))
  await assert.rejects(postCallback(runtime, route, {}, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(schedule.mock.callCount(), 0)
  assert.equal(fetch.mock.callCount(), 0)
})

for (const [path, ms] of [
  ['/callback/ask', 30_000],
  ['/callback/progress', 30_000],
  ['/callback/send-image', 50_000],
  ['/callback/get-images', 150_000],
  ['/callback/get-image', 150_000]
]) {
  test(`${path} clears its ${ms}ms deadline even on an HTTP error`, async (t) => {
    deadline(t, ms)
    const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503, text: async () => 'unavailable' }))
    assert.deepEqual(await postCallback(runtime, path, {}), { ok: false, text: 'unavailable' })
    assert.equal(fetch.mock.callCount(), 1)
  })
}

test('an image read timeout reports no delivery uncertainty or private data', { timeout: 2000 }, async (t) => {
  const expire = deadline(t, 150_000)
  const fetch = t.mock.method(globalThis, 'fetch', (_, { signal }) => untilAborted(signal))
  const result = postCallback(runtime, '/callback/get-images', { images: ['image-canary'] })
  expire()
  await assert.rejects(result, { message: 'Local bridge callback timed out after 150000ms.' })
  assert.equal(fetch.mock.callCount(), 1)
})
