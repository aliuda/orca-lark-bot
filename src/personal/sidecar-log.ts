import * as nodeFs from 'node:fs'

// Same narrow adapter as ledger.ts: Orca's ambient Node types expose only a subset of node:fs.
const { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, renameSync, writeSync } = nodeFs as unknown as {
  closeSync(fd: number): void
  constants: { O_WRONLY: number; O_APPEND: number; O_CREAT: number; O_NOFOLLOW?: number; O_NONBLOCK?: number }
  fchmodSync(fd: number, mode: number): void
  fstatSync(fd: number): { isFile(): boolean; nlink: number; size: number }
  ftruncateSync(fd: number, size: number): void
  lstatSync(path: string): { isFile(): boolean; nlink: number }
  openSync(path: string, flags: number, mode: number): number
  renameSync(from: string, to: string): void
  writeSync(fd: number, text: string): number
}

const MAX_LOG_BYTES = 256 * 1024
const MAX_STDERR_LINE = 4096

// Diagnostics are an allowlist, not a redaction: no pattern can find a message body in free text.
const words = (text: string) => new Set(text.trim().split(/\s+/))
const CODES = words(`
  ALREADY_LOGGED_IN ARCHIVE_TOO_LARGE BUSY DATA_DIRECTORY_ERROR DATA_DIRECTORY_UNSAFE DECODE_FAILED DIGEST_MISMATCH
  DUPLICATE_FILE EMPTY_MESSAGE_ID FETCH_FAILED FILE_UNREADABLE GATEWAY_REJECTED HISTORY_FAILED HTTP_ERROR HTTP_FAILED
  HTTP_TIMEOUT INSTALL_IO_ERROR INTERNAL_ERROR INVALID_ARCHIVE INVALID_PARAMS INVALID_REQUEST INVALID_STATE
  MANIFEST_INVALID MANIFEST_UNREADABLE MISSING_FILE NOT_INSTALLED PATH_TRAVERSAL PRE_SEND_FAILED SEND_UNCERTAIN
  SESSION_INVALID SESSION_PERMISSIONS SESSION_READ_FAILED SESSION_UNSAFE SESSION_WIPE_FAILED SESSION_WRITE_FAILED
  SYMLINK_REJECTED TARGET_UNREADABLE TARGET_UNSAFE UNEXPECTED_ENTRY UNEXPECTED_FILE UNKNOWN_COMMAND
  UNSAFE_DIRECTORY_PERMISSIONS UNSAFE_FILE_PERMISSIONS UNSAFE_PATH UNSUPPORTED_ENTRY VENV_CREATE_FAILED VENV_INVALID
  VENV_UNSAFE`)
const ERROR_CLASSES = words(`
  AssertionError AttributeError AuthExpired BlockingIOError BrokenPipeError ChunkedEncodingError ConnectTimeout
  ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError ContentDecodingError DecodeError
  EncodeError FileNotFoundError HTTPError ImportError IndexError JSONDecodeError KeyError MemoryError
  ModuleNotFoundError OSError PermissionError ProxyError ReadTimeout RecursionError RuntimeError SSLError SyntaxError
  Timeout TimeoutError TypeError UnicodeDecodeError UnicodeEncodeError ValueError`)
const COMMANDS = words(`
  ping status install login_start login_poll connect disconnect chat_history send_reply logout shutdown`)
const SOURCES = words(`
  adapter.py auth.py builders.py client.py config.py decoders.py gateway.py ids.py installer.py region.py sidecar.py`)
const LABELS = new Set([
  'an authenticated account and quoted reply target are required', 'fixed AI marker is required',
  'delivery unconfirmed, do not retry'
])

export function diagnosticCode(value: unknown): string {
  return typeof value === 'string' && CODES.has(value) ? value : 'UNKNOWN_ERROR'
}

/** The message only if every part of it is a known label, error class or number. Otherwise empty. */
export function diagnosticDetail(value: unknown): string {
  if (typeof value !== 'string') return ''
  return ERROR_CLASSES.has(value) || LABELS.has(value) || /^HTTP [1-5]\d\d$/.test(value) ||
    /^gateway status \d{1,10}, payload \d{1,10} bytes$/.test(value) ? value : ''
}

/**
 * Stderr of the sidecar, in `sidecar.log` plus one rotated `sidecar.log.1`, both 0600. Only known
 * events, error classes and source locations are copied. Every other line is just counted.
 */
export class SidecarLog {
  private buffer = ''
  private skipping = false

  constructor(private readonly path: string, private readonly maxBytes = MAX_LOG_BYTES) {}

  stderr(chunk: string): void {
    const lines = (this.buffer + chunk).split('\n')
    this.buffer = lines.pop()!
    const kept: string[] = []
    let omitted = 0
    for (const line of lines) {
      const text = this.skipping || line.length > MAX_STDERR_LINE ? undefined : describe(line)
      this.skipping = false
      if (text) kept.push(text)
      else if (line.trim()) omitted++
    }
    if (this.buffer.length > MAX_STDERR_LINE) {
      this.buffer = ''
      this.skipping = true
    }
    if (omitted) kept.push(`omitted ${omitted} unstructured line(s)`)
    this.append(kept)
  }

  /** Host-side event. Callers pass only static names, codes and numbers. */
  event(text: string): void {
    this.append([text])
  }

  /** Diagnostics must never affect delivery, so every filesystem error is ignored. */
  private append(lines: string[]): void {
    if (!lines.length) return
    const stamp = new Date().toISOString()
    const text = lines.map(line => `${stamp} ${line}\n`).join('').slice(-this.maxBytes) // ASCII only.
    let fd: number | undefined
    try {
      fd = this.open()
      const { size } = fstatSync(fd)
      if (size && size + text.length > this.maxBytes) {
        // An older or foreign file can be over the limit already. Bound it before keeping it.
        if (size > this.maxBytes) ftruncateSync(fd, this.maxBytes)
        renameSync(this.path, this.path + '.1')
        closeSync(fd)
        fd = undefined
        fd = this.open()
      }
      writeSync(fd, text)
    } catch { /* Best effort. */ } finally {
      if (fd !== undefined) try { closeSync(fd) } catch { /* Best effort. */ }
    }
  }

  /** A private regular file or an error. Never blocks: opening a FIFO would stop the event loop. */
  private open(): number {
    const check = (info: { isFile(): boolean; nlink: number }) => {
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe sidecar log')
    }
    let info: ReturnType<typeof lstatSync> | undefined
    try { info = lstatSync(this.path) } catch { /* Not created yet. */ }
    if (info) check(info)
    // The path can still change here, so the flags and the check on the descriptor repeat this.
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants
    const fd = openSync(this.path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
    try {
      check(fstatSync(fd))
      fchmodSync(fd, 0o600)
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }
}

function describe(line: string): string | undefined {
  try {
    const entry = JSON.parse(line)
    const [name, command, ...rest] = typeof entry?.event === 'string' ? entry.event.split(':') : []
    if (entry?.type !== 'log' || name !== 'command_failed' || !COMMANDS.has(command) || rest.length) return
    const detail = diagnosticDetail(entry.message)
    return `${entry.event} ${diagnosticCode(entry.code)}${detail && ': ' + detail}`
  } catch { /* Not one of our events. */ }
  const frame = /^\s*File "(?:[^"]*\/)?([\w.-]{1,80})", line (\d{1,7})/.exec(line)
  if (frame) return SOURCES.has(frame[1]) ? `at ${frame[1]}:${frame[2]}` : undefined
  const name = /^(?:\w+\.)*(\w+)(?=:|\s*$)/.exec(line)?.[1]
  return name && ERROR_CLASSES.has(name) ? name : undefined
}
