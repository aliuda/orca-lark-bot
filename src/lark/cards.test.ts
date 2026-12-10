// PR-UX1 card perception pack: summaries, visual hierarchy, folding, Bot attribution, quoted-card
// reading, progress throttling and the `/typo` hint.
import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { BridgeEngine, PROGRESS_PATCH_INTERVAL_MS } from '../bridge-engine'
import { evaluateIncomingMessage, type GuardContext } from '../guard'
import { MockLarkTransport } from '../mock-transport'
import { BOT_TAG_COLORS, botTagColor, resolveBotRoutes } from '../routes'
import { BridgeStore, STORAGE_KEYS } from '../store'
import type { BridgeRequestRecord, BridgeSettings, ItemCardSpec, QuestionRecord } from '../types'
import {
  buildNoticeCard,
  buildNotifyCard,
  buildStageCard,
  FOLD_LIMITS,
  jsonByteLength,
  MAX_CARD_BYTES,
  SUMMARY_MAX_RUNES,
  type CardStage
} from './cards'
import { FeishuDirectTransport } from './feishu-transport'
import { buildItemCard, buildQuestionCard } from './item-cards'
import { describeMessageContent } from './message-content'
import { FeishuNodeSdkTransport } from './node-sdk-transport'
import type { LarkIncomingMessage } from './types'

type Card = Record<string, unknown>
type Node = Record<string, unknown>

const STAGES: CardStage[] = ['received', 'processing', 'completed', 'failed', 'timeout']
const STATUS_TEMPLATES = new Set(['blue', 'wathet', 'green', 'red', 'yellow', 'orange', 'grey', 'default'])
const NOISY_PROMPT = '修复登录页 404 https://example.com/x?y=1 req_0f8e2c3a ou_123abc 的问题。顺便看下日志'
const SOURCE = { chatId: 'oc_grp', domain: 'https://open.feishu.cn' }

function runes(text: string): number {
  return Array.from(text).length
}

/** Every object node of a card (depth-first), with its ancestor chain. */
function nodes(card: unknown): Array<{ node: Node; ancestors: Node[] }> {
  const out: Array<{ node: Node; ancestors: Node[] }> = []
  const walk = (value: unknown, ancestors: Node[]): void => {
    if (Array.isArray(value)) return value.forEach((v) => walk(v, ancestors))
    if (!value || typeof value !== 'object') return
    const node = value as Node
    out.push({ node, ancestors })
    for (const child of Object.values(node)) walk(child, [...ancestors, node])
  }
  walk(card, [])
  return out
}

function body(card: Card): Node[] {
  return (card.body as { elements: Node[] }).elements
}

function header(card: Card): Node {
  return card.header as Node
}

function summaryOf(card: Card): string {
  return ((card.config as Node).summary as { content: string }).content
}

function panels(card: Card): Node[] {
  return nodes(card)
    .map((n) => n.node)
    .filter((n) => n.tag === 'collapsible_panel')
}

function panelTitle(panel: Node): string {
  return ((panel.header as Node).title as { content: string }).content
}

function buttonsOf(card: Card): Node[] {
  return nodes(card)
    .map((n) => n.node)
    .filter((n) => n.tag === 'button')
}

/** Markdown visible without expanding anything (top-level `body.elements` markdown). */
function firstScreen(card: Card): string {
  return body(card)
    .filter((e) => e.tag === 'markdown')
    .map((e) => String(e.content))
    .join('\n')
}

function question(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    questionId: 'q_1',
    conversationKey: 'conv',
    tenantAppScope: 'scope',
    chatId: 'oc_grp',
    chatType: 'group',
    messageId: 'om_q',
    targetBot: 'Rotta',
    question: '上线窗口选哪个？',
    options: [{ label: '今晚' }, { label: '明早' }],
    multi: false,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

function allCards(): Array<{ name: string; card: Card }> {
  const out: Array<{ name: string; card: Card }> = []
  for (const stage of STAGES) {
    for (const compact of [false, true]) {
      out.push({
        name: `${stage}${compact ? ' compact' : ''}`,
        card: buildStageCard({
          stage,
          compact,
          botName: 'Rotta',
          requestId: 'req_0f8e2c3a',
          promptPreview: NOISY_PROMPT,
          progressHistory: [{ at: 1, stage: '分析', text: '读日志 https://x.y/z' }],
          finalAnswer: `根因在 https://x.y/nginx 的 req_abc 配置。${'详细'.repeat(500)}`,
          errorMessage: '回调超时 req_0f8e2c3a',
          elapsedMs: 192_000
        })
      })
    }
  }
  out.push({ name: 'notify', card: buildNotifyCard({ botName: 'Rotta', notifyId: 'ntf_1', text: NOISY_PROMPT }) })
  out.push({ name: 'notify compact', card: buildNotifyCard({ botName: 'Rotta', notifyId: 'ntf_1', text: NOISY_PROMPT, compact: true }) })
  out.push({ name: 'notice', card: buildNoticeCard('https://x.y 请在 `/Rotta` 后附带具体任务内容。', SOURCE) })
  const spec: ItemCardSpec = { title: '迁移计费表到新库 https://x.y req_1', status: 'in_progress' }
  out.push({ name: 'item', card: buildItemCard({ spec, botName: 'Rotta' }) })
  out.push({ name: 'question', card: buildQuestionCard({ record: question({ question: NOISY_PROMPT }), botName: 'Rotta' }) })
  return out
}

test('every card builder writes a short, id-free config.summary, keeps update_multi and drops wide_screen_mode', () => {
  for (const { name, card } of allCards()) {
    assert.equal(card.schema, '2.0', name)
    const config = card.config as Node
    assert.equal(config.update_multi, true, `${name}: update_multi`)
    assert.equal('wide_screen_mode' in config, false, `${name}: no 1.0 wide_screen_mode`)
    const summary = summaryOf(card)
    assert.ok(summary.trim().length > 0, `${name}: summary present`)
    assert.ok(runes(summary) <= SUMMARY_MAX_RUNES, `${name}: "${summary}" is ${runes(summary)} runes`)
    assert.equal(/req_|ntf_|ou_|https?:|:\/\//.test(summary), false, `${name}: "${summary}" leaks an id or URL`)
    assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES, `${name}: ${jsonByteLength(card)} bytes`)
  }
})

test('summary templates read like the design: [状态] Bot：<摘要>', () => {
  const stage = (s: CardStage, extra: Partial<Parameters<typeof buildStageCard>[0]> = {}) =>
    summaryOf(buildStageCard({ stage: s, botName: 'Rotta', requestId: 'req_1', promptPreview: '修复登录页 404', ...extra }))
  assert.equal(stage('received'), '[处理中] Rotta：修复登录页 404')
  assert.equal(stage('processing'), '[处理中] Rotta：修复登录页 404')
  assert.equal(stage('completed', { finalAnswer: '根因是 nginx 少了 /app 前缀。已修复。' }), '[已完成] Rotta：根因是 nginx 少了 /app 前缀')
  assert.equal(stage('completed', { finalAnswer: '好的', compact: true }), 'Rotta：好的')
  assert.equal(stage('timeout'), '[超时] Rotta 还没回复：修复登录页 404')
  assert.equal(stage('failed', { errorMessage: 'boom' }), '[失败] Rotta：修复登录页 404')
  assert.equal(summaryOf(buildNotifyCard({ botName: 'ayuta', notifyId: 'ntf_1', text: '客户邮件草稿已写好。见附件' })), 'ayuta：客户邮件草稿已写好')
  assert.equal(summaryOf(buildNoticeCard('请输入具体需求内容后再发送。', SOURCE)), 'Orca 助手：请输入具体需求内容后再发送')
  assert.equal(
    summaryOf(buildQuestionCard({ record: question(), botName: 'Rotta' })),
    '[需要你决定] Rotta：上线窗口选哪个'
  )
  assert.equal(
    summaryOf(buildItemCard({ spec: { title: '迁移计费表', status: 'in_progress' }, botName: 'Rotta' })),
    '[进行中] 迁移计费表 · Rotta'
  )
  // Long inputs give way to the cap, never to the Bot name or the state tag.
  const long = stage('timeout', { promptPreview: '很长的请求'.repeat(30), botName: 'ayuta' })
  assert.ok(long.startsWith('[超时] ayuta 还没回复：'))
  assert.ok(runes(long) <= SUMMARY_MAX_RUNES)
})

test('full stage cards: conclusion-first title, meta subtitle, one Bot text_tag, status-only templates, request id folded', () => {
  const expected: Record<CardStage, { template: string; title: string; subtitle: RegExp }> = {
    received: { template: 'wathet', title: '已收到 · 修复登录页 404', subtitle: /等待开工/ },
    processing: { template: 'blue', title: '处理中 · 修复登录页 404', subtitle: /^已用 3 分 12 秒 · 分析$/ },
    completed: { template: 'green', title: '已完成 · 修复登录页 404', subtitle: /^用时 3 分 12 秒$/ },
    failed: { template: 'red', title: '失败 · 修复登录页 404', subtitle: /用时 3 分 12 秒/ },
    timeout: { template: 'yellow', title: '还没等到回复 · 修复登录页 404', subtitle: /^已等 3 分 12 秒 · 原来那轮可能仍在跑$/ }
  }
  for (const stage of STAGES) {
    const card = buildStageCard({
      stage,
      botName: 'Rotta',
      botColor: 'violet',
      requestId: 'req_7c1',
      promptPreview: '修复登录页 404',
      progressHistory: [{ at: 1, stage: '分析', text: '读日志' }],
      finalAnswer: '修好了',
      errorMessage: '挂了',
      elapsedMs: 192_000
    })
    const h = header(card)
    assert.equal(h.template, expected[stage].template, stage)
    assert.equal((h.title as Node).content, expected[stage].title, stage)
    assert.match(String((h.subtitle as Node).content), expected[stage].subtitle, stage)
    assert.deepEqual(h.text_tag_list, [{ tag: 'text_tag', text: { tag: 'plain_text', content: 'Rotta' }, color: 'violet' }])
    // No noisy grey footer on the first screen: request id lives in the collapsed 运行详情 panel.
    assert.equal(firstScreen(card).includes('req_7c1'), false, `${stage}: request id off the first screen`)
    const details = panels(card).find((p) => panelTitle(p).includes('运行详情'))
    assert.ok(details, `${stage}: 运行详情 panel`)
    assert.equal(details.expanded, false)
    assert.match(JSON.stringify(details.elements), /req_7c1/)
  }
  // Templates never use a Bot color; Bot colors are never status colors.
  for (const color of BOT_TAG_COLORS) assert.equal(STATUS_TEMPLATES.has(color), false, color)
})

test('notify cards use the neutral default template (not indigo) and keep the notify id off the first screen', () => {
  const card = buildNotifyCard({ botName: 'Rotta', notifyId: 'ntf_42', text: '部署完成。详情见下', botColor: 'violet' })
  assert.equal(header(card).template, 'default')
  assert.equal(((header(card).title as Node).content), '部署完成')
  assert.deepEqual((header(card).text_tag_list as Node[])[0].color, 'violet')
  assert.equal(firstScreen(card).includes('ntf_42'), false)
  assert.match(JSON.stringify(panels(card)), /ntf_42/)
  // Default color when the caller resolves none.
  assert.equal((header(buildNotifyCard({ botName: 'X', notifyId: 'n', text: 't' })).text_tag_list as Node[])[0].color, 'indigo')
})

test('compact cards lead with an inline Bot text_tag and carry no request id or header', () => {
  const answer = buildStageCard({
    stage: 'completed',
    compact: true,
    botName: 'Rotta',
    botColor: 'violet',
    requestId: 'req_7c1',
    promptPreview: 'p',
    finalAnswer: '路由前缀少了 /app'
  })
  assert.equal(answer.header, undefined)
  assert.equal(firstScreen(answer), "<text_tag color='violet'>Rotta</text_tag> 路由前缀少了 /app")
  assert.equal(JSON.stringify(answer).includes('req_7c1'), false)

  // Block markdown keeps its own line so the fence / list still renders.
  const block = buildStageCard({ stage: 'completed', compact: true, botName: 'ayuta', requestId: 'r', promptPreview: 'p', finalAnswer: '```js\nx()\n```' })
  assert.ok(firstScreen(block).startsWith("<text_tag color='indigo'>ayuta</text_tag>\n```js"))

  const progress = buildStageCard({ stage: 'processing', compact: true, botName: 'Rotta', botColor: 'violet', requestId: 'req_7c1', promptPreview: 'p' })
  assert.ok(firstScreen(progress).startsWith("<text_tag color='violet'>Rotta</text_tag> <font color=\"grey\">处理中</font>"))
  assert.equal(JSON.stringify(progress).includes('req_7c1'), false)

  const notify = buildNotifyCard({ botName: 'Rotta', notifyId: 'ntf_1', text: '已建事项', compact: true, botColor: 'lime' })
  assert.equal(firstScreen(notify), "<text_tag color='lime'>Rotta</text_tag> 已建事项")
  assert.equal(JSON.stringify(notify).includes('ntf_1'), false)
})

test('Bot colors: default Bot indigo, botRoutes in order violet / turquoise / lime (cycling), unknown indigo', () => {
  const { routes } = resolveBotRoutes({
    targetBot: 'anna',
    webhookUrl: 'https://w/a',
    botRoutes: 'Rotta=https://w/r\nayuta=https://w/y\nfour=https://w/4\nfive=https://w/5'
  })
  assert.deepEqual(
    ['anna', 'rotta', 'AYUTA', 'four', 'five', 'ghost'].map((name) => botTagColor(routes, name)),
    ['indigo', 'violet', 'turquoise', 'lime', 'violet', 'indigo']
  )
})

test('long bodies show only the lead paragraph first and fold the rest; the lead never splits a code block', () => {
  const paragraph = '结论：根因是 nginx 少了 /app 前缀，已在 PR #212 修复并通过回归。'
  const long = `${paragraph}\n\n${'背景说明。'.repeat(200)}`
  const card = buildStageCard({ stage: 'completed', botName: 'Rotta', requestId: 'r', promptPreview: 'p', finalAnswer: long })
  assert.equal(firstScreen(card), paragraph)
  const full = panels(card).find((p) => panelTitle(p).includes('展开全文'))
  assert.ok(full)
  assert.equal(full.expanded, false)
  assert.match(panelTitle(full), /展开全文（约 1,0\d\d 字）/)
  assert.match(JSON.stringify(full.elements), /背景说明/)

  // > 12 lines folds even when short; a fenced block with blank lines inside is never split.
  const fenced = `看这段：\n\`\`\`ts\nconst a = 1\n\nconst b = 2\n${'x()\n'.repeat(4)}\`\`\`\n${'行\n'.repeat(10)}`
  const fencedCard = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: fenced })
  for (const e of body(fencedCard).filter((el) => el.tag === 'markdown')) {
    const fences = (String(e.content).match(/```/g) ?? []).length
    assert.equal(fences % 2, 0, `balanced fences on the first screen: ${String(e.content)}`)
  }

  // A lead paragraph whose code block straddles the 300-rune lead cap: only the prose stays.
  const prose = '说明'.repeat(120) // 240 runes
  const straddle = `${prose}\n\`\`\`\n${'console.log(1)\n'.repeat(10)}\`\`\`\n\n${'尾'.repeat(700)}`
  const straddleCard = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: straddle })
  assert.equal(firstScreen(straddleCard), prose)
  assert.ok(runes(firstScreen(straddleCard)) <= FOLD_LIMITS.leadRunes)
  assert.match(JSON.stringify(panels(straddleCard)[0].elements), /console\.log/)

  // A long single paragraph is cut at a sentence end within 300 runes.
  const sentences = '这是一句话。'.repeat(150)
  const cut = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: sentences }))
  assert.ok(runes(cut) <= FOLD_LIMITS.leadRunes && cut.endsWith('。'))

  // Short answers are untouched.
  const short = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: '好的' })
  assert.equal(firstScreen(short), '好的')
  assert.equal(panels(short).some((p) => panelTitle(p).includes('展开全文')), false)
})

test('a code block longer than 15 lines never sits on the first screen', () => {
  const answer = `改动如下：\n\`\`\`diff\n${'+ line\n'.repeat(16)}\`\`\``
  const card = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: answer })
  assert.equal(firstScreen(card), '改动如下：')
  assert.match(JSON.stringify(panels(card)[0].elements), /\+ line/)
  const notify = buildNotifyCard({ botName: 'B', notifyId: 'n', text: answer, compact: true })
  assert.equal(firstScreen(notify).includes('+ line'), false)
})

test('progress cards show the latest 3 steps (≤ 80 runes each) and fold older ones; long quoted requests fold', () => {
  const history = Array.from({ length: 5 }, (_, i) => ({ at: i, stage: `S${i}`, text: `step-${i} ${'进'.repeat(200)}` }))
  const card = buildStageCard({ stage: 'processing', botName: 'B', requestId: 'r', promptPreview: 'p', progressHistory: history })
  const screen = firstScreen(card)
  assert.deepEqual(['step-0', 'step-1', 'step-2', 'step-3', 'step-4'].map((s) => screen.includes(s)), [false, false, true, true, true])
  for (const line of screen.split('\n').filter((l) => l.startsWith('- '))) {
    const text = line.replace(/^- \*\*S\d\*\*：/, '')
    assert.ok(runes(text) <= FOLD_LIMITS.stepRunes, `${runes(text)} runes`)
  }
  const older = panels(card).find((p) => panelTitle(p).includes('更早的 2 步'))
  assert.ok(older)
  assert.match(JSON.stringify(older.elements), /step-0[\s\S]*step-1/)

  const short = buildStageCard({ stage: 'received', botName: 'B', requestId: 'r', promptPreview: '短请求' })
  assert.match(firstScreen(short), /> 短请求/)
  const longPrompt = '长'.repeat(FOLD_LIMITS.quoteRunes + 1)
  const quoted = buildStageCard({ stage: 'received', botName: 'B', requestId: 'r', promptPreview: longPrompt })
  assert.equal(firstScreen(quoted).includes(longPrompt), false)
  assert.ok(panels(quoted).some((p) => panelTitle(p).includes('原始请求') && JSON.stringify(p.elements).includes(longPrompt)))
})

test('oversized inputs stay within 28 KB on every builder, folded or not', () => {
  const huge = `${'界'.repeat(200)}\n\n${'界'.repeat(30_000)}`
  const cards: Card[] = [
    ...STAGES.flatMap((stage) =>
      [false, true].map((compact) =>
        buildStageCard({
          stage,
          compact,
          botName: 'B'.repeat(500),
          requestId: 'r',
          promptPreview: huge,
          finalAnswer: huge,
          errorMessage: huge,
          note: huge,
          source: SOURCE,
          progressHistory: Array.from({ length: 9 }, (_, i) => ({ at: i, stage: huge, text: huge }))
        })
      )
    ),
    buildNotifyCard({ botName: 'B'.repeat(500), notifyId: 'n', text: huge }),
    buildNotifyCard({ botName: 'B', notifyId: 'n', text: huge, compact: true }),
    buildNoticeCard(huge, SOURCE)
  ]
  for (const card of cards) assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES, `${jsonByteLength(card)} bytes`)
})

test('decision card: Bot tag, headline title, folded long context, form never inside a collapsible_panel', () => {
  const card = buildQuestionCard({ record: question(), botName: 'Rotta', botColor: 'violet' })
  assert.equal(((header(card).title as Node).content), '需要你决定：上线窗口选哪个')
  assert.match(String((header(card).subtitle as Node).content), /2 个选项/)
  assert.deepEqual((header(card).text_tag_list as Node[])[0], { tag: 'text_tag', text: { tag: 'plain_text', content: 'Rotta' }, color: 'violet' })
  assert.equal(header(card).template, 'orange')
  // The question id only travels in callback values, never in visible text (no grey footer).
  assert.equal(firstScreen(card).includes('q_1') || JSON.stringify(card.header).includes('q_1'), false)

  const context = '上线窗口选哪个？\n今晚流量低\n但值班只有一人\n明早全员但流量高\n下周一与版本窗口对齐'
  const long = buildQuestionCard({ record: question({ question: context, multi: true }), botName: 'Rotta' })
  const panel = panels(long).find((p) => panelTitle(p).includes('完整问题与背景'))
  assert.ok(panel)
  // First screen: the first 3 question lines only; the full context sits in the folded panel.
  assert.equal(String(body(long)[0].content), '上线窗口选哪个？\n今晚流量低\n但值班只有一人')
  assert.match(JSON.stringify(panel.elements), /下周一与版本窗口对齐/)
  for (const { node, ancestors } of nodes(long)) {
    if (node.tag === 'form') {
      assert.equal(ancestors.some((a) => a.tag === 'collapsible_panel'), false, 'form outside collapsible_panel')
    }
  }
  assert.ok(nodes(long).some((n) => n.node.tag === 'form'))
  const submit = buttonsOf(long).find((b) => b.name === 'lbb_ask_submit')
  assert.equal(submit?.size, 'medium')

  const answered = buildQuestionCard({
    record: question({ answered: { at: 0, indexes: [0], labels: ['今晚'] } }),
    botName: 'Rotta'
  })
  assert.equal(header(answered).template, 'green')
  assert.match(summaryOf(answered), /^\[已回答\] Rotta：/)
})

test('decision buttons: recommended is primary medium; > 3 options or labels > 6 runes stack full width, else flow row', () => {
  const row = buildQuestionCard({ record: question({ recommendedIndex: 1 }), botName: 'R' })
  const rowButtons = buttonsOf(row)
  assert.deepEqual(rowButtons.map((b) => [b.type, b.size]), [['default', 'small'], ['primary_filled', 'medium']])
  const columnSet = body(row).find((e) => e.tag === 'column_set')
  assert.equal(columnSet?.flex_mode, 'flow')
  assert.equal(rowButtons.some((b) => b.width === 'fill'), false)

  const many = buildQuestionCard({
    record: question({ options: ['A', 'B', 'C', 'D'].map((label) => ({ label })), recommendedIndex: 0 }),
    botName: 'R'
  })
  const longLabel = buildQuestionCard({ record: question({ options: [{ label: '今晚 22:00 上线' }, { label: '明早' }] }), botName: 'R' })
  for (const card of [many, longLabel]) {
    assert.equal(body(card).some((e) => e.tag === 'column_set'), false)
    const stacked = body(card).filter((e) => e.tag === 'button')
    assert.ok(stacked.length >= 2)
    for (const b of stacked) assert.equal(b.width, 'fill')
  }
  assert.equal(body(many).filter((e) => e.tag === 'button')[0].size, 'medium')
})

test('item card: Bot + status tags (≤ 3), question on top, medium primary action, long description and extra links folded', () => {
  const spec: ItemCardSpec = {
    title: '迁移计费表到新库',
    status: 'needs_you',
    doneMeans: '新旧库对账 0 差异',
    description: '把 billing_v1 迁到 pg-17，保留历史账单。'.repeat(4),
    question: '周末能停写 30 分钟吗？',
    links: Array.from({ length: 5 }, (_, i) => ({ label: `链接${i}`, url: `https://x.y/${i}` }))
  }
  const card = buildItemCard({ spec, botName: 'Rotta', botColor: 'violet' })
  const tags = header(card).text_tag_list as Node[]
  assert.ok(tags.length <= 3)
  assert.deepEqual(tags.map((t) => [(t.text as Node).content, t.color]), [['Rotta', 'violet'], ['需要你', 'orange']])
  assert.equal(((header(card).subtitle as Node).content), '完成标准：新旧库对账 0 差异')
  assert.match(String(body(card)[0].content), /等你回答.*周末能停写/)
  const screen = firstScreen(card)
  assert.ok(screen.includes('链接2') && !screen.includes('链接3'))
  assert.equal(screen.includes('billing_v1'), false)
  const folded = panels(card)
  assert.equal(folded.length, 1)
  assert.equal(panelTitle(folded[0]).includes('背景与其余 2 个链接'), true)
  assert.match(JSON.stringify(folded[0].elements), /billing_v1[\s\S]*链接3[\s\S]*链接4/)
  assert.deepEqual(buttonsOf(card).map((b) => [b.text && (b.text as Node).content, b.size]), [
    ['完成', 'medium'],
    ['暂缓', 'small'],
    ['取消', 'small']
  ])
  assert.equal(summaryOf(card), '[需要你] 迁移计费表到新库 · Rotta')
  // No bottom grey footer repeating the Bot name.
  assert.equal(screen.includes('事项卡 ·'), false)
})

test('quoted cards: extractCardText skips buttons, grey footers and config, and renders inline Bot tags', () => {
  const item = buildItemCard({ spec: { title: '修复 flaky 测试', status: 'in_progress', question: '要不要重跑？' }, botName: 'Rotta' })
  const text = describeMessageContent('interactive', JSON.stringify(item))
  assert.ok(text.startsWith('[卡片]'))
  assert.match(text, /修复 flaky 测试/)
  assert.match(text, /要不要重跑/)
  const lines = text.split('\n')
  for (const label of ['完成', '暂缓', '取消', '取消这个事项？']) assert.equal(lines.includes(label), false, label)

  const result = buildStageCard({ stage: 'completed', botName: 'Rotta', requestId: 'req_9', promptPreview: '修复登录页', finalAnswer: '根因是 nginx。' })
  const quoted = describeMessageContent('interactive', JSON.stringify(result))
  assert.match(quoted, /已完成 · 修复登录页/)
  assert.match(quoted, /根因是 nginx/)
  assert.equal(quoted.includes('req_9'), false, 'grey run details are metadata')
  assert.equal(quoted.includes('[已完成] Rotta'), false, 'config.summary is not repeated')

  const compact = buildStageCard({ stage: 'completed', compact: true, botName: 'Rotta', requestId: 'r', promptPreview: 'p', finalAnswer: '好的' })
  assert.match(describeMessageContent('interactive', JSON.stringify(compact)), /\[Rotta\] 好的/)

  const legacy = { elements: [{ tag: 'markdown', content: '正文' }, { tag: 'markdown', content: '<font color="grey">Bot: X · Request: `req_1`</font>' }] }
  assert.equal(describeMessageContent('interactive', JSON.stringify(legacy)), '[卡片]\n正文')
})

test('getMessage / listMessages request the original card JSON (card_msg_content_type=user_card_content) on both transports', async () => {
  const urls: string[] = []
  const fetchImpl = (async (url: string | URL) => {
    urls.push(String(url))
    if (String(url).endsWith('/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-1', expire: 7200 }))
    }
    return new Response(JSON.stringify({ code: 0, data: { items: [] } }))
  }) as typeof fetch
  const direct = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 's', domain: 'https://open.feishu.cn', fetchImpl })
  await direct.getMessage('om_1')
  assert.equal(new URL(urls.at(-1)!).searchParams.get('card_msg_content_type'), 'user_card_content')
  await direct.listMessages({ container: { type: 'thread', threadId: 'omt_1' }, pageSize: 20 })
  assert.equal(new URL(urls.at(-1)!).searchParams.get('card_msg_content_type'), 'user_card_content')

  const calls: Array<{ params?: Record<string, string> }> = []
  class FakeClient {
    request = async (req: { params?: Record<string, string> }) => {
      calls.push(req)
      return { code: 0, data: { items: [] } }
    }
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client: FakeClient, WSClient: class {}, EventDispatcher: class {} } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_x', appSecret: 's', domain: 'https://open.feishu.cn' }
  )
  await sdk.getMessage('om_q')
  assert.equal(calls.at(-1)?.params?.card_msg_content_type, 'user_card_content')
  await sdk.listMessages({ container: { type: 'chat', chatId: 'oc_g' }, pageSize: 20 })
  assert.equal(calls.at(-1)?.params?.card_msg_content_type, 'user_card_content')
})

// ---- handleBotProgress throttle --------------------------------------------------------------

const NOW = 1_795_666_800_000
const SETTINGS: BridgeSettings = {
  appId: 'cli_fixture',
  domain: 'https://open.feishu.cn',
  targetBot: 'anna',
  webhookUrl: 'https://example.com/anna',
  botRoutes: 'Rotta=https://example.com/rotta',
  allowedChatIds: '',
  transportMode: 'direct',
  callbackPort: 0,
  requestTimeoutSec: 600,
  autoConnect: false,
  allowGroupPrefixWithoutMention: false,
  groupReplyMode: 'in-place',
  groupRecentContextMessages: 40,
  groupRecentContextOverrides: '',
  contextImages: 10
}

function dmRequest(id: string): BridgeRequestRecord {
  return {
    requestId: id,
    messageId: `om_${id}`,
    chatId: 'oc_dm',
    chatType: 'p2p',
    conversationKey: 'conv_dm',
    senderOpenId: 'ou_owner',
    rawText: '修复登录页 404',
    promptText: '修复登录页 404',
    targetBot: 'Rotta',
    status: 'dispatched',
    progressMessageId: `card_${id}`,
    progressHistory: [],
    createdAt: NOW,
    updatedAt: NOW,
    dispatchedAt: NOW,
    deadlineAt: NOW + 600_000
  }
}

function engineHarness(progressPatchIntervalMs?: number, options: { realClock?: boolean } = {}) {
  const data = new Map<string, JsonValue>([[STORAGE_KEYS.requests, JSON.parse(JSON.stringify([dmRequest('req_a')])) as JsonValue]])
  const io = { writeDelayMs: 0 }
  const storage = {
    get: async (key: string) => structuredClone(data.get(key) ?? null),
    set: async (key: string, value: JsonValue) => {
      if (io.writeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, io.writeDelayMs))
      data.set(key, structuredClone(value))
    },
    delete: async (key: string) => void data.delete(key),
    keys: async () => Array.from(data.keys())
  }
  const transport = new MockLarkTransport()
  const clock = { now: NOW }
  const store = new BridgeStore(storage)
  const engine = new BridgeEngine({
    store,
    getSettings: () => SETTINGS,
    hasAppSecret: () => true,
    getTransport: () => transport,
    getConnectionSnapshot: () => transport.getStatus(),
    getDispatcher: () => ({ dispatch: async () => ({ accepted: true, attempts: 1 }) }),
    now: options.realClock ? () => Date.now() : () => clock.now,
    progressPatchIntervalMs
  })
  const pendingThrottles = () => (engine as unknown as { progressThrottles: Map<string, unknown> }).progressThrottles.size
  const patchTexts = () => transport.cardPatches.map((p) => JSON.stringify(p.card))
  return { engine, transport, clock, store, io, pendingThrottles, patchTexts }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('progress PATCHes are throttled to one per 2 s per request: first at once, the rest coalesced to the latest frame', async () => {
  assert.equal(PROGRESS_PATCH_INTERVAL_MS, 2000)
  const h = engineHarness()
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
  assert.equal(h.transport.cardPatches.length, 1, 'first progress patches immediately')
  const first = h.patchTexts()[0]
  assert.match(first, /step-1/)
  assert.match(first, /"color":"violet"/, 'Rotta (first botRoutes entry) is violet')
  h.clock.now += 500
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' })
  h.clock.now += 1499
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-3' })
  assert.equal(h.transport.cardPatches.length, 1, 'frames inside the window are coalesced')
  assert.equal(h.store.getRequest('req_a')?.progressHistory.length, 3, 'every frame is still recorded')
  h.clock.now += 1
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-4' })
  assert.equal(h.transport.cardPatches.length, 2, 'a frame after the window patches at once')
  assert.match(h.patchTexts()[1], /step-4/)
  h.engine.dispose()
  assert.equal(h.pendingThrottles(), 0)
})

test('a coalesced progress frame flushes once with the latest progress when the window ends', async () => {
  const h = engineHarness(40)
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
  h.clock.now += 5
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' })
  h.clock.now += 5
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-3' })
  assert.equal(h.transport.cardPatches.length, 1)
  h.clock.now += 40 // the window ends (the flush rechecks the engine clock)
  await sleep(120)
  assert.equal(h.transport.cardPatches.length, 2, 'exactly one flush for the window')
  assert.match(h.patchTexts()[1], /step-3/)
  h.engine.dispose()
})

for (const terminal of ['complete', 'fail', 'timeout'] as const) {
  test(`a pending progress flush is cancelled by ${terminal}: it never overwrites the terminal card and leaves no timer`, async () => {
    const h = engineHarness(40)
    await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
    h.clock.now += 5
    await h.engine.handleBotProgress({ requestId: 'req_a', text: 'LATE_FRAME' })
    assert.equal(h.pendingThrottles(), 1, 'a flush is pending')
    if (terminal === 'complete') assert.equal((await h.engine.handleBotComplete({ requestId: 'req_a', answer: 'FINAL' })).ok, true)
    if (terminal === 'fail') assert.equal((await h.engine.handleBotFail({ requestId: 'req_a', error: 'FINAL' })).ok, true)
    if (terminal === 'timeout') assert.equal(await h.engine.handleTimeout('req_a'), true)
    assert.equal(h.pendingThrottles(), 0, 'throttle and its timer are cleared on the terminal transition')
    const patches = h.transport.cardPatches.length
    await sleep(120)
    assert.equal(h.transport.cardPatches.length, patches, 'no late progress PATCH after the terminal card')
    assert.equal(h.patchTexts().some((t) => t.includes('LATE_FRAME')), false)
    const last = h.patchTexts().at(-1)!
    assert.match(last, terminal === 'timeout' ? /"template":"yellow"/ : /FINAL/)
    h.engine.dispose()
  })
}

test('dispose cancels pending progress flushes', async () => {
  const h = engineHarness(40)
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
  h.clock.now += 5
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' })
  h.engine.dispose()
  assert.equal(h.pendingThrottles(), 0)
  await sleep(120)
  assert.equal(h.transport.cardPatches.length, 1)
})

// ---- `/typo` hint ----------------------------------------------------------------------------

const GUARD_CTX: GuardContext = {
  ownerState: { ownerOpenId: 'ou_owner' },
  allowedChatIds: ['oc_grp'],
  defaultRoute: { name: 'anna', webhookUrl: 'https://w/anna', isDefault: true },
  routes: [
    { name: 'anna', webhookUrl: 'https://w/anna', isDefault: true },
    { name: 'Rotta', webhookUrl: 'https://w/rotta', isDefault: false },
    { name: 'ayuta', webhookUrl: 'https://w/ayuta', isDefault: false }
  ],
  botOpenId: 'ou_bot',
  now: 0
}

function dm(text: string): LarkIncomingMessage {
  return {
    messageId: 'om_dm',
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text,
    mentions: [],
    createTimeMs: 0
  }
}

test('DM /typo: a near-miss Bot name gets a suggestion instead of reaching the default Bot', () => {
  const cases: Array<[string, string, string]> = [
    ['/Rota hi', 'Rota', 'Rotta'],
    ['/ayut 写邮件', 'ayut', 'ayuta'],
    ['/ana: 谁接', 'ana', 'anna']
  ]
  for (const [text, token, closest] of cases) {
    const decision = evaluateIncomingMessage(dm(text), GUARD_CTX)
    assert.equal(decision.action, 'reply_only', text)
    assert.equal(
      decision.action === 'reply_only' && decision.replyText,
      `没有 /${token}。你是不是想找 /${closest}？可用：/anna /Rotta /ayuta`
    )
  }
})

test('DM pass-through: file paths and unrelated slash text still reach the default Bot unchanged', () => {
  for (const text of ['/Users/foo/bar', '/tmp/x.log 帮我看下', '/compact', '/review 这个 PR', '/ 空格']) {
    const decision = evaluateIncomingMessage(dm(text), GUARD_CTX)
    assert.equal(decision.action, 'dispatch', text)
    assert.equal(decision.action === 'dispatch' && decision.targetBot, 'anna')
    assert.equal(decision.action === 'dispatch' && decision.promptText, text.trim())
  }
  const routed = evaluateIncomingMessage(dm('/rotta 修一下'), GUARD_CTX)
  assert.equal(routed.action === 'dispatch' && routed.targetBot, 'Rotta')
})

test('group @bot /unknown refusal suggests the closest Bot only for near misses', () => {
  const at = (text: string): LarkIncomingMessage => ({
    ...dm(`@_user_1 ${text}`),
    chatId: 'oc_grp',
    chatType: 'group',
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Orca 助手' }]
  })
  const near = evaluateIncomingMessage(at('/Rota 登录页为什么 404'), GUARD_CTX)
  assert.equal(near.action, 'reply_only')
  assert.match(near.action === 'reply_only' ? near.replyText : '', /^没有名为 `\/Rota` 的 Orca Bot。你是不是想找 `\/Rotta`？可用：/)
  const far = evaluateIncomingMessage(at('/Deploy 上线'), GUARD_CTX)
  assert.equal(far.action === 'reply_only' && far.replyText.includes('你是不是想找'), false)
})

// ---- Round 1 review regressions ------------------------------------------------------------

test('R1-1: a disposed engine neither PATCHes progress nor arms progress timers', async () => {
  const h = engineHarness(40)
  h.engine.dispose()
  assert.equal((await h.engine.handleBotProgress({ requestId: 'req_a', text: 'after-dispose' })).ok, true)
  assert.equal(h.transport.cardPatches.length, 0)
  assert.equal(h.pendingThrottles(), 0)
  await sleep(80)
  assert.equal(h.transport.cardPatches.length, 0)
})

test('R1-1: a storage write straddling the window end never PATCHes the same latest frame twice', async () => {
  const h = engineHarness(40)
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
  h.clock.now += 5
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' }) // coalesced, timer armed
  h.io.writeDelayMs = 80 // step-3's write outlives the timer: the flush queues behind it
  h.clock.now += 5
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-3' })
  h.io.writeDelayMs = 0
  h.clock.now += 40 // the window ends (the flush rechecks the engine clock)
  await sleep(150)
  assert.equal(h.transport.cardPatches.length, 2, 'first frame + one flush of the latest frame')
  assert.match(h.patchTexts()[1], /step-3/)
  h.engine.dispose()
})

test('R1-2: oversized item and decision cards fit 28 KB and keep links, buttons and callback values', () => {
  const links = Array.from({ length: 10 }, (_, i) => ({ label: `链接${i}😀`, url: `https://x.y/${i}/${'a'.repeat(960)}` }))
  const item = buildItemCard({
    spec: {
      title: '界'.repeat(100),
      status: 'needs_you',
      description: '界😀"'.repeat(8000),
      question: '😀\u0000'.repeat(8000),
      doneMeans: '\u0000'.repeat(5000),
      links
    },
    botName: 'Rotta'
  })
  assert.ok(jsonByteLength(item) <= MAX_CARD_BYTES, `item card ${jsonByteLength(item)} bytes`)
  const itemJson = JSON.stringify(item)
  for (const link of links) assert.ok(itemJson.includes(link.url), 'every link URL is intact')
  assert.deepEqual(buttonsOf(item).map((b) => (b.text as Node).content), ['完成', '暂缓', '取消'])

  // Links that cannot fit even alone: the first 3 stay, the folded extra links are left out.
  const hugeLinks = Array.from({ length: 10 }, (_, i) => ({ label: `L${i}`, url: `https://x.y/${i}/${'\u0000'.repeat(990)}` }))
  const crowded = buildItemCard({ spec: { title: 't', status: 'in_progress', links: hugeLinks }, botName: 'R' })
  assert.ok(jsonByteLength(crowded) <= MAX_CARD_BYTES, `crowded item card ${jsonByteLength(crowded)} bytes`)
  assert.ok(hugeLinks.slice(0, 3).every((l) => JSON.stringify(crowded).includes(JSON.stringify(l.url).slice(1, -1))))
  assert.match(JSON.stringify(crowded), /其余 7 个链接过长/)

  const options = Array.from({ length: 10 }, (_, i) => ({ label: `选项${i}😀`, detail: '\u0000界'.repeat(3000) }))
  for (const multi of [false, true]) {
    const card = buildQuestionCard({
      record: question({ question: `😀"\u0000\n${'界'.repeat(20000)}`, options, recommendedIndex: 2, multi }),
      botName: 'Rotta'
    })
    assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES, `decision card (multi=${multi}) ${jsonByteLength(card)} bytes`)
    if (multi) {
      const checkers = nodes(card).map((n) => n.node).filter((n) => n.tag === 'checker')
      assert.deepEqual(checkers.map((c) => c.name), options.map((_, i) => `lbb_opt_${i}`))
    } else {
      const optionButtons = buttonsOf(card)
      assert.deepEqual(
        optionButtons.map((b) => (b.text as Node).content),
        options.map((o, i) => (i === 2 ? `${o.label}（推荐）` : o.label))
      )
      assert.deepEqual(
        optionButtons.map((b) => (b.behaviors as Array<{ value: Node }>)[0].value),
        options.map((_, i) => ({ lbb: 1, kind: 'ask', q: 'q_1', i }))
      )
    }
  }
})

test('R1-3: summaries fall back to a constant label, never to a raw URL / open_id prompt', () => {
  const codeOnly = '```sh\nrm -rf build\n```'
  for (const prompt of ['https://example.com/a?b=1', 'ou_8f3a2c9d', '<at user_id="ou_1"></at>']) {
    const full = buildStageCard({ stage: 'completed', botName: 'Rotta', requestId: 'r', promptPreview: prompt, finalAnswer: codeOnly })
    assert.equal(summaryOf(full), '[已完成] Rotta：处理完成', prompt)
    const compact = buildStageCard({ stage: 'completed', compact: true, botName: 'Rotta', requestId: 'r', promptPreview: prompt, finalAnswer: codeOnly })
    assert.equal(summaryOf(compact), 'Rotta：处理完成', prompt)
    const timeout = buildStageCard({ stage: 'timeout', botName: 'Rotta', requestId: 'r', promptPreview: prompt })
    assert.equal(summaryOf(timeout), '[超时] Rotta 还没回复：你的请求', prompt)
  }
  assert.equal(summaryOf(buildNotifyCard({ botName: 'Rotta', notifyId: 'n', text: codeOnly })), 'Rotta：新消息')
  assert.equal(summaryOf(buildNoticeCard('https://x.y', SOURCE)), 'Orca 助手：提示')
})

test('R1-4: folding tracks fence length, never splits a link, folds intact without a safe break, and closes a truncated fence', () => {
  const rest = '后续说明。'.repeat(150)
  // A 4-backtick fence: an inner ``` and a blank line do not end it.
  const longFence = `示例：\n\`\`\`\`md\n\`\`\`\n\nstill code\n\`\`\`\`\n\n${rest}`
  const fenced = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: longFence }))
  assert.ok(fenced.includes('still code') && fenced.endsWith('````'), fenced)

  // A link straddling the 300-rune cap moves the cut before the link.
  const prose = '字'.repeat(290)
  const link = '[很长的链接标签](https://example.com/very/long/path)'
  const linked = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: `${prose}${link}${'尾'.repeat(400)}` })
  assert.equal(firstScreen(linked), `${prose}…`)
  assert.match(JSON.stringify(panels(linked)[0].elements), /\[很长的链接标签\]\(https:\/\/example\.com\/very\/long\/path\)/)

  // No safe break inside the cap: nothing on the first screen, the whole text folds intact.
  const unbreakable = `[${'标'.repeat(400)}](https://x.y)${'尾'.repeat(400)}`
  const intact = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: unbreakable })
  assert.equal(firstScreen(intact), '')
  assert.equal((panels(intact)[0].elements as Node[])[0].content, unbreakable)

  // fitCard cutting into a huge code block closes the fence and keeps the conclusion lead.
  const huge = `结论：已修复。\n\n\`\`\`ts\n${'const x = "界界界界";\n'.repeat(3000)}\`\`\``
  const fit = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: huge })
  assert.ok(jsonByteLength(fit) <= MAX_CARD_BYTES)
  assert.equal(firstScreen(fit), '结论：已修复。')
  const folded = String((panels(fit)[0].elements as Node[])[0].content)
  assert.equal(folded.split('\n').filter((l) => l.startsWith('```')).length % 2, 0, 'fence closed after truncation')
  assert.ok(folded.endsWith('\n```'))

  // The decision-card context preview uses the same rules.
  const code = buildQuestionCard({ record: question({ question: '先看代码：\n```\na\nb\nc\nd\n```' }), botName: 'B' })
  assert.equal(String(body(code)[0].content), '先看代码：')
  assert.match(JSON.stringify(panels(code)[0].elements), /```\\na\\nb\\nc\\nd\\n```/)
})

test('R1-5: quoting an item card keeps its description (inline and folded); only generated footers are dropped', () => {
  const inline = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: '保留历史账单' }, botName: 'Rotta' })
  assert.match(describeMessageContent('interactive', JSON.stringify(inline)), /保留历史账单/)
  const longDescription = '把 billing_v1 迁到 pg-17，保留历史账单。'.repeat(4)
  const folded = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: longDescription }, botName: 'Rotta' })
  assert.ok(panels(folded).length > 0, 'description is folded')
  assert.ok(describeMessageContent('interactive', JSON.stringify(folded)).includes(longDescription))

  const legacy = {
    elements: [
      { tag: 'markdown', content: '正文' },
      { tag: 'markdown', content: '<font color="grey">事项卡 · Rotta · 进行中</font>' },
      { tag: 'markdown', content: '<font color="grey">Rotta · 点一个选项；也可以直接回复文字 · q_8f3a2c</font>' },
      { tag: 'markdown', content: '<font color="grey">Rotta · 正在处理中 · `req_7c1`</font>' },
      { tag: 'markdown', content: '<font color="grey">Bot: Rotta · Notify: `ntf_1` · Status: NOTIFY</font>' },
      { tag: 'markdown', content: '<font color="grey">该请求此前已等待超时，以下是稍后送达的结果</font>' }
    ]
  }
  assert.equal(describeMessageContent('interactive', JSON.stringify(legacy)), '[卡片]\n正文\n<font color="grey">该请求此前已等待超时，以下是稍后送达的结果</font>')
  const long = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'req_9', promptPreview: 'p', finalAnswer: `结论。\n\n${'细节'.repeat(400)}` })
  const quoted = describeMessageContent('interactive', JSON.stringify(long))
  assert.equal(quoted.includes('展开全文'), false, 'panel header chrome is skipped')
  assert.ok(quoted.includes('细节细节'), 'folded content is kept')
})

test('R1-6: typo hints need distance < half the Bot name (2-letter names never catch /ls)', () => {
  const route = (name: string, isDefault = false) => ({ name, webhookUrl: `https://w/${name}`, isDefault })
  const ctx: GuardContext = {
    ...GUARD_CTX,
    defaultRoute: route('OS', true),
    routes: [route('OS', true), route('abc'), route('anna'), route('Rotta')]
  }
  const reply = (text: string) => {
    const d = evaluateIncomingMessage(dm(text), ctx)
    return d.action === 'reply_only' ? d.replyText : `dispatch:${d.action === 'dispatch' ? d.targetBot : ''}`
  }
  assert.equal(reply('/ls -la'), 'dispatch:OS', '2-letter name: no distance-1 hint')
  assert.equal(reply('/OX hi'), 'dispatch:OS')
  assert.match(reply('/abd hi'), /想找 \/abc/, '3 letters: distance 1')
  assert.equal(reply('/an hi'), 'dispatch:OS', '4 letters: distance 2 is too far')
  assert.match(reply('/ana hi'), /想找 \/anna/)
  assert.match(reply('/Rot hi'), /想找 \/Rotta/, '5 letters: distance 2')
})

// ---- Round 2 review regressions ------------------------------------------------------------

/** Wraps `patchCard` with a delay; records when each PATCH starts and finishes. */
function slowPatches(transport: MockLarkTransport, delayMs: number) {
  const log = { started: [] as number[], finished: 0 }
  const original = transport.patchCard.bind(transport)
  transport.patchCard = async (messageId, card) => {
    log.started.push(Date.now())
    await sleep(delayMs)
    await original(messageId, card)
    log.finished++
  }
  return log
}

test('R2-1: dispose + drainProgressFlushes waits for progress PATCHes already on the wire (immediate and flushed)', async () => {
  const h = engineHarness(40)
  const patches = slowPatches(h.transport, 60)
  const pending = h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' }) // immediate PATCH in flight
  await sleep(10)
  h.engine.dispose()
  await h.engine.drainProgressFlushes()
  assert.equal(patches.finished, 1, 'the immediate PATCH settled before drain resolved')
  await pending

  const h2 = engineHarness(40)
  const patches2 = slowPatches(h2.transport, 60)
  await h2.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' })
  h2.clock.now += 5
  await h2.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' }) // coalesced: timer flush
  h2.clock.now += 40 // the window ends (the flush rechecks the engine clock)
  await sleep(50) // the timer fired: its PATCH is on the wire
  assert.equal(patches2.started.length, 2)
  h2.engine.dispose()
  await h2.engine.drainProgressFlushes()
  assert.equal(patches2.finished, 2, 'the flushed PATCH settled before drain resolved')
  await sleep(80)
  assert.equal(h2.transport.cardPatches.length, 2, 'nothing lands after the drain (restart-safe)')

  // Bounded: a PATCH that never settles does not hang shutdown.
  const h3 = engineHarness(40)
  h3.transport.patchCard = () => new Promise<void>(() => undefined)
  void h3.engine.handleBotProgress({ requestId: 'req_a', text: 'hung' })
  await sleep(10)
  h3.engine.dispose()
  const started = Date.now()
  await h3.engine.drainProgressFlushes(30)
  assert.ok(Date.now() - started < 1000)
})

test('R2-2: a write straddling the timer never lets two frames PATCH inside one throttle window', async () => {
  const interval = 100
  const h = engineHarness(interval, { realClock: true })
  const patches = slowPatches(h.transport, 0)
  const t0 = Date.now()
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-1' }) // sent at once
  await sleep(5)
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-2' }) // coalesced, timer armed
  await sleep(Math.max(0, 85 - (Date.now() - t0)))
  h.io.writeDelayMs = 50 // step-3's write outlives the timer
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-3' })
  h.io.writeDelayMs = 0
  await h.engine.handleBotProgress({ requestId: 'req_a', text: 'step-4' })
  await sleep(3 * interval)
  const gaps = patches.started.slice(1).map((at, i) => at - patches.started[i])
  for (const gap of gaps) assert.ok(gap >= interval - 10, `PATCHes ${gap} ms apart under a ${interval} ms interval`)
  assert.match(h.patchTexts().at(-1)!, /step-4/, 'the latest frame still lands')
  h.engine.dispose()
})

test('R2-3: CRLF code blocks fold as one block, and "运行详情…" prose survives quoting', () => {
  const crlf = `说明\r\n\`\`\`\r\na\r\n\r\nb\r\n\`\`\`\r\n\r\n${'后续说明。'.repeat(150)}`
  const screen = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: crlf }))
  assert.ok(screen.includes('\r\nb\r\n```'), `the blank line inside the CRLF block does not split it: ${JSON.stringify(screen)}`)

  const item = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: '运行详情见工单 239' }, botName: 'Rotta' })
  assert.match(describeMessageContent('interactive', JSON.stringify(item)), /运行详情见工单 239/)
  const legacy = { elements: [{ tag: 'markdown', content: '正文' }, { tag: 'markdown', content: '<font color="grey">运行详情 · 5 步 · req_7c</font>' }] }
  assert.equal(describeMessageContent('interactive', JSON.stringify(legacy)), '[卡片]\n正文')
})
