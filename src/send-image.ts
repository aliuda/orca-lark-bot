// `lark_bridge_send_image`: the local-file path policy, a bounded descriptor-based read, the format
// checks and the Feishu message content. The plugin worker can read anything the user can, so every
// check fails closed and runs before any byte leaves the machine:
//   - absolute path (or ~/...), no NUL, no `..` segment, at most 4096 characters;
//   - extension .png / .jpg / .jpeg / .gif / .webp on the given path AND on its real path;
//   - protected locations (keys, credentials, VCS internals, system configuration) refused on the
//     raw path, its lexical normalisation and its realpath;
//   - a regular file (no directory, FIFO, socket or device), 0 < size <= 10 MB, opened with
//     O_NOFOLLOW | O_NONBLOCK and checked with fstat (same dev/inode as the checked path) so a swap
//     between check and read is refused; at most size + 1 bytes are read, and afterwards the path
//     must still resolve to the same real path and inode;
//   - magic bytes must be PNG / JPEG / GIF / WebP, agree with the extension, and carry a parseable
//     header with a non-zero pixel size.

import { constants } from 'node:fs'
import { lstat, open, realpath, stat, type FileHandle, type Stats } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'
import { readImageSize } from './lark/image-fit'
import type { ImageMime } from './lark/images'
import type { LarkRawMessageType } from './lark/types'

/** Feishu's limit for `POST /open-apis/im/v1/images` (and ours for reading the file). */
export const LOCAL_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const LOCAL_IMAGE_PATH_MAX_CHARS = 4096
export const IMAGE_CAPTION_MAX_CHARS = 4000
/**
 * Largest captioned `post` content, measured JSON-encoded as it sits in the request body. Feishu
 * caps a rich-text message request at 30 KB; the rest of the body (receive_id, uuid...) is small.
 */
export const IMAGE_POST_MAX_BYTES = 24 * 1024
/** Stand-in image_key for sizing a caption before the upload (real keys are about 40-60 chars). */
const SIZING_IMAGE_KEY = `img_v3_${'0'.repeat(57)}`

const EXTENSION_MIME: Readonly<Record<string, ImageMime>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

const MIME_LABEL: Readonly<Record<ImageMime, string>> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP'
}

const MIME_EXTENSION: Readonly<Record<ImageMime, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

/**
 * Path segments (compared lower-case: macOS volumes are case-insensitive) that hold keys,
 * credentials, secrets or VCS internals. A match anywhere in the path refuses it.
 */
const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.git',
  '.svn',
  '.hg',
  '.password-store',
  '.secrets',
  'secrets',
  '.credentials',
  'credentials',
  'credentials.json',
  '.vault',
  '.vault-token',
  '.1password',
  '.terraform.d',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.git-credentials',
  'keychains',
  'keyrings',
  'settings.json',
  'settings.local.json',
  // This plugin's own runtime descriptor (loopback URL + bearer token).
  '.orca-lark-bot-bridge'
])

/** Consecutive segments that mark a credential store (lower-case). */
const SENSITIVE_SEQUENCES: ReadonlyArray<readonly string[]> = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['library', 'cookies']
]

/** System locations (lower-case, matched on a `/` boundary). */
const SENSITIVE_PREFIXES: readonly string[] = [
  '/etc',
  '/private/etc',
  '/var/root',
  '/private/var/root',
  '/var/db',
  '/private/var/db',
  '/root',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/library/keychains',
  '/system/library/keychains'
]

export interface LocalImage {
  bytes: Uint8Array
  mime: ImageMime
  /** Base name of the path as given (local display / history only; never uploaded). */
  fileName: string
  /** Neutral name sent in the multipart upload, so no local file name reaches Feishu. */
  uploadName: string
  width: number
  height: number
}

export type LocalImageFailureCode = 'invalid_params' | 'forbidden' | 'not_found' | 'too_large'

export type LocalImageResult =
  | { ok: true; image: LocalImage }
  | { ok: false; code: LocalImageFailureCode; message: string }

/** The image type an extension stands for, or undefined for any other extension. */
export function imageMimeForName(name: string): ImageMime | undefined {
  const base = basename(name.replace(/\\/g, '/'))
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return EXTENSION_MIME[base.slice(dot).toLowerCase()]
}

/**
 * Why a path is refused (the protected segment or prefix it hit), or undefined when it is allowed.
 * Pure string check: callers run it on the raw, normalised and real path.
 */
export function sensitivePathReason(path: string): string | undefined {
  const lower = path.replace(/\\/g, '/').toLowerCase()
  for (const prefix of SENSITIVE_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return prefix
  }
  const segments = lower.split('/').filter(Boolean)
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment) || segment === '.env' || segment.startsWith('.env.')) return segment
  }
  for (const seq of SENSITIVE_SEQUENCES) {
    for (let i = 0; i + seq.length <= segments.length; i++) {
      if (seq.every((part, j) => segments[i + j] === part)) return seq.join('/')
    }
  }
  return undefined
}

/** Magic bytes of the four sendable formats (stricter than the download sniffer: full signatures). */
export function sniffImageStrict(bytes: Uint8Array): ImageMime | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x89 && ascii(1, 4) === 'PNG' && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    ascii(12, 16) === 'IHDR'
  ) {
    return 'image/png'
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif'
  if (bytes.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' && /^VP8[ LX]$/.test(ascii(12, 16))) {
    return 'image/webp'
  }
  return undefined
}

function errCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function megabytesLabel(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const fail = (code: LocalImageFailureCode, message: string): LocalImageResult => ({ ok: false, code, message })

const PROTECTED_HINT = 'Send images from a temp, screenshot, workspace or Orca artifact folder instead.'

function sizeRefusal(size: number): LocalImageResult | undefined {
  if (size <= 0) return fail('invalid_params', 'The image file is empty (0 bytes).')
  if (size > LOCAL_IMAGE_MAX_BYTES) {
    return fail('too_large', `The image is ${megabytesLabel(size)}; Feishu accepts at most 10 MB.`)
  }
  return undefined
}

/** A filesystem error as a failure that never echoes more than the path the Bot already gave. */
function fsRefusal(err: unknown, step: string): LocalImageResult {
  const code = errCode(err)
  if (code === 'ENOENT' || code === 'ENOTDIR') return fail('not_found', 'No file exists at image_path.')
  if (code === 'EACCES' || code === 'EPERM') return fail('forbidden', `The image file cannot be read (permission denied while ${step}).`)
  if (code === 'ELOOP') return fail('forbidden', 'image_path changed into a symbolic link while it was being read; try again.')
  return fail('invalid_params', `The image file could not be read (${code ?? 'error'} while ${step}).`)
}

/** Reads exactly `expected` bytes; reading one byte more (or fewer) means the file changed. */
async function readExactly(handle: FileHandle, expected: number): Promise<Uint8Array | undefined> {
  const buffer = new Uint8Array(expected + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return total === expected ? buffer.subarray(0, total) : undefined
}

/** The path still resolves to `real`, and `real` is still the file (dev / inode) that was read. */
async function stillSameFile(lexical: string, real: string, read: Stats): Promise<boolean> {
  try {
    if ((await realpath(lexical)) !== real) return false
    const now = await stat(real)
    return now.dev === read.dev && now.ino === read.ino
  } catch {
    return false
  }
}

/**
 * Validates and reads a local image for upload. Never throws: every refusal comes back as a code
 * (`invalid_params` / `forbidden` / `not_found` / `too_large`) and a one-line message.
 */
export async function readLocalImage(input: string): Promise<LocalImageResult> {
  const raw = input.trim()
  if (!raw) return fail('invalid_params', 'Missing required string field: image_path')
  if (raw.length > LOCAL_IMAGE_PATH_MAX_CHARS || raw.includes('\0')) {
    return fail('invalid_params', 'image_path is not a valid file path.')
  }
  // `..` is refused outright: lexical normalisation and the OS disagree on `<symlinked dir>/..`,
  // so the checked path and the opened file could differ.
  if (raw.split(/[\\/]+/).includes('..')) {
    return fail('invalid_params', 'image_path must not contain ".." segments; pass the resolved absolute path.')
  }
  const expanded = raw === '~' || raw.startsWith('~/') ? `${homedir()}${raw.slice(1)}` : raw
  if (!isAbsolute(expanded)) return fail('invalid_params', 'image_path must be an absolute path (or start with ~/).')
  const lexical = resolve(expanded)

  const expectedMime = imageMimeForName(lexical)
  if (!expectedMime) {
    return fail('invalid_params', 'Only .png, .jpg, .jpeg, .gif and .webp images can be sent.')
  }
  for (const candidate of [raw, expanded, lexical]) {
    const reason = sensitivePathReason(candidate)
    if (reason) return fail('forbidden', `image_path is inside a protected location (${reason}). ${PROTECTED_HINT}`)
  }

  let linkStat: Stats
  try {
    linkStat = await lstat(lexical)
  } catch (err) {
    return fsRefusal(err, 'checking the path')
  }
  if (!linkStat.isFile() && !linkStat.isSymbolicLink()) {
    return fail('invalid_params', 'image_path is not a regular file.')
  }

  let real: string
  try {
    real = await realpath(lexical)
  } catch (err) {
    return fsRefusal(err, 'resolving the path')
  }
  const realReason = sensitivePathReason(real)
  if (realReason) {
    return fail('forbidden', `image_path resolves into a protected location (${realReason}). ${PROTECTED_HINT}`)
  }
  if (imageMimeForName(real) !== expectedMime) {
    return fail('invalid_params', 'image_path is a link to a file whose extension is not the same image type.')
  }

  let pathStat: Stats
  try {
    pathStat = await stat(real)
  } catch (err) {
    return fsRefusal(err, 'checking the file')
  }
  if (!pathStat.isFile()) return fail('invalid_params', 'image_path is not a regular file.')
  const sizeIssue = sizeRefusal(pathStat.size)
  if (sizeIssue) return sizeIssue

  // O_NOFOLLOW: the final component cannot have become a symlink since realpath. O_NONBLOCK: a FIFO
  // swapped in after the stat cannot hang the open (fstat then refuses it).
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  let handle: FileHandle
  try {
    handle = await open(real, flags)
  } catch (err) {
    return fsRefusal(err, 'opening the file')
  }
  let bytes: Uint8Array | undefined
  try {
    const fdStat = await handle.stat()
    if (!fdStat.isFile() || fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
      return fail('invalid_params', 'image_path changed while it was being read; try again.')
    }
    const fdSizeIssue = sizeRefusal(fdStat.size)
    if (fdSizeIssue) return fdSizeIssue
    bytes = await readExactly(handle, fdStat.size)
  } catch (err) {
    return fsRefusal(err, 'reading the file')
  } finally {
    await handle.close().catch(() => undefined)
  }
  if (!bytes) return fail('invalid_params', 'image_path changed while it was being read; try again.')
  // O_NOFOLLOW covers only the last component: re-resolve after the read so a directory swapped
  // for a symlink in the meantime (pointing the same path at another file) is refused too.
  if (!(await stillSameFile(lexical, real, pathStat))) {
    return fail('invalid_params', 'image_path changed while it was being read; try again.')
  }

  const actualMime = sniffImageStrict(bytes)
  if (!actualMime) {
    return fail('invalid_params', 'The file is not a valid PNG, JPEG, GIF or WebP image (unrecognised or truncated header).')
  }
  if (actualMime !== expectedMime) {
    return fail(
      'invalid_params',
      `The file content is ${MIME_LABEL[actualMime]} but its extension says ${MIME_LABEL[expectedMime]}; rename it to match.`
    )
  }
  const size = readImageSize(bytes, actualMime)
  if (!size || size.width <= 0 || size.height <= 0) {
    return fail('invalid_params', `The ${MIME_LABEL[actualMime]} header is corrupted or truncated.`)
  }
  return {
    ok: true,
    image: {
      bytes,
      mime: actualMime,
      fileName: basename(lexical),
      uploadName: `image.${MIME_EXTENSION[actualMime]}`,
      width: size.width,
      height: size.height
    }
  }
}

/**
 * Feishu content for an uploaded image: one `image` message, or (with a caption) one `post` message
 * with the caption above the image. Feishu image messages carry no text, and a single post keeps
 * caption and image together (one send, one uuid, no half-delivered pair). Plain text, one
 * paragraph per non-empty line.
 */
export function imageMessageContent(imageKey: string, caption?: string): { msgType: LarkRawMessageType; content: string } {
  const lines = (caption ?? '').split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim())
  if (lines.length === 0) return { msgType: 'image', content: JSON.stringify({ image_key: imageKey }) }
  const paragraphs = [...lines.map((text) => [{ tag: 'text', text }]), [{ tag: 'img', image_key: imageKey }]]
  return { msgType: 'post', content: JSON.stringify({ zh_cn: { title: '', content: paragraphs } }) }
}

/**
 * Why a caption cannot go into one Feishu `post` message (its JSON-encoded size), or undefined.
 * Checked before the file is read or uploaded.
 */
export function captionPayloadRefusal(caption?: string): string | undefined {
  const { msgType, content } = imageMessageContent(SIZING_IMAGE_KEY, caption)
  if (msgType !== 'post') return undefined
  const bytes = new TextEncoder().encode(JSON.stringify(content)).length
  if (bytes <= IMAGE_POST_MAX_BYTES) return undefined
  return `The caption is too large for one Feishu message (${Math.ceil(bytes / 1024)} KB encoded, at most ${IMAGE_POST_MAX_BYTES / 1024} KB); shorten it or send the text with lark_bridge_notify.`
}
