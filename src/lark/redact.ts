/**
 * Removes credentials from a text before it is logged, stored in panel history or returned to the
 * Bot: bearer headers, `key: value` pairs of secret-looking keys, Feishu tenant / user tokens
 * (`t-…`, `u-…`), and any exact secret passed in (the configured App Secret).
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
      /("?\b(?:app_secret|appsecret|tenant_access_token|app_access_token|user_access_token|access_token|refresh_token|authorization|secret|token)"?\s*[:=]\s*)"?[^\s"',}]+"?/gi,
      '$1[redacted]'
    )
    .replace(/\b[tu]-[A-Za-z0-9_.-]{16,}/g, '[redacted]')
}
