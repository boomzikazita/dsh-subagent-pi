/**
 * Minimal Pi RPC transport over DSH's shared subprocess seam: spawn the local
 * `pi --mode rpc` child, frame its strict JSONL stdout, answer the extension
 * dialogs a human would answer, and own orderly shutdown.
 *
 * The seam — not `node:child_process` — owns the spawn, so the child receives
 * the credential-scrubbed parent environment and termination runs on the
 * provider's managed process range. No Pi SDK is imported and no Pi code runs
 * in this process; the child is the isolation boundary.
 *
 * @module dsh-subagent-pi/rpc
 */

import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { PiSubagentFailure, toError } from './failures.ts'

/** One parsed RPC record. Only `type` is guaranteed by the protocol. */
export interface PiRecord {
  readonly type: string
  readonly [key: string]: unknown
}

/** Options for starting one Pi RPC child. */
export interface PiProcessOptions {
  /** Shared subprocess seam spawn operation (credential-scrubbed, managed range). */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Arguments, including `--mode rpc` and the session selector. */
  readonly argv: readonly string[]
  /** Working directory the delegated task runs in. */
  readonly cwd: string
  /** Explicit environment layered over the seam's scrubbed parent base. */
  readonly env?: NodeJS.ProcessEnv
  /** Managed-range termination grace passed to the seam and used while draining. */
  readonly graceMs: number
  /** Receives each parsed record, in order. */
  readonly onRecord: (record: PiRecord) => void
  /** Receives the first transport/protocol failure; the child is then unusable. */
  readonly onFatal?: (error: Error) => void
}

/**
 * Split a UTF-8 buffer into complete JSONL records. Only LF terminates a
 * record, because U+2028 and U+2029 are legal inside JSON strings and Node's
 * readline would split on them.
 * @param buffer - text read so far.
 * @returns complete lines and the incomplete remainder.
 */
export function drainLines(buffer: string): { records: string[]; rest: string } {
  const records: string[] = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== '\n') continue
    let line = buffer.slice(start, index)
    if (line.endsWith('\r')) line = line.slice(0, -1)
    start = index + 1
    if (line.trim().length > 0) records.push(line)
  }
  return { records, rest: buffer.slice(start) }
}

/** Live child process plus framing state. */
export class PiProcess {
  private buffer = ''
  private readonly decoder = new StringDecoder('utf8')
  private stderrText = ''
  private fatal: Error | undefined
  private readonly input: Writable
  private readonly exit: Promise<number | null>

  private constructor(
    private readonly child: SubprocessHandle,
    private readonly options: PiProcessOptions,
    input: Writable,
  ) {
    this.input = input
    child.stdout?.on('data', (chunk: Buffer) => this.read(chunk))
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrText = (this.stderrText + chunk.toString('utf8')).slice(-8192)
    })
    input.on('error', () => { /* The child may exit between a check and a write. */ })
    this.exit = child.done.then(
      outcome => outcome.exitCode,
      () => null,
    )
  }

  /**
   * Start the child and resolve after it has spawned (not after it is ready —
   * RPC accepts commands immediately).
   * @throws PiSubagentFailure with stage `spawn` when the executable is missing.
   */
  static async start(options: PiProcessOptions): Promise<PiProcess> {
    let child: SubprocessHandle
    try {
      child = options.spawn({
        argv: options.argv,
        cwd: options.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: options.graceMs,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') throw new PiSubagentFailure('spawn', 'not-found', { cause: toError(error) })
      throw new PiSubagentFailure('spawn', 'unknown', { cause: toError(error) })
    }
    const input = child.stdin
    if (input === undefined || child.stdout === undefined) {
      child.terminate()
      throw new PiSubagentFailure('spawn', 'unsupported', {
        cause: new Error('subprocess provider did not expose piped stdio'),
      })
    }
    // A spawn failure can also surface on `done` rather than throwing; report
    // the ENOENT case with the fixed diagnostic once the child settles.
    child.done.catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        options.onFatal?.(new PiSubagentFailure('spawn', 'not-found', { cause: toError(error) }))
      }
    })
    return new PiProcess(child, options, input)
  }

  /** Whether the transport or the child already failed. */
  get failure(): Error | undefined {
    return this.fatal
  }

  /** Write one command record. Writes after failure are dropped. */
  send(command: Record<string, unknown>): void {
    if (this.fatal !== undefined || this.input.destroyed) return
    try {
      this.input.write(`${JSON.stringify(command)}\n`)
    } catch (error: unknown) {
      this.fail(toError(error))
    }
  }

  /** Close stdin, which asks Pi for an orderly shutdown. */
  endInput(): void {
    try {
      this.input.end()
    } catch { /* Already closed. */ }
    try {
      this.child.stdin?.end()
    } catch { /* Already closed. */ }
  }

  /**
   * Terminate the managed range and wait, bounded, for it to drain.
   * @param graceMs - how long the managed range may take to disappear.
   */
  async shutdown(graceMs: number): Promise<void> {
    this.endInput()
    this.child.terminate()
    try {
      await this.child.waitForExit(AbortSignal.timeout(Math.max(graceMs, 1)))
    } catch { /* A provider that cannot observe its range is still terminated above. */ }
    await this.child.done.catch(() => null)
  }

  /** Resolve with the exit code once the child exits. */
  whenExited(): Promise<number | null> {
    return this.exit
  }

  /** Terminate the child's managed range now. */
  kill(): void {
    this.child.terminate()
  }

  /** The tail of the child's stderr, for local diagnostics only. */
  stderr(): string {
    return this.stderrText
  }

  private read(chunk: Buffer): void {
    if (this.fatal !== undefined) return
    this.buffer += this.decoder.write(chunk)
    const { records, rest } = drainLines(this.buffer)
    this.buffer = rest
    for (const line of records) {
      let record: PiRecord
      try {
        const parsed: unknown = JSON.parse(line)
        if (parsed === null || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
          throw new Error('subagent-pi: RPC record without a type')
        }
        record = parsed as PiRecord
      } catch (error: unknown) {
        this.fail(new PiSubagentFailure('turn', 'protocol', { cause: toError(error) }))
        return
      }
      this.options.onRecord(record)
      if (this.fatal !== undefined) return
    }
  }

  private fail(error: Error): void {
    if (this.fatal !== undefined) return
    this.fatal = error
    this.options.onFatal?.(error)
  }
}

/** True when a record is a dialog an unattended client must answer. */
export function isDialog(record: PiRecord): record is PiRecord & { id: string; method: string } {
  if (record.type !== 'extension_ui_request') return false
  const method = record.method
  return typeof record.id === 'string'
    && (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor')
}