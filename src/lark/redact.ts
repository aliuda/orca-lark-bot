/** A fallback diagnostic must never include an API error message, path or unvalidated response field. */
export function safeErrorCodes(err: unknown): string {
  const { feishuCode, httpStatus } = (err ?? {}) as { feishuCode?: unknown; httpStatus?: unknown }
  const codes: string[] = []
  if (Number.isSafeInteger(feishuCode)) codes.push(`feishuCode=${feishuCode}`)
  if (Number.isSafeInteger(httpStatus)) codes.push(`httpStatus=${httpStatus}`)
  return codes.length ? ` (${codes.join(', ')})` : ''
}

/**
 * Removes credentials from a text before it is logged, stored in panel history or returned to the
 * Bot: bearer headers, `key: value` pairs of secret-looking keys, Feishu tenant / user tokens
 * (`t-…`, `u-…`) and app ids (`cli_…`), and any exact secret passed in (the configured App Secret).
 * Prefixes match after any non-alphanumeric character, so `shot_t-…png` is caught too (`\b` does
 * not fire after `_`), while a prefix inside a word (`shirt-…`) is left alone.
 */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | null | undefined> = []): string {
  let out = text
  for (const secret of secrets) {
    // Short values would also hit ordinary words; real App Secrets are 32 characters.
    if (secret && secret.trim().length >= 8) out = out.split(secret).join('[redacted]')
  }
  return out
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(
      /("?(?<![A-Za-z0-9])(?:app_secret|appsecret|tenant_access_token|app_access_token|user_access_token|access_token|refresh_token|authorization|secret|token)"?\s*[:=]\s*)"?[^\s"',}]+"?/gi,
      '$1[redacted]'
    )
    .replace(/(?<![A-Za-z0-9])(?:[tu]-[A-Za-z0-9_.-]{16,}|cli_[A-Za-z0-9]{16,})/g, '[redacted]')
}
