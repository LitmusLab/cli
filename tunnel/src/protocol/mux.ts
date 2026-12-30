import { Duplex } from 'node:stream'
import {
  FrameType, ProtocolError, decodeFrame, encodeFrame,
  INITIAL_WINDOW, MAX_DATA_BYTES, MAX_STREAMS,
  type Frame, type OpenFailReason, type OpenTarget,
} from './frames'

// The streams of one link, as Node Duplex streams with flow control. The runner's side opens
// streams (initiator); the CLI's side accepts them (acceptor, with onOpen). The relay doesn't use
// this: it moves frames between links without reading them.
//
// Flow control: a sender may have at most `window` bytes in flight on a stream. The receiver
// grants more (WINDOW) as its reader consumes data, so a stream whose reader is slow stops its
// sender instead of filling the link and stalling every other stream on it.

export class OpenFailedError extends Error {
  constructor(public reason: OpenFailReason | 'link_closed' | 'cancelled', message?: string) {
    super(message ?? reason)
  }
}

export interface OpenDecision {
  // Starts the stream. Null if the initiator gave up (RESET) before the decision. `alpn`: the
  // protocol the target chose, when the OPEN asked for TLS.
  accept(opts?: { alpn?: string }): MuxStream | null
  reject(reason: OpenFailReason, message?: string): void
}

export interface MuxOptions {
  send: (frame: Buffer) => void
  onOpen?: (target: OpenTarget, decision: OpenDecision) => void
  window?: number
  maxStreams?: number
}

export class MuxStream extends Duplex {
  private sendCredit: number
  private recvAllowance: number
  private consumedNotGranted = 0
  private pending: { chunk: Buffer; cb: (err?: Error | null) => void } | null = null
  private localEnded = false
  private remoteEnded = false
  private remoteReset = false

  // The protocol the target chose in TLS done on the user's machine (OPEN_OK), if any
  alpn?: string

  constructor(private mux: Mux, readonly id: number, readonly target: OpenTarget, private window: number) {
    super({ allowHalfOpen: true })
    this.sendCredit = window
    this.recvAllowance = window
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.pending = { chunk, cb }
    this.flush()
  }

  private flush(): void {
    while (this.pending && this.sendCredit > 0) {
      const { chunk } = this.pending
      const n = Math.min(chunk.length, this.sendCredit, MAX_DATA_BYTES)
      this.mux.sendFrame({ type: FrameType.Data, streamId: this.id, data: chunk.subarray(0, n) })
      this.sendCredit -= n
      if (n === chunk.length) {
        const { cb } = this.pending
        this.pending = null
        cb()
      } else {
        this.pending.chunk = chunk.subarray(n)
      }
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.localEnded = true
    this.mux.sendFrame({ type: FrameType.End, streamId: this.id })
    cb()
  }

  override _read(): void {
    this.grant()
  }

  private grant(): void {
    if (this.consumedNotGranted === 0 || this.destroyed || this.remoteEnded) return
    const credit = this.consumedNotGranted
    this.consumedNotGranted = 0
    this.recvAllowance += credit
    this.mux.sendFrame({ type: FrameType.Window, streamId: this.id, credit })
  }

  /** @internal */
  handle(frame: Frame): void {
    switch (frame.type) {
      case FrameType.Data: {
        if (this.remoteEnded || frame.data.length > this.recvAllowance) {
          this.destroy(new ProtocolError('The other side sent more than its window allows'))
          return
        }
        this.recvAllowance -= frame.data.length
        this.consumedNotGranted += frame.data.length
        // Below the reader's high-water mark: hand the credit back now (in batches, to keep WINDOW
        // frames few). Above it, wait for _read, which means the reader caught up.
        if (this.push(frame.data) && this.consumedNotGranted >= this.window / 4) this.grant()
        return
      }
      case FrameType.Window:
        this.sendCredit += frame.credit
        this.flush()
        return
      case FrameType.End:
        if (this.remoteEnded) return
        this.remoteEnded = true
        this.push(null)
        return
      case FrameType.Reset:
        this.remoteReset = true
        this.destroy(new Error('The other side reset the connection'))
        return
      default:
        this.destroy(new ProtocolError(`Unexpected frame type ${frame.type} on an open stream`))
    }
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.pending) {
      const { cb: writeCb } = this.pending
      this.pending = null
      writeCb(err ?? new Error('Stream closed'))
    }
    if (!this.remoteReset && !(this.localEnded && this.remoteEnded)) {
      this.mux.sendFrame({ type: FrameType.Reset, streamId: this.id })
    }
    this.mux.forget(this.id)
    cb(err)
  }
}

interface PendingOpen {
  target: OpenTarget
  resolve: (s: MuxStream) => void
  reject: (e: Error) => void
  cleanup: () => void
}

export class Mux {
  private streams = new Map<number, MuxStream>()
  private pendingOpens = new Map<number, PendingOpen>()
  private deciding = new Set<number>()   // acceptor: OPENs awaiting onOpen's decision
  private nextId = 1
  private closed = false
  private readonly window: number
  private readonly maxStreams: number

  constructor(private opts: MuxOptions) {
    this.window = opts.window ?? INITIAL_WINDOW
    this.maxStreams = opts.maxStreams ?? MAX_STREAMS
  }

  get streamCount(): number {
    return this.streams.size + this.pendingOpens.size + this.deciding.size
  }

  // Initiator: open a stream to target. Rejects with OpenFailedError if the other side refuses.
  open(target: OpenTarget, opts: { signal?: AbortSignal } = {}): Promise<MuxStream> {
    if (this.closed) return Promise.reject(new OpenFailedError('link_closed'))
    if (opts.signal?.aborted) return Promise.reject(new OpenFailedError('cancelled'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pendingOpens.delete(id)) return
        this.sendFrame({ type: FrameType.Reset, streamId: id })
        reject(new OpenFailedError('cancelled'))
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => opts.signal?.removeEventListener('abort', onAbort)
      this.pendingOpens.set(id, { target, resolve, reject, cleanup })
      this.sendFrame({ type: FrameType.Open, streamId: id, target })
    })
  }

  // Every binary message of the link. Throws ProtocolError for a message the link should be closed
  // over.
  handleMessage(buf: Buffer): void {
    const frame = decodeFrame(buf)
    const id = frame.streamId
    switch (frame.type) {
      case FrameType.Open:
        this.handleOpen(id, frame.target)
        return
      case FrameType.OpenOk: {
        const p = this.pendingOpens.get(id)
        if (!p) return  // we gave up on it and sent RESET already
        this.pendingOpens.delete(id)
        p.cleanup()
        const stream = new MuxStream(this, id, p.target, this.window)
        if (frame.alpn) stream.alpn = frame.alpn
        this.streams.set(id, stream)
        p.resolve(stream)
        return
      }
      case FrameType.OpenFail: {
        const p = this.pendingOpens.get(id)
        if (!p) return
        this.pendingOpens.delete(id)
        p.cleanup()
        p.reject(new OpenFailedError(frame.reason, frame.message))
        return
      }
      case FrameType.Reset: {
        const p = this.pendingOpens.get(id)
        if (p) {
          this.pendingOpens.delete(id)
          p.cleanup()
          p.reject(new OpenFailedError('connect_failed', 'The connection was reset before it opened'))
          return
        }
        if (this.deciding.delete(id)) return
        this.streams.get(id)?.handle(frame)
        return
      }
      default:
        // Frames for a stream that's gone (a late WINDOW after a RESET) are dropped
        this.streams.get(id)?.handle(frame)
    }
  }

  private handleOpen(id: number, target: OpenTarget): void {
    if (!this.opts.onOpen) throw new ProtocolError('This side of the link does not accept streams')
    if (this.streams.has(id) || this.deciding.has(id)) throw new ProtocolError(`Stream ${id} is already open`)
    if (this.streamCount >= this.maxStreams) {
      this.sendFrame({ type: FrameType.OpenFail, streamId: id, reason: 'too_many_streams' })
      return
    }
    this.deciding.add(id)
    let decided = false
    this.opts.onOpen(target, {
      accept: (opts = {}) => {
        if (decided) throw new Error('Already decided')
        decided = true
        if (!this.deciding.delete(id) || this.closed) return null
        const stream = new MuxStream(this, id, target, this.window)
        if (opts.alpn) stream.alpn = opts.alpn
        this.streams.set(id, stream)
        this.sendFrame({ type: FrameType.OpenOk, streamId: id, ...(opts.alpn ? { alpn: opts.alpn } : {}) })
        return stream
      },
      reject: (reason, message) => {
        if (decided) throw new Error('Already decided')
        decided = true
        if (!this.deciding.delete(id)) return
        this.sendFrame({ type: FrameType.OpenFail, streamId: id, reason, ...(message ? { message } : {}) })
      },
    })
  }

  // The link dropped: every stream on it ends.
  close(err: Error = new Error('The link to the relay closed')): void {
    if (this.closed) return
    this.closed = true
    for (const [, p] of this.pendingOpens) {
      p.cleanup()
      p.reject(new OpenFailedError('link_closed', err.message))
    }
    this.pendingOpens.clear()
    this.deciding.clear()
    for (const stream of [...this.streams.values()]) stream.destroy(err)
    this.streams.clear()
  }

  /** @internal */
  sendFrame(frame: Frame): void {
    if (!this.closed) this.opts.send(encodeFrame(frame))
  }

  /** @internal */
  forget(id: number): void {
    this.streams.delete(id)
  }
}
