import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'

export type Frame = Record<string, unknown>
type Pending = {
  timer: ReturnType<typeof setTimeout>
  resolve: (result: Frame) => void
  reject: (err: Error) => void
}

const MAX_LINE = 256 * 1024
const MAX_PENDING = 32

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
    onFailure: (reason: 'sidecar' | 'python') => void
  ) {
    this.closed = new Promise((resolve) => child.on('close', resolve))
    const fail = (reason: 'sidecar' | 'python' = 'sidecar') => {
      if (this.stopped) return
      void this.stop()
      onFailure(reason)
    }
    child.on('error', () => fail('python'))
    child.on('exit', () => fail())
    child.stdin.on('error', () => fail())
    child.stderr.on('error', () => fail())
    child.stdout.on('error', () => fail())
    child.stderr.on('data', () => {}) // Drain privately. Libraries may log sensitive diagnostics.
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
          if (this.stopped) return
          continue
        }
        if (typeof frame.id !== 'string') continue
        const call = this.pending.get(frame.id)
        if (!call) continue
        clearTimeout(call.timer)
        this.pending.delete(frame.id)
        if (frame.ok === true && isFrame(frame.result)) call.resolve(frame.result)
        else call.reject(new Error('Sidecar command failed'))
      }
      if (this.buffer.length > MAX_LINE) fail()
    })
  }

  request(cmd: string, params: Frame = {}, timeout = 15_000): Promise<Frame> {
    const id = String(++this.sequence)
    const line = JSON.stringify({ id, cmd, params }) + '\n'
    if (this.stopped || this.pending.size >= MAX_PENDING || line.length > MAX_LINE) {
      throw new Error('Sidecar unavailable')
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Sidecar timed out'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(line)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('Sidecar unavailable'))
      }
    })
  }

  stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true
      for (const call of this.pending.values()) {
        clearTimeout(call.timer)
        call.reject(new Error('Sidecar stopped'))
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
