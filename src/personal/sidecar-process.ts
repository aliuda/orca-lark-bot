import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { diagnosticCode, diagnosticDetail, type SidecarLog } from './sidecar-log'

export type Frame = Record<string, unknown>
type Pending = {
  timer: ReturnType<typeof setTimeout>
  resolve: (result: Frame) => void
  reject: (err: Error) => void
}

const MAX_LINE = 256 * 1024
const MAX_PENDING = 32

/** Codes the sidecar raises only while the send is certainly undispatched. Host codes never belong here. */
const BEFORE_SEND = new Set(['INVALID_PARAMS', 'INVALID_STATE', 'PRE_SEND_FAILED'])

/** `code` and `message` are allowlisted or static. `beforeSend` is true only with proof, never by default. */
export class SidecarError extends Error {
  constructor(readonly code: string, message: string, readonly beforeSend = false) {
    super(message)
  }
}

function hasOnly(value: Frame, keys: string): boolean {
  return Object.keys(value).sort().join() === keys
}

/** Only an exact, self-consistent refusal can prove that nothing was sent. */
function commandError(frame: Frame): SidecarError {
  const error = isFrame(frame.error) ? frame.error : {}
  const exact = frame.type === 'response' && frame.ok === false && frame.code === error.code &&
    hasOnly(frame, 'code,error,id,ok,type') && hasOnly(error, 'code,message') && typeof error.message === 'string'
  const code = diagnosticCode(error.code)
  if (BEFORE_SEND.has(code) && !exact) return new SidecarError('INVALID_RESPONSE', '')
  return new SidecarError(code, diagnosticDetail(error.message), BEFORE_SEND.has(code))
}

export function isFrame(value: unknown): value is Frame {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** No shell, inherited plugin credentials, arbitrary stderr, or unbounded readline buffers. */
export function startPython(pluginDir: string, dataDir: string): ChildProcessWithoutNullStreams {
  const { HOME, PATH, LANG, TMPDIR } = process.env
  return spawn(join(dataDir, 'venv', 'bin', 'python'), [
    '-B', '-u', '-E', '-s', join(pluginDir, 'sidecar', 'personal-web', 'sidecar.py'), '--data-dir', dataDir
  ], {
    cwd: dataDir,
    env: { HOME, PATH, LANG, TMPDIR, LARKX_HOME: dataDir, PYTHON_DOTENV_DISABLED: '1' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

/** One process generation. Each command gets exactly one write, including on timeout or EPIPE. */
export class SidecarProcess {
  private sequence = 0
  private buffer = ''
  private readonly pending = new Map<string, Pending>()
  private readonly closed: Promise<void>
  private stopped = false

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly event: (frame: Frame) => void,
    onFailure: (reason: 'sidecar' | 'python') => void,
    private readonly log?: SidecarLog
  ) {
    this.closed = new Promise((resolve) => child.on('close', resolve))
    const fail = (reason: 'sidecar' | 'python' = 'sidecar') => {
      if (this.stopped) return
      void this.stop()
      onFailure(reason)
    }
    child.on('error', () => fail('python'))
    child.on('exit', (code, signal) => {
      if (!this.stopped) log?.event(`sidecar_exited code=${code} signal=${signal}`)
      fail()
    })
    child.stdin.on('error', () => fail())
    child.stderr.on('error', () => fail())
    child.stdout.on('error', () => fail())
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => log?.stderr(chunk)) // Always drain. The log keeps no free text.
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (this.stopped) return
      this.buffer += chunk
      let end: number
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        if (end > MAX_LINE) return fail()
        const line = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        let frame: unknown
        try { frame = JSON.parse(line) } catch { continue }
        if (!isFrame(frame)) continue
        if (typeof frame.event === 'string') {
          // Preserve wire order across a connect response and messages in the same read.
          queueMicrotask(() => { if (!this.stopped) this.event(frame) })
          continue
        }
        if (typeof frame.id !== 'string') continue
        const call = this.pending.get(frame.id)
        if (!call) continue
        clearTimeout(call.timer)
        this.pending.delete(frame.id)
        if (frame.ok === true && isFrame(frame.result)) call.resolve(frame.result)
        else call.reject(commandError(frame))
      }
      if (this.buffer.length > MAX_LINE) fail()
    })
  }

  request(cmd: string, params: Frame = {}, timeout = 15_000): Promise<Frame> {
    const id = String(++this.sequence)
    const line = JSON.stringify({ id, cmd, params }) + '\n'
    if (this.stopped || this.pending.size >= MAX_PENDING || line.length > MAX_LINE) {
      throw new SidecarError('SIDECAR_UNAVAILABLE', 'command was not written', true)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.log?.event('ipc_timeout:' + cmd)
        reject(new SidecarError('IPC_TIMEOUT', `no response in ${timeout} ms`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(line)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        // A synchronous throw queued nothing. A later EPIPE goes through stop() and stays ambiguous.
        reject(new SidecarError('SIDECAR_UNAVAILABLE', 'command was not written', true))
      }
    })
  }

  stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true
      for (const call of this.pending.values()) {
        clearTimeout(call.timer)
        call.reject(new SidecarError('SIDECAR_STOPPED', 'sidecar stopped before responding'))
      }
      this.pending.clear()
      this.buffer = ''
      this.child.stdin.end()
      this.child.kill('SIGTERM')
      // Orca allows two seconds for the whole worker to deactivate.
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 400)
      void this.closed.then(() => clearTimeout(kill))
    }
    return this.closed
  }
}
