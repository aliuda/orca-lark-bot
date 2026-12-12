// A conservative scanner for the Markdown we put in cards. All offsets address the original
// string, including CRLF and indentation. We never reconstruct cells or rewrite inline syntax.
import type { CardReadingMode } from '../types'

interface Limits {
  readonly bodyRunes: number
  readonly bodyLines: number
  readonly leadRunes: number
  readonly leadLines: number
}

export const READING_POLICIES = {
  smart: Object.freeze({ bodyRunes: 1000, bodyLines: 20, leadRunes: 500, leadLines: 10 }),
  compact: Object.freeze({ bodyRunes: 600, bodyLines: 12, leadRunes: 300, leadLines: 6 }),
  expanded: null
} as const satisfies Record<CardReadingMode, Limits | null>

/** null means expanded. Only the delivery flag controls the presence of the card header. */
export type ReadingPolicy = Limits | null
type Element = Record<string, unknown>
type Block = {
  start: number
  end: number
  lines: number
  kind: 'prose' | 'table' | 'code' | 'list' | 'quote'
  contentStart: number
  codeLines?: number
  rows?: number
  fence?: string
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const HEADING = /^ {0,3}#{1,6}\s/
const ITEM = /^( {0,3})(?:[-*+]|\d+[.)])\s+/
const QUOTE = /^ {0,3}>/
const SEPARATOR = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/
const LONG_CODE_LINES = 15

/** Ignore escaped pipes and inline code for recognition only. */
function pipeRow(line: string, continuation = false): boolean {
  if (!line.includes('|')) return false
  const row = line.replace(/\\.|(`+).*?\1/g, 'x').trim()
  return (continuation ? row : row.replace(/^\||\|$/g, '')).includes('|')
}

/** Trim blank separators, preserving the indentation of the first line and Markdown hard breaks. */
export function trimBlankLines(text: string): string {
  const first = text.search(/\S/)
  if (first < 0) return ''
  const start = text.lastIndexOf('\n', first) + 1
  const end = text.indexOf('\n', text.trimEnd().length)
  if (end < 0) return text.slice(start)
  return text.slice(start, text[end - 1] === '\r' ? end - 1 : end)
}

/** The inline bot tag and field labels must not become part of a block's first line. */
export function startsBlock(text: string): boolean {
  const [first, second] = text.split(/\r?\n/, 2)
  return FENCE.test(first) || HEADING.test(first) || ITEM.test(first) || QUOTE.test(first) ||
    first.trimStart().startsWith('|') || (!!second && SEPARATOR.test(second) && pipeRow(first))
}

function scan(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.split(/\r?\n/)
  const offsets = [0]
  for (const newline of text.matchAll(/\n/g)) offsets.push(newline.index + 1)
  // Only a matching marker at least as long, without an info string, closes the fence.
  const fenceEnd = (from: number, marker: string, nested = false) => {
    for (let j = from; j < lines.length; j++) {
      const line = nested ? lines[j].trimStart() : lines[j]
      const closing = FENCE.exec(line)?.[1]
      if (closing?.startsWith(marker) && closing === line.trim()) return j
    }
    return lines.length
  }
  const tableAt = (i: number) => i + 1 < lines.length && SEPARATOR.test(lines[i + 1]) && pipeRow(lines[i])
  let i = 0
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++
      continue
    }
    const first = i
    // A heading (or a sequence of headings) belongs to the next block even across blank lines.
    while (i + 1 < lines.length && HEADING.test(lines[i])) {
      i++
      while (i + 1 < lines.length && !lines[i].trim()) i++
    }
    const start = i
    const line = lines[i++]
    const block: Block = { start: offsets[first], end: 0, lines: 0, contentStart: offsets[start], kind: 'prose' }
    const fence = FENCE.exec(line)?.[1]
    const item = ITEM.exec(line)
    if (fence) {
      block.kind = 'code'
      block.fence = fence
      i = fenceEnd(i, fence)
      block.codeLines = i - start - 1
      if (i < lines.length) i++
    } else if (tableAt(start)) {
      block.kind = 'table'
      i++ // delimiter
      while (i < lines.length && pipeRow(lines[i], true) && !tableAt(i) && !FENCE.test(lines[i]) && !QUOTE.test(lines[i])) i++
      block.rows = i - start - 2
    } else if (item) {
      block.kind = 'list'
      // Keep indented children (including blank-separated continuations) with their parent.
      while (i < lines.length) {
        const next = lines[i]
        if (!next.trim()) {
          let j = i + 1
          while (j < lines.length && !lines[j].trim()) j++
          if (j === lines.length || !/^\s/.test(lines[j])) break
          i = j
          continue
        }
        if (next.search(/\S/) <= item[1].length &&
            (ITEM.test(next) || HEADING.test(next) || FENCE.test(next) || QUOTE.test(next) || tableAt(i))) break
        const nestedFence = FENCE.exec(next.trimStart())?.[1]
        if (nestedFence) i = Math.min(lines.length, fenceEnd(i + 1, nestedFence, true) + 1)
        else i++
      }
    } else {
      if (QUOTE.test(line)) block.kind = 'quote'
      while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) &&
             !ITEM.test(lines[i]) && !tableAt(i) && (block.kind === 'quote' || !QUOTE.test(lines[i]))) i++
    }
    block.end = offsets[i - 1] + lines[i - 1].length
    for (let j = first; j < i; j++) {
      if (block.kind === 'table' && j > start) break
      if (lines[j].trim()) block.lines++
    }
    if (block.rows !== undefined) block.lines += Math.min(5, block.rows)
    blocks.push(block)
  }
  return blocks
}

/** Headlines must not repeat code, table columns or data rows. */
export function* headlineLines(text: string): Iterable<string> {
  for (const block of scan(text)) {
    const end = block.kind === 'code' || block.kind === 'table' ? block.contentStart : block.end
    for (const line of text.slice(block.start, end).split(/\r?\n/)) {
      if (!line.trimStart().startsWith('|') && !SEPARATOR.test(line)) yield line
    }
  }
}

export const runeCount = (text: string) => Array.from(text).length
const INLINE = /[\\`*_~<>\[\]]|https?:\/\//i

/** Soft cuts are optional. Leave a paragraph containing inline markup intact on uncertainty. */
function proseBreak(text: string, limits: Limits): number {
  if (INLINE.test(text)) return 0
  const prefix = Array.from(text).slice(0, limits.leadRunes).join('')
  let end = 0
  let lines = 0
  for (const match of prefix.matchAll(/[。！？!?]|\.(?=\s)|\r?\n/g)) {
    end = match.index + match[0].length
    if (match[0].endsWith('\n') && ++lines === limits.leadLines) break
  }
  return end
}

function leadEnd(text: string, blocks: Block[], limits: Limits, firstOnly: boolean): number {
  const longCode = (block: Block) => (block.codeLines ?? 0) > LONG_CODE_LINES
  if (runeCount(text) <= limits.bodyRunes && blocks.reduce((n, block) => n + block.lines, 0) <= limits.bodyLines &&
      !blocks.some(longCode)) return text.length
  let lines = 0
  let runes = 0
  let end = 0
  for (const [i, block] of blocks.entries()) {
    if (longCode(block) || (i && firstOnly)) break
    // Only a concise opening can extend the lead to include a one-page comparison.
    const comparison = i === 1 && blocks[0].kind === 'prose' && block.rows !== undefined && block.rows <= 5 &&
      runes <= limits.leadRunes && lines <= limits.leadLines
    runes += runeCount(text.slice(end, block.end))
    lines += block.lines
    if (runes > limits.leadRunes || lines > limits.leadLines) {
      if (i && (!comparison || runes > limits.bodyRunes)) {
        // Avoid a disclosure for a short closing sentence.
        if (i === blocks.length - 1 && block.kind === 'prose' && block.lines === 1 &&
            runeCount(text.slice(block.start, block.end)) <= 60) return text.length
        break
      }
      if (!i && !firstOnly && block.kind === 'prose' && block.start === block.contentStart) {
        const cut = proseBreak(text.slice(0, block.end), limits)
        if (cut) return cut
      }
    }
    end = block.end
  }
  return end
}

// Only a standalone list of two or three explicit, short, labelled numbers is a KPI group.
const KPI = /^- \*\*[\p{L}\p{N}][\p{L}\p{N} /_-]{0,11}\*\* [+-]?\d{1,9}(?:\.\d{1,4})?(?: ?(?:%|ms|s|min|h|KB|MB|GB|倍|次|人|秒|分钟))?$/u

function kpiColumns(group: string): Element | undefined {
  const items = group.split(/\r?\n/)
  if (items.length < 2 || items.length > 3 || !items.every((line) => KPI.test(line))) return
  return {
    tag: 'column_set',
    flex_mode: 'stretch',
    columns: items.map((line) => ({
      tag: 'column', width: 'auto', elements: [{ tag: 'markdown', content: line.slice(2) }]
    }))
  }
}

/** Split only between blocks. Keep both sides as original slices, including any indentation. */
export function layoutMarkdown(
  text: string,
  limits: ReadingPolicy = null,
  options: { firstOnly?: boolean; kpis?: boolean } = {}
): { lead: Element[]; rest: Element[] } {
  const blocks = scan(text)
  if (!blocks.length) return { lead: [], rest: [] }
  const cut = limits ? leadEnd(text, blocks, limits, !!options.firstOnly) : text.length
  function render(from: number, to: number): Element[] {
    const out: Element[] = []
    let tables = 0
    let start = from
    const flush = (end: number) => {
      const content = trimBlankLines(text.slice(start, end))
      if (content.trim()) out.push({ tag: 'markdown', content })
      start = end
      tables = 0
    }
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]
      if (block.start < from || block.end > to) continue
      if (block.kind === 'table') {
        if (tables === 4) flush(block.start)
        tables++
      }
      if (options.kpis && block.kind === 'list' && block.start === block.contentStart && blocks[i - 1]?.kind !== 'list') {
        while (blocks[i + 1]?.kind === 'list') i++
        const end = blocks[i].end
        if (end > to || (block.start && !/\n\s*\n$/.test(text.slice(0, block.start))) ||
            (end < text.length && !/^\r?\n\s*\n/.test(text.slice(end)))) continue
        const columns = kpiColumns(text.slice(block.start, end))
        if (columns) {
          flush(block.start)
          out.push(columns)
          start = end
        }
      }
    }
    flush(to)
    return out
  }
  const lead = cut ? render(0, cut) : [{ tag: 'markdown', content: `代码示例 · ${blocks[0].codeLines} 行` }]
  return { lead, rest: cut < text.length ? render(cut, text.length) : [] }
}

/** A hard cut may land inside a link or code span. Completed inline markup stays verbatim. */
function inlinePrefix(text: string, end: number): string {
  let code = ''
  let codeStart = -1
  let linkStart = -1
  let depth = 0
  for (const match of text.matchAll(/\\.|`+|!?\[|\]\(|[\]()]/g)) {
    const token = match[0]
    if (match.index >= end) break
    if (code) {
      if (token === code && match.index + code.length <= end) code = ''
    } else if (depth) {
      if (token === '(') depth++
      if (token === ')' && --depth === 0) linkStart = -1
    } else if (token.startsWith('`')) {
      code = token
      codeStart = match.index
    } else if (token === '[' || token === '![') linkStart = match.index
    else if (token === '](' && linkStart >= 0) depth = 1
    else if (token === ']') linkStart = -1
  }
  // A bare opening bracket in ordinary prose is not a link.
  const link = linkStart >= 0 && (depth > 0 || text.includes('](', end))
  const cut = link ? linkStart : code ? codeStart : end
  let lead = text.slice(0, cut).trimEnd()
  // When the token itself is the entire lead, retain its label or code as plain text.
  if (!lead && link) lead = text.slice(linkStart, end).replace(/^!?\[/, '').split(']')[0]
  else if (!lead && code) lead = text.slice(codeStart + code.length, end)
  return lead.trimEnd().replace(/\\+$/, (slashes) => slashes.slice(slashes.length % 2)).trimEnd()
}

const encoder = new TextEncoder()

/** Hard field and transport ceilings. Prefer omitting a whole trailing block. When the very
 * first block overflows, never expose half a Markdown link, table row or unmatched fence. */
export function clipMarkdown(text: string, limit: number, bytes = false): string {
  const measure = bytes ? (s: string) => encoder.encode(s).length : runeCount
  if (measure(text) <= limit) return text
  const marker = '…'
  const omitted = '…（内容过长，已省略）'
  const fallback = measure(omitted) <= limit ? omitted : marker
  const room = limit - measure(marker)
  if (room <= 0) return marker
  let used = 0
  let end = 0
  for (const rune of text) {
    used += bytes ? encoder.encode(rune).length : 1
    if (used > room) break
    end += rune.length
  }
  // Only look ahead far enough to recognize a table header and its separator at the cutoff.
  const nextLine = text.indexOf('\n', end)
  const after = nextLine < 0 ? -1 : text.indexOf('\n', nextLine + 1)
  const blocks = scan(after < 0 ? text : text.slice(0, after))
  const safe = blocks.filter((b) => b.end <= end - 2).at(-1)
  if (safe) return text.slice(0, safe.end) + '\n\n' + marker
  const first = blocks[0]
  if (first?.kind === 'table') return fallback
  if (first?.fence) {
    const prefix = text.slice(0, end)
    const suffix = '\n' + first.fence + '\n' + marker
    const available = limit - measure(suffix)
    // Keep complete code lines and reserve space for the same fence (including its length).
    let stop = prefix.lastIndexOf('\n')
    while (stop > first.contentStart && measure(prefix.slice(0, stop)) > available) stop = prefix.lastIndexOf('\n', stop - 1)
    return stop > first.contentStart && prefix.slice(first.contentStart, stop).includes('\n')
      ? prefix.slice(0, stop) + suffix : fallback
  }
  const lead = inlinePrefix(text, end)
  return lead ? lead + marker : fallback
}
