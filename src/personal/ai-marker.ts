export const PERSONAL_AI_MARKER = '[AI回复]'

/** True for the fixed tag and whitespace/zero-width variants produced by Feishu rendering. */
export function hasPersonalAiMarker(text: string): boolean {
  if (typeof text !== 'string' || !text) return false
  const normalized = text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
  return normalized.includes(PERSONAL_AI_MARKER) || normalized.includes('[AI]') || normalized.includes('—AI助手回复')
}

// Detection is deliberately broad, but output always ends with the exact canonical tag.
export function formatPersonalAiReply(text: string): string {
  const body = text.trimEnd()
  if (body.endsWith(PERSONAL_AI_MARKER)) return body
  return body ? body + '\n\n' + PERSONAL_AI_MARKER : PERSONAL_AI_MARKER
}
