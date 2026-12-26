import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { MAX_CARD_BYTES, jsonByteLength } from './lark/cards'
import {
  buildPlanUsageCard,
  collectPlanUsage,
  createPlanUsageCollector,
  formatPace,
  formatReset,
  parseAgyUsage,
  parseCodexTail,
  parseExternalSource,
  parseMagpieQuotas,
  runCommand,
  type PlanUsageDeps,
  type PlanUsageSnapshot,
  type UsageAccount
} from './plan-usage'

const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime()
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'plan-usage-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const MAGPIE = {
  data: [{
    provider: 'demo/claude', name: 'x (owner@example.com)', user: 'owner@example.com', kind: 'subscription',
    readAt: iso(NOW - 60_000),
    windows: [
      { name: '5 hours', used: 20, remaining: 80, resetsAt: iso(NOW + HOUR) },
      { name: '7 days', used: 85, remaining: 15, resetsAt: iso(NOW + 50 * HOUR) }
    ]
  }]
}
const AGY = {
  status: 'SUCCESS',
  command: { data: { groups: [{ name: 'Model A', buckets: [
    { id: 'a-weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: iso(NOW + 30 * HOUR) },
    { id: 'a-5h', window: '5h', remaining_fraction: 1 }
  ] }] } }
}
const codexLine = (at: number, used: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  timestamp: iso(at), type: 'event_msg',
  payload: { type: 'token_count', rate_limits: {
    limit_id: 'codex', plan_type: 'pro', secondary: null,
    primary: { used_percent: used, window_minutes: 10_080, resets_at: Math.floor((NOW + 24 * HOUR) / 1000) }, ...extra
  } }
})

/** Healthy built-ins, no real network, subprocess or home folder. */
function fakeDeps(homeDir: string, overrides: Partial<PlanUsageDeps> = {}): Partial<PlanUsageDeps> {
  return {
    now: () => NOW,
    homeDir,
    env: { PATH: '/usr/bin:/bin' },
    fetch: (async () => new Response(JSON.stringify(MAGPIE))) as typeof fetch,
    runCommand: async () => ({ code: 0, stdout: JSON.stringify(AGY) }),
    ...overrides
  }
}

async function writeSources(home: string, sources: unknown): Promise<void> {
  const dir = join(home, '.orca-lark-bot-bridge')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'plan-usage-sources.json')
  await writeFile(file, JSON.stringify({ sources }))
  await chmod(file, 0o600)
}

async function writeScript(home: string, name: string, body: string, mode = 0o700): Promise<string> {
  const path = join(home, name)
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, mode)
  return path
}

async function serve(listener: Parameters<typeof createServer>[0]): Promise<string> {
  const server: Server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => { server.close() })
  const address = server.address()
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
}

test('parsers read the three built-in shapes and never carry the account identity', () => {
  const [account] = parseMagpieQuotas(MAGPIE, NOW)
  assert.equal(account.label, 'demo/claude')
  assert.deepEqual(account.windows.map((w) => [w.usedPercent, w.windowMinutes]), [[20, 300], [85, 10_080]])
  assert.equal(account.stale, false)
  assert.ok(!JSON.stringify(account).includes('example.com'))

  const odd = parseMagpieQuotas({ data: [
    { provider: 'demo/~keys', windows: [{ name: 'Limit', unlimited: true, used: 0 }] },
    { provider: 'demo/codex', windows: [], error: 'owner@example.com: sign-in was revoked' },
    { provider: 'demo/old', readAt: iso(NOW - 48 * HOUR), windows: [{ name: '5 hours', used: 1, notReadSince: iso(NOW) }] },
    null
  ] }, NOW)
  assert.deepEqual(odd.map((a) => a.label), ['demo/codex', 'demo/old'], 'an unlimited key has no quota to show')
  assert.equal(odd[0].error, '[账号]: sign-in was revoked')
  assert.equal(odd[1].stale, true)
  assert.throws(() => parseMagpieQuotas({ nope: 1 }, NOW))

  const [agy] = parseAgyUsage(AGY, NOW)
  assert.deepEqual(agy.windows.map((w) => [w.model, w.usedPercent, w.windowMinutes]), [['Model A', 75, 10_080], ['Model A', 0, 300]])
  assert.throws(() => parseAgyUsage({ status: 'ERROR' }, NOW))

  const tail = ['{"cut', codexLine(NOW - 1000, 40), codexLine(NOW, 99, { limit_id: 'other' }), '{"type":"token_count"'].join('\n')
  const codex = parseCodexTail(tail, NOW)
  assert.equal(codex?.windows[0].usedPercent, 40)
  assert.equal(codex?.plan, 'pro')
  assert.equal(parseCodexTail('{}\n', NOW), undefined)
})

test('Codex sample: newest event across recent rollouts, read from the tail only', async () => {
  const home = await tempHome()
  const dir = join(home, '.codex', 'sessions', '2026', '01', '14')
  await mkdir(dir, { recursive: true })
  // The most recently touched file holds the older sample.
  await writeFile(join(dir, 'rollout-a.jsonl'), `${'x'.repeat(600 * 1024)}\n${codexLine(NOW - HOUR / 2, 33)}\n`)
  await writeFile(join(dir, 'rollout-b.jsonl'), `${codexLine(NOW - 2 * HOUR, 11)}\n`)
  await writeFile(join(dir, 'notes.jsonl'), `${codexLine(NOW, 77)}\n`)
  await utimes(join(dir, 'rollout-a.jsonl'), 1000, 1000)
  const snapshot = await collectPlanUsage(fakeDeps(home))
  assert.equal(snapshot.accounts.find((a) => a.id === 'codex')?.windows[0].usedPercent, 33)
})

test('absent optional sources are skipped; an offline endpoint is one short line', async () => {
  const home = await tempHome()
  const snapshot = await collectPlanUsage(fakeDeps(home, {
    fetch: (async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } } as ErrorOptions) }) as typeof fetch,
    runCommand: async () => { throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }) }
  }))
  assert.deepEqual(snapshot.accounts, [])
  assert.deepEqual(snapshot.sourceErrors, [{ source: 'Magpie', message: '连接被拒绝（服务未运行）' }])
  assert.match(JSON.stringify(buildPlanUsageCard(snapshot, NOW)), /没有读到任何额度数据/)
})

test('one hanging and one malformed source leave the healthy ones intact within the deadline', async () => {
  const home = await tempHome()
  const good = await writeScript(home, 'good.sh', 'exit 0')
  await writeSources(home, [{ type: 'command', id: 'good', name: 'Good', command: good }])
  const startedAt = Date.now()
  const snapshot = await collectPlanUsage(fakeDeps(home, {
    deadlineMs: 150,
    fetch: (() => new Promise(() => undefined)) as unknown as typeof fetch, // Ignores its abort signal.
    runCommand: async ({ command }) => command === 'agy'
      ? { code: 0, stdout: '{"broken' }
      : { code: 0, stdout: JSON.stringify({ accounts: [{ label: 'Pack', windows: [{ usedAmount: 12.5, limitAmount: 50, unit: 'USD' }] }] }) }
  }))
  assert.ok(Date.now() - startedAt < 3000)
  assert.deepEqual(snapshot.accounts.map((a) => a.label), ['Pack'])
  assert.deepEqual(snapshot.sourceErrors, [
    { source: 'Magpie', message: '查询超时' },
    { source: 'agy', message: '返回内容不是有效 JSON' }
  ])
  const card = JSON.stringify(buildPlanUsageCard(snapshot, NOW))
  assert.match(card, /\$12\.50 \/ \$50\.00 \(25%\)/)
  assert.match(card, /Magpie：查询超时/)
})

test('http_json: sends headers; refuses redirects, oversized bodies, error statuses and slow servers', async () => {
  const home = await tempHome()
  const seen: string[] = []
  const base = await serve((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization ?? ''}`)
    if (req.url === '/redirect') {
      res.statusCode = 302
      res.setHeader('location', '/ok')
      res.end()
    } else if (req.url === '/big') res.end(JSON.stringify({ accounts: [], pad: 'x'.repeat(1024 * 1024) }))
    else if (req.url === '/denied') {
      res.statusCode = 401
      res.end('token=server-side-secret')
    } else if (req.url === '/ok') {
      res.end(JSON.stringify({ accounts: [{
        label: 'me@example.com', error: 'bad key demo-header-secret-1 sk-abcdefghijklmnop1234', windows: [{ usedPercent: 5 }]
      }] }))
    } // `/slow` never answers.
  })
  const source = (id: string, extra = {}) => ({ type: 'http_json', id, name: id, url: `${base}/${id}`, ...extra })
  await writeSources(home, [
    source('ok', { headers: { Authorization: 'Bearer demo-header-secret-1' } }),
    source('redirect'), source('big'), source('denied'), source('slow', { timeoutMs: 100 })
  ])
  const snapshot = await collectPlanUsage(fakeDeps(home, {
    fetch: ((url: string, init: RequestInit) =>
      url.startsWith(base) ? fetch(url, init) : Promise.resolve(new Response(JSON.stringify(MAGPIE)))) as typeof fetch
  }))
  assert.deepEqual(snapshot.sourceErrors, [
    { source: 'redirect', message: '拒绝 HTTP 重定向' },
    { source: 'big', message: '响应过大，已拒绝' },
    { source: 'denied', message: 'HTTP 401' },
    { source: 'slow', message: '查询超时' }
  ])
  assert.equal(seen.filter((line) => line.startsWith('/ok')).join(), '/ok Bearer demo-header-secret-1', 'the redirect was not followed')
  const ok = snapshot.accounts.find((a) => a.id === 'ok:0')
  assert.equal(ok?.label, '[账号]')
  assert.equal(ok?.error, 'bad key [redacted] [redacted]')
})

test('command: only a private absolute file runs, with a minimal environment and silent stderr', async () => {
  const home = await tempHome()
  const ran = join(home, 'ran')
  const print = `printf '{"accounts":[{"label":"%s","windows":[{"usedPercent":1}]}]}'`
  const good = await writeScript(home, 'good.sh', `${print} "$ALLOWED-\${HIDDEN:-none}"`)
  const shared = await writeScript(home, 'shared.sh', `touch '${ran}'`, 0o770)
  const failing = await writeScript(home, 'failing.sh', 'echo "token=stderr-secret-value" >&2; exit 3')
  const openDir = join(home, 'open')
  await mkdir(openDir)
  const exposed = await writeScript(openDir, 'exposed.sh', `touch '${ran}'`)
  await chmod(openDir, 0o777)
  await symlink(shared, join(home, 'link.sh'))
  const source = (id: string, command: string, extra = {}) => ({ type: 'command', id, name: id, command, ...extra })
  await writeSources(home, [
    source('good', good, { envAllowlist: ['ALLOWED'] }), source('shared', shared), source('link', join(home, 'link.sh')),
    source('exposed', exposed), source('failing', failing), source('missing', join(home, 'missing.sh')), source('relative', './good.sh')
  ])
  const snapshot = await collectPlanUsage(fakeDeps(home, {
    env: { PATH: '/usr/bin:/bin', ALLOWED: 'yes', HIDDEN: 'leaked' },
    runCommand: (spec) => spec.command === 'agy' ? Promise.resolve({ code: 0, stdout: JSON.stringify(AGY) }) : runCommand(spec)
  }))
  assert.equal(snapshot.accounts.find((a) => a.id === 'good:0')?.label, 'yes-none')
  const errors = Object.fromEntries(snapshot.sourceErrors.map((e) => [e.source, e.message]))
  assert.match(errors.shared, /可被其他用户改写/)
  assert.match(errors.link, /可被其他用户改写/)
  assert.match(errors.exposed, /目录/)
  assert.equal(errors.failing, '命令退出码 3')
  assert.match(errors.missing, /不存在/)
  assert.match(errors['自定义来源 #7'], /绝对路径/)
  // No refused script ran.
  await assert.rejects(readFile(ran, 'utf8'))

  const foreign = await collectPlanUsage(fakeDeps(home, { uid: 4_000_000 }))
  assert.match(foreign.sourceErrors[0].message, /当前用户/, 'neither the config nor the scripts of another uid are used')
})

test('runCommand kills the whole process group on timeout and refuses oversized output', async () => {
  const home = await tempHome()
  const spec = { args: [], env: { PATH: '/usr/bin:/bin' }, cwd: home, maxBytes: 1000 }
  // The grandchild ignores SIGTERM: only the group SIGKILL ends it.
  const stubborn = await writeScript(home, 'stubborn.sh', `(trap '' TERM; echo $$ > pid; while :; do sleep 0.05; date +%s%N > beat; done) &\nwait`)
  const beat = join(home, 'beat')
  let settled = false
  const timedOut = assert.rejects(runCommand({ ...spec, command: stubborn, timeoutMs: 2000 }), /超时/)
    .finally(() => { settled = true })
  // The grandchild must be seen running first: one that never started would also stay quiet.
  let started = false
  while (!started && !settled) {
    started = (await readFile(beat, 'utf8').catch(() => '')) !== ''
    if (!started) await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await timedOut
  assert.ok(started, 'the grandchild wrote a heartbeat before the timeout')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  await writeFile(beat, 'quiet')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(await readFile(beat, 'utf8'), 'quiet')

  const noisy = await writeScript(home, 'noisy.sh', 'while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done')
  await assert.rejects(runCommand({ ...spec, command: noisy, timeoutMs: 5000 }), /输出过大/)
  const controller = new AbortController()
  const sleeper = await writeScript(home, 'sleeper.sh', 'sleep 30')
  const pending = runCommand({ ...spec, command: sleeper, timeoutMs: 5000, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /查询超时/)
})

test('source config is strict: bad entries, duplicates, too many, bad JSON and a writable file', async () => {
  const http = { type: 'http_json', id: 'a', name: 'A', url: 'https://quota.example.com/x' }
  assert.equal(parseExternalSource(http).timeoutMs, 6000)
  for (const bad of [
    null, { ...http, type: 'shell' }, { ...http, id: '../x' }, { ...http, name: '' }, { ...http, url: 'file:///etc/hosts' },
    { ...http, url: 'https://user:pass@quota.example.com' }, { ...http, timeoutMs: 8001 }, { ...http, headers: { a: 1 } },
    { ...http, command: '/bin/ls' }, { type: 'command', id: 'a', name: 'A', command: 'ls' },
    { type: 'command', id: 'a', name: 'A', command: '/bin/ls', args: 'x' },
    { type: 'command', id: 'a', name: 'A', command: '/bin/ls', envAllowlist: ['A=B'] }
  ]) assert.throws(() => parseExternalSource(bad))

  const home = await tempHome()
  const messages = async () => (await collectPlanUsage(fakeDeps(home, {
    fetch: (async (url: string) => new Response(JSON.stringify(url.includes('example.com') ? { accounts: [] } : MAGPIE))) as typeof fetch
  }))).sourceErrors.map((e) => e.message)
  await writeSources(home, [http, http])
  assert.deepEqual(await messages(), ['id 重复'])
  await writeSources(home, Array.from({ length: 9 }, (_, i) => ({ ...http, id: `s${i}` })))
  assert.deepEqual(await messages(), ['最多配置 8 个来源'])
  const file = join(home, '.orca-lark-bot-bridge', 'plan-usage-sources.json')
  await chmod(file, 0o666)
  assert.match((await messages()).join(), /不可写/)
  await chmod(file, 0o600)
  await writeFile(file, '{')
  assert.deepEqual(await messages(), ['配置文件不是有效 JSON'])
})

test('cache and single-flight: normal calls share, refresh starts anew, an older result never wins', async () => {
  const home = await tempHome()
  let now = NOW
  const waiting: ((used: number) => void)[] = []
  const collect = createPlanUsageCollector(fakeDeps(home, {
    now: () => now,
    fetch: (() => new Promise((resolve) => {
      waiting.push((used) => resolve(new Response(JSON.stringify({ data: [{ provider: 'p', windows: [{ name: '5h', used }] }] }))))
    })) as unknown as typeof fetch
  }))
  const used = (s: PlanUsageSnapshot) => s.accounts[0].windows[0].usedPercent
  const first = collect({ forceRefresh: false })
  const joined = collect({ forceRefresh: false })
  const refreshed = collect({ forceRefresh: true })
  const joinedRefresh = collect({ forceRefresh: false })
  assert.equal(waiting.length, 2)
  waiting[1](2)
  assert.equal(used(await refreshed), 2)
  assert.equal(used(await joinedRefresh), 2)
  waiting[0](1) // The older collection finishes last.
  assert.deepEqual([used(await first), used(await joined)], [1, 1])

  const cached = await collect({ forceRefresh: false })
  assert.deepEqual([used(cached), cached.cached], [2, true])
  now += 45_000
  const expired = collect({ forceRefresh: false })
  assert.equal(waiting.length, 3)
  waiting[2](3)
  assert.deepEqual([used(await expired), (await expired).cached], [3, false])
})

test('reset countdown and pace', () => {
  assert.equal(formatReset(NOW - 1, NOW), '即将重置')
  assert.equal(formatReset(NOW + 45 * 60_000, NOW), '45m 后重置')
  assert.equal(formatReset(NOW + 3 * HOUR, NOW), '今日 15:00 重置')
  assert.equal(formatReset(NOW + 14 * HOUR, NOW), '14h 后重置')
  assert.equal(formatReset(NOW + 53 * HOUR, NOW), '2d 5h 后重置')

  const pace = (usedPercent: number, left: number, sampledAt?: number) =>
    formatPace({ usedPercent, windowMinutes: 600, resetsAt: NOW + left * HOUR }, sampledAt, NOW)
  assert.equal(pace(80, 5), '超前 30%')
  assert.equal(pace(55, 5), '正常')
  assert.equal(pace(20, 5), '偏慢 30%')
  assert.equal(pace(3, 9.6), '', 'too early in the window')
  assert.equal(pace(50, -1), '', 'already reset')
  assert.equal(pace(20, 5, NOW - 3 * HOUR), '正常', 'judged when the usage was sampled')
})

test('card: bars, warning, literal source text, no Bot tag, byte cap', () => {
  const account = (extra: Partial<UsageAccount>): UsageAccount => ({ id: 'a', provider: 'p', label: 'L', windows: [], ...extra })
  const snapshot = (accounts: UsageAccount[], cached = false): PlanUsageSnapshot => ({ fetchedAt: NOW, cached, accounts, sourceErrors: [] })
  const text = JSON.stringify(buildPlanUsageCard(snapshot([account({
    label: '<at id=all></at>[x](y)', plan: 'pro',
    windows: [
      { usedPercent: 62, windowMinutes: 300 }, { usedPercent: 130, windowMinutes: 10_080, model: 'M' },
      { usedAmount: 1500, unit: 'credits', packKind: 'addon' }
    ]
  })], true), NOW))
  assert.match(text, /5 小时\\n██████░░░░ 62%/)
  assert.match(text, /M · 7 天\\n██████████ 130% ⚠️/)
  assert.match(text, /加量包\\n1,500 credits/)
  assert.ok(!text.includes('<at') && !text.includes('[x]') && !text.includes('text_tag'))
  assert.match(text, /12:00 查询 · 缓存 · 发送 \/plan-usage refresh/)
  assert.match(text, /"summary":\{"content":"Orca 助手：额度概览，最高已用 130%"\}/)

  const many = Array.from({ length: 160 }, () => account({
    label: '长'.repeat(60), windows: Array.from({ length: 20 }, () => ({ usedPercent: 50, windowMinutes: 300 }))
  }))
  const big = buildPlanUsageCard(snapshot(many), NOW)
  assert.ok(jsonByteLength(big) <= MAX_CARD_BYTES)
  assert.match(JSON.stringify(big), /plan-usage refresh/, 'the footer survives clipping')
})
