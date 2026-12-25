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
import { clipMarkdown } from './card-markdown'
import {
  buildNoticeCard,
  buildNotifyCard,
  buildStageCard,
  FOLD_LIMITS,
  jsonByteLength,
  MAX_CARD_BYTES,
  READING_POLICIES,
  SUMMARY_MAX_RUNES,
  type CardStage
} from './cards'
import { FeishuDirectTransport } from './feishu-transport'
import { buildItemCard, buildQuestionCard, normalizeAskInput } from './item-cards'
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
    targetBot: 'DemoBot',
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
          botName: 'DemoBot',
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
  out.push({ name: 'notify', card: buildNotifyCard({ botName: 'DemoBot', notifyId: 'ntf_1', text: NOISY_PROMPT }) })
  out.push({ name: 'notify compact', card: buildNotifyCard({ botName: 'DemoBot', notifyId: 'ntf_1', text: NOISY_PROMPT, compact: true }) })
  out.push({ name: 'notice', card: buildNoticeCard('https://x.y 请在 `/DemoBot` 后附带具体任务内容。', SOURCE) })
  const spec: ItemCardSpec = { title: '迁移计费表到新库 https://x.y req_1', status: 'in_progress' }
  out.push({ name: 'item', card: buildItemCard({ spec, botName: 'DemoBot' }) })
  out.push({ name: 'question', card: buildQuestionCard({ record: question({ question: NOISY_PROMPT }), botName: 'DemoBot' }) })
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
    summaryOf(buildStageCard({ stage: s, botName: 'DemoBot', requestId: 'req_1', promptPreview: '修复登录页 404', ...extra }))
  assert.equal(stage('received'), '[处理中] DemoBot：修复登录页 404')
  assert.equal(stage('processing'), '[处理中] DemoBot：修复登录页 404')
  assert.equal(stage('completed', { finalAnswer: '根因是 nginx 少了 /app 前缀。已修复。' }), '[已完成] DemoBot：根因是 nginx 少了 /app 前缀')
  assert.equal(stage('completed', { finalAnswer: '好的', compact: true }), 'DemoBot：好的')
  assert.equal(stage('timeout'), '[超时] DemoBot 还没回复：修复登录页 404')
  assert.equal(stage('failed', { errorMessage: 'boom' }), '[失败] DemoBot：修复登录页 404')
  assert.equal(summaryOf(buildNotifyCard({ botName: 'ReviewBot', notifyId: 'ntf_1', text: '客户邮件草稿已写好。见附件' })), 'ReviewBot：客户邮件草稿已写好')
  assert.equal(summaryOf(buildNoticeCard('请输入具体需求内容后再发送。', SOURCE)), 'Orca 助手：请输入具体需求内容后再发送')
  assert.equal(
    summaryOf(buildQuestionCard({ record: question(), botName: 'DemoBot' })),
    '[需要你决定] DemoBot：上线窗口选哪个'
  )
  assert.equal(
    summaryOf(buildItemCard({ spec: { title: '迁移计费表', status: 'in_progress' }, botName: 'DemoBot' })),
    '[进行中] 迁移计费表 · DemoBot'
  )
  // Long inputs give way to the cap, never to the Bot name or the state tag.
  const long = stage('timeout', { promptPreview: '很长的请求'.repeat(30), botName: 'ReviewBot' })
  assert.ok(long.startsWith('[超时] ReviewBot 还没回复：'))
  assert.ok(runes(long) <= SUMMARY_MAX_RUNES)
})

test('full stage cards: conclusion-first title, meta subtitle, one Bot text_tag, status-only templates, request id folded', () => {
  const expected: Record<CardStage, { template: string; title: string; subtitle?: RegExp }> = {
    received: { template: 'wathet', title: '已收到 · 修复登录页 404' },
    processing: { template: 'blue', title: '处理中 · 修复登录页 404', subtitle: /^已用 3 分 12 秒$/ },
    completed: { template: 'green', title: '已完成 · 修复登录页 404' },
    failed: { template: 'red', title: '失败 · 修复登录页 404', subtitle: /用时 3 分 12 秒/ },
    timeout: { template: 'yellow', title: '还没等到回复 · 修复登录页 404', subtitle: /^已等 3 分 12 秒 · 原来那轮可能仍在跑$/ }
  }
  for (const stage of STAGES) {
    const card = buildStageCard({
      stage,
      botName: 'DemoBot',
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
    const subtitle = expected[stage].subtitle
    if (subtitle) assert.match(String((h.subtitle as Node).content), subtitle, stage)
    else assert.equal(h.subtitle, undefined)
    if (stage === 'completed') assert.match(JSON.stringify(panels(card)), /用时 3 分 12 秒/)
    if (stage === 'processing') assert.equal(JSON.stringify(card).split('分析').length, 2)
    assert.deepEqual(h.text_tag_list, [{ tag: 'text_tag', text: { tag: 'plain_text', content: 'DemoBot' }, color: 'violet' }])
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
  const card = buildNotifyCard({ botName: 'DemoBot', notifyId: 'ntf_42', text: '部署完成。详情见下', botColor: 'violet' })
  assert.equal(header(card).template, 'default')
  assert.equal(((header(card).title as Node).content), '消息')
  assert.equal(header(card).subtitle, undefined)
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
    botName: 'DemoBot',
    botColor: 'violet',
    requestId: 'req_7c1',
    promptPreview: 'p',
    finalAnswer: '路由前缀少了 /app'
  })
  assert.equal(answer.header, undefined)
  assert.equal(firstScreen(answer), "<text_tag color='violet'>DemoBot</text_tag> 路由前缀少了 /app")
  assert.equal(JSON.stringify(answer).includes('req_7c1'), false)

  // Block markdown keeps its own line so the fence / list still renders.
  const block = buildStageCard({ stage: 'completed', compact: true, botName: 'ReviewBot', requestId: 'r', promptPreview: 'p', finalAnswer: '```js\nx()\n```' })
  assert.ok(firstScreen(block).startsWith("<text_tag color='indigo'>ReviewBot</text_tag>\n```js"))

  const progress = buildStageCard({ stage: 'processing', compact: true, botName: 'DemoBot', botColor: 'violet', requestId: 'req_7c1', promptPreview: 'p' })
  assert.ok(firstScreen(progress).startsWith("<text_tag color='violet'>DemoBot</text_tag> <font color=\"grey\">处理中</font>"))
  assert.equal(JSON.stringify(progress).includes('req_7c1'), false)

  const notify = buildNotifyCard({ botName: 'DemoBot', notifyId: 'ntf_1', text: '已建事项', compact: true, botColor: 'lime' })
  assert.equal(firstScreen(notify), "<text_tag color='lime'>DemoBot</text_tag> 已建事项")
  assert.equal(JSON.stringify(notify).includes('ntf_1'), false)
})

test('Bot colors: default Bot indigo, botRoutes in order violet / turquoise / lime (cycling), unknown indigo', () => {
  const { routes } = resolveBotRoutes({
    targetBot: 'HelperBot',
    webhookUrl: 'https://w/a',
    botRoutes: 'DemoBot=https://w/r\nReviewBot=https://w/y\nfour=https://w/4\nfive=https://w/5'
  })
  assert.deepEqual(
    ['HelperBot', 'demobot', 'REVIEWBOT', 'four', 'five', 'ghost'].map((name) => botTagColor(routes, name)),
    ['indigo', 'violet', 'turquoise', 'lime', 'violet', 'indigo']
  )
})

test('long bodies show only the lead paragraph first and fold the rest; the lead never splits a code block', () => {
  const paragraph = '结论：根因是 nginx 少了 /app 前缀，已在 PR #212 修复并通过回归。'
  const long = `${paragraph}\n\n${'背景说明。'.repeat(200)}`
  const card = buildStageCard({ stage: 'completed', botName: 'DemoBot', requestId: 'r', promptPreview: 'p', finalAnswer: long })
  assert.equal(firstScreen(card), paragraph)
  const full = panels(card).find((p) => panelTitle(p).includes('更多细节'))
  assert.ok(full)
  assert.equal(full.expanded, false)
  assert.equal(panels(card).length, 1)
  assert.match(JSON.stringify(full.elements), /Request:/)
  assert.match(JSON.stringify(full.elements), /背景说明/)

  // > 20 lines folds even when short; a fenced block with blank lines inside is never split.
  const fenced = `看这段：\n\`\`\`ts\nconst a = 1\n\nconst b = 2\n${'x()\n'.repeat(4)}\`\`\`\n${'行\n'.repeat(20)}`
  const fencedCard = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: fenced })
  for (const e of body(fencedCard).filter((el) => el.tag === 'markdown')) {
    const fences = (String(e.content).match(/```/g) ?? []).length
    assert.equal(fences % 2, 0, `balanced fences on the first screen: ${String(e.content)}`)
  }

  // A lead paragraph whose code block exceeds the 10-line lead cap: only the prose stays.
  const prose = '说明'.repeat(120) // 240 runes
  const straddle = `${prose}\n\`\`\`\n${'console.log(1)\n'.repeat(10)}\`\`\`\n\n${'尾'.repeat(700)}`
  const straddleCard = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: straddle })
  assert.equal(firstScreen(straddleCard), prose)
  assert.ok(runes(firstScreen(straddleCard)) <= FOLD_LIMITS.leadRunes)
  assert.match(JSON.stringify(panels(straddleCard)[0].elements), /console\.log/)

  // A long single paragraph is cut at a sentence end within 500 runes.
  const sentences = '这是一句话。'.repeat(200)
  const cut = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: sentences }))
  assert.ok(runes(cut) <= FOLD_LIMITS.leadRunes && cut.endsWith('。'))

  // Short answers are untouched.
  const short = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: '好的' })
  assert.equal(firstScreen(short), '好的')
  assert.equal(panels(short).some((p) => panelTitle(p).includes('更多细节')), false)
})

test('a code block longer than 15 lines never sits on the first screen', () => {
  const answer = `改动如下：\n\`\`\`diff\n${'+ line\n'.repeat(16)}\`\`\``
  const card = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: answer })
  assert.equal(firstScreen(card), '改动如下：')
  assert.match(JSON.stringify(panels(card)[0].elements), /\+ line/)
  const notify = buildNotifyCard({ botName: 'B', notifyId: 'n', text: answer, compact: true })
  assert.equal(firstScreen(notify).includes('+ line'), false)
})

function notify(text: string, mode: keyof typeof READING_POLICIES = 'smart', compact = false): Card {
  return buildNotifyCard({ botName: 'Bot', notifyId: 'ntf_hidden', text, reading: READING_POLICIES[mode], compact })
}

function tailOf(card: Card): string {
  const tail = panels(card).find((p) => panelTitle(p).includes('更多细节'))
  return tail ? String((tail.elements as Node[])[0].content) : ''
}

const COMPARISON = '| 方案 | 耗时 |\r\n| :--- | ---: |\r\n| A\\|B | `a|b` |\r\n| C | 3s |'

test('smart and compact use exact code point and nonblank line budgets independently of delivery style', () => {
  for (const [mode, runes, lines, leadRunes, leadLines] of [
    ['smart', 1000, 20, 500, 10], ['compact', 600, 12, 300, 6]
  ] as const) {
    const lead = '😀。'.repeat(leadRunes / 2)
    const exact = lead + '结。'.repeat((runes - leadRunes) / 2)
    assert.equal(firstScreen(notify(exact, mode)), exact)
    assert.equal(tailOf(notify(exact, mode)), '')
    const over = notify(exact + '字', mode)
    assert.equal(firstScreen(over), lead)
    assert.equal(firstScreen(over) + tailOf(over), exact + '字')
    assert.equal(panels(over).length, 1)
    assert.equal(header(over).template, 'default')
    const byLine = Array.from({ length: lines + 1 }, (_, i) => '行' + i)
    const atLimit = byLine.slice(0, lines).join('\r\n\r\n')
    assert.equal(firstScreen(notify(atLimit, mode)), atLimit)
    const extra = notify(byLine.join('\r\n\r\n'), mode)
    assert.equal(firstScreen(extra), byLine.slice(0, leadLines).join('\r\n\r\n'))
    assert.equal(tailOf(extra), byLine.slice(leadLines).join('\r\n\r\n'))
    const inline = notify(exact + '字', mode, true)
    assert.equal(inline.header, undefined)
    assert.ok(firstScreen(inline).endsWith(lead))
    assert.equal(panels(inline).length, 1)
  }
  const long = '正文。\n\n'.repeat(500).trimEnd()
  const expanded = notify(long, 'expanded')
  assert.equal(firstScreen(expanded), long)
  assert.equal(tailOf(expanded), '')
  assert.equal(panels(expanded).length, 1)
  assert.ok(panelTitle(panels(expanded)[0]).includes('运行详情'))
  assert.equal(panels(notify(long, 'expanded', true)).length, 0)
})

test('table pagination, heading and opening comparisons survive folding and stay in order', () => {
  const big = '方案 | 值\n--- | ---\n' + 'A | 42\n'.repeat(50).trimEnd()
  for (const mode of ['compact', 'smart'] as const) {
    const lead = '结'.repeat(290) + '。\r\n\r\n## 比较\r\n' + COMPARISON
    const long = notify(lead + '\r\n\r\n' + '细节'.repeat(500), mode)
    assert.equal(firstScreen(long), lead)
    assert.equal(tailOf(long), '细节'.repeat(500))
    assert.equal(firstScreen(notify(big + '\n\n' + '细节'.repeat(500), mode)), big)
    assert.ok(firstScreen(notify(big, mode, true)).endsWith('\n' + big))
    const unrelated = '先说明。\n\n' + '中间证据。'.repeat(210) + '\n\n' + COMPARISON
    const ordered = notify(unrelated, mode)
    assert.equal(firstScreen(ordered), '先说明。')
    assert.ok(tailOf(ordered).endsWith(COMPARISON))
    assert.equal(summaryOf(notify(big + '\n\n建议选 A。', mode)), 'Bot：建议选 A')
  }
  const paged = big + '\n\n' + '行\n'.repeat(14).trimEnd()
  assert.equal(firstScreen(notify(paged)), paged)
  assert.equal(firstScreen(notify(paged + '\n行')), big)
  const trivial = '结'.repeat(995) + '。\n\n完毕。'
  assert.equal(firstScreen(notify(trivial)), trivial)
  const tableOnly = notify('A | B\n--- | ---\n' + '1 | 2\n'.repeat(150))
  assert.equal(summaryOf(tableOnly), 'Bot：新消息')
  assert.equal(summaryOf(notify(COMPARISON)), 'Bot：新消息')
})

test('a fifth real table starts another Markdown element, never counting code or escaped pipes', () => {
  const code = '~~~md\n' + COMPARISON + '\n~~~'
  const prefix = code + '\n\n' + 'A\\|B and `a|b`\n---|---\n\n'
  const tables = Array.from({ length: 5 }, (_, i) => COMPARISON.replace('方案', '表' + i))
  const text = prefix + tables.join('\n\n')
  const visible = body(notify(text, 'expanded')).filter((e) => e.tag === 'markdown')
  assert.deepEqual(visible.map((e) => e.content), [prefix + tables.slice(0, 4).join('\n\n'), tables[4]])
  const folded = notify('结论\n\n' + '中'.repeat(1001) + '\n\n' + text)
  const children = panels(folded)[0].elements as Node[]
  assert.equal(children[1].content, tables[4])
  assert.match(String(children[2].content), /^<font color="grey">Bot:/)
  const quote = describeMessageContent('interactive', JSON.stringify(folded))
  assert.ok(quote.includes('表4') && !quote.includes('ntf_hidden'))
  const crowded = notify('a|b\n-|-\n\n'.repeat(1150), 'expanded')
  assert.ok(nodes(crowded).filter(({ node }) => node.tag).length <= 200)
  assert.ok(jsonByteLength(crowded) <= MAX_CARD_BYTES)
  assert.ok(firstScreen(crowded).endsWith('…'))
})

test('indivisible code, inline markup, nested continuations and headings retain original offsets', () => {
  const code = '~~~~js\r\n' + 'line\r\n'.repeat(16) + '~~~~'
  const only = notify(code)
  assert.equal(firstScreen(only), '代码示例 · 16 行')
  assert.equal(panels(only).length, 1)
  assert.equal(tailOf(only), code)
  assert.equal(firstScreen(notify(code, 'expanded')), code)
  const exact = '```\n' + 'a\n'.repeat(15) + '```'
  assert.equal(firstScreen(notify(exact)), exact)
  const start = '结'.repeat(480)
  const list = '## 步骤\r\n\r\n- 父项\r\n  - 子项\r\n\r\n    继续说明与 `x|y`\r\n- 下一项'
  const nested = notify(start + '\r\n\r\n' + list + '\r\n\r\n' + '证据。'.repeat(210))
  assert.equal(firstScreen(nested), start)
  assert.ok(tailOf(nested).startsWith(list))
  const marked = '**看。这里** [正文。](https://example.invalid/a?b=2) `行。内` \\*转义\\*'
  const grouped = notify(marked + '\n\n' + '尾'.repeat(1000))
  assert.equal(firstScreen(grouped), marked)
  assert.equal(tailOf(grouped), '尾'.repeat(1000))
})

test('only canonical standalone numeric bullets become stretch columns, quoted in source order', () => {
  const pair = '- **通过率** 98%\n- **耗时** 32s'
  const triple = pair + '\n- **内存** 2.5 GB'
  for (const group of [pair, triple]) {
    const card = notify('结论。\n\n' + group + '\n\n依据。')
    const columns = body(card)[1]
    assert.equal(columns.tag, 'column_set')
    assert.equal(columns.flex_mode, 'stretch')
    const items = group.split('\n').map((s) => s.slice(2))
    assert.deepEqual((columns.columns as Node[]).map((c) => c.elements), items.map((content) => [{ tag: 'markdown', content }]))
    const quoted = describeMessageContent('interactive', JSON.stringify(card))
    assert.ok(quoted.includes(['结论。', ...items, '依据。'].join('\n')))
    assert.equal(quoted.includes('ntf_hidden'), false)
  }
  for (const text of [
    pair.split('\n')[0], pair + '\n' + pair, pair + '\n- 还有一项', pair + '\n  - 子项',
    '  ' + pair, '说明\n' + pair, pair + '\n没有空行', '耗时 32s，通过率 98%', '```\n' + pair + '\n```',
    '> ' + pair.replace('\n', '\n> '), pair.replace('98%', '版本 98'), pair.replace('耗时', '长'.repeat(15)),
    pair.replace('32s', '12345678901234567890s'), '- **数字** 3\n- **说明** 还有 4 人'
  ]) {
    assert.equal(firstScreen(notify(text)), text)
    assert.equal(body(notify(text)).some((e) => e.tag === 'column_set'), false)
  }
  const crowded = ('结论\n\n' + pair + '\n\n').repeat(55).trimEnd()
  assert.equal(firstScreen(notify(crowded, 'expanded')), crowded)
  assert.ok(jsonByteLength(notify(crowded, 'expanded')) <= MAX_CARD_BYTES)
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

test('a short row stays in an established table and escaped or inline pipes end the table', () => {
  const table = '| A | B |\n| --- | --- |\n| ' + 'x'.repeat(480) + ' | y |\n| x |\n| z | w |'
  for (const next of ['a \\| b', 'a `|` b']) {
    const tail = next + '尾'.repeat(600)
    const card = notify(table + '\n' + tail)
    assert.equal(firstScreen(card), table)
    assert.equal(tailOf(card), tail)
  }
})

test('deeply indented fences keep blank lines and apparent bullets inside their parent item', () => {
  const list = '- 示例\n    ~~~~md\n    ' + 'x'.repeat(500) + '\n    ~~~\n\n- literal\n    ~~~~'
  const tail = '尾'.repeat(600) + '\n\n~~~ts\ncode\n~~~'
  const card = notify(list + '\n\n' + tail)
  assert.equal(firstScreen(card), list)
  assert.equal(tailOf(card), tail)
})

test('a comparison only extends a concise opening within the combined body budget', () => {
  const table = '| A | B |\n| --- | --- |\n| ' + 'x'.repeat(900) + ' | y |'
  for (const [opening, comparison] of [
    ['结论。'.repeat(280), table], ['结'.repeat(100), table],
    ['结'.repeat(501), COMPARISON], ['行\n'.repeat(10) + '行', COMPARISON]
  ]) {
    const card = notify(opening + '\n\n' + comparison + '\n\n' + '尾'.repeat(1000))
    assert.ok(!firstScreen(card).includes(comparison))
    assert.ok(tailOf(card).includes(comparison))
  }
})

test('hard clipping retains inline-rich single-paragraph answers and actionable questions', () => {
  const lead = '**结论**：my_project 已通过。'
  const card = buildStageCard({
    stage: 'completed', botName: 'Bot', requestId: 'r', promptPreview: 'p', finalAnswer: lead + '界😀'.repeat(9000)
  })
  assert.ok(firstScreen(card).startsWith(lead))
  assert.ok(firstScreen(card).endsWith('…'))
  assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES)

  const ask = normalizeAskInput({ question: '部署 my_project 吗？' + '背景'.repeat(2000), options: ['是', '否'] })
  assert.ok(ask.ok)
  const decision = buildQuestionCard({ botName: 'Bot', record: question(ask.value) })
  assert.match(firstScreen(decision), /^部署 my_project 吗？背景.*…$/)
  assert.equal(buttonsOf(decision).length, 2)
})

test('hard clipping keeps list and quote leads and backs off incomplete links, code and escapes', () => {
  assert.equal(clipMarkdown('[项目](https://example.invalid/path)', 15), '项目…')
  assert.equal(clipMarkdown('`my_project`', 7), 'my_pr…')
  assert.equal(clipMarkdown('array[0 if x', 9), 'array[0…')
  for (const lead of ['- **结论**', '> my_project', '正文 `code`']) {
    for (const token of ['[说明](https://example.invalid/a(b)c)', '``code ` inside``']) {
      assert.equal(clipMarkdown(lead + ' ' + token, lead.length + 10), lead + '…')
    }
    assert.equal(clipMarkdown(lead + ' \\*text', lead.length + 3), lead + '…')
  }
})

test('field and byte limits retreat before a table, reclose code, and disable expensive columns first', () => {
  const lead = '界😀'.repeat(2000)
  const table = '| 项 | 结果 |\n| --- | --- |\n' + '|文字值|文字值|\n'.repeat(780)
  const input = lead + '\n\n' + table
  assert.ok(runes(input) <= 12000 && jsonByteLength(input) > MAX_CARD_BYTES)
  const clipped = notify(input, 'expanded')
  assert.equal(firstScreen(clipped), lead + '\n\n…')
  assert.ok(jsonByteLength(clipped) <= MAX_CARD_BYTES)
  const code = '~~~~ts\n' + '界😀\n'.repeat(3700) + '~~~~'
  const codeCard = notify(code, 'expanded')
  assert.ok(jsonByteLength(codeCard) <= MAX_CARD_BYTES)
  assert.match(firstScreen(codeCard), /^~~~~ts\n(?:界😀\n)+~~~~\n…$/)
  const hugeTable = notify('| A | B |\n| --- | --- |\n' + '| 😀 | 甲 |\n'.repeat(2000))
  assert.match(firstScreen(hugeTable), /已省略/)
  assert.ok(!firstScreen(hugeTable).includes('|'))
  const metrics = '\n\n- **A** 1\n- **B** 2'
  const base = jsonByteLength(notify('结论。' + metrics.replaceAll('- ', ': '), 'expanded'))
  const withMetrics = '结论。' + '😀'.repeat(Math.floor((MAX_CARD_BYTES - base - 80) / 4)) + metrics
  const pressured = notify(withMetrics, 'expanded')
  assert.equal(firstScreen(pressured), withMetrics)
  assert.ok(jsonByteLength(pressured) <= MAX_CARD_BYTES)
})

test('decision card: Bot tag, decision title, folded long context, form never inside a collapsible_panel', () => {
  const card = buildQuestionCard({ record: question(), botName: 'DemoBot', botColor: 'violet' })
  assert.equal(((header(card).title as Node).content), '需要你决定')
  assert.match(String((header(card).subtitle as Node).content), /2 个选项/)
  assert.deepEqual((header(card).text_tag_list as Node[])[0], { tag: 'text_tag', text: { tag: 'plain_text', content: 'DemoBot' }, color: 'violet' })
  assert.equal(header(card).template, 'orange')
  // The question id only travels in callback values, never in visible text (no grey footer).
  assert.equal(firstScreen(card).includes('q_1') || JSON.stringify(card.header).includes('q_1'), false)

  const context = '上线窗口选哪个？\n今晚流量低\n但值班只有一人\n明早全员但流量高\n下周一与版本窗口对齐\n5\n6\n7\n8'
  const long = buildQuestionCard({ record: question({ question: context, multi: true }), botName: 'DemoBot' })
  const panel = panels(long).find((p) => panelTitle(p).includes('背景'))
  assert.ok(panel)
  // Only the trailing context goes below the form.
  assert.ok(body(long).indexOf(panel) > body(long).findIndex((e) => e.tag === 'form'))
  assert.equal(JSON.stringify(panel).includes('上线窗口选哪个'), false)
  assert.equal(String(body(long)[0].content), '上线窗口选哪个？\n今晚流量低\n但值班只有一人\n明早全员但流量高')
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
    botName: 'DemoBot'
  })
  assert.equal(header(answered).template, 'green')
  assert.match(summaryOf(answered), /^\[已回答\] DemoBot：/)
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
    description: '计划分步迁移。\n\n' + '把 billing_v1 迁到 pg-17，保留历史账单。'.repeat(9),
    question: '周末能停写 30 分钟吗？',
    links: Array.from({ length: 5 }, (_, i) => ({ label: `链接${i}`, url: `https://x.y/${i}` }))
  }
  const card = buildItemCard({ spec, botName: 'DemoBot', botColor: 'violet' })
  const tags = header(card).text_tag_list as Node[]
  assert.ok(tags.length <= 3)
  assert.deepEqual(tags.map((t) => [(t.text as Node).content, t.color]), [['DemoBot', 'violet'], ['需要你', 'orange']])
  assert.equal(((header(card).subtitle as Node).content), '完成标准：新旧库对账 0 差异')
  assert.match(firstScreen(card), /等你回答.*\n周末能停写/)
  assert.ok(firstScreen(card).includes('计划分步迁移。'))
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
  assert.equal(summaryOf(card), '[需要你] 迁移计费表到新库 · DemoBot')
  // No bottom grey footer repeating the Bot name.
  assert.equal(screen.includes('事项卡 ·'), false)
})

test('ask keeps a single question and recommendation, followed by controls, jump and only the background', () => {
  const ask = (text: string, mode: keyof typeof READING_POLICIES = 'smart') =>
    buildQuestionCard({
      record: question({ question: text, multi: true, recommendedIndex: 1 }),
      botName: 'Bot', source: SOURCE, reading: READING_POLICIES[mode]
    })
  const exact = '问。'.repeat(225)
  for (const mode of ['smart', 'compact'] as const) {
    assert.equal(panels(ask(exact, mode)).length, 0)
    assert.equal(panels(ask('问\n'.repeat(8).trimEnd(), mode)).length, 0)
    const over = ask(exact + '字', mode)
    assert.equal(firstScreen(over), '问。'.repeat(125))
    assert.equal((panels(over)[0].elements as Node[])[0].content, '问。'.repeat(100) + '字')
    const lead = '建议明天吗？' + '详'.repeat(230) + '\r\n\r\n' + COMPARISON
    const card = ask(lead + '\r\n\r\n' + '背景说明。'.repeat(80), mode)
    assert.equal(firstScreen(card), lead)
    assert.deepEqual(body(card).map((e) => e.tag), ['div', 'markdown', 'form', 'button', 'collapsible_panel'])
    assert.match(JSON.stringify(body(card)[0]), /私密回复/)
    assert.match(JSON.stringify(body(card)[3]), /回到来源群聊/)
    assert.equal(JSON.stringify(card.body).split('建议明天吗').length, 2)
    assert.equal(JSON.stringify(card.body).split('明早').length, 2)
    assert.match(JSON.stringify(card.body), /明早（推荐）/)
    assert.equal((panels(card)[0].elements as Node[])[0].content, '背景说明。'.repeat(80))
  }
  const expanded = ask('问题？\n\n' + '背景。'.repeat(180), 'expanded')
  assert.equal(panels(expanded).length, 0)
  assert.equal(body(expanded).at(-1)?.content, '背景。'.repeat(180))
  const explained = buildQuestionCard({
    botName: 'Bot',
    record: question({ recommendedIndex: 1, options: [{ label: '甲', detail: '较快' }, { label: '乙' }] })
  })
  assert.equal(firstScreen(explained), '上线窗口选哪个？\n- **甲**：较快')
})

test('the choice payload, form and receipt state stay independent of how the background is displayed', () => {
  const choice = { at: 0, indexes: [1], labels: ['明早'] }
  for (const reading of Object.values(READING_POLICIES)) {
    const base = { question: '何时上线？\n\n' + '依据。'.repeat(180), recommendedIndex: 0 }
    for (const submitting of [false, true]) {
      const answered = submitting ? { ...choice, stage: 'submitting' as const } : undefined
      const build = (multi: boolean) => buildQuestionCard({
        botName: 'Bot', reading, record: question({ ...base, answered, multi })
      })
      const buttons = buttonsOf(build(false))
      assert.deepEqual(buttons.map((b) => b.behaviors), [0, 1].map((i) => [
        { type: 'callback', value: { lbb: 1, kind: 'ask', q: 'q_1', i } }
      ]))
      assert.deepEqual(buttons.map((b) => b.disabled), submitting ? [true, true] : [undefined, undefined])
      assert.equal(buttons[submitting ? 1 : 0].type, 'primary_filled')
      const multi = build(true)
      const form = body(multi).find((e) => e.tag === 'form')!
      assert.equal(form.name, 'lbb_ask_form')
      const children = form.elements as Node[]
      assert.deepEqual(children.map((child) => child.name), ['lbb_opt_0', 'lbb_opt_1', 'lbb_ask_submit'])
      assert.deepEqual(children.slice(0, 2).map((c) => c.checked), [false, submitting])
      assert.ok(children.every((c) => c.disabled === (submitting || undefined)))
      assert.equal(children[2].form_action_type, 'submit')
      assert.equal(children[2].behaviors, undefined)
      assert.equal(JSON.stringify(panels(multi)).includes('lbb_'), false)
    }
    for (const [stage, template] of [
      ['dispatched', 'wathet'], ['handled', 'green'], ['failed', 'red'], ['timeout', 'yellow'], [undefined, 'green']
    ] as const) {
      const card = buildQuestionCard({
        botName: 'Bot', reading, record: question({ ...base, answered: { ...choice, stage } })
      })
      assert.equal(header(card).template, template)
      assert.equal(buttonsOf(card).length, 0)
      const json = JSON.stringify(card)
      assert.equal(json.split('明早').length, 2)
      assert.equal(json.match(/\d\d-\d\d \d\d:\d\d/g)?.length, 1)
      if (stage === 'failed') assert.match(firstScreen(card), /⚠️/)
      if (stage === 'timeout') assert.match(firstScreen(card), /还没等到/)
    }
  }
})

test('item fields preserve blocks, show the first description block, and keep all actions and confirmations', () => {
  const item = (description: string, mode: keyof typeof READING_POLICIES = 'smart') =>
    buildItemCard({
      botName: 'Bot', reading: READING_POLICIES[mode],
      spec: { title: '测试', status: 'needs_you', question: COMPARISON, doneMeans: '- 通过\n  - 测试', description }
    })
  const exact = '介绍\n\n' + '字'.repeat(236)
  assert.equal(panels(item(exact)).length, 0)
  assert.equal(panels(item('介绍\n\n' + '字\n'.repeat(7))).length, 0)
  for (const description of [exact + '😀', '介绍\n\n' + '字\n'.repeat(8)]) {
    const card = item(description)
    assert.ok(body(card).some((e) => e.content === COMPARISON))
    assert.ok(body(card).some((e) => e.content === '- 通过\n  - 测试'))
    assert.ok(firstScreen(card).endsWith('介绍'))
    assert.equal(body(card).at(-1)?.tag, 'collapsible_panel')
    assert.equal((panels(card)[0].elements as Node[])[0].content, description.slice(4).trimEnd())
    assert.ok(!JSON.stringify(card.body).includes('grey\\">介绍'))
    const expanded = item(description, 'expanded')
    assert.equal(panels(expanded).length, 0)
    assert.equal(body(expanded).at(-1)?.content, description.slice(4).trimEnd())
  }
  for (const status of ['planned', 'needs_you', 'waiting', 'in_progress', 'done', 'canceled'] as const) {
    const spec = { title: '测试', status }
    const sparse = buildItemCard({ spec, botName: 'Bot' })
    assert.equal(body(sparse)[0].tag, 'column_set')
    const actions = ['done', 'canceled'].includes(status) ? ['reopen'] : ['done', 'snooze', 'cancel']
    const buttons = buttonsOf(sparse)
    assert.deepEqual(buttons.map((b) => b.behaviors), actions.map((action) => [
      { type: 'callback', value: { lbb: 1, kind: 'item', action } }
    ]))
    if (actions.length === 3) assert.match(JSON.stringify(buttons[2].confirm), /取消这个事项/)
    for (const stage of ['submitting', 'dispatched', undefined] as const) {
      const pending = buildItemCard({ spec, botName: 'Bot', pendingAction: { action: 'done', stage, at: 0 } })
      assert.deepEqual(buttonsOf(pending), buttons)
      assert.match(firstScreen(pending), stage === 'submitting' ? /正在提交/ : /已交给/)
    }
    for (const kind of ['dispatch_failed', 'failed', 'timeout'] as const) {
      const failed = buildItemCard({ spec, botName: 'Bot', actionIssue: { kind, at: 0 } })
      assert.deepEqual(buttonsOf(failed), buttons)
      assert.match(firstScreen(failed), /⚠️/)
    }
  }
})

test('quoted cards: extractCardText skips buttons, grey footers and config, and renders inline Bot tags', () => {
  const item = buildItemCard({ spec: { title: '修复 flaky 测试', status: 'in_progress', question: '要不要重跑？' }, botName: 'DemoBot' })
  const text = describeMessageContent('interactive', JSON.stringify(item))
  assert.ok(text.startsWith('[卡片]'))
  assert.match(text, /修复 flaky 测试/)
  assert.match(text, /要不要重跑/)
  const lines = text.split('\n')
  for (const label of ['完成', '暂缓', '取消', '取消这个事项？']) assert.equal(lines.includes(label), false, label)

  const result = buildStageCard({ stage: 'completed', botName: 'DemoBot', requestId: 'req_9', promptPreview: '修复登录页', finalAnswer: '根因是 nginx。' })
  const quoted = describeMessageContent('interactive', JSON.stringify(result))
  assert.match(quoted, /已完成 · 修复登录页/)
  assert.match(quoted, /根因是 nginx/)
  assert.equal(quoted.includes('req_9'), false, 'grey run details are metadata')
  assert.equal(quoted.includes('[已完成] DemoBot'), false, 'config.summary is not repeated')

  const compact = buildStageCard({ stage: 'completed', compact: true, botName: 'DemoBot', requestId: 'r', promptPreview: 'p', finalAnswer: '好的' })
  assert.match(describeMessageContent('interactive', JSON.stringify(compact)), /\[DemoBot\] 好的/)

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
  targetBot: 'HelperBot',
  webhookUrl: 'https://example.com/HelperBot',
  botRoutes: 'DemoBot=https://example.com/demobot',
  allowedChatIds: '',
  transportMode: 'direct',
  callbackPort: 0,
  requestTimeoutSec: 600,
  autoConnect: false,
  allowGroupPrefixWithoutMention: false,
  cardReadingMode: 'smart',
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
    targetBot: 'DemoBot',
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
  assert.match(first, /"color":"violet"/, 'DemoBot (first botRoutes entry) is violet')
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
  defaultRoute: { name: 'HelperBot', webhookUrl: 'https://w/HelperBot', isDefault: true },
  routes: [
    { name: 'HelperBot', webhookUrl: 'https://w/HelperBot', isDefault: true },
    { name: 'DemoBot', webhookUrl: 'https://w/demobot', isDefault: false },
    { name: 'ReviewBot', webhookUrl: 'https://w/ReviewBot', isDefault: false }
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
    ['/DemBot hi', 'DemBot', 'DemoBot'],
    ['/ReviewBo 写邮件', 'ReviewBo', 'ReviewBot'],
    ['/HelerBot: 谁接', 'HelerBot', 'HelperBot']
  ]
  for (const [text, token, closest] of cases) {
    const decision = evaluateIncomingMessage(dm(text), GUARD_CTX)
    assert.equal(decision.action, 'reply_only', text)
    assert.equal(
      decision.action === 'reply_only' && decision.replyText,
      `没有 /${token}。你是不是想找 /${closest}？可用：/HelperBot /DemoBot /ReviewBot`
    )
  }
})

test('DM pass-through: file paths and unrelated slash text still reach the default Bot unchanged', () => {
  for (const text of ['/Users/foo/bar', '/tmp/x.log 帮我看下', '/compact', '/review 这个 PR', '/ 空格']) {
    const decision = evaluateIncomingMessage(dm(text), GUARD_CTX)
    assert.equal(decision.action, 'dispatch', text)
    assert.equal(decision.action === 'dispatch' && decision.targetBot, 'HelperBot')
    assert.equal(decision.action === 'dispatch' && decision.promptText, text.trim())
  }
  const routed = evaluateIncomingMessage(dm('/demobot 修一下'), GUARD_CTX)
  assert.equal(routed.action === 'dispatch' && routed.targetBot, 'DemoBot')
})

test('group @bot /unknown refusal suggests the closest Bot only for near misses', () => {
  const at = (text: string): LarkIncomingMessage => ({
    ...dm(`@_user_1 ${text}`),
    chatId: 'oc_grp',
    chatType: 'group',
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Orca 助手' }]
  })
  const near = evaluateIncomingMessage(at('/DemBot 登录页为什么 404'), GUARD_CTX)
  assert.equal(near.action, 'reply_only')
  assert.match(near.action === 'reply_only' ? near.replyText : '', /^没有名为 `\/DemBot` 的 Orca Bot。你是不是想找 `\/DemoBot`？可用：/)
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
    botName: 'DemoBot'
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
      botName: 'DemoBot'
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
    const full = buildStageCard({ stage: 'completed', botName: 'DemoBot', requestId: 'r', promptPreview: prompt, finalAnswer: codeOnly })
    assert.equal(summaryOf(full), '[已完成] DemoBot：处理完成', prompt)
    const compact = buildStageCard({ stage: 'completed', compact: true, botName: 'DemoBot', requestId: 'r', promptPreview: prompt, finalAnswer: codeOnly })
    assert.equal(summaryOf(compact), 'DemoBot：处理完成', prompt)
    const timeout = buildStageCard({ stage: 'timeout', botName: 'DemoBot', requestId: 'r', promptPreview: prompt })
    assert.equal(summaryOf(timeout), '[超时] DemoBot 还没回复：你的请求', prompt)
  }
  assert.equal(summaryOf(buildNotifyCard({ botName: 'DemoBot', notifyId: 'n', text: codeOnly })), 'DemoBot：新消息')
  assert.equal(summaryOf(buildNoticeCard('https://x.y', SOURCE)), 'Orca 助手：提示')
})

test('R1-4: folding tracks fence length, never splits a link, folds intact without a safe break, and closes a truncated fence', () => {
  const rest = '后续说明。'.repeat(220)
  // A 4-backtick fence: an inner ``` and a blank line do not end it.
  const longFence = `示例：\n\`\`\`\`md\n\`\`\`\n\nstill code\n\`\`\`\`\n\n${rest}`
  const fenced = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: longFence }))
  assert.ok(fenced.includes('still code') && fenced.endsWith('````'), fenced)

  // A paragraph with inline syntax stays together, even when it exceeds the soft target.
  const link = '[很长的链接标签](https://example.com/very/long/path)'
  const unbreakable = '字'.repeat(490) + link + '尾'.repeat(510)
  const intact = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: unbreakable })
  assert.equal(firstScreen(intact), unbreakable)
  assert.ok(panelTitle(panels(intact)[0]).includes('运行详情'))

  // Retreat to the complete conclusion, or close the fence if code is the only block.
  const huge = `\`\`\`ts\n${'const x = "界界界界";\n'.repeat(3000)}\`\`\``
  const fit = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: '结论：已修复。\n\n' + huge })
  assert.ok(jsonByteLength(fit) <= MAX_CARD_BYTES)
  assert.equal(firstScreen(fit), '结论：已修复。\n\n…')
  const codeOnly = buildNotifyCard({ botName: 'B', notifyId: 'n', text: huge })
  assert.ok(jsonByteLength(codeOnly) <= MAX_CARD_BYTES)
  const folded = String((panels(codeOnly)[0].elements as Node[])[0].content)
  assert.equal(folded.split('\n').filter((l) => l.startsWith('```')).length, 2)
  assert.ok(folded.endsWith('\n```\n…'))

  // The decision-card context preview uses the same rules.
  const code = buildQuestionCard({ record: question({ question: '先看代码：\n```\na\nb\nc\nd\ne\nf\n```' }), botName: 'B' })
  assert.equal(String(body(code)[0].content), '先看代码：')
  assert.match(JSON.stringify(panels(code)[0].elements), /```\\na\\nb\\nc\\nd\\ne\\nf\\n```/)
})

test('R1-5: quoting an item card keeps its description (inline and folded); only generated footers are dropped', () => {
  const inline = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: '保留历史账单' }, botName: 'DemoBot' })
  assert.match(describeMessageContent('interactive', JSON.stringify(inline)), /保留历史账单/)
  const longDescription = '背景摘要\n' + '把 billing_v1 迁到 pg-17，保留历史账单。'.repeat(9)
  const folded = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: longDescription.replace('\n', '\n\n') }, botName: 'DemoBot' })
  assert.ok(panels(folded).length > 0, 'description is folded')
  assert.ok(describeMessageContent('interactive', JSON.stringify(folded)).includes(longDescription))

  const legacy = {
    elements: [
      { tag: 'markdown', content: '正文' },
      { tag: 'markdown', content: '<font color="grey">事项卡 · DemoBot · 进行中</font>' },
      { tag: 'markdown', content: '<font color="grey">DemoBot · 点一个选项；也可以直接回复文字 · q_8f3a2c</font>' },
      { tag: 'markdown', content: '<font color="grey">DemoBot · 正在处理中 · `req_7c1`</font>' },
      { tag: 'markdown', content: '<font color="grey">Bot: DemoBot · Notify: `ntf_1` · Status: NOTIFY</font>' },
      { tag: 'markdown', content: '<font color="grey">该请求此前已等待超时，以下是稍后送达的结果</font>' }
    ]
  }
  assert.equal(describeMessageContent('interactive', JSON.stringify(legacy)), '[卡片]\n正文\n<font color="grey">该请求此前已等待超时，以下是稍后送达的结果</font>')
  const long = buildStageCard({ stage: 'completed', botName: 'B', requestId: 'req_9', promptPreview: 'p', finalAnswer: `结论。\n\n${'细节'.repeat(550)}` })
  const quoted = describeMessageContent('interactive', JSON.stringify(long))
  assert.equal(quoted.includes('更多细节'), false, 'panel header chrome is skipped')
  assert.ok(quoted.includes('细节细节'), 'folded content is kept')
})

test('R1-6: typo hints need distance < half the Bot name (2-letter names never catch /ls)', () => {
  const route = (name: string, isDefault = false) => ({ name, webhookUrl: `https://w/${name}`, isDefault })
  const ctx: GuardContext = {
    ...GUARD_CTX,
    defaultRoute: route('OS', true),
    routes: [route('OS', true), route('abc'), route('demo'), route('Coder')]
  }
  const reply = (text: string) => {
    const d = evaluateIncomingMessage(dm(text), ctx)
    return d.action === 'reply_only' ? d.replyText : `dispatch:${d.action === 'dispatch' ? d.targetBot : ''}`
  }
  assert.equal(reply('/ls -la'), 'dispatch:OS', '2-letter name: no distance-1 hint')
  assert.equal(reply('/OX hi'), 'dispatch:OS')
  assert.match(reply('/abd hi'), /想找 \/abc/, '3 letters: distance 1')
  assert.equal(reply('/de hi'), 'dispatch:OS', '4 letters: distance 2 is too far')
  assert.match(reply('/dmo hi'), /想找 \/demo/)
  assert.match(reply('/Cod hi'), /想找 \/Coder/, '5 letters: distance 2')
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
  const crlf = `说明\r\n\`\`\`\r\na\r\n\r\nb\r\n\`\`\`\r\n\r\n${'后续说明。'.repeat(220)}`
  const screen = firstScreen(buildStageCard({ stage: 'completed', botName: 'B', requestId: 'r', promptPreview: 'p', finalAnswer: crlf }))
  assert.ok(screen.includes('\r\nb\r\n```'), `the blank line inside the CRLF block does not split it: ${JSON.stringify(screen)}`)

  const item = buildItemCard({ spec: { title: '迁移', status: 'in_progress', description: '运行详情见工单 239' }, botName: 'DemoBot' })
  assert.match(describeMessageContent('interactive', JSON.stringify(item)), /运行详情见工单 239/)
  const legacy = { elements: [{ tag: 'markdown', content: '正文' }, { tag: 'markdown', content: '<font color="grey">运行详情 · 5 步 · req_7c</font>' }] }
  assert.equal(describeMessageContent('interactive', JSON.stringify(legacy)), '[卡片]\n正文')
})
