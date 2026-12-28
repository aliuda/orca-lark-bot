import { spawn } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { diagnosticCode, diagnosticDetail, SidecarLog } from './sidecar-log'

const { chmodSync, lstatSync } = nodeFs as unknown as {
  chmodSync(path: string, mode: number): void
  lstatSync(path: string): { isFile(): boolean }
}
const temp: string[] = []
afterEach(async () => {
  for (const path of temp.splice(0)) await rm(path, { force: true, recursive: true })
})

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'sidecar-log-test-'))
  temp.push(path)
  return path
}

test('diagnostics accept only known codes, labels, classes and numbers', () => {
  for (const good of ['HTTP 502', 'ReadTimeout', 'fixed AI marker is required', 'gateway status 403, payload 12 bytes']) {
    assert.equal(diagnosticDetail(good), good)
  }
  for (const bad of ['private answer', 'HTTP 502 private', 'HTTP 502\nprivate', 'HTTP 502\n', 'line one\nReadTimeout',
    'PrivateError', 'ReadTimeout: private', 'gateway status 1, payload 2 bytes private', 'token=x', '私密', '', 7, null, ['HTTP 502']]) {
    assert.equal(diagnosticDetail(bad), '', String(bad))
  }
  assert.equal(diagnosticCode('HTTP_ERROR'), 'HTTP_ERROR')
  for (const bad of ['PRIVATE_WORD', 'HTTP_ERROR\n', 'SIDECAR_UNAVAILABLE', 'sid=cookie', '', 7, undefined]) {
    assert.equal(diagnosticCode(bad), 'UNKNOWN_ERROR')
  }
})

test('stderr log keeps known events and locations but no free text, even multiline or lookalike', async () => {
  const file = join(await root(), 'sidecar.log')
  const log = new SidecarLog(file)
  log.stderr('{"type":"log","event":"command_failed:send_reply","code":"HTTP_ERROR","mess')
  log.stderr('age":"HTTP 502","body":"private body"}\n')
  log.stderr('Traceback (most recent call last):\n  File "/Users/someone/app/client.py", line 144, in post\n' +
    '    send("private body")\nrequests.exceptions.ReadTimeout: private body cookie=secret-2\nprivate body\n')
  const event = (fields: object) => log.stderr(JSON.stringify({ type: 'log', event: 'command_failed:connect', ...fields }) + '\n')
  event({ code: 'PRIVATE_CODE', message: 'first private line\nsecond private line' })
  event({ event: 'private_event' })
  event({ event: 'command_failed:private' })
  event({ event: 'command_failed:connect:private' })
  log.stderr('PrivateError: x\nprivate:\n  File "private.py", line 7\nCookie: private\n')
  log.stderr('private '.repeat(1000))
  log.stderr('private tail\n')
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map(line => line.slice(25))
  assert.deepEqual(lines, [
    'command_failed:send_reply HTTP_ERROR: HTTP 502', 'at client.py:144', 'ReadTimeout', 'omitted 3 unstructured line(s)',
    'command_failed:connect UNKNOWN_ERROR', 'omitted 1 unstructured line(s)', 'omitted 1 unstructured line(s)',
    'omitted 1 unstructured line(s)', 'omitted 4 unstructured line(s)', 'omitted 1 unstructured line(s)'
  ])
})

test('stderr log rotates once, stays bounded and tightens a full 0644 file left by someone else', async () => {
  const directory = await root()
  const file = join(directory, 'sidecar.log')
  const check = async () => {
    assert.deepEqual((await readdir(directory)).sort(), ['sidecar.log', 'sidecar.log.1'])
    for (const path of [file, file + '.1']) {
      const info = await stat(path)
      assert.equal(info.mode & 0o777, 0o600)
      assert.ok(info.size > 0 && info.size <= 2000, String(info.size))
    }
  }
  await writeFile(file, 'old\n'.repeat(5000))
  chmodSync(file, 0o644)
  const log = new SidecarLog(file, 2000)
  log.event('first')
  await check()
  assert.match(await readFile(file, 'utf8'), /^\S+ first\n$/)
  for (let i = 0; i < 500; i++) log.event('event_' + i)
  log.stderr('ValueError\n'.repeat(1000))
  log.event('last')
  await check()
  assert.match(await readFile(file, 'utf8'), / last\n$/)
})

test('stderr log never follows, moves or waits on anything but a regular file, and never throws', async () => {
  const directory = await root()
  const target = join(directory, 'target')
  await writeFile(target, 'untouched')
  await symlink(target, join(directory, 'link'))
  await mkdir(join(directory, 'folder'))
  // With a reader attached even a nonblocking open of the FIFO succeeds, so only the check stops it.
  const fifo = join(directory, 'fifo')
  const made = spawn('mkfifo', [fifo])
  await new Promise<void>(resolve => made.on('close', resolve))
  assert.equal(lstatSync(fifo).isFile(), false)
  for (const reader of [false, true]) {
    const cat = reader ? spawn('cat', [fifo]) : undefined
    let read = ''
    cat?.stdout.setEncoding('utf8')
    cat?.stdout.on('data', chunk => { read += chunk })
    if (cat) await new Promise(resolve => setTimeout(resolve, 100))
    const started = Date.now()
    for (const name of ['link', 'folder', 'fifo', join('missing', 'log')]) {
      new SidecarLog(join(directory, name), 10).event('event')
    }
    assert.ok(Date.now() - started < 1000)
    if (cat) {
      await new Promise(resolve => setTimeout(resolve, 100))
      cat.kill()
      assert.equal(read, '')
    }
  }
  assert.equal(await readFile(target, 'utf8'), 'untouched')
  assert.deepEqual((await readdir(directory)).sort(), ['fifo', 'folder', 'link', 'target'])

  // A failed rotation keeps the old file and drops the line.
  await writeFile(join(directory, 'full'), 'x'.repeat(10))
  await mkdir(join(directory, 'full.1'))
  new SidecarLog(join(directory, 'full'), 10).event('event')
  assert.equal(await readFile(join(directory, 'full'), 'utf8'), 'x'.repeat(10))
})
