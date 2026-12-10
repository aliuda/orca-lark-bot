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
  return { targetBot: 'anna', webhookUrl: url('anna'), botRoutes, ...extra }
}

test('routeIssues: every line that did not take effect is reported with its line number and a masked preview', () => {
  const raw = [
    '# 研发 Bot', // comment: ignored, no issue
    `Rotta=${url('rotta')}`,
    `Coder: ${url('coder')}`, // missing =
    `Code Reviewer=${url('reviewer')}`, // space in name
    'ayuta=ftp://files.example.test/hook', // not HTTP(S): kept, flagged
    'empty=', // missing URL
    '',
    `anna=${url('anna-new')}`, // same name as the default Bot
    `rotta=${url('rotta-2')}` // duplicate (case-insensitive)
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
  assert.match(issues[4].reason, /和默认 Bot anna 同名，已覆盖默认 webhookUrl/)
  assert.match(issues[5].reason, /和第 2 行的 Rotta 重名，以本行为准/)
  assert.equal(issues[2].preview, 'ayuta=ftp://files.example.test/…')
  assert.equal(issues[0].preview, '（未解析行）')
  assert.equal(JSON.stringify(issues).includes(SECRET), false, 'no raw URL in any preview')

  assert.equal(defaultRouteOverriddenByBotRoutes, true)
  assert.equal(defaultRoute.webhookUrl, url('anna-new'))
  assert.deepEqual(
    routes.map((r) => [r.name, routeProvenance(r)]),
    [
      ['anna', 'botRoutes 第 8 行（覆盖默认）'],
      ['Rotta', 'botRoutes 第 9 行'],
      ['ayuta', 'botRoutes 第 5 行']
    ]
  )
  const summary = summarizeBotRoutes(routes)
  assert.equal(summary.find((r) => r.name === 'ayuta')?.webhookInvalid, true)
  assert.equal(JSON.stringify(summary).includes(SECRET), false)
})

test('routeIssues: malformed JSON falls back to line parsing (and says so); valid JSON reports bad keys', () => {
  const broken = `{\n  "Rotta": "${url('rotta')}"\n  "ayuta": "${url('ayuta')}"\n}`
  const fallback = resolveBotRoutes(settings(broken))
  assert.equal(fallback.issues[0].kind, 'json_fallback')
  assert.equal(fallback.issues[0].line, 1)
  assert.equal(fallback.routes.length, 1, 'nothing parsed: only the default Bot')
  assert.equal(JSON.stringify(fallback.issues).includes(SECRET), false)

  const json = `{\n  "Rotta": "${url('rotta')}",\n  "Code Reviewer": "${url('x')}"\n}`
  const parsed = resolveBotRoutes(settings(json))
  assert.deepEqual(parsed.issues.map((i) => [i.line, i.kind]), [[3, 'invalid_name']])
  assert.deepEqual(parsed.routes.map((r) => [r.name, routeProvenance(r)]), [
    ['anna', '默认'],
    ['Rotta', 'botRoutes JSON 第 2 行']
  ])
})

test('a blank or comment-only botRoutes has no issues', () => {
  assert.deepEqual(resolveBotRoutes(settings('')).issues, [])
  assert.deepEqual(resolveBotRoutes(settings('# 只有注释\n\n   # 还有一行\n')).issues, [])
})

test('maskRouteLine never shows a URL path or a non-URL value', () => {
  assert.equal(maskRouteLine(`Rotta=${url('r')}`), 'Rotta=https://hooks.orca.test/…')
  assert.equal(maskRouteLine('Rotta=sk-live-abcdef'), 'Rotta=…')
})

test('rewriteBotRoutes keeps comments and turns broken lines into # 无效 comments instead of dropping them', () => {
  const raw = ['# 研发', `Rotta=${url('rotta')}`, `Coder: ${url('coder')}`, '', `ayuta=${url('ayuta')}`].join('\n')
  const out = rewriteBotRoutes(raw, ['Rotta'], `Rotta=${url('rotta-2')}`)
  assert.deepEqual(out.split('\n'), [
    '# 研发',
    `Rotta=${url('rotta-2')}`,
    `# 无效（缺少 =）：Coder: ${url('coder')}`,
    '',
    `ayuta=${url('ayuta')}`
  ])
  // The comment is ignored by the parser, so it no longer counts as an issue.
  assert.deepEqual(resolveBotRoutes(settings(out)).issues, [])
})

test('planUpsertRoute: add, rename (URL kept), new URL, and field errors that leave settings untouched', () => {
  const base = settings(`# keep\nRotta=${url('rotta')}`)

  const added = planUpsertRoute(base, { botName: 'ayuta', webhookUrl: url('ayuta') })
  assert.ok(added.ok)
  assert.deepEqual(added.patch, { botRoutes: `# keep\nRotta=${url('rotta')}\nayuta=${url('ayuta')}` })

  assert.deepEqual(planUpsertRoute(base, { botName: 'ayuta' }), {
    ok: false,
    field: 'webhookUrl',
    error: '新 Bot 需要粘贴它的 Webhook 地址（Orca 自动化卡片上的 Copy URL）。'
  })
  assert.deepEqual(planUpsertRoute(base, { botName: 'ayuta', webhookUrl: 'https://:443' }), {
    ok: false,
    field: 'webhookUrl',
    error: WEBHOOK_URL_HELP
  })
  const badName = planUpsertRoute(base, { botName: 'Code Reviewer', webhookUrl: url('x') })
  assert.equal(badName.ok, false)
  assert.equal(!badName.ok && badName.field, 'botName')
  const clash = planUpsertRoute(base, { botName: 'ROTTA', webhookUrl: url('x') })
  assert.equal(!clash.ok && clash.error, '已经有名为 Rotta 的 Bot。')
  const clashDefault = planUpsertRoute(base, { botName: 'Anna', webhookUrl: url('x') })
  assert.equal(!clashDefault.ok && clashDefault.error, 'anna 是默认 Bot，请换一个名字。')

  const renamed = planUpsertRoute(base, { originalName: 'Rotta', botName: 'Rotta2' })
  assert.ok(renamed.ok)
  assert.equal(renamed.patch.botRoutes, `# keep\nRotta2=${url('rotta')}`)

  const newUrl = planUpsertRoute(base, { originalName: 'rotta', botName: 'Rotta', webhookUrl: url('rotta-new') })
  assert.ok(newUrl.ok)
  assert.equal(newUrl.patch.botRoutes, `# keep\nRotta=${url('rotta-new')}`)

  const gone = planUpsertRoute(base, { originalName: 'nobody', botName: 'nobody' })
  assert.equal(!gone.ok && gone.field, 'botName')
})

test('planUpsertRoute on the default Bot writes targetBot / webhookUrl and folds a same-name override', () => {
  const plain = planUpsertRoute(settings(''), { originalName: 'anna', botName: 'Anna2' })
  assert.deepEqual(plain, { ok: true, patch: { targetBot: 'Anna2' } })

  const overridden = settings(`anna=${url('anna-override')}\nRotta=${url('rotta')}`)
  const folded = planUpsertRoute(overridden, { originalName: 'anna', botName: 'anna' })
  assert.deepEqual(folded, { ok: true, patch: { webhookUrl: url('anna-override'), botRoutes: `Rotta=${url('rotta')}` } })
  const after = resolveBotRoutes({ ...overridden, ...(folded.ok ? folded.patch : {}) })
  assert.equal(after.defaultRoute.webhookUrl, url('anna-override'), 'effective URL unchanged')
  assert.equal(after.defaultRouteOverriddenByBotRoutes, false)
})

test('planSetDefaultRoute swaps the default with a botRoutes Bot in one patch', () => {
  const base = settings(`Rotta=${url('rotta')}\n# note\nayuta=${url('ayuta')}`)
  const plan = planSetDefaultRoute(base, 'ayuta')
  assert.deepEqual(plan, {
    ok: true,
    patch: { targetBot: 'ayuta', webhookUrl: url('ayuta'), botRoutes: `Rotta=${url('rotta')}\n# note\nanna=${url('anna')}` },
    // Written first: the old default's line is added while ayuta's line is still there.
    stagedBotRoutes: `Rotta=${url('rotta')}\n# note\nayuta=${url('ayuta')}\nanna=${url('anna')}`
  })
  const after = resolveBotRoutes({ ...base, ...(plan.ok ? plan.patch : {}) })
  assert.deepEqual(after.routes.map((r) => [r.name, r.isDefault, r.webhookUrl]), [
    ['ayuta', true, url('ayuta')],
    ['Rotta', false, url('rotta')],
    ['anna', false, url('anna')]
  ])
  assert.deepEqual(planSetDefaultRoute(base, 'anna'), { ok: true, patch: {} })
  assert.equal(planSetDefaultRoute(base, 'nobody').ok, false)
  const invalid = planSetDefaultRoute(settings('ftpbot=ftp://x.test/h'), 'ftpbot')
  assert.equal(!invalid.ok && invalid.field, 'webhookUrl')
})

test('planRemoveRoute removes every line of a Bot and refuses the default Bot', () => {
  const base = settings(`Rotta=${url('rotta')}\nayuta=${url('ayuta')}\nrotta=${url('rotta-2')}`)
  assert.deepEqual(planRemoveRoute(base, 'Rotta'), { ok: true, patch: { botRoutes: `ayuta=${url('ayuta')}` } })
  const refused = planRemoveRoute(base, 'anna')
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
  assert.equal(isValidBotName('Rotta_2'), true)
  const json = resolveBotRoutes(settings(`{"#ops": "${url('ops')}", "a=b": "${url('ab')}"}`))
  assert.deepEqual(json.issues.map((i) => i.kind), ['invalid_name', 'invalid_name'])
  assert.equal(json.routes.length, 1)
})

test('a short credential pasted without = is never echoed, not even as a plain-looking name', () => {
  const raw = ['ab12 cd34', 'admin:hunter2', 'Rotta', 'pin 4321'].join('\n')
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
