// Makes a downloaded Feishu image something a model can actually read, without runtime
// dependencies and without touching disk:
// - Model APIs take at most ~5 MB (base64) and 8000 px per side per image, and scale anything
//   beyond ~1568 px on the long edge down. A phone "long screenshot" (1179 x 6000) sent whole
//   would arrive about 300 px wide: unreadable. So tall images are cut into overlapping strips,
//   top to bottom, each at most `tileEdge` tall.
// - Images over the byte limit are scaled down (nothing is lost: the model would scale them anyway).
// Only PNG can be decoded here (built-in zlib); JPEG / GIF / WebP are passed through when they fit
// and refused with a one-line reason otherwise.
import { deflateSync, inflateSync } from 'node:zlib'
import { sniffImageMime, type ImageMime } from './images'

export const MODEL_IMAGE_LIMITS = {
  /** Raw bytes of one returned image: base64 (x4/3) stays under the APIs' 5 MiB per-image limit. */
  maxBytes: 3_900_000,
  /** Largest side a model accepts. */
  maxDimension: 8000,
  /** Long edge models see natively; tall images are cut into strips this tall. */
  tileEdge: 1568,
  /** Strips overlap so a line of text on a cut is whole in one of them. */
  tileOverlap: 64,
  /** At most this many strips; taller images are scaled down to fit. */
  maxTiles: 8,
  /** All returned parts together (one tool result). */
  maxTotalBytes: 12_000_000,
  /** Decoding budget (RGBA in memory: 4 bytes per pixel). */
  maxPixels: 24_000_000
} as const

export type ImageFitLimits = { readonly [K in keyof typeof MODEL_IMAGE_LIMITS]: number }

/** A tall image (worth cutting into strips): well beyond one screen, and narrow. */
export function isTallImage(width: number, height: number, tileEdge: number = MODEL_IMAGE_LIMITS.tileEdge): boolean {
  return height > tileEdge * 1.5 && height >= width * 2.5
}

export interface ImageSize {
  width: number
  height: number
}

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1]
}

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]
}

/** Pixel size from the file header (no decoding). */
export function readImageSize(bytes: Uint8Array, mime: ImageMime): ImageSize | undefined {
  if (mime === 'image/png') {
    if (bytes.length < 24) return undefined
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) }
  }
  if (mime === 'image/gif') {
    if (bytes.length < 10) return undefined
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) }
  }
  if (mime === 'image/webp') {
    if (bytes.length < 16) return undefined
    const kind = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
    // Lossless headers end at byte 25: a tiny VP8L file (a 1x1 is 28 bytes) is shorter than 30.
    if (kind === 'VP8L') {
      if (bytes.length < 25) return undefined
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (bytes.length < 30) return undefined
    if (kind === 'VP8 ') return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff }
    if (kind === 'VP8X') {
      return {
        width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
        height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      }
    }
    return undefined
  }
  // JPEG: walk the segments up to the first start-of-frame.
  let i = 2
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++
      continue
    }
    const marker = bytes[i + 1]
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) }
    }
    i += 2 + u16be(bytes, i + 2)
  }
  return undefined
}

/** RGBA, 8 bits per channel, rows top to bottom. */
export interface RgbaImage {
  width: number
  height: number
  data: Uint8Array
}

/** A PNG this decoder does not handle (interlaced, corrupt, or too many pixels). */
export class PngDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PngDecodeError'
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Decodes a non-interlaced PNG (any bit depth / color type) to RGBA8. */
export function decodePng(bytes: Uint8Array, maxPixels: number = MODEL_IMAGE_LIMITS.maxPixels): RgbaImage {
  if (bytes.length < 33 || PNG_SIGNATURE.some((v, i) => bytes[i] !== v)) throw new PngDecodeError('not a PNG')
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = 0
  let palette: Uint8Array | undefined
  let trns: Uint8Array | undefined
  const idat: Uint8Array[] = []
  let pos = 8
  while (pos + 8 <= bytes.length) {
    const length = u32be(bytes, pos)
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7])
    const data = bytes.subarray(pos + 8, pos + 8 + length)
    if (data.length !== length) throw new PngDecodeError('truncated chunk')
    pos += 12 + length
    if (type === 'IHDR') {
      width = u32be(data, 0)
      height = u32be(data, 4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') palette = data
    else if (type === 'tRNS') trns = data
    else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
  }
  const channels = CHANNELS[colorType]
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(bitDepth)) throw new PngDecodeError('bad header')
  if (interlace !== 0) throw new PngDecodeError('interlaced PNG')
  if (width * height > maxPixels) throw new PngDecodeError('too many pixels')
  if (colorType === 3 && !palette) throw new PngDecodeError('missing palette')

  const bitsPerPixel = channels * bitDepth
  const bpp = Math.max(1, bitsPerPixel >> 3)
  const stride = Math.ceil((width * bitsPerPixel) / 8)
  let compressedLength = 0
  for (const part of idat) compressedLength += part.length
  const compressed = new Uint8Array(compressedLength)
  let offset = 0
  for (const part of idat) {
    compressed.set(part, offset)
    offset += part.length
  }
  const expected = height * (stride + 1)
  let raw: Uint8Array
  try {
    raw = inflateSync(compressed, { maxOutputLength: expected + 1024 })
  } catch {
    throw new PngDecodeError('corrupt image data')
  }
  if (raw.length < expected) throw new PngDecodeError('truncated image data')

  const out = new Uint8Array(width * height * 4)
  const zero = new Uint8Array(stride)
  const maxSample = (1 << bitDepth) - 1
  let prev: Uint8Array = zero
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1)
    const filter = raw[start]
    const line = raw.subarray(start + 1, start + 1 + stride)
    switch (filter) {
      case 0:
        break
      case 1:
        for (let i = bpp; i < stride; i++) line[i] = (line[i] + line[i - bpp]) & 255
        break
      case 2:
        for (let i = 0; i < stride; i++) line[i] = (line[i] + prev[i]) & 255
        break
      case 3:
        for (let i = 0; i < stride; i++) line[i] = (line[i] + (((i >= bpp ? line[i - bpp] : 0) + prev[i]) >> 1)) & 255
        break
      case 4:
        for (let i = 0; i < stride; i++) {
          line[i] = (line[i] + paeth(i >= bpp ? line[i - bpp] : 0, prev[i], i >= bpp ? prev[i - bpp] : 0)) & 255
        }
        break
      default:
        throw new PngDecodeError('bad row filter')
    }
    prev = line
    // One sample at full precision (for tRNS comparison) and scaled to 8 bits.
    const sample = (x: number, c: number): number => {
      if (bitDepth === 8) return line[x * channels + c]
      if (bitDepth === 16) return u16be(line, (x * channels + c) * 2)
      const bit = x * bitDepth
      return (line[bit >> 3] >> (8 - bitDepth - (bit & 7))) & maxSample
    }
    const to8 = (v: number): number => (bitDepth === 16 ? v >> 8 : bitDepth === 8 ? v : Math.round((v * 255) / maxSample))
    let o = y * width * 4
    for (let x = 0; x < width; x++, o += 4) {
      let r: number
      let g: number
      let b: number
      let a = 255
      if (colorType === 0) {
        const v = sample(x, 0)
        r = g = b = to8(v)
        if (trns && trns.length >= 2 && u16be(trns, 0) === v) a = 0
      } else if (colorType === 2) {
        const rv = sample(x, 0)
        const gv = sample(x, 1)
        const bv = sample(x, 2)
        r = to8(rv)
        g = to8(gv)
        b = to8(bv)
        if (trns && trns.length >= 6 && u16be(trns, 0) === rv && u16be(trns, 2) === gv && u16be(trns, 4) === bv) a = 0
      } else if (colorType === 3) {
        const idx = sample(x, 0)
        r = palette![idx * 3] ?? 0
        g = palette![idx * 3 + 1] ?? 0
        b = palette![idx * 3 + 2] ?? 0
        if (trns && idx < trns.length) a = trns[idx]
      } else if (colorType === 4) {
        r = g = b = to8(sample(x, 0))
        a = to8(sample(x, 1))
      } else {
        r = to8(sample(x, 0))
        g = to8(sample(x, 1))
        b = to8(sample(x, 2))
        a = to8(sample(x, 3))
      }
      out[o] = r
      out[o + 1] = g
      out[o + 2] = b
      out[o + 3] = a
    }
  }
  return { width, height, data: out }
}

/** Area-average downscale along one axis (`horizontal`), never upscaling. */
function resizeAxis(img: RgbaImage, target: number, horizontal: boolean): RgbaImage {
  const srcLen = horizontal ? img.width : img.height
  if (target >= srcLen) return img
  const other = horizontal ? img.height : img.width
  const scale = srcLen / target
  const width = horizontal ? target : img.width
  const height = horizontal ? img.height : target
  const out = new Uint8Array(width * height * 4)
  const src = img.data
  const acc = new Float64Array(4)
  for (let t = 0; t < target; t++) {
    const start = t * scale
    const end = start + scale
    const first = Math.floor(start)
    const last = Math.min(srcLen, Math.ceil(end))
    for (let k = 0; k < other; k++) {
      acc.fill(0)
      for (let s = first; s < last; s++) {
        const w = Math.min(end, s + 1) - Math.max(start, s)
        const idx = horizontal ? (k * img.width + s) * 4 : (s * img.width + k) * 4
        acc[0] += src[idx] * w
        acc[1] += src[idx + 1] * w
        acc[2] += src[idx + 2] * w
        acc[3] += src[idx + 3] * w
      }
      const o = horizontal ? (k * width + t) * 4 : (t * width + k) * 4
      out[o] = Math.round(acc[0] / scale)
      out[o + 1] = Math.round(acc[1] / scale)
      out[o + 2] = Math.round(acc[2] / scale)
      out[o + 3] = Math.round(acc[3] / scale)
    }
  }
  return { width, height, data: out }
}

/** Scales down to `width` x `height` (area average); sizes at or above the source keep it. */
export function resizeRgba(img: RgbaImage, width: number, height: number): RgbaImage {
  return resizeAxis(resizeAxis(img, Math.max(1, Math.round(width)), true), Math.max(1, Math.round(height)), false)
}

function cropRows(img: RgbaImage, top: number, bottom: number): RgbaImage {
  return { width: img.width, height: bottom - top, data: img.data.slice(top * img.width * 4, bottom * img.width * 4) }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff
  for (const part of parts) for (let i = 0; i < part.length; i++) c = CRC_TABLE[(c ^ part[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)])
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  out.set(typeBytes, 4)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32([typeBytes, data]))
  return out
}

/** Encodes RGBA8 as PNG: RGB when fully opaque, per-row filter chosen by the usual min-sum heuristic. */
export function encodePng(img: RgbaImage): Uint8Array {
  const { width, height, data } = img
  let opaque = true
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false
      break
    }
  }
  const channels = opaque ? 3 : 4
  const stride = width * channels
  const filtered = new Uint8Array(height * (stride + 1))
  let prev = new Uint8Array(stride)
  let line = new Uint8Array(stride)
  const candidate = new Uint8Array(stride)
  const best = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    for (let x = 0, i = y * width * 4, j = 0; x < width; x++, i += 4) {
      line[j++] = data[i]
      line[j++] = data[i + 1]
      line[j++] = data[i + 2]
      if (!opaque) line[j++] = data[i + 3]
    }
    let bestFilter = 0
    let bestScore = Infinity
    for (const filter of [0, 1, 2, 4]) {
      let score = 0
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? line[i - channels] : 0
        const up = prev[i]
        const pred = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : paeth(left, up, i >= channels ? prev[i - channels] : 0)
        const v = (line[i] - pred) & 255
        candidate[i] = v
        score += v < 128 ? v : 256 - v
      }
      if (score < bestScore) {
        bestScore = score
        bestFilter = filter
        best.set(candidate)
      }
    }
    const rowStart = y * (stride + 1)
    filtered[rowStart] = bestFilter
    filtered.set(best, rowStart + 1)
    const swap = prev
    prev = line
    line = swap
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = opaque ? 2 : 6
  const idat = deflateSync(filtered, { level: 6 })
  const parts = [new Uint8Array(PNG_SIGNATURE), chunk('IHDR', header), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

/** Encodes, scaling down (x0.8 per step) until the PNG fits `maxBytes`. */
function encodeWithin(img: RgbaImage, maxBytes: number): { png: Uint8Array; img: RgbaImage } | undefined {
  let current = img
  for (let attempt = 0; attempt < 8; attempt++) {
    const png = encodePng(current)
    if (png.length <= maxBytes) return { png, img: current }
    const factor = Math.max(0.5, Math.min(0.8, Math.sqrt(maxBytes / png.length) * 0.95))
    current = resizeRgba(current, current.width * factor, current.height * factor)
  }
  return undefined
}

export interface ImagePart {
  bytes: Uint8Array
  mime: ImageMime
  width?: number
  height?: number
}

export type FitResult =
  | {
      ok: true
      parts: ImagePart[]
      mime: ImageMime
      width?: number
      height?: number
      /** Scaled down to fit the limits. */
      resized: boolean
      /** Cut into `parts.length` strips, top to bottom. */
      tiled: boolean
      /** A tall image that could not be cut (not a PNG): sent whole, the model may see it small. */
      tallUncut: boolean
    }
  | {
      ok: false
      reason: 'not_image' | 'too_large'
      mime?: ImageMime
      width?: number
      height?: number
      /** Why it could not be shrunk (format or decoder limit). */
      detail?: string
    }

/**
 * Prepares downloaded image bytes for a model: passes images that fit straight through, cuts tall
 * PNGs into strips, scales down PNGs that are too big, and refuses (one reason) what it cannot fix.
 */
export function fitImageForModel(bytes: Uint8Array, limits: ImageFitLimits = MODEL_IMAGE_LIMITS): FitResult {
  const mime = sniffImageMime(bytes)
  if (!mime) return { ok: false, reason: 'not_image' }
  const size = readImageSize(bytes, mime)
  const tooBig = bytes.length > limits.maxBytes
  const tooWide = Boolean(size && Math.max(size.width, size.height) > limits.maxDimension)
  const tall = Boolean(size && isTallImage(size.width, size.height, limits.tileEdge))
  const whole = (): FitResult => ({
    ok: true,
    parts: [{ bytes, mime, ...size }],
    mime,
    ...size,
    resized: false,
    tiled: false,
    tallUncut: tall
  })
  if (!tooBig && !tooWide && !tall) return whole()
  const refuse = (detail: string): FitResult => ({ ok: false, reason: 'too_large', mime, ...size, detail })
  if (mime !== 'image/png') {
    if (tooBig || tooWide) return refuse('only PNG images can be scaled down here')
    return whole()
  }
  let img: RgbaImage
  try {
    img = decodePng(bytes, limits.maxPixels)
  } catch (err) {
    if (!tooBig && !tooWide) return whole()
    return refuse(err instanceof Error ? err.message : 'PNG could not be decoded')
  }

  if (tall) {
    // Width first (what the model sees natively), then strips; very tall images shrink to fit maxTiles.
    let width = Math.min(img.width, limits.tileEdge)
    let height = Math.round((img.height * width) / img.width)
    const step = limits.tileEdge - limits.tileOverlap
    const maxHeight = step * (limits.maxTiles - 1) + limits.tileEdge
    if (height > maxHeight) {
      width = Math.max(1, Math.round((width * maxHeight) / height))
      height = maxHeight
    }
    const scaled = resizeRgba(img, width, height)
    const tiles: RgbaImage[] = []
    for (let top = 0; ; top += step) {
      const bottom = Math.min(scaled.height, top + limits.tileEdge)
      tiles.push(cropRows(scaled, top, bottom))
      if (bottom >= scaled.height) break
    }
    const perTile = Math.min(limits.maxBytes, Math.floor(limits.maxTotalBytes / tiles.length))
    const parts: ImagePart[] = []
    for (const tile of tiles) {
      const fitted = encodeWithin(tile, perTile)
      if (!fitted) return refuse('a strip stayed too large after scaling down')
      parts.push({ bytes: fitted.png, mime: 'image/png', width: fitted.img.width, height: fitted.img.height })
    }
    return {
      ok: true,
      parts,
      mime,
      width: img.width,
      height: img.height,
      resized: scaled.width !== img.width || parts.some((p) => p.width !== scaled.width),
      tiled: parts.length > 1,
      tallUncut: false
    }
  }

  // Too big or too large in pixels: the model shows at most `tileEdge` on the long edge, so start there.
  const longEdge = Math.max(img.width, img.height)
  const factor = Math.min(1, limits.tileEdge / longEdge)
  const fitted = encodeWithin(resizeRgba(img, img.width * factor, img.height * factor), limits.maxBytes)
  if (!fitted) return refuse('still too large after scaling down')
  return {
    ok: true,
    parts: [{ bytes: fitted.png, mime: 'image/png', width: fitted.img.width, height: fitted.img.height }],
    mime,
    width: img.width,
    height: img.height,
    resized: true,
    tiled: false,
    tallUncut: false
  }
}
