import { assert, test } from 'orca/testing'
import {
  parseAllowedGroups,
  isValidBotName,
  maskRouteLine,
  planRemoveRoute,
  planSetDefaultRoute,
  planUpsertRoute,
  resolveBotRoutes,
  rewriteBotRoutes,
  routeProvenance,
  summarizeBotRoutes,
  WEBHOOK_URL_HELP
} from './routes'

const SECRET = 'secret-key-123'
const url = (name: string) => `https://hooks.orca.test/webhook/${name}-${SECRET}`

function settings(botRoutes: string, extra: Partial<{ targetBot: string; webhookUrl: string }> = {}) {
  return { targetBot: 'HelperBot', webhookUrl: url('HelperBot'), botRoutes, ...extra }
}

test('routeIssues: every line that did not take effect is reported with its line number and a masked preview', () => {
  const raw = [
    '# 研发 Bot', // comment: ignored, no issue
    `DemoBot=${url('demobot')}`,
    `Coder: ${url('coder')}`, // missing =
    `Code Reviewer=${url('reviewer')}`, // space in name
    'ReviewBot=ftp://files.example.test/hook', // not HTTP(S): kept, flagged
    'empty=', // missing URL
    '',
    `HelperBot=${url('HelperBot-new')}`, // same name as the default Bot
    `demobot=${url('demobot-2')}` // duplicate (case-insensitive)
  ].join('\n')
  const { routes, issues, defaultRoute, defaultRouteOverriddenByBotRoutes } = resolveBotRoutes(settings(raw))

  assert.deepEqual(
    issues.map((i) => [i.line, i.kind]),
    [
      [3, 'missing_eq'],
      [4, 'invalid_name'],
      [5, 'invalid_url'],
      [6, 'missing_url'],
      [8, 'overrides_default'],
      [9, 'duplicate']
    ]
  )
  assert.match(issues[0].reason, /缺少 =/)
  assert.match(issues[1].reason, /不能含空格/)
  assert.match(issues[4].reason, /和默认 Bot HelperBot 同名，已覆盖默认 webhookUrl/)
  assert.match(issues[5].reason, /和第 2 行的 DemoBot 重名，以本行为准/)
  assert.equal(issues[2].preview, 'ReviewBot=ftp://files.example.test/…')
  assert.equal(issues[0].preview, '（未解析行）')
  assert.equal(JSON.stringify(issues).includes(SECRET), false, 'no raw URL in any preview')

  assert.equal(defaultRouteOverriddenByBotRoutes, true)
  assert.equal(defaultRoute.webhookUrl, url('HelperBot-new'))
  assert.deepEqual(
    routes.map((r) => [r.name, routeProvenance(r)]),
    [
      ['HelperBot', 'botRoutes 第 8 行（覆盖默认）'],
      ['DemoBot', 'botRoutes 第 9 行'],
      ['ReviewBot', 'botRoutes 第 5 行']
    ]
  )
  const summary = summarizeBotRoutes(routes)
  assert.equal(summary.find((r) => r.name === 'ReviewBot')?.webhookInvalid, true)
  assert.equal(JSON.stringify(summary).includes(SECRET), false)
})

test('routeIssues: malformed JSON falls back to line parsing (and says so); valid JSON reports bad keys', () => {
  const broken = `{\n  "DemoBot": "${url('demobot')}"\n  "ReviewBot": "${url('ReviewBot')}"\n}`
  const fallback = resolveBotRoutes(settings(broken))
  assert.equal(fallback.issues[0].kind, 'json_fallback')
  assert.equal(fallback.issues[0].line, 1)
  assert.equal(fallback.routes.length, 1, 'nothing parsed: only the default Bot')
  assert.equal(JSON.stringify(fallback.issues).includes(SECRET), false)

  const json = `{\n  "DemoBot": "${url('demobot')}",\n  "Code Reviewer": "${url('x')}"\n}`
  const parsed = resolveBotRoutes(settings(json))
  assert.deepEqual(parsed.issues.map((i) => [i.line, i.kind]), [[3, 'invalid_name']])
  assert.deepEqual(parsed.routes.map((r) => [r.name, routeProvenance(r)]), [
    ['HelperBot', '默认'],
    ['DemoBot', 'botRoutes JSON 第 2 行']
  ])
})

test('a blank or comment-only botRoutes has no issues', () => {
  assert.deepEqual(resolveBotRoutes(settings('')).issues, [])
  assert.deepEqual(resolveBotRoutes(settings('# 只有注释\n\n   # 还有一行\n')).issues, [])
})

test('maskRouteLine never shows a URL path or a non-URL value', () => {
  assert.equal(maskRouteLine(`DemoBot=${url('r')}`), 'DemoBot=https://hooks.orca.test/…')
  assert.equal(maskRouteLine('DemoBot=sk-live-abcdef'), 'DemoBot=…')
})

test('rewriteBotRoutes keeps comments and turns broken lines into # 无效 comments instead of dropping them', () => {
  const raw = ['# 研发', `DemoBot=${url('demobot')}`, `Coder: ${url('coder')}`, '', `ReviewBot=${url('ReviewBot')}`].join('\n')
  const out = rewriteBotRoutes(raw, ['DemoBot'], `DemoBot=${url('demobot-2')}`)
  assert.deepEqual(out.split('\n'), [
    '# 研发',
    `DemoBot=${url('demobot-2')}`,
    `# 无效（缺少 =）：Coder: ${url('coder')}`,
    '',
    `ReviewBot=${url('ReviewBot')}`
  ])
  // The comment is ignored by the parser, so it no longer counts as an issue.
  assert.deepEqual(resolveBotRoutes(settings(out)).issues, [])
})

test('planUpsertRoute: add, rename (URL kept), new URL, and field errors that leave settings untouched', () => {
  const base = settings(`# keep\nDemoBot=${url('demobot')}`)

  const added = planUpsertRoute(base, { botName: 'ReviewBot', webhookUrl: url('ReviewBot') })
  assert.ok(added.ok)
  assert.deepEqual(added.patch, { botRoutes: `# keep\nDemoBot=${url('demobot')}\nReviewBot=${url('ReviewBot')}` })

  assert.deepEqual(planUpsertRoute(base, { botName: 'ReviewBot' }), {
    ok: false,
    field: 'webhookUrl',
    error: '新 Bot 需要粘贴它的 Webhook 地址（Orca 自动化卡片上的 Copy URL）。'
  })
  assert.deepEqual(planUpsertRoute(base, { botName: 'ReviewBot', webhookUrl: 'https://:443' }), {
    ok: false,
    field: 'webhookUrl',
    error: WEBHOOK_URL_HELP
  })
  const badName = planUpsertRoute(base, { botName: 'Code Reviewer', webhookUrl: url('x') })
  assert.equal(badName.ok, false)
  assert.equal(!badName.ok && badName.field, 'botName')
  const clash = planUpsertRoute(base, { botName: 'DEMOBOT', webhookUrl: url('x') })
  assert.equal(!clash.ok && clash.error, '已经有名为 DemoBot 的 Bot。')
  const clashDefault = planUpsertRoute(base, { botName: 'HelperBot', webhookUrl: url('x') })
  assert.equal(!clashDefault.ok && clashDefault.error, 'HelperBot 是默认 Bot，请换一个名字。')

  const renamed = planUpsertRoute(base, { originalName: 'DemoBot', botName: 'DemoBot2' })
  assert.ok(renamed.ok)
  assert.equal(renamed.patch.botRoutes, `# keep\nDemoBot2=${url('demobot')}`)

  const newUrl = planUpsertRoute(base, { originalName: 'demobot', botName: 'DemoBot', webhookUrl: url('demobot-new') })
  assert.ok(newUrl.ok)
  assert.equal(newUrl.patch.botRoutes, `# keep\nDemoBot=${url('demobot-new')}`)

  const gone = planUpsertRoute(base, { originalName: 'nobody', botName: 'nobody' })
  assert.equal(!gone.ok && gone.field, 'botName')
})

test('planUpsertRoute on the default Bot writes targetBot / webhookUrl and folds a same-name override', () => {
  const plain = planUpsertRoute(settings(''), { originalName: 'HelperBot', botName: 'HelperBot2' })
  assert.deepEqual(plain, { ok: true, patch: { targetBot: 'HelperBot2' } })

  const overridden = settings(`HelperBot=${url('HelperBot-override')}\nDemoBot=${url('demobot')}`)
  const folded = planUpsertRoute(overridden, { originalName: 'HelperBot', botName: 'HelperBot' })
  assert.deepEqual(folded, { ok: true, patch: { webhookUrl: url('HelperBot-override'), botRoutes: `DemoBot=${url('demobot')}` } })
  const after = resolveBotRoutes({ ...overridden, ...(folded.ok ? folded.patch : {}) })
  assert.equal(after.defaultRoute.webhookUrl, url('HelperBot-override'), 'effective URL unchanged')
  assert.equal(after.defaultRouteOverriddenByBotRoutes, false)
})

test('planSetDefaultRoute swaps the default with a botRoutes Bot in one patch', () => {
  const base = settings(`DemoBot=${url('demobot')}\n# note\nReviewBot=${url('ReviewBot')}`)
  const plan = planSetDefaultRoute(base, 'ReviewBot')
  assert.deepEqual(plan, {
    ok: true,
    patch: { targetBot: 'ReviewBot', webhookUrl: url('ReviewBot'), botRoutes: `DemoBot=${url('demobot')}\n# note\nHelperBot=${url('HelperBot')}` },
    // Written first: the old default's line is added while ReviewBot's line is still there.
    stagedBotRoutes: `DemoBot=${url('demobot')}\n# note\nReviewBot=${url('ReviewBot')}\nHelperBot=${url('HelperBot')}`
  })
  const after = resolveBotRoutes({ ...base, ...(plan.ok ? plan.patch : {}) })
  assert.deepEqual(after.routes.map((r) => [r.name, r.isDefault, r.webhookUrl]), [
    ['ReviewBot', true, url('ReviewBot')],
    ['DemoBot', false, url('demobot')],
    ['HelperBot', false, url('HelperBot')]
  ])
  assert.deepEqual(planSetDefaultRoute(base, 'HelperBot'), { ok: true, patch: {} })
  assert.equal(planSetDefaultRoute(base, 'nobody').ok, false)
  const invalid = planSetDefaultRoute(settings('ftpbot=ftp://x.test/h'), 'ftpbot')
  assert.equal(!invalid.ok && invalid.field, 'webhookUrl')
})

test('planRemoveRoute removes every line of a Bot and refuses the default Bot', () => {
  const base = settings(`DemoBot=${url('demobot')}\nReviewBot=${url('ReviewBot')}\ndemobot=${url('demobot-2')}`)
  assert.deepEqual(planRemoveRoute(base, 'DemoBot'), { ok: true, patch: { botRoutes: `ReviewBot=${url('ReviewBot')}` } })
  const refused = planRemoveRoute(base, 'HelperBot')
  assert.equal(!refused.ok && refused.error, '默认 Bot 不能删除：先把另一个 Bot 设为默认。')
})

test('routeIssues and edit errors never echo a pasted URL path, query or token', () => {
  const token = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0'
  const raw = [
    `https://hooks.orca.test/webhook/private-path?token=${token}`, // a bare URL (its query has an =)
    `sk-live-${token}`, // a bare secret
    `Coder: https://hooks.orca.test/webhook/coder?sig=${token}` // missing =, URL with a query
  ].join('\n')
  const { issues } = resolveBotRoutes(settings(raw))
  assert.deepEqual(issues.map((i) => i.preview), [
    '（未解析行）',
    '（未解析行）',
    '（未解析行）'
  ])
  const json = resolveBotRoutes(settings(`{"https://x.test/p?k=${token}": "https://hooks.orca.test/webhook/y"}`))
  assert.equal(json.issues[0].kind, 'invalid_name')
  const all = JSON.stringify([issues, json.issues])
  for (const secret of [token, 'private-path', 'webhook/', '?k=', 'sig=']) assert.equal(all.includes(secret), false, secret)

  for (const plan of [
    planRemoveRoute(settings(''), `https://x.test/p?k=${token}`),
    planSetDefaultRoute(settings(''), token),
    planUpsertRoute(settings(''), { originalName: token, botName: 'ok' })
  ]) {
    assert.equal(plan.ok, false)
    assert.equal(JSON.stringify(plan).includes(token), false)
  }
})

test('Bot names starting with # or containing = are refused, so every name round-trips through Name=URL', () => {
  for (const name of ['#ops', 'a=b', '=x']) {
    assert.equal(isValidBotName(name), false, name)
    const plan = planUpsertRoute(settings(''), { botName: name, webhookUrl: url('x') })
    assert.equal(!plan.ok && plan.field, 'botName', name)
  }
  assert.equal(isValidBotName('DemoBot_2'), true)
  const json = resolveBotRoutes(settings(`{"#ops": "${url('ops')}", "a=b": "${url('ab')}"}`))
  assert.deepEqual(json.issues.map((i) => i.kind), ['invalid_name', 'invalid_name'])
  assert.equal(json.routes.length, 1)
})

test('a short credential pasted without = is never echoed, not even as a plain-looking name', () => {
  const raw = ['ab12 cd34', 'admin:hunter2', 'DemoBot', 'pin 4321'].join('\n')
  const { issues } = resolveBotRoutes(settings(raw))
  assert.deepEqual(issues.map((i) => [i.line, i.kind, i.preview]), [
    [1, 'missing_eq', '（未解析行）'],
    [2, 'missing_eq', '（未解析行）'],
    [3, 'missing_eq', '（未解析行）'],
    [4, 'missing_eq', '（未解析行）']
  ])
  for (const secret of ['ab12', 'cd34', 'admin', 'hunter2', '4321']) assert.equal(JSON.stringify(issues).includes(secret), false, secret)
})

test('allowedChatIds: a webhook URL missing its = is never taken as a chat_id', () => {
  const groups = parseAllowedGroups(
    ['oc_alpha https://hooks.orca.dev/secret-token', 'https://hooks.orca.dev/hook?token=secret-token', 'oc_beta, ftp://x.test/secret-token', 'oc_gamma = https://hooks.orca.dev/gamma'].join('\n')
  )
  assert.deepEqual(groups, [
    { chatId: 'oc_alpha' },
    { chatId: 'oc_beta' },
    { chatId: 'oc_gamma', webhookUrl: 'https://hooks.orca.dev/gamma' }
  ])
  assert.equal(JSON.stringify(groups).includes('secret-token'), false)
})

test('allowedChatIds: quoted, bracketed, comma-split or scheme-less URLs never become chat_ids', () => {
  const raw = [
    'oc_q1 "https://hooks.orca.dev/leaked-secret"',
    'oc_q2 <https://hooks.orca.dev/leaked-secret>',
    "oc_q3 'https://hooks.orca.dev/leaked-secret'",
    'oc_q4 “https://hooks.orca.dev/leaked-secret”',
    'oc_q5 https://hooks.orca.dev/a,leaked-secret;more',
    'oc_q6 (https://hooks.orca.dev/leaked-secret)',
    'oc_q8 hooks.orca.dev/leaked-secret',
    '"https://hooks.orca.dev/x?leaked-secret=1"',
    '<https://hooks.orca.dev/x?k=leaked-secret>',
    'oc_q7 = https://hooks.orca.dev/ok'
  ].join('\n')
  const groups = parseAllowedGroups(raw)
  assert.deepEqual(groups, [
    { chatId: 'oc_q1' },
    { chatId: 'oc_q2' },
    { chatId: 'oc_q3' },
    { chatId: 'oc_q4' },
    { chatId: 'oc_q5' },
    { chatId: 'oc_q6' },
    { chatId: 'oc_q8' },
    { chatId: 'oc_q7', webhookUrl: 'https://hooks.orca.dev/ok' }
  ])
  assert.equal(JSON.stringify(groups).includes('leaked-secret'), false)
  // Ordinary ids keep working, including non-oc ones used by fixtures.
  assert.deepEqual(parseAllowedGroups('chat-1, oc_a_b-C9;oc_z'), [{ chatId: 'chat-1' }, { chatId: 'oc_a_b-C9' }, { chatId: 'oc_z' }])
})
