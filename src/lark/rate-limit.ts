/** Never retain a response, request URL, or credentials in a cooldown error. */
export class RateLimited extends Error {
  readonly httpStatus = 429
  readonly feishuCode = 99991400
  constructor(readonly retryAfterSec?: number) {
    super('Feishu rate limit reached')
  }
}

export function checkRateLimit(status: unknown, code: unknown, headers: unknown): void {
  if (Number(status) !== 429 && Number(code) !== 99991400) return
  const h = headers as (Record<string, unknown> & { get?(name: string): unknown }) | undefined
  const key = 'x-ogw-ratelimit-reset'
  const raw = h?.get?.(key) ?? Object.entries(h ?? {}).find(([name]) => name.toLowerCase() === key)?.[1]
  const seconds = Number(raw)
  throw new RateLimited(Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined)
}
