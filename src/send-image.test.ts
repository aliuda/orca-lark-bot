// lark_bridge_send_image: local file checks (formats, magic bytes, size, non-regular files, symlinks,
// protected paths), Feishu upload / send payloads on both transports, DM / group / thread / private
// handle routing, the conversation guard, failure redaction, and the callback / MCP surface.
// Everything runs against mocks: no request ever reaches a real Feishu tenant.

import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LocalCallbackServer, MCP_TOOLS, type CallbackHandlers, type CallbackOutcome } from './bot/callback-server'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { encodePng } from './lark/image-fit'
import { mentionContent } from './lark/group-targets'
import { FeishuDirectTransport } from './lark/feishu-transport'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import type { LarkIncomingMessage } from './lark/types'
import { redactSecrets } from './lark/redact'
import { isReplyTargetGone } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import {
  captionPayloadRefusal,
  imageMessageContent,
  LOCAL_IMAGE_MAX_BYTES,
  readLocalImage,
  sensitivePathReason,
  sniffImageStrict
} from './send-image'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

// ---------------------------------------------------------------------------------------------
// Fixtures

const ascii = (text: string) => new TextEncoder().encode(text)

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)))
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

function pngBytes(width = 2, height = 3): Uint8Array {
  return encodePng({ width, height, data: new Uint8Array(width * height * 4) })
}

function jpegBytes(width = 4, height = 5): Uint8Array {
  return concat(
    [0xff, 0xd8],
    [0xff, 0xe0, 0x00, 0x10], ascii('JFIF'), [0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00],
    [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01],
    [0xff, 0xd9]
  )
}

function gifBytes(width = 6, height = 7): Uint8Array {
  return concat(ascii('GIF89a'), [width & 255, width >> 8, height & 255, height >> 8, 0, 0, 0], [0x3b])
}

function webpBytes(width = 8, height = 9): Uint8Array {
  const w = width - 1
  const h = height - 1
  return concat(
    ascii('RIFF'), [22, 0, 0, 0], ascii('WEBP'), ascii('VP8X'), [10, 0, 0, 0], [0, 0, 0, 0],
    [w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255]
  )
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'lark-send-image-'))
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir()
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function put(dir: string, name: string, bytes: Uint8Array | string): Promise<string> {
  const path = join(dir, name)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, bytes)
  return path
}

function run(command: string, args: string[]): Promise<number | null> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args)
    child.on('error', rejectRun)
    child.on('exit', (code) => resolveRun(code))
  })
}

async function expectRefused(path: string, code: string, pattern: RegExp): Promise<void> {
  const result = await readLocalImage(path)
  assert.equal(result.ok, false, `expected ${path} to be refused`)
  if (result.ok) return
  assert.equal(result.code, code, `${path}: ${result.message}`)
  assert.match(result.message, pattern)
}

// ---------------------------------------------------------------------------------------------
// Local file checks

test('send_image file checks: PNG, JPG / JPEG, GIF and WebP are read with their type and pixel size', async () => {
  await withTempDir(async (dir) => {
    const cases: Array<[string, Uint8Array, string, number, number, string]> = [
      ['shot.png', pngBytes(2, 3), 'image/png', 2, 3, 'image.png'],
      ['photo.jpg', jpegBytes(4, 5), 'image/jpeg', 4, 5, 'image.jpg'],
      ['PHOTO.JPEG', jpegBytes(40, 50), 'image/jpeg', 40, 50, 'image.jpg'],
      ['anim.gif', gifBytes(6, 7), 'image/gif', 6, 7, 'image.gif'],
      ['chart.webp', webpBytes(8, 9), 'image/webp', 8, 9, 'image.webp']
    ]
    for (const [name, bytes, mime, width, height, uploadName] of cases) {
      const result = await readLocalImage(await put(dir, name, bytes))
      assert.ok(result.ok, `${name}: ${result.ok ? '' : result.message}`)
      if (!result.ok) continue
      assert.equal(result.image.mime, mime)
      assert.equal(result.image.width, width)
      assert.equal(result.image.height, height)
      assert.equal(result.image.fileName, name)
      assert.equal(result.image.uploadName, uploadName, 'no local file name is uploaded')
      assert.deepEqual(result.image.bytes, bytes)
    }
    // A real screenshot shipped with the repo, by absolute path, plus ~/ expansion and surrounding spaces.
    const shipped = await readLocalImage(resolve('docs/screenshot-status.png'))
    assert.ok(shipped.ok && shipped.image.mime === 'image/png' && shipped.image.width > 0)
    const padded = await readLocalImage(`  ${join(dir, 'shot.png')}  `)
    assert.ok(padded.ok)
  })
})

test('send_image file checks: other extensions, mismatched or corrupted content, empty and oversized files are refused', async () => {
  await withTempDir(async (dir) => {
    for (const name of ['shot.bmp', 'shot.svg', 'notes.txt', 'shot.png.txt', 'noext', '.png']) {
      await expectRefused(await put(dir, name, pngBytes()), 'invalid_params', /Only \.png, \.jpg, \.jpeg, \.gif and \.webp/)
    }
    // Extension spoofing: the magic bytes decide, and they must agree with the extension.
    await expectRefused(await put(dir, 'fake.jpg', pngBytes()), 'invalid_params', /content is PNG but its extension says JPEG/)
    await expectRefused(await put(dir, 'fake.png', gifBytes()), 'invalid_params', /content is GIF but its extension says PNG/)
    await expectRefused(await put(dir, 'fake.webp', jpegBytes()), 'invalid_params', /content is JPEG but its extension says WebP/)
    await expectRefused(await put(dir, 'script.png', '#!/bin/sh\necho hi\n'), 'invalid_params', /not a valid PNG, JPEG, GIF or WebP/)
    await expectRefused(await put(dir, 'html.gif', '<html>GIF89a</html>'), 'invalid_params', /not a valid/)
    // Truncated headers: a signature without the rest, or with too little header to read a size.
    await expectRefused(await put(dir, 'short.png', pngBytes().subarray(0, 12)), 'invalid_params', /not a valid/)
    await expectRefused(await put(dir, 'cut.png', pngBytes().subarray(0, 20)), 'invalid_params', /PNG header is corrupted or truncated/)
    await expectRefused(await put(dir, 'cut.jpg', jpegBytes().subarray(0, 10)), 'invalid_params', /JPEG header is corrupted or truncated/)
    await expectRefused(await put(dir, 'cut.webp', webpBytes().subarray(0, 20)), 'invalid_params', /WebP header is corrupted or truncated/)
    await expectRefused(await put(dir, 'zero.gif', concat(ascii('GIF89a'), [0, 0, 0, 0, 0, 0, 0])), 'invalid_params', /GIF header is corrupted/)
    await expectRefused(await put(dir, 'empty.png', new Uint8Array(0)), 'invalid_params', /empty \(0 bytes\)/)

    // Exactly 10 MB passes, one byte more does not (checked before reading).
    const max = new Uint8Array(LOCAL_IMAGE_MAX_BYTES)
    max.set(pngBytes())
    const atLimit = await readLocalImage(await put(dir, 'max.png', max))
    assert.ok(atLimit.ok && atLimit.image.bytes.length === LOCAL_IMAGE_MAX_BYTES)
    const over = new Uint8Array(LOCAL_IMAGE_MAX_BYTES + 1)
    over.set(pngBytes())
    await expectRefused(await put(dir, 'over.png', over), 'too_large', /10\.0 MB; Feishu accepts at most 10 MB/)
  })
})

test('send_image file checks: path shape, missing files, directories, FIFOs, devices and symlinks', async () => {
  await withTempDir(async (dir) => {
    await expectRefused('', 'invalid_params', /Missing required string field: image_path/)
    await expectRefused('shots/a.png', 'invalid_params', /absolute path/)
    await expectRefused('./a.png', 'invalid_params', /absolute path/)
    await expectRefused(`${dir}/a\0.png`, 'invalid_params', /not a valid file path/)
    await expectRefused(`/${'a'.repeat(5000)}.png`, 'invalid_params', /not a valid file path/)
    await expectRefused(join(dir, 'missing.png'), 'not_found', /No file exists/)

    await mkdir(join(dir, 'folder.png'))
    await expectRefused(join(dir, 'folder.png'), 'invalid_params', /not a regular file/)

    const fifo = join(dir, 'pipe.png')
    assert.equal(await run('mkfifo', [fifo]), 0)
    await expectRefused(fifo, 'invalid_params', /not a regular file/)
    await symlink(fifo, join(dir, 'to-pipe.png'))
    await expectRefused(join(dir, 'to-pipe.png'), 'invalid_params', /not a regular file/)
    await symlink(join(dir, 'folder.png'), join(dir, 'to-folder.png'))
    await expectRefused(join(dir, 'to-folder.png'), 'invalid_params', /not a regular file/)

    await symlink('/dev/null', join(dir, 'null.png'))
    await expectRefused(join(dir, 'null.png'), 'forbidden', /resolves into a protected location \(\/dev\)/)
    await symlink(join(dir, 'nowhere.png'), join(dir, 'dangling.png'))
    await expectRefused(join(dir, 'dangling.png'), 'not_found', /No file exists/)

    // A link to an allowed image is fine; a link whose target is not the same image type is not.
    const real = await put(dir, 'real.png', pngBytes())
    await symlink(real, join(dir, 'alias.png'))
    assert.ok((await readLocalImage(join(dir, 'alias.png'))).ok)
    await put(dir, 'notes.txt', pngBytes())
    await symlink(join(dir, 'notes.txt'), join(dir, 'disguised.png'))
    await expectRefused(join(dir, 'disguised.png'), 'invalid_params', /extension is not the same image type/)
    await symlink(real, join(dir, 'alias.jpg'))
    await expectRefused(join(dir, 'alias.jpg'), 'invalid_params', /extension is not the same image type/)
  })
})

test('send_image file checks: protected locations are refused on the raw and the resolved path', async () => {
  const refused = [
    '/Users/me/.ssh/id_ed25519.png',
    '/Users/Me/.SSH/qr.png',
    '/Users/me/.aws/credentials.png',
    '/Users/me/.gnupg/key.png',
    '/Users/me/.kube/config.png',
    '/Users/me/.docker/x.png',
    '/Users/me/.netrc',
    '/repo/.git/objects/x.png',
    '/repo/.env',
    '/repo/.env.local',
    '/repo/.env.production/shot.png',
    '/Users/me/.claude/settings.json',
    '/repo/.vscode/settings.local.json',
    '/etc/passwd',
    '/etc/x.png',
    '/private/etc/hosts.png',
    '/var/root/x.png',
    '/private/var/db/x.png',
    '/dev/null',
    '/Users/me/Library/Keychains/login.keychain-db',
    '/Library/Keychains/System.png',
    '/Users/me/Library/Cookies/x.png',
    '/Users/me/.config/gcloud/adc.png',
    '/Users/me/.password-store/x.png',
    '/Users/me/project/secrets/diagram.png',
    '/Users/me/.orca-lark-bot-bridge/runtime.json',
    'C:\\Users\\me\\.ssh\\x.png'
  ]
  for (const path of refused) assert.ok(sensitivePathReason(path), `should refuse ${path}`)
  const allowed = [
    '/tmp/shot.png',
    '/private/tmp/orca/shot.png',
    '/var/folders/ab/xyz/T/shot.png',
    '/private/var/folders/ab/xyz/T/shot.png',
    '/Users/me/Library/Application Support/orca/agent-session-attachments/a.png',
    '/Users/me/Library/Application Support/orca/chat-scratch/38a8/chart.png',
    '/Users/me/Workspace/project/docs/screenshot-status.png',
    '/Users/me/Desktop/Screenshot 2026-12-11 at 10.00.00.png',
    '/Users/me/project/.github/banner.png',
    '/Users/me/environment/plot.png',
    '/Users/me/etc/plot.png',
    '/Users/me/devices/plot.png'
  ]
  for (const path of allowed) assert.equal(sensitivePathReason(path), undefined, `should allow ${path}`)

  // Raw path: refused before the filesystem is touched (the file does not even exist).
  await expectRefused('/etc/screenshot.png', 'forbidden', /protected location \(\/etc\)/)
  await expectRefused('~/.ssh/qr.png', 'forbidden', /protected location \(\.ssh\)/)
  await expectRefused('/tmp/../etc/x.png', 'invalid_params', /must not contain "\.\." segments/)

  await withTempDir(async (dir) => {
    // Real files inside protected folders, and links from an innocent folder into them.
    const key = await put(dir, '.ssh/qr.png', pngBytes())
    await expectRefused(key, 'forbidden', /protected location \(\.ssh\)/)
    await put(dir, 'repo/.git/x.png', pngBytes())
    await expectRefused(join(dir, 'repo/.git/x.png'), 'forbidden', /\.git/)
    await mkdir(join(dir, 'shots'))
    await symlink(key, join(dir, 'shots/innocent.png'))
    await expectRefused(join(dir, 'shots/innocent.png'), 'forbidden', /resolves into a protected location \(\.ssh\)/)
    await symlink(join(dir, '.ssh'), join(dir, 'shots/dir-link'))
    await expectRefused(join(dir, 'shots/dir-link/qr.png'), 'forbidden', /resolves into a protected location \(\.ssh\)/)
    await expectRefused(join(dir, 'shots/../.ssh/qr.png'), 'forbidden', /\.ssh/)
    // Linking to a system file is refused by the resolved path even though the link name looks fine.
    await symlink('/etc/hosts', join(dir, 'shots/hosts.png'))
    await expectRefused(join(dir, 'shots/hosts.png'), 'forbidden', /resolves into a protected location \((\/private)?\/etc\)/)
  })
})

test('send_image helpers: strict magic bytes, image / post content, secret redaction', () => {
  assert.equal(sniffImageStrict(pngBytes()), 'image/png')
  assert.equal(sniffImageStrict(concat([0x89], ascii('PNG'), [0, 0, 0, 0])), undefined, 'a PNG prefix alone is not a PNG')
  assert.equal(sniffImageStrict(ascii('GIF88a....')), undefined)
  assert.equal(sniffImageStrict(concat(ascii('RIFF'), [0, 0, 0, 0], ascii('WAVEfmt '))), undefined, 'RIFF audio is not WebP')

  assert.deepEqual(imageMessageContent('img_v3_k'), { msgType: 'image', content: '{"image_key":"img_v3_k"}' })
  assert.deepEqual(imageMessageContent('img_v3_k', '  \n '), { msgType: 'image', content: '{"image_key":"img_v3_k"}' })
  const post = imageMessageContent('img_v3_k', '回归截图\n\n第二行  ')
  assert.equal(post.msgType, 'post')
  assert.deepEqual(JSON.parse(post.content), {
    zh_cn: {
      title: '',
      content: [[{ tag: 'text', text: '回归截图' }], [{ tag: 'text', text: '第二行' }], [{ tag: 'img', image_key: 'img_v3_k' }]]
    }
  })

  const leaked =
    'HTTP 400 Authorization: Bearer t-g1044abcdefghijklmnopqrstu {"app_secret":"SuperSecret123","tenant_access_token":"t-abcdefghijklmnopqrstuvwxyz"} token=u-abcdefghijklmnopqrstuv'
  const clean = redactSecrets(leaked)
  for (const secret of ['t-g1044abcdefghijklmnopqrstu', 'SuperSecret123', 't-abcdefghijklmnopqrstuvwxyz', 'u-abcdefghijklmnopqrstuv']) {
    assert.equal(clean.includes(secret), false, `${secret} redacted in ${clean}`)
  }
  assert.match(clean, /HTTP 400/)
  assert.equal(redactSecrets('shot_t-g1044abcdefghijklmnop.png'), 'shot_[redacted]')
  assert.equal(redactSecrets('a_u-abcdefghijklmnopqrst b'), 'a_[redacted] b')
  assert.equal(redactSecrets('app cli_a1b2c3d4e5f6a7b8'), 'app [redacted]')
  assert.equal(redactSecrets('my_token=abc123'), 'my_token=[redacted]')
  assert.equal(redactSecrets('shirt-abcdefghijklmnopqrst outlet-abcdefghijklmnop'), 'shirt-abcdefghijklmnopqrst outlet-abcdefghijklmnop')
  assert.equal(redactSecrets('Feishu API failed (HTTP 400, code=234011): image format invalid'), 'Feishu API failed (HTTP 400, code=234011): image format invalid')
})

// ---------------------------------------------------------------------------------------------
// Transports (fake fetch / fake SDK client)

const FAKE_TOKEN = 't-faketenanttoken0123456789'

function fakeFeishu(responses: { upload?: unknown; create?: unknown; reply?: unknown } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return json({ code: 0, tenant_access_token: FAKE_TOKEN, expire: 7200 })
    }
    if (url.endsWith('/open-apis/im/v1/images')) return json(responses.upload ?? { code: 0, data: { image_key: 'img_v3_uploaded' } })
    if (url.endsWith('/reply')) return json(responses.reply ?? { code: 0, data: { message_id: 'om_replied', thread_id: 'omt_t' } })
    if (url.includes('/open-apis/im/v1/messages?receive_id_type=')) return json(responses.create ?? { code: 0, data: { message_id: 'om_created' } })
    return json({ code: 404, msg: 'unexpected' }, 404)
  }) as typeof fetch
  return { calls, fetchImpl }
}

test('direct transport: image upload is multipart (image_type=message, binary image part) on the cached tenant token', async () => {
  const fake = fakeFeishu()
  const t = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 'app-secret-value', domain: 'https://open.feishu.test/', fetchImpl: fake.fetchImpl })
  const bytes = pngBytes(3, 3)
  assert.deepEqual(await t.uploadImage({ bytes, fileName: 'image.png', mimeType: 'image/png' }), { imageKey: 'img_v3_uploaded' })
  assert.deepEqual(fake.calls.map((c) => c.url), [
    'https://open.feishu.test/open-apis/auth/v3/tenant_access_token/internal',
    'https://open.feishu.test/open-apis/im/v1/images'
  ])
  const upload = fake.calls[1].init
  assert.equal(upload.method, 'POST')
  const headers = upload.headers as Record<string, string>
  assert.equal(headers.Authorization, `Bearer ${FAKE_TOKEN}`)
  assert.equal(Object.keys(headers).some((h) => h.toLowerCase() === 'content-type'), false, 'fetch sets the multipart boundary')
  assert.ok(upload.signal, 'the upload is bounded by a deadline')
  const form = upload.body as FormData
  assert.ok(form instanceof FormData)
  assert.equal(form.get('image_type'), 'message')
  const file = form.get('image') as File
  assert.equal(file.name, 'image.png')
  assert.equal(file.type, 'image/png')
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes)
  // The wire form: multipart/form-data with both parts.
  const wire = new Request('https://open.feishu.test/x', { method: 'POST', body: form })
  assert.match(wire.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/)
  const text = await wire.text()
  assert.match(text, /Content-Disposition: form-data; name="image_type"\r\n\r\nmessage\r\n/)
  assert.match(text, /Content-Disposition: form-data; name="image"; filename="image\.png"\r\nContent-Type: image\/png\r\n/)

  // The token is cached: a second upload makes one request.
  await t.uploadImage({ bytes, fileName: 'image.png', mimeType: 'image/png' })
  assert.equal(fake.calls.length, 3)
})

test('direct transport: upload errors carry the Feishu code but never the token or app secret', async () => {
  for (const upload of [
    { code: 234011, msg: 'image format invalid' },
    { code: 0, data: {} },
    { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:resource]' }
  ]) {
    const fake = fakeFeishu({ upload })
    const t = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 'app-secret-value', domain: 'https://open.feishu.test', fetchImpl: fake.fetchImpl })
    const err = await t.uploadImage({ bytes: pngBytes(), fileName: 'image.png', mimeType: 'image/png' }).then(
      () => undefined,
      (e: Error & { feishuCode?: number }) => e
    )
    assert.ok(err, 'upload must fail')
    assert.equal(err.feishuCode, upload.code)
    assert.match(err.message, /Feishu API POST \/open-apis\/im\/v1\/images failed/)
    assert.equal(err.message.includes(FAKE_TOKEN), false)
    assert.equal(err.message.includes('app-secret-value'), false)
  }
})

test('transports: image and post messages are created and replied with msg_type and content (direct and node-sdk)', async () => {
  const fake = fakeFeishu()
  const t = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 's', domain: 'https://open.feishu.test', fetchImpl: fake.fetchImpl })
  const content = JSON.stringify({ image_key: 'img_v3_k' })
  assert.deepEqual(await t.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: 'oc_x' }, msgType: 'image', content, uuid: 'u1' }), { messageId: 'om_created' })
  const created = fake.calls.at(-1)!
  assert.equal(created.url, 'https://open.feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id')
  assert.deepEqual(JSON.parse(created.init.body as string), { receive_id: 'oc_x', msg_type: 'image', content, uuid: 'u1' })
  const replied = await t.replyMessage({ messageId: 'om_anchor', msgType: 'post', content: '{"zh_cn":{}}', replyInThread: true, strictThread: true, uuid: 'u2' })
  assert.deepEqual(replied, { messageId: 'om_replied', threadId: 'omt_t', repliedInThread: true })
  assert.equal(fake.calls.at(-1)!.url, 'https://open.feishu.test/open-apis/im/v1/messages/om_anchor/reply')
  assert.deepEqual(JSON.parse(fake.calls.at(-1)!.init.body as string), { msg_type: 'post', content: '{"zh_cn":{}}', reply_in_thread: true, uuid: 'u2' })
  // sendCard still sends an interactive card through the shared create path.
  await t.sendCard({ target: { receiveIdType: 'open_id', receiveId: 'ou_x' }, card: { a: 1 } })
  assert.deepEqual(JSON.parse(fake.calls.at(-1)!.init.body as string), { receive_id: 'ou_x', msg_type: 'interactive', content: '{"a":1}' })

  const requests: Array<{ method: string; url: string; params?: Record<string, string>; data?: Record<string, unknown>; timeout?: number }> = []
  class Client {
    request = async (req: (typeof requests)[number]) => {
      requests.push(req)
      return { code: 0, data: { message_id: req.url.endsWith('/reply') ? 'om_sdk_reply' : 'om_sdk_create' } }
    }
  }
  const sdkFake = fakeFeishu()
  const sdk = new FeishuNodeSdkTransport({ Client } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0], {
    appId: 'cli_x',
    appSecret: 's',
    domain: 'https://open.feishu.test',
    fetchImpl: sdkFake.fetchImpl
  })
  assert.deepEqual(await sdk.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: 'oc_x' }, msgType: 'image', content, uuid: 'u3' }), { messageId: 'om_sdk_create' })
  assert.deepEqual(requests.at(-1), {
    method: 'POST',
    url: '/open-apis/im/v1/messages',
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: 'oc_x', msg_type: 'image', content, uuid: 'u3' },
    timeout: 10_000
  })
  assert.equal((await sdk.replyMessage({ messageId: 'om_a', msgType: 'image', content, replyInThread: false })).messageId, 'om_sdk_reply')
  assert.deepEqual(requests.at(-1)?.data, { msg_type: 'image', content, reply_in_thread: false })
  const mention = mentionContent('check', [{ openId: 'ou_42', name: 'Alice' }])
  assert.deepEqual(JSON.parse(mention), { text: '<at user_id="ou_42">Alice</at> check' })
  for (const transport of [t, sdk]) {
    const payload = () => transport === t ? JSON.parse(fake.calls.at(-1)!.init.body as string) : requests.at(-1)?.data
    await transport.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: 'oc_x' }, msgType: 'text', content: mention })
    assert.deepEqual(payload(), { receive_id: 'oc_x', msg_type: 'text', content: mention })
    await transport.replyMessage({ messageId: 'om_a', msgType: 'text', content: mention, replyInThread: true })
    assert.deepEqual(payload(), { msg_type: 'text', content: mention, reply_in_thread: true })
  }
  // Upload goes through the same REST multipart request.
  assert.deepEqual(await sdk.uploadImage({ bytes: pngBytes(), fileName: 'image.png', mimeType: 'image/png' }), { imageKey: 'img_v3_uploaded' })
  assert.equal(sdkFake.calls.at(-1)?.url, 'https://open.feishu.test/open-apis/im/v1/images')
})

// ---------------------------------------------------------------------------------------------
// Engine: routing and guard (mock transport, worker mounted on a mock host)

const BOT_MENTION = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'DemoBot' }]

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: 'oc_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: '{}',
    text: '',
    mentions: [],
    createTimeMs: 1_795_666_800_000,
    ...overrides
  }
}

async function setup(settings: Record<string, string | number | boolean> = {}) {
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const dispatched: BotDispatchPayload[] = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, _opts?: BotDispatchOptions) {
      dispatched.push(payload)
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => 1_795_666_800_000
  })
  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'DemoBot',
      webhookUrl: 'https://orca.local/webhook/demobot',
      allowedChatIds: 'oc_grp',
      requestTimeoutSec: 60,
      autoConnect: true,
      ...settings
    },
    secrets: { [SECRET_APP_SECRET]: 'unit-test-app-secret' },
    storage: {
      'bridge:owner:v1': { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: 1_795_666_799_000 }
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  const dir = await tempDir()
  const shot = await put(dir, 'shot.png', pngBytes(2, 3))
  return { worker, transport, dispatched, engine: controller.engine, dir, shot }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('send_image to the Owner DM: uploads once and creates one image message in the DM', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图给我' }))
    const key = dispatched[0].conversation_key
    const result = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.delivery, 'new_message')
    assert.match(result.notify_id ?? '', /^nimg_/)
    assert.equal(result.name, 'shot.png')
    assert.equal(result.mime_type, 'image/png')
    assert.equal(result.width, 2)
    assert.equal(result.height, 3)
    assert.equal(result.bytes, pngBytes(2, 3).length)

    assert.equal(transport.imageUploads.length, 1)
    assert.equal(transport.imageUploads[0].fileName, 'image.png')
    assert.equal(transport.imageUploads[0].mimeType, 'image/png')
    assert.deepEqual(transport.imageUploads[0].bytes, pngBytes(2, 3))
    const sent = transport.rawMessages.at(-1)!
    assert.equal(sent.messageId, result.message_id)
    assert.deepEqual(sent.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
    assert.equal(sent.msgType, 'image')
    assert.deepEqual(JSON.parse(sent.content), { image_key: transport.imageUploads[0].imageKey })
    // A DM is a new chat message (no anchor), with notify's idempotency uuid scheme.
    assert.equal(sent.uuid, `${result.notify_id}-msg`)

    // Recorded in the request flow like a notify (Sent), without the local path.
    const snapshot = await worker.request('bridge.getSnapshot')
    assert.equal(snapshot.stats.notifications, 1)
    const logs = worker.logs.join('\n')
    assert.equal(logs.includes(dir), false, 'logs never carry the local path')
    assert.equal(logs.includes('oc_owner_dm'), false, 'logs never carry chat ids')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image to a group and into a bound thread follows notify routing; a caption makes one post message', async () => {
  const { transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'in-place' })
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 出图', mentions: BOT_MENTION }))
    const groupKey = dispatched[0].conversation_key
    const inGroup = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot, caption: '构建耗时趋势' })
    assert.equal(inGroup.ok, true, inGroup.message)
    const groupMessage = transport.rawMessages.at(-1)!
    assert.equal(groupMessage.targetMessageId, 'om_group')
    assert.equal(groupMessage.replyInThread, true)
    assert.equal(groupMessage.msgType, 'post')
    assert.deepEqual(JSON.parse(groupMessage.content).zh_cn.content, [
      [{ tag: 'text', text: '构建耗时趋势' }],
      [{ tag: 'img', image_key: transport.imageUploads.at(-1)!.imageKey }]
    ])

    // Anchor recalled: falls back to a plain message in the same group (never the DM).
    transport.failReplyForMessageIds.add('om_group')
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })).ok, true)
    assert.deepEqual(transport.rawMessages.at(-1)!.target, { receiveIdType: 'chat_id', receiveId: 'oc_grp' })
    transport.failReplyForMessageIds.clear()

    // A bound thread: strictly inside it (no quoted-reply or main-chat fallback).
    const opened = await engine.handleBotOpenThread({ requestId: dispatched[0].request_id, introMarkdown: '话题里同步' })
    assert.equal(opened.ok, true, opened.message)
    const threadKey = opened.conversation_key!
    const inThread = await engine.handleBotSendImage({ conversationKey: threadKey, imagePath: shot })
    assert.equal(inThread.ok, true, inThread.message)
    const threadMessage = transport.rawMessages.at(-1)!
    assert.equal(threadMessage.msgType, 'image')
    assert.equal(threadMessage.replyInThread, true)
    assert.equal(threadMessage.strictThread, true)
    transport.failThreadReplyForMessageIds.add(threadMessage.targetMessageId!)
    const rejected = await engine.handleBotSendImage({ conversationKey: threadKey, imagePath: shot })
    assert.equal(rejected.code, 'delivery_failed')
    assert.equal(transport.rawMessages.at(-1), threadMessage, 'nothing leaked outside the thread')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image with a private reply handle (owner-dm mode) goes to the paired Owner DM only', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'owner-dm' })
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_private', text: '@_user_1 /DemoBot 私发截图', mentions: BOT_MENTION }))
    const handle = dispatched[0].conversation_key
    assert.match(handle, /^priv_/)
    const result = await engine.handleBotSendImage({ conversationKey: handle, imagePath: shot })
    assert.equal(result.ok, true, result.message)
    assert.deepEqual(transport.rawMessages.at(-1)!.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
    assert.equal(transport.rawMessages.some((m) => m.targetMessageId === 'om_private' || m.target?.receiveId === 'oc_grp'), false)

    // The Owner DM chat_id rejected: retried by open_id with the same uuid, still the Owner only.
    transport.failSendCardForReceiveIds.add('oc_owner_dm')
    assert.equal((await engine.handleBotSendImage({ conversationKey: handle, imagePath: shot })).ok, true)
    const retried = transport.rawMessages.at(-1)!
    assert.deepEqual(retried.target, { receiveIdType: 'open_id', receiveId: 'ou_owner' })

    // A later pairing / app change revokes the handle like notify.
    await worker.request('bridge.updateSettings', { appId: 'cli_other_app' })
    const uploads = transport.imageUploads.length
    assert.equal((await engine.handleBotSendImage({ conversationKey: handle, imagePath: shot })).code, 'forbidden')
    assert.equal(transport.imageUploads.length, uploads)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image guard: unknown keys, de-listed groups and owner-dm public writes are refused before the file is read', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'in-place' })
  try {
    // Unknown key: refused for the conversation, even with a protected or missing path.
    for (const imagePath of [shot, '/Users/me/.ssh/qr.png', join(dir, 'missing.png')]) {
      const unknown = await engine.handleBotSendImage({ conversationKey: 'conv_forged', imagePath })
      assert.equal(unknown.code, 'not_found')
      assert.match(unknown.message ?? '', /Unknown conversation_key/)
    }

    await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 出图', mentions: BOT_MENTION }))
    const groupKey = dispatched[0].conversation_key
    await worker.request('bridge.updateSettings', { allowedChatIds: '' })
    const delisted = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: '/etc/x.png' })
    assert.equal(delisted.code, 'forbidden')
    assert.match(delisted.message ?? '', /no longer in the allowedChatIds allowlist/)
    await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_grp', groupReplyMode: 'owner-dm' })
    const publicWrite = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(publicWrite.code, 'forbidden')
    assert.match(publicWrite.message ?? '', /groupReplyMode is currently owner-dm/)
    assert.equal(transport.imageUploads.length + transport.rawMessages.length, 0, 'nothing uploaded or sent')

    // Authorized conversation, refused file: nothing uploaded either.
    await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })
    const notes = await put(dir, 'notes.txt', 'hello')
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: notes })).code, 'invalid_params')
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: '~/.aws/x.png' })).code, 'forbidden')
    assert.equal(transport.imageUploads.length, 0)

    // A transport that cannot send images.
    ;(transport as { uploadImage?: unknown }).uploadImage = undefined
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })).code, 'unavailable')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image failures: upload / send errors come back as delivery_failed, redacted, with a scope hint', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图' }))
    const key = dispatched[0].conversation_key
    transport.uploadImageError = Object.assign(
      new Error(
        'Feishu API POST /open-apis/im/v1/images failed (HTTP 400, code=99991663): invalid Authorization: Bearer t-g1044leakedtenanttoken000 app_secret=unit-test-app-secret'
      ),
      { feishuCode: 99991663 }
    )
    const failed = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'delivery_failed')
    assert.match(failed.message ?? '', /Feishu rejected the image upload/)
    for (const secret of ['t-g1044leakedtenanttoken000', 'unit-test-app-secret']) {
      assert.equal(JSON.stringify(failed).includes(secret), false, 'result is redacted')
      assert.equal(worker.logs.join('\n').includes(secret), false, 'logs are redacted')
      assert.equal(JSON.stringify(await worker.request('bridge.getSnapshot')).includes(secret), false, 'panel records are redacted')
    }
    assert.equal(transport.rawMessages.length, 0)

    transport.uploadImageError = Object.assign(new Error('Access denied. One of the following scopes is required: [im:resource]'), {
      feishuCode: 99991672
    })
    const scope = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot })
    assert.equal(scope.code, 'delivery_failed')
    assert.match(scope.message ?? '', /needs the im:resource:upload \(or im:resource\) scope/)
    // Other refusals that merely mention a permission get no scope hint.
    transport.uploadImageError = Object.assign(new Error('Bot has no permission in this chat'), { feishuCode: 230027 })
    const other = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot })
    assert.equal(other.code, 'delivery_failed')
    assert.equal(/im:resource/.test(other.message ?? ''), false)

    transport.uploadImageError = undefined
    transport.failSendCardForReceiveIds.add('oc_owner_dm')
    transport.failSendCardForReceiveIds.add('ou_owner')
    const sendFailed = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot })
    assert.equal(sendFailed.code, 'delivery_failed')
    assert.match(sendFailed.message ?? '', /Feishu rejected the image message/)
    assert.equal(transport.imageUploads.length, 1, 'uploaded once, then the send failed')
    assert.equal((await worker.request('bridge.getSnapshot')).stats.notifications, 4, 'every attempt is in the request flow')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('existing tools are unchanged: notify still posts its Markdown card where it did', async () => {
  const { transport, dispatched, engine, dir } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
    const notify = await engine.handleBotNotify({ conversationKey: dispatched[0].conversation_key, text: 'NOTIFY_DM' })
    assert.equal(notify.ok, true)
    assert.match(notify.notify_id ?? '', /^ntf_/)
    assert.deepEqual(Object.keys(notify).sort(), ['delivery', 'notify_id', 'ok'])
    assert.deepEqual(transport.sentCards.at(-1)?.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
    assert.match(JSON.stringify(transport.sentCards.at(-1)?.card), /NOTIFY_DM/)
    assert.equal(transport.rawMessages.length + transport.imageUploads.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Callback route, HTTP MCP and the stdio bridge

test('callback route and MCP: lark_bridge_send_image validates input, lists its schema, and matches the stdio bridge', async () => {
  const seen: unknown[] = []
  const ok = async (): Promise<CallbackOutcome> => ({ ok: true })
  const handlers: CallbackHandlers = {
    onProgress: ok,
    onComplete: ok,
    onFail: ok,
    onNotify: ok,
    onOpenThread: ok,
    onItemCard: ok,
    onAsk: ok,
    onChatHistory: ok,
    onGetImage: ok,
    onGetImages: ok,
    onReadFile: ok,
    async onSendImage({ signal, ...input }) {
      assert.ok(signal instanceof AbortSignal && !signal.aborted, 'the handler gets the live request signal')
      seen.push(input)
      return { ok: true, delivery: 'new_message', message_id: 'om_img' }
    }
  }
  const dir = await tempDir()
  const runtimeFilePath = join(dir, 'runtime.json')
  const server = new LocalCallbackServer({ runtimeFilePath, token: 'tok', handlers })
  const { callbackUrl } = await server.start()
  try {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${callbackUrl}${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    const route = '/callback/send-image'
    assert.equal((await post(route, { image_path: '/tmp/a.png' })).status, 400)
    assert.equal((await post(route, { conversation_key: 'conv_a' })).status, 400)
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: '   ' })).status, 400)
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: '/tmp/a.png', caption: 3 })).status, 400)
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: '/tmp/a.png', caption: 'x'.repeat(4001) })).status, 400)
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: `/${'a'.repeat(5000)}.png` })).status, 400)
    assert.equal(seen.length, 0)
    const accepted = await post(route, { conversation_key: ' conv_a ', image_path: ' /tmp/a.png ', caption: ' 图注 ' })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.message_id, 'om_img')
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: '/tmp/a.png', caption: null })).status, 200)
    assert.equal((await post(route, { conversation_key: 'conv_a', image_path: '/tmp/a.png', caption: '  ' })).status, 200)
    assert.deepEqual(seen, [
      { conversationKey: 'conv_a', imagePath: '/tmp/a.png', caption: '图注' },
      { conversationKey: 'conv_a', imagePath: '/tmp/a.png' },
      { conversationKey: 'conv_a', imagePath: '/tmp/a.png' }
    ])
    // Unauthenticated callers never reach the handler.
    const anonymous = await fetch(`${callbackUrl}${route}`, { method: 'POST', body: '{}' })
    assert.equal(anonymous.status, 401)

    const listed = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = (listed.body.result as { tools: Array<{ name: string; inputSchema: { required: string[] } }> }).tools
    const tool = tools.find((t) => t.name === 'lark_bridge_send_image')
    assert.ok(tool)
    assert.deepEqual(tool.inputSchema.required, ['conversation_key', 'image_path'])
    const called = await post('/mcp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'lark_bridge_send_image', arguments: { conversation_key: 'conv_b', image_path: '/tmp/b.png' } }
    })
    const callResult = called.body.result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(callResult.isError, false)
    assert.equal(JSON.parse(callResult.content[0].text).message_id, 'om_img')

    // The stdio bridge lists the same tools and the same send_image schema, and routes the call.
    const child = spawn('node', [resolve('scripts/mcp-bridge.mjs')], {
      env: { ...process.env, ORCA_LARK_BRIDGE_RUNTIME: runtimeFilePath },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stdout.setEncoding('utf8')
    const replies = new Map<number, Record<string, unknown>>()
    await new Promise<void>((resolveReplies, rejectReplies) => {
      const timer = setTimeout(() => rejectReplies(new Error('stdio bridge did not answer')), 5000)
      let buffer = ''
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk
        for (const line of buffer.split('\n').slice(0, -1)) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          replies.set(parsed.id as number, parsed)
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n') + 1)
        if (replies.has(1) && replies.has(2)) {
          clearTimeout(timer)
          resolveReplies()
        }
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lark_bridge_send_image', arguments: { conversation_key: 'conv_c', image_path: '/tmp/c.png' } } })}\n`
      )
    })
    child.kill()
    const stdioTools = (replies.get(1)!.result as { tools: Array<{ name: string }> }).tools
    assert.deepEqual(stdioTools.map((t) => t.name), MCP_TOOLS.map((t) => t.name))
    assert.deepEqual(
      stdioTools.find((t) => t.name === 'lark_bridge_send_image'),
      MCP_TOOLS.find((t) => t.name === 'lark_bridge_send_image')
    )
    const stdioCall = replies.get(2)!.result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(stdioCall.isError, false)
    assert.equal(JSON.parse(stdioCall.content[0].text).message_id, 'om_img')
    assert.deepEqual(seen.at(-1), { conversationKey: 'conv_c', imagePath: '/tmp/c.png' })
  } finally {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Review follow-ups: re-check before send, redaction, strict human threads, tiny WebP, token retry,
// budget / caller abort, no duplicate on ambiguous errors, `..` paths, caption payload size.

/** A real lossless 1x1 transparent WebP (28 bytes; libwebp `dwebp` / `webpinfo` decode it). */
const VP8L_1X1 = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x08, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x10, 0x88, 0x88, 0x08
])

test('send_image file checks: a 28-byte lossless (VP8L) WebP passes; `..` segments are refused before normalisation', async () => {
  await withTempDir(async (dir) => {
    assert.equal(VP8L_1X1.length, 28)
    const tiny = await readLocalImage(await put(dir, 'tiny.webp', VP8L_1X1))
    assert.ok(tiny.ok, tiny.ok ? '' : tiny.message)
    if (tiny.ok) {
      assert.equal(tiny.image.mime, 'image/webp')
      assert.equal(tiny.image.width, 1)
      assert.equal(tiny.image.height, 1)
    }
    await expectRefused(await put(dir, 'cut-lossless.webp', VP8L_1X1.subarray(0, 24)), 'invalid_params', /WebP header is corrupted or truncated/)

    // `<symlinked dir>/..` means the link target's parent to the OS but `shots/` lexically: refused.
    await put(dir, 'real.png', pngBytes())
    await put(dir, 'elsewhere/deep/x.png', pngBytes())
    await mkdir(join(dir, 'shots'))
    await symlink(join(dir, 'elsewhere/deep'), join(dir, 'shots/link'))
    for (const raw of [`${dir}/shots/link/../real.png`, `${dir}/shots/../real.png`, '~/../x.png', `${dir}\\..\\real.png`]) {
      await expectRefused(raw, 'invalid_params', /must not contain "\.\." segments/)
    }
    // Names that merely contain dots are fine.
    assert.ok((await readLocalImage(await put(dir, '..shot..png', pngBytes()))).ok)
  })
})

test('send_image caption: the encoded post must fit one Feishu message; an oversized one is refused before upload', async () => {
  assert.equal(captionPayloadRefusal(undefined), undefined)
  assert.equal(captionPayloadRefusal('   '), undefined)
  assert.equal(captionPayloadRefusal('回'.repeat(4000)), undefined, '4000 CJK characters fit')
  const manyLines = `${'a\n'.repeat(1999)}a`
  assert.match(captionPayloadRefusal(manyLines) ?? '', /too large for one Feishu message \(\d+ KB encoded, at most 24 KB\)/)

  const { transport, dispatched, engine, dir, shot } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图' }))
    const refused = await engine.handleBotSendImage({ conversationKey: dispatched[0].conversation_key, imagePath: shot, caption: manyLines })
    assert.equal(refused.code, 'invalid_params')
    assert.equal(transport.imageUploads.length + transport.rawMessages.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('direct transport: a rejected cached tenant token is dropped and the upload retried once with a fresh one', async () => {
  const calls: Array<{ url: string; auth?: string }> = []
  const tokens = ['t-firsttenanttoken0123456789', 't-secondtenanttoken012345678']
  let uploadCode = 0
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
    calls.push({ url, auth })
    if (url.endsWith('/tenant_access_token/internal')) return json({ code: 0, tenant_access_token: tokens.shift(), expire: 7200 })
    if (auth === 'Bearer t-firsttenanttoken0123456789') return json({ code: 99991663, msg: 'Invalid access token for authorization.' }, 400)
    if (uploadCode) return json({ code: uploadCode, msg: 'image format invalid' }, 400)
    return json({ code: 0, data: { image_key: 'img_v3_after_refresh' } })
  }) as typeof fetch
  const logs: string[] = []
  const t = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 'app-secret-value', domain: 'https://open.feishu.test', fetchImpl, log: (m) => logs.push(m) })
  assert.deepEqual(await t.uploadImage({ bytes: pngBytes(), fileName: 'image.png', mimeType: 'image/png' }), { imageKey: 'img_v3_after_refresh' })
  assert.deepEqual(calls.map((c) => [c.url.replace('https://open.feishu.test', ''), c.auth ?? null]), [
    ['/open-apis/auth/v3/tenant_access_token/internal', null],
    ['/open-apis/im/v1/images', 'Bearer t-firsttenanttoken0123456789'],
    ['/open-apis/auth/v3/tenant_access_token/internal', null],
    ['/open-apis/im/v1/images', 'Bearer t-secondtenanttoken012345678']
  ])
  assert.equal(logs.join('\n').includes('t-firsttenanttoken'), false)
  // The refreshed token stays cached; other errors are not retried.
  uploadCode = 234011
  await assert.rejects(t.uploadImage({ bytes: pngBytes(), fileName: 'image.png', mimeType: 'image/png' }), /code=234011/)
  assert.equal(calls.length, 5, 'one upload, no token fetch, no retry')
})

test('transports: raw image replies are exactly one call (no hidden fallback, incl. 230049); card fallback is unchanged and its log redacted', async () => {
  const replies: Array<Record<string, unknown>> = []
  let replyMode: 'ambiguous-html' | 'network' | 'thread-refused' | 'still-sending' = 'ambiguous-html'
  const appSecret = 'app-secret-value-0123456789'
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/tenant_access_token/internal')) return json({ code: 0, tenant_access_token: FAKE_TOKEN, expire: 7200 })
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    replies.push(body)
    if (body.reply_in_thread === false) return json({ code: 0, data: { message_id: 'om_quoted' } })
    if (replyMode === 'network') throw new TypeError('fetch failed')
    if (replyMode === 'ambiguous-html') return new Response('<html>502 Bad Gateway</html>', { status: 502 })
    if (replyMode === 'still-sending') return json({ code: 230049, msg: 'The message is being sent, please try again later.' }, 400)
    return json({ code: 230071, msg: `thread not allowed; Authorization: Bearer ${FAKE_TOKEN} secret ${appSecret}` }, 400)
  }) as typeof fetch
  const logs: string[] = []
  const t = new FeishuDirectTransport({ appId: 'cli_x', appSecret, domain: 'https://open.feishu.test', fetchImpl, log: (m) => logs.push(m) })
  const params = { messageId: 'om_a', msgType: 'image' as const, content: '{"image_key":"k"}', replyInThread: true, uuid: 'u1' }

  for (const mode of ['ambiguous-html', 'network', 'thread-refused', 'still-sending'] as const) {
    replyMode = mode
    replies.length = 0
    await assert.rejects(t.replyMessage(params))
    assert.deepEqual(replies.map((r) => [r.reply_in_thread, r.uuid]), [[true, 'u1']], `${mode}: exactly one reply call`)
  }
  // Cards keep their existing quoted-reply fallback (on any error); the recovered error is logged redacted.
  replyMode = 'thread-refused'
  replies.length = 0
  assert.equal((await t.replyCard({ messageId: 'om_a', card: {}, replyInThread: true, uuid: 'c1' })).messageId, 'om_quoted')
  assert.deepEqual(replies.map((r) => [r.reply_in_thread, r.uuid]), [[true, 'c1'], [false, 'c1-fb']])
  const warning = logs.find((l) => l.includes('falling back to quoted reply'))
  assert.ok(warning, 'the recovered error is logged')
  assert.equal(warning.includes(FAKE_TOKEN), false, 'token redacted')
  assert.equal(warning.includes(appSecret), false, 'App Secret redacted')
  replyMode = 'network'
  replies.length = 0
  assert.equal((await t.replyCard({ messageId: 'om_a', card: {}, replyInThread: true, uuid: 'c2' })).messageId, 'om_quoted')
  assert.equal(replies.length, 2)

  // node-sdk: the same single raw reply call for every error, the card fallback unchanged.
  const sdkCalls: Array<Record<string, unknown> | undefined> = []
  let sdkFailure: unknown
  class Client {
    request = async (req: { data?: Record<string, unknown> }) => {
      sdkCalls.push(req.data)
      if (req.data?.reply_in_thread === true) throw sdkFailure
      return { code: 0, data: { message_id: 'om_sdk_quoted' } }
    }
  }
  const sdk = new FeishuNodeSdkTransport({ Client } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0], {
    appId: 'cli_x',
    appSecret: 's',
    domain: 'https://open.feishu.test'
  })
  for (const failure of [
    new Error('timeout of 10000ms exceeded'),
    Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 230049 } } }),
    Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 230071 } } })
  ]) {
    sdkFailure = failure
    sdkCalls.length = 0
    await assert.rejects(sdk.replyMessage(params))
    assert.equal(sdkCalls.length, 1, `${failure.message}: exactly one reply call`)
  }
  sdkCalls.length = 0
  assert.equal((await sdk.replyCard({ messageId: 'om_a', card: {}, replyInThread: true })).messageId, 'om_sdk_quoted')
  assert.equal(sdkCalls.length, 2)
})

test('reroute predicate: only an anchor that is gone (recalled / deleted) may become a new message', () => {
  const rejected = (code: number, status = 400) => Object.assign(new Error('x'), { feishuCode: code, httpStatus: status })
  assert.equal(isReplyTargetGone(rejected(230011)), true, 'recalled')
  assert.equal(isReplyTargetGone(rejected(230110)), true, 'deleted')
  assert.equal(isReplyTargetGone({ response: { status: 400, data: { code: 230011 } } }), true, 'SDK / Axios shape')
  for (const err of [
    rejected(230049),
    rejected(99991400),
    rejected(230071),
    rejected(230011, 502),
    new Error('timeout'),
    new TypeError('fetch failed'),
    { response: { status: 400, data: { code: 230049 } } },
    null
  ]) {
    assert.equal(isReplyTargetGone(err), false, JSON.stringify(err))
  }
})

test('send_image re-checks the conversation after the upload: de-listing, owner-dm and revocation mid-upload stop the send', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'in-place' })
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 出图', mentions: BOT_MENTION }))
    const groupKey = dispatched[0].conversation_key

    transport.onUploadImage = async () => {
      await worker.request('bridge.updateSettings', { allowedChatIds: '' })
    }
    const delisted = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(delisted.code, 'forbidden')
    assert.match(delisted.message ?? '', /no longer in the allowedChatIds allowlist/)
    assert.equal(transport.imageUploads.length, 1, 'the upload happened')
    assert.equal(transport.rawMessages.length, 0, 'but nothing was sent')

    await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_grp' })
    transport.onUploadImage = async () => {
      await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
    }
    const privacy = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(privacy.code, 'forbidden')
    assert.match(privacy.message ?? '', /groupReplyMode is currently owner-dm/)
    assert.equal(transport.rawMessages.length, 0)

    // Private handle: the Owner revoked while uploading.
    transport.onUploadImage = undefined
    await transport.simulateIncoming(msg({ messageId: 'om_private', text: '@_user_1 /DemoBot 私发', mentions: BOT_MENTION }))
    const handle = dispatched.at(-1)!.conversation_key
    assert.match(handle, /^priv_/)
    transport.onUploadImage = async () => {
      await engine.revokeOwnerPairing()
    }
    assert.equal((await engine.handleBotSendImage({ conversationKey: handle, imagePath: shot })).code, 'forbidden')
    assert.equal(transport.rawMessages.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image budget and abort: a cancelled call never uploads or sends late', async () => {
  const { transport, dispatched, engine, dir, shot } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图' }))
    const key = dispatched[0].conversation_key
    const before = new AbortController()
    before.abort()
    const early = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot, signal: before.signal })
    assert.equal(early.code, 'delivery_failed')
    assert.match(early.message ?? '', /cancelled or ran out of time before the image was sent; nothing was posted/)
    assert.equal(transport.imageUploads.length, 0)

    const during = new AbortController()
    transport.onUploadImage = () => during.abort()
    const late = await engine.handleBotSendImage({ conversationKey: key, imagePath: shot, signal: during.signal })
    assert.equal(late.code, 'delivery_failed')
    assert.equal(transport.imageUploads.length, 1)
    assert.equal(transport.rawMessages.length, 0, 'no image after the caller gave up')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image routing: no duplicate on an ambiguous group reply; a person-opened thread stays strictly in the thread', async () => {
  const { transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'in-place' })
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 出图', mentions: BOT_MENTION }))
    const groupKey = dispatched[0].conversation_key
    transport.ambiguousReplyFailForMessageIds.add('om_group')
    const ambiguous = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(ambiguous.code, 'delivery_failed')
    assert.equal(transport.rawMessages.length, 0, 'no second message in the main chat')
    transport.ambiguousReplyFailForMessageIds.clear()

    // A topic opened by a person (no Bot thread binding): its key is a thread key.
    await transport.simulateIncoming(
      msg({ messageId: 'om_in_topic', threadId: 'omt_human', rootId: 'om_topic_root', text: '@_user_1 /DemoBot 话题里出图', mentions: BOT_MENTION })
    )
    const topicKey = dispatched.at(-1)!.conversation_key
    const inTopic = await engine.handleBotSendImage({ conversationKey: topicKey, imagePath: shot })
    assert.equal(inTopic.ok, true, inTopic.message)
    const posted = transport.rawMessages.at(-1)!
    assert.equal(posted.targetMessageId, 'om_in_topic')
    assert.equal(posted.replyInThread, true)
    assert.equal(posted.strictThread, true)

    // The anchor recalled (definite rejection): fail closed, never the main chat.
    transport.failReplyForMessageIds.add('om_in_topic')
    const recalled = await engine.handleBotSendImage({ conversationKey: topicKey, imagePath: shot })
    assert.equal(recalled.code, 'delivery_failed')
    assert.equal(transport.rawMessages.at(-1), posted)
    assert.equal(transport.rawMessages.some((m) => m.target?.receiveId === 'oc_grp'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image panel history is redacted (tokens, App Secret) on a successful send', async () => {
  const { worker, transport, dispatched, engine, dir } = await setup()
  try {
    const shot = await put(dir, 'shot_t-filenametoken0123456789.png', pngBytes())
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图' }))
    const caption = 'deploy log: Bearer t-captiontoken0123456789abc and unit-test-app-secret'
    const sent = await engine.handleBotSendImage({ conversationKey: dispatched[0].conversation_key, imagePath: shot, caption })
    assert.equal(sent.ok, true, sent.message)
    const history = JSON.stringify(await worker.request('bridge.getSnapshot'))
    for (const secret of ['t-captiontoken0123456789abc', 'unit-test-app-secret', 't-filenametoken0123456789']) {
      assert.equal(history.includes(secret), false, `${secret} kept out of panel history`)
    }
    assert.match(history, /\[图片\] shot_\[redacted\]/)
    // What the Bot asked to post is posted as is (only local records are scrubbed).
    assert.match(transport.rawMessages.at(-1)!.content, /t-captiontoken0123456789abc/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('callback route: the handler signal aborts when the HTTP caller disconnects', async () => {
  let entered!: () => void
  const enteredP = new Promise<void>((r) => (entered = r))
  let sawAbort!: (aborted: boolean) => void
  const sawAbortP = new Promise<boolean>((r) => (sawAbort = r))
  const ok = async (): Promise<CallbackOutcome> => ({ ok: true })
  const handlers: CallbackHandlers = {
    onProgress: ok, onComplete: ok, onFail: ok, onNotify: ok, onOpenThread: ok, onItemCard: ok, onAsk: ok,
    onChatHistory: ok, onGetImage: ok, onGetImages: ok, onReadFile: ok,
    async onSendImage({ signal }) {
      entered()
      const aborted = await new Promise<boolean>((r) => {
        const timer = setTimeout(() => r(false), 3000)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          r(true)
        })
      })
      sawAbort(aborted)
      return { ok: true }
    }
  }
  const server = new LocalCallbackServer({ runtimeFilePath: null, token: 'tok', handlers })
  const { callbackUrl } = await server.start()
  try {
    const client = new AbortController()
    const pending = fetch(`${callbackUrl}/callback/send-image`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_key: 'conv_a', image_path: '/tmp/a.png' }),
      signal: client.signal
    }).catch(() => undefined)
    await enteredP
    client.abort()
    await pending
    assert.equal(await sawAbortP, true)
  } finally {
    await server.stop()
  }
})

test('send_image: a policy change while the first reply is in flight stops the fallback; 230049 and refused threads fail closed', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup({ groupReplyMode: 'in-place' })
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_group', text: '@_user_1 /DemoBot 出图', mentions: BOT_MENTION }))
    const groupKey = dispatched[0].conversation_key

    // The anchor is recalled (a reroutable answer), but the group is de-listed while that reply runs.
    transport.failReplyForMessageIds.add('om_group')
    transport.onReplyMessage = async () => {
      await worker.request('bridge.updateSettings', { allowedChatIds: '' })
    }
    const delisted = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(delisted.code, 'forbidden')
    assert.equal(transport.rawMessages.length, 0, 'no fallback send after the policy changed')

    await worker.request('bridge.updateSettings', { allowedChatIds: 'oc_grp' })
    transport.onReplyMessage = async () => {
      await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
    }
    const privacy = await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })
    assert.equal(privacy.code, 'forbidden')
    assert.equal(transport.rawMessages.length, 0)
    transport.onReplyMessage = undefined
    await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })

    // Unchanged policy: the recalled anchor still reroutes to the group chat (once).
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })).ok, true)
    assert.equal(transport.rawMessages.length, 1)
    assert.deepEqual(transport.rawMessages[0].target, { receiveIdType: 'chat_id', receiveId: 'oc_grp' })
    transport.failReplyForMessageIds.clear()

    // 230049 (still being sent) and a refused thread reply: one attempt, no second message.
    transport.replyMessageErrors.set(
      'om_group',
      Object.assign(new Error('The message is being sent, please try again later.'), { feishuCode: 230049, httpStatus: 400 })
    )
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })).code, 'delivery_failed')
    transport.replyMessageErrors.clear()
    transport.failThreadReplyForMessageIds.add('om_group')
    assert.equal((await engine.handleBotSendImage({ conversationKey: groupKey, imagePath: shot })).code, 'delivery_failed')
    assert.equal(transport.rawMessages.length, 1, 'nothing re-sent')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send_image: history bookkeeping failures never turn a delivered image into a tool failure', async () => {
  const { worker, transport, dispatched, engine, dir, shot } = await setup()
  try {
    await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '截图' }))
    const controller = getActiveBridgeController()!
    const store = controller.store as unknown as Record<string, unknown>
    store.saveRequest = async () => {
      throw new Error('disk full')
    }
    store.touchBinding = () => {
      throw new Error('disk still full')
    }
    const sent = await engine.handleBotSendImage({ conversationKey: dispatched[0].conversation_key, imagePath: shot })
    assert.equal(sent.ok, true, sent.message)
    assert.equal(transport.rawMessages.length, 1)
    assert.match(worker.logs.join('\n'), /history bookkeeping failed: disk still full/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stdio bridge: notifications/cancelled aborts the in-flight tool call and sends no response for it', async () => {
  let entered!: () => void
  const enteredP = new Promise<void>((r) => (entered = r))
  let sawAbort!: (aborted: boolean) => void
  const sawAbortP = new Promise<boolean>((r) => (sawAbort = r))
  const ok = async (): Promise<CallbackOutcome> => ({ ok: true })
  const handlers: CallbackHandlers = {
    onProgress: ok, onComplete: ok, onFail: ok, onNotify: ok, onOpenThread: ok, onItemCard: ok, onAsk: ok,
    onChatHistory: ok, onGetImage: ok, onGetImages: ok, onReadFile: ok,
    async onSendImage({ signal }) {
      entered()
      const aborted = await new Promise<boolean>((r) => {
        const timer = setTimeout(() => r(false), 3000)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          r(true)
        })
      })
      sawAbort(aborted)
      return { ok: true, message_id: 'om_too_late' }
    }
  }
  const dir = await tempDir()
  const runtimeFilePath = join(dir, 'runtime.json')
  const server = new LocalCallbackServer({ runtimeFilePath, token: 'tok', handlers })
  await server.start()
  const child = spawn('node', [resolve('scripts/mcp-bridge.mjs')], {
    env: { ...process.env, ORCA_LARK_BRIDGE_RUNTIME: runtimeFilePath },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  try {
    child.stdout.setEncoding('utf8')
    const replies = new Map<number, Record<string, unknown>>()
    let buffer = ''
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      for (const line of buffer.split('\n').slice(0, -1)) {
        const parsed = JSON.parse(line) as Record<string, unknown>
        replies.set(parsed.id as number, parsed)
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1)
    })
    const write = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
    write({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'lark_bridge_send_image', arguments: { conversation_key: 'c', image_path: '/tmp/a.png' } } })
    await enteredP
    write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'timeout' } })
    assert.equal(await sawAbortP, true, 'the plugin side saw the caller go away')
    // The bridge keeps serving and never answers the cancelled id.
    write({ jsonrpc: '2.0', id: 10, method: 'tools/list' })
    await new Promise<void>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => rejectWait(new Error('no tools/list answer')), 5000)
      const poll = setInterval(() => {
        if (replies.has(10)) {
          clearInterval(poll)
          clearTimeout(timer)
          resolveWait()
        }
      }, 10)
    })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(replies.has(9), false, 'no response for the cancelled request')
  } finally {
    child.kill()
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
