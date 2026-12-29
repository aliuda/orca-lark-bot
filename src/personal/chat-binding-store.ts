import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import type { Stats } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isGroupChatId } from '../guard'

export interface StoredBinding {
  version: 1
  personalAccountId: string
  numericChatId: string
  officialChatId: string
  cliUserOpenId: string
  boundAt: number
}

const maxBytes = 1024 * 1024
const noFollow = constants.O_NOFOLLOW ?? 0
const readFlags = constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0)

function unsafe(): never { throw new Error('Unsafe Personal Web binding store') }

function validate(rows: StoredBinding[]) {
  if (!Array.isArray(rows)) unsafe()
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || row.version !== 1 || Object.keys(row).length !== 6 ||
        typeof row.personalAccountId !== 'string' || !/^[\w-]{1,128}$/.test(row.personalAccountId) ||
        typeof row.numericChatId !== 'string' || !/^\d{1,128}$/.test(row.numericChatId) ||
        !isGroupChatId(row.officialChatId) ||
        typeof row.cliUserOpenId !== 'string' || !/^ou_[\w-]{1,128}$/.test(row.cliUserOpenId) ||
        !Number.isSafeInteger(row.boundAt) || row.boundAt < 0 ||
        row.personalAccountId !== rows[0].personalAccountId || row.cliUserOpenId !== rows[0].cliUserOpenId ||
        seen.has(row.numericChatId)) unsafe()
    seen.add(row.numericChatId)
  }
  return rows
}

function stat(path: string) {
  try { return lstatSync(path) } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  }
}

function checkFile(info: Stats) {
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || (info.mode & 0o7777) !== 0o600 ||
      (process.getuid && info.uid !== process.getuid())) unsafe()
}

/** Only the sidecar's private directory may contain the store. Never create it on a read or wipe. */
export class ChatBindingStore {
  private readonly path: string

  constructor(private readonly dir: string) {
    this.path = join(dir, 'chat-bindings.json')
  }

  private directory(create: boolean) {
    const parent = dirname(this.dir)
    if (create) mkdirSync(parent, { recursive: true, mode: 0o700 })
    const root = stat(parent)
    if (!root) return
    if (!root.isDirectory()) unsafe()
    if (create) mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const before = stat(this.dir)
    if (!before) return
    if (!before.isDirectory()) unsafe()
    const fd = openSync(this.dir, readFlags | (constants.O_DIRECTORY ?? 0))
    try {
      const info = fstatSync(fd)
      if (!info.isDirectory() || info.dev !== before.dev || info.ino !== before.ino ||
          (process.getuid && info.uid !== process.getuid())) unsafe()
      if ((info.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700)
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  load(): StoredBinding[] {
    const directory = this.directory(false)
    if (directory === undefined) return []
    try {
      const before = stat(this.path)
      if (!before) return []
      checkFile(before)
      const fd = openSync(this.path, readFlags)
      try {
        const info = fstatSync(fd)
        checkFile(info)
        if (info.dev !== before.dev || info.ino !== before.ino) unsafe()
        return validate(JSON.parse(readFileSync(fd, 'utf8')))
      } finally { closeSync(fd) }
    } finally { closeSync(directory) }
  }

  save(rows: StoredBinding[]) {
    if (!rows.length) return this.remove()
    const data = JSON.stringify(validate(rows)) + '\n'
    if (Buffer.byteLength(data) > maxBytes) unsafe()
    const directory = this.directory(true)
    if (directory === undefined) unsafe()
    const temporary = join(this.dir, '.chat-bindings-' + randomUUID() + '.tmp')
    let staged = false
    try {
      const before = stat(this.path)
      if (before) checkFile(before)
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
      staged = true
      try {
        fchmodSync(fd, 0o600)
        writeFileSync(fd, data, 'utf8')
        fsyncSync(fd)
      } finally { closeSync(fd) }
      renameSync(temporary, this.path)
      staged = false
      fsyncSync(directory)
    } finally {
      try { if (staged) unlinkSync(temporary) } finally { closeSync(directory) }
    }
  }

  remove() {
    const directory = this.directory(false)
    if (directory === undefined) return
    try {
      // Unlink the directory entry itself, even for a tampered link or FIFO.
      if (stat(this.path)) {
        unlinkSync(this.path)
        fsyncSync(directory)
      }
    } finally { closeSync(directory) }
  }
}
