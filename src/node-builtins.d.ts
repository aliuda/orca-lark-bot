// Minimal Node.js built-in ambient types for the trusted-worker runtime.
// Orca's generated .orca/types/tsconfig.json omits @types/node by default so plugins stay
// self-contained without requiring node_modules.

declare const process: {
  readonly platform: string
  readonly pid: number
  readonly env: Record<string, string | undefined>
  cwd(): string
  /** Undefined on Windows. */
  getuid?(): number
  /** A negative pid signals the whole process group. Throws when it no longer exists. */
  kill(pid: number, signal: string): boolean
}

type NodeBufferEncoding = 'utf8' | 'base64' | 'base64url' | 'hex'
type NodeBufferLike = Uint8Array & { toString(encoding?: NodeBufferEncoding): string }

interface BufferConstructor {
  from(input: string, encoding?: NodeBufferEncoding): NodeBufferLike
  from(input: Uint8Array | ArrayBuffer | readonly number[]): NodeBufferLike
  concat(list: readonly Uint8Array[]): NodeBufferLike
  byteLength(input: string, encoding?: NodeBufferEncoding): number
}

declare const Buffer: BufferConstructor

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex' | 'base64'): string }
  export function randomInt(min: number, max: number): number
  export function randomUUID(): string
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    authorization?: string
    'content-type'?: string
    [key: string]: string | string[] | undefined
  }
  export interface IncomingMessage {
    readonly complete: boolean
    on(event: 'close', listener: () => void): void
    method?: string
    url?: string
    headers: IncomingHttpHeaders
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(): void
  }
  export interface ServerResponse {
    statusCode: number
    /** True once `end()` was called (a `close` before that means the caller went away). */
    readonly writableEnded: boolean
    setHeader(name: string, value: string): void
    end(body?: string): void
    on(event: 'close', listener: () => void): this
  }
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface Server {
    listen(port: number, host: string, cb?: () => void): this
    close(cb?: (err?: Error) => void): this
    address(): AddressInfo | string | null
    unref(): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:fs/promises' {
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: 'utf8'; mode?: number }
  ): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function access(path: string): Promise<void>
  export interface FileHandle {
    writeFile(data: string, options?: { encoding?: 'utf8' }): Promise<void>
    sync(): Promise<void>
    close(): Promise<void>
    /** fstat of the open descriptor (not of whatever the path points at now). */
    stat(): Promise<Stats>
    read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>
  }
  /** `flags`: a string mode, or a bitmask of `node:fs` `constants.O_*`. */
  export function open(path: string, flags: 'wx' | 'r' | number, mode?: number): Promise<FileHandle>
  export function readdir(path: string, options?: { recursive?: boolean }): Promise<string[]>
  export interface Stats {
    nlink: number
    mtimeMs: number
    size: number
    mode: number
    uid: number
    dev: number
    ino: number
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }
  export function lstat(path: string): Promise<Stats>
  export function stat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function symlink(target: string, path: string): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function utimes(path: string, atime: number, mtime: number): Promise<void>
}

declare module 'node:fs' {
  type Stats = import('node:fs/promises').Stats
  export function lstatSync(path: string): Stats
  export function fstatSync(fd: number): Stats
  export function openSync(path: string, flags: number, mode?: number): number
  export function closeSync(fd: number): void
  export function fchmodSync(fd: number, mode: number): void
  export function fsyncSync(fd: number): void
  export function readFileSync(fd: number, encoding: 'utf8'): string
  export function writeFileSync(fd: number, data: string, encoding: 'utf8'): void
  export function mkdirSync(path: string, options: { recursive: true; mode: number }): string | undefined
  export function unlinkSync(path: string): void
  export function renameSync(oldPath: string, newPath: string): void
  /** `O_NOFOLLOW` / `O_NONBLOCK` are undefined on Windows. */
  export const constants: {
    readonly O_RDONLY: number
    readonly O_WRONLY: number
    readonly O_CREAT: number
    readonly O_EXCL: number
    readonly O_DIRECTORY?: number
    readonly O_NOFOLLOW?: number
    readonly O_NONBLOCK?: number
  }
}

declare module 'node:zlib' {
  export function gzipSync(input: Uint8Array | string): NodeBufferLike
  export function gunzipSync(input: Uint8Array): NodeBufferLike
  export function inflateSync(input: Uint8Array, options?: { maxOutputLength?: number }): NodeBufferLike
  export function deflateSync(input: Uint8Array, options?: { level?: number }): NodeBufferLike
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function dirname(p: string): string
  export function basename(p: string): string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function isAbsolute(p: string): boolean
  export function extname(p: string): string
}

declare module 'node:timers/promises' {
  export function setTimeout(ms: number, value: undefined, options: { signal: AbortSignal }): Promise<void>
}

declare module 'node:child_process' {
  export interface ChildProcessWithoutNullStreams {
    /** Undefined when the process could not be spawned. */
    readonly pid?: number
    stdin: { write(chunk: string): boolean; end(): void; on(event: 'error', listener: () => void): void }
    stdout: {
      on(event: 'error', listener: () => void): void
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stderr: {
      on(event: 'error', listener: () => void): void
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'close', listener: (code: number | null) => void): void
    on(event: 'close', listener: () => void): void
    on(event: 'error', listener: (err: Error) => void): void
    kill(signal?: string): boolean
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; detached?: boolean; shell?: false; stdio?: ['pipe', 'pipe', 'pipe'] }
  ): ChildProcessWithoutNullStreams
}
