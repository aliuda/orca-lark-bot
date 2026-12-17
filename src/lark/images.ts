// Images and files in Bot context: short opaque handles (`img_xxxx`, `file_xxxx`) shown in
// transcripts instead of Feishu's image_key / file_key, resolved in memory to message_id + key when
// the Bot calls `lark_bridge_get_images` / `lark_bridge_get_image` / `lark_bridge_read_file`. Only the
// mapping lives here (no content), and it expires with the request that showed it.

/** Where a handle was shown: decides nothing for access, only the default view and failure wording. */
export type ImageOrigin = 'request' | 'quoted' | 'forwarded' | 'recent' | 'history'

export type ResourceKind = 'image' | 'file'

export interface ResourceRef {
  kind: ResourceKind
  messageId: string
  /** image_key or file_key (never handed to the Bot). */
  key: string
  /** Conversation the handle was shown in (never handed to the Bot): access is checked against it. */
  chatId: string
  origin: ImageOrigin
  /** Files: the name shown next to the handle. */
  fileName?: string
  /** Create time of the message (ms): "the latest images" are picked by it. */
  createTimeMs?: number
}

/** Hands out a handle for one image / file shown in a conversation; undefined keeps the plain label. */
export type ResourceIssuer = (ref: Omit<ResourceRef, 'chatId'>) => string | undefined

/** Image-only issuer (the image_key is `imageKey`). */
export type ImageHandleIssuer = (ref: {
  messageId: string
  imageKey: string
  origin: ImageOrigin
  createTimeMs?: number
}) => string | undefined

export function imageIssuerOf(issue: ResourceIssuer | undefined): ImageHandleIssuer | undefined {
  if (!issue) return undefined
  return (ref) =>
    issue({ kind: 'image', messageId: ref.messageId, key: ref.imageKey, origin: ref.origin, createTimeMs: ref.createTimeMs })
}

export const IMAGE_LIMITS = {
  /**
   * Largest download. What the Bot gets is bounded separately (`MODEL_IMAGE_LIMITS` in image-fit.ts:
   * about 3.9 MB per image, strips for tall images); this only bounds memory and transfer, and
   * leaves room for PNGs that are scaled down after downloading.
   */
  downloadMaxBytes: 20 * 1024 * 1024,
  /** Whole download (token, request, body). */
  timeoutMs: 20_000,
  /** A handle lives this long after the request's response window (`requestTimeoutSec`). */
  graceMs: 30 * 60 * 1000,
  /** Live handles kept in memory across all conversations; the oldest are dropped beyond it. */
  maxHandles: 2000,
  /** Default and upper bound of the `contextImages` setting: images viewed per request by default. */
  defaultContextImages: 10,
  maxContextImages: 20,
  /** One `lark_bridge_get_images` call: at most this many handles, pictures (strips count) and bytes. */
  maxImagesPerCall: 20,
  maxPartsPerCall: 20,
  maxBytesPerCall: 12_000_000,
  /** Downloads running at once (prefetch and batch). */
  concurrency: 3,
  /** Prefetched pictures kept in memory across all open requests (dropped oldest first beyond it). */
  prefetchMaxBytes: 60_000_000
} as const

/** Handle syntax: `img_` / `file_` + 4-8 lowercase letters / digits (never a Feishu key, which has `_v3_` / dashes). */
export const IMAGE_HANDLE_PATTERN = /^img_[a-z0-9]{4,8}$/
export const FILE_HANDLE_PATTERN = /^file_[a-z0-9]{4,8}$/

/** No look-alikes (0/o, 1/l/i) so a handle survives being read back by a model. */
const HANDLE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

function randomSuffix(): string {
  const bytes = new Uint8Array(4)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => HANDLE_ALPHABET[b % HANDLE_ALPHABET.length]).join('')
}

interface HandleEntry extends ResourceRef {
  handle: string
  expiresAt: number
  /** Issue order, to break create-time ties. */
  seq: number
}

/**
 * In-memory handle table. The same image / file shown again in the same conversation keeps its
 * handle (and its lifetime is extended); handles are random, so a stale one from before a restart
 * does not silently point at a different picture. Each handle is also listed under the scopes
 * (`req:<request_id>`, `conv:<conversation_key>`) whose context showed it, for "the latest N".
 */
export class ResourceHandleRegistry {
  private readonly byHandle = new Map<string, HandleEntry>()
  private readonly byResource = new Map<string, string>()
  private readonly scopes = new Map<string, Set<string>>()
  private readonly now: () => number
  private readonly maxHandles: number
  private readonly generate: (kind: ResourceKind) => string
  private seq = 0

  constructor(options: { now: () => number; maxHandles?: number; generate?: (kind: ResourceKind) => string }) {
    this.now = options.now
    this.maxHandles = options.maxHandles ?? IMAGE_LIMITS.maxHandles
    this.generate = options.generate ?? ((kind) => `${kind === 'image' ? 'img' : 'file'}_${randomSuffix()}`)
  }

  get size(): number {
    return this.byHandle.size
  }

  issue(ref: ResourceRef, ttlMs: number, scopes: readonly string[] = []): string {
    const now = this.now()
    const resourceKey = `${ref.kind}\n${ref.chatId}\n${ref.messageId}\n${ref.key}`
    const expiresAt = now + Math.max(0, ttlMs)
    const existing = this.byResource.get(resourceKey)
    const current = existing ? this.byHandle.get(existing) : undefined
    let handle: string
    if (existing && current && current.expiresAt > now) {
      // Re-shown: keep the handle, move it to the newest position, extend its life.
      this.byHandle.delete(existing)
      this.byHandle.set(existing, { ...current, expiresAt: Math.max(current.expiresAt, expiresAt) })
      handle = existing
    } else {
      if (existing) this.drop(existing)
      handle = this.generate(ref.kind)
      for (let attempt = 0; this.byHandle.has(handle) && attempt < 20; attempt++) handle = this.generate(ref.kind)
      if (this.byHandle.has(handle)) this.drop(handle)
      this.byHandle.set(handle, { ...ref, handle, expiresAt, seq: ++this.seq })
      this.byResource.set(resourceKey, handle)
    }
    for (const scope of scopes) {
      let set = this.scopes.get(scope)
      if (!set) {
        set = new Set()
        this.scopes.set(scope, set)
      }
      set.add(handle)
    }
    this.sweep(now)
    return handle
  }

  /** The resource behind a live handle; expired handles are forgotten. */
  resolve(handle: string): ResourceRef | undefined {
    const entry = this.byHandle.get(handle)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.drop(handle)
      return undefined
    }
    const { expiresAt: _expiresAt, seq: _seq, handle: _handle, ...ref } = entry
    return ref
  }

  /** Whether `handle` was issued under `scope`. */
  inScope(handle: string, scope: string): boolean {
    return this.scopes.get(scope)?.has(handle) ?? false
  }

  /** Live handles of `kind` shown under `scope`, newest message first (at most `limit`). */
  latest(scope: string, kind: ResourceKind, limit: number, include: (ref: ResourceRef) => boolean = () => true): string[] {
    const set = this.scopes.get(scope)
    if (!set || limit <= 0) return []
    const now = this.now()
    const live: HandleEntry[] = []
    for (const handle of set) {
      const entry = this.byHandle.get(handle)
      if (!entry || entry.expiresAt <= now) {
        set.delete(handle)
        continue
      }
      if (entry.kind === kind && include(entry)) live.push(entry)
    }
    live.sort((a, b) => (b.createTimeMs ?? 0) - (a.createTimeMs ?? 0) || b.seq - a.seq)
    return live.slice(0, limit).map((entry) => entry.handle)
  }

  private drop(handle: string): void {
    const entry = this.byHandle.get(handle)
    this.byHandle.delete(handle)
    if (entry) {
      const key = `${entry.kind}\n${entry.chatId}\n${entry.messageId}\n${entry.key}`
      if (this.byResource.get(key) === handle) this.byResource.delete(key)
    }
  }

  private sweep(now: number): void {
    for (const [handle, entry] of this.byHandle) {
      if (entry.expiresAt <= now) this.drop(handle)
    }
    while (this.byHandle.size > this.maxHandles) {
      this.drop(this.byHandle.keys().next().value!)
    }
    for (const [scope, set] of this.scopes) {
      for (const handle of set) if (!this.byHandle.has(handle)) set.delete(handle)
      if (set.size === 0) this.scopes.delete(scope)
    }
  }
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** The formats a model can view, recognised by their magic bytes (the response header may be generic). */
export function sniffImageMime(bytes: Uint8Array): ImageMime | undefined {
  const at = (i: number) => bytes[i]
  if (bytes.length >= 8 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png'
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif'
  if (
    bytes.length >= 12 &&
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) {
    return 'image/webp'
  }
  return undefined
}

/** Thrown by a transport when a resource is bigger than the caller's cap (the body is not kept). */
export class ImageTooLargeError extends Error {
  constructor(
    /** Size when Feishu declared it (Content-Length), otherwise undefined (stopped reading at the cap). */
    readonly bytes: number | undefined,
    readonly maxBytes: number
  ) {
    super(`resource larger than ${maxBytes} bytes`)
    this.name = 'ImageTooLargeError'
  }
}

export type ImageFailure =
  | 'too_large'
  | 'cannot_fit'
  | 'permission'
  | 'not_in_chat'
  | 'unsupported_message'
  | 'restricted'
  | 'invisible'
  | 'external'
  | 'deleted'
  | 'not_image'
  | 'timeout'
  | 'unsupported'
  | 'error'

/** Feishu error codes of `GET /open-apis/im/v1/messages/:message_id/resources/:file_key`. */
export function classifyImageError(err: unknown): ImageFailure {
  if (err instanceof ImageTooLargeError) return 'too_large'
  const name = (err as { name?: unknown } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout'
  const code = (err as { feishuCode?: unknown } | null)?.feishuCode
  switch (code) {
    case 234037:
      return 'too_large'
    case 234004:
      return 'not_in_chat'
    case 234043:
      return 'unsupported_message'
    case 234038:
      return 'restricted'
    case 234040:
      return 'invisible'
    case 234009:
      return 'external'
    case 230110:
      return 'deleted'
    case 99991672:
    case 99991679:
    case 230027:
      return 'permission'
    default:
      break
  }
  const text = err instanceof Error ? err.message : String(err)
  if (/aborted|timed? ?out/i.test(text)) return 'timeout'
  if (/permission|scope|access denied/i.test(text)) return 'permission'
  return 'error'
}

export function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** `12 KB`, `3.4 MB`: file sizes shown next to file names. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return megabytes(bytes)
}

export interface ImageFailureDetail {
  bytes?: number
  origin?: ImageOrigin
  mime?: string
  width?: number
  height?: number
  /** Why a too-large image could not be scaled down (format / decoder limit). */
  detail?: string
  /** What was asked for: wording only. */
  kind?: ResourceKind
  /** Download cap that applied (files use a smaller one). */
  limitBytes?: number
}

/** One-line explanation for the Bot (English, like the other tool errors). */
export function imageFailureMessage(reason: ImageFailure, detail: ImageFailureDetail = {}): string {
  const what = detail.kind === 'file' ? 'file' : 'image'
  switch (reason) {
    case 'too_large': {
      const limit = megabytes(detail.limitBytes ?? IMAGE_LIMITS.downloadMaxBytes)
      return `The ${what} is ${detail.bytes ? `${megabytes(detail.bytes)} (over the ${limit} download limit)` : `over the ${limit} download limit`}, so it was not fetched. Ask the Owner to describe it or send a smaller one.`
    }
    case 'cannot_fit': {
      const facts = [
        detail.mime?.replace('image/', '').toUpperCase(),
        detail.width && detail.height ? `${detail.width}x${detail.height}` : undefined,
        detail.bytes ? megabytes(detail.bytes) : undefined
      ]
        .filter(Boolean)
        .join(', ')
      return `The image${facts ? ` (${facts})` : ''} is beyond what a model accepts (about 3.9 MB and 8000 px per side) and could not be scaled down${detail.detail ? `: ${detail.detail}` : ''}. Ask the Owner for a smaller screenshot or a PNG.`
    }
    case 'permission':
      return `Feishu refused to return the ${what}: the app lacks permission to read message resources (im:message).`
    case 'not_in_chat':
      return `Feishu refused to return the ${what}: the bot is not in the conversation it was posted in.`
    case 'unsupported_message':
      return detail.origin === 'forwarded'
        ? `Feishu does not allow downloading ${what}s inside forwarded chat history (merge_forward). Ask the Owner to send it on its own.`
        : `Feishu does not allow downloading ${what}s from this kind of message (merge_forward or card).`
    case 'restricted':
      return `The ${what} is in a restricted (confidential / anti-leak) conversation, so Feishu does not allow downloading it.`
    case 'invisible':
      return 'The message is not visible to the bot (the group hides history from new members).'
    case 'external':
      return 'Feishu does not allow downloading message resources in external groups.'
    case 'deleted':
      return `The message with this ${what} was recalled or deleted.`
    case 'not_image':
      return 'The file is not a PNG, JPEG, GIF or WebP image, so it cannot be shown.'
    case 'timeout':
      return `Downloading the ${what} from Feishu timed out; try again later.`
    case 'unsupported':
      return `This Feishu connection cannot download ${what}s.`
    default:
      return `Feishu failed to return the ${what}.`
  }
}
