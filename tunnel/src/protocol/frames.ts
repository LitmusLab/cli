// The tunnel's wire format. See the roadmap card "Run tests against a local app", section Relay
// protocol, for the design.
//
// A link is one WebSocket: the CLI's to the relay, or one run's to the relay. Its first message is
// a text hello carrying a token (see control.ts); every message after that is a binary frame:
//
//   1 byte type | 4 bytes stream ID (big-endian) | payload
//
// Every TCP connection a run makes to localhost (or a listed host) is one stream. On each link only
// one side opens streams: the runner on its link, the relay on the CLI's. The relay renumbers
// stream IDs between the two links and never reads DATA payloads.

export const PROTOCOL_VERSION = 1

export enum FrameType {
  Open = 1,     // initiator → acceptor: target host and port, plus run details for the prompt
  OpenOk = 2,   // acceptor → initiator: connected (and TLS done, if asked for); data may flow
  OpenFail = 3, // acceptor → initiator: refused, with a reason
  Data = 4,     // bytes, within the receiver's window
  Window = 5,   // flow control: the receiver grants this many more bytes
  End = 6,      // this side is done sending (half-close, as TCP allows)
  Reset = 7,    // abort the stream, both directions
}

export const HEADER_BYTES = 5
export const MAX_DATA_BYTES = 64 * 1024
// Each stream starts with this much credit in each direction, so one stream's download can't stall
// the others sharing the link: a sender never has more than this in flight on a stream.
export const INITIAL_WINDOW = 256 * 1024
export const MAX_STREAMS = 256
const MAX_JSON_BYTES = 4 * 1024
// The largest message a link accepts. A DATA frame is the biggest.
export const MAX_MESSAGE_BYTES = HEADER_BYTES + MAX_DATA_BYTES

export type OpenFailReason =
  | 'not_allowed'       // the user said no, or the CLI has no terminal and the target isn't in --allow
  | 'connect_refused'   // nothing listening on that port on the user's machine
  | 'connect_failed'    // DNS failure, timeout, unreachable
  | 'no_tunnel'         // the run's user has no tunnel connected to this relay
  | 'offline'           // the user's tunnel dropped and is waiting to reconnect (the machine may be asleep)
  | 'too_many_streams'
  | 'untrusted_certificate' // TLS asked for: the user's machine didn't accept the target's certificate
  | 'tls_failed'        // TLS asked for: the handshake broke for another reason (not a TLS server, say)

const OPEN_FAIL_REASONS: readonly OpenFailReason[] = [
  'not_allowed', 'connect_refused', 'connect_failed', 'no_tunnel', 'offline', 'too_many_streams',
  'untrusted_certificate', 'tls_failed',
]

export interface OpenTarget {
  host: string
  port: number
  runId?: string
  // Shown in the CLI's question, so the person can tell which run is asking. Text a project member
  // wrote: the CLI strips control characters before printing either one.
  projectName?: string
  suiteName?: string
  // Do TLS with the target on the user's machine, checking its certificate against that machine's
  // trust store, and carry the decrypted bytes. `alpn` is what the run's client offered (Chrome's
  // own list); OPEN_OK says which one the target chose.
  tls?: { alpn?: string[] }
}

const MAX_ALPN = 8
const MAX_ALPN_BYTES = 32
const isAlpn = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ALPN_BYTES

export type Frame =
  | { type: FrameType.Open; streamId: number; target: OpenTarget }
  | { type: FrameType.OpenOk; streamId: number; alpn?: string }
  | { type: FrameType.OpenFail; streamId: number; reason: OpenFailReason; message?: string }
  | { type: FrameType.Data; streamId: number; data: Buffer }
  | { type: FrameType.Window; streamId: number; credit: number }
  | { type: FrameType.End; streamId: number }
  | { type: FrameType.Reset; streamId: number }

export class ProtocolError extends Error {}

function header(type: FrameType, streamId: number, payloadBytes: number): Buffer {
  if (!Number.isInteger(streamId) || streamId < 1 || streamId > 0xffffffff) throw new ProtocolError(`Bad stream ID ${streamId}`)
  const buf = Buffer.allocUnsafe(HEADER_BYTES + payloadBytes)
  buf.writeUInt8(type, 0)
  buf.writeUInt32BE(streamId, 1)
  return buf
}

function withJson(type: FrameType, streamId: number, value: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(value))
  if (json.length > MAX_JSON_BYTES) throw new ProtocolError('Frame payload too large')
  const buf = header(type, streamId, json.length)
  json.copy(buf, HEADER_BYTES)
  return buf
}

export function encodeFrame(frame: Frame): Buffer {
  switch (frame.type) {
    case FrameType.Open:
      validateTarget(frame.target)
      return withJson(frame.type, frame.streamId, frame.target)
    case FrameType.OpenFail:
      return withJson(frame.type, frame.streamId, { reason: frame.reason, ...(frame.message ? { message: frame.message } : {}) })
    case FrameType.OpenOk:
      if (frame.alpn === undefined) return header(frame.type, frame.streamId, 0)
      if (!isAlpn(frame.alpn)) throw new ProtocolError('Bad OPEN_OK alpn')
      return withJson(frame.type, frame.streamId, { alpn: frame.alpn })
    case FrameType.Data: {
      if (frame.data.length === 0 || frame.data.length > MAX_DATA_BYTES) throw new ProtocolError('Bad DATA length')
      const buf = header(frame.type, frame.streamId, frame.data.length)
      frame.data.copy(buf, HEADER_BYTES)
      return buf
    }
    case FrameType.Window: {
      if (!Number.isInteger(frame.credit) || frame.credit < 1 || frame.credit > 0xffffffff) throw new ProtocolError('Bad WINDOW credit')
      const buf = header(frame.type, frame.streamId, 4)
      buf.writeUInt32BE(frame.credit, HEADER_BYTES)
      return buf
    }
    case FrameType.End:
    case FrameType.Reset:
      return header(frame.type, frame.streamId, 0)
  }
}

function parseJson(payload: Buffer): Record<string, unknown> {
  if (payload.length > MAX_JSON_BYTES) throw new ProtocolError('Frame payload too large')
  let value: unknown
  try { value = JSON.parse(payload.toString('utf8')) } catch { throw new ProtocolError('Bad frame JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError('Bad frame JSON')
  return value as Record<string, unknown>
}

function validateTarget(t: OpenTarget): void {
  if (typeof t.host !== 'string' || t.host.length < 1 || t.host.length > 253) throw new ProtocolError('Bad OPEN host')
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) throw new ProtocolError('Bad OPEN port')
  if (t.runId !== undefined && (typeof t.runId !== 'string' || t.runId.length > 128)) throw new ProtocolError('Bad OPEN runId')
  if (t.projectName !== undefined && (typeof t.projectName !== 'string' || t.projectName.length > 512)) throw new ProtocolError('Bad OPEN projectName')
  if (t.suiteName !== undefined && (typeof t.suiteName !== 'string' || t.suiteName.length > 512)) throw new ProtocolError('Bad OPEN suiteName')
  if (t.tls !== undefined) {
    if (!t.tls || typeof t.tls !== 'object' || Array.isArray(t.tls)) throw new ProtocolError('Bad OPEN tls')
    const { alpn } = t.tls
    if (alpn !== undefined && (!Array.isArray(alpn) || alpn.length > MAX_ALPN || !alpn.every(isAlpn))) throw new ProtocolError('Bad OPEN alpn')
  }
}

export function peekHeader(buf: Buffer): { type: FrameType; streamId: number } {
  if (buf.length < HEADER_BYTES) throw new ProtocolError('Frame too short')
  const type = buf.readUInt8(0)
  if (type < FrameType.Open || type > FrameType.Reset) throw new ProtocolError(`Unknown frame type ${type}`)
  const streamId = buf.readUInt32BE(1)
  if (streamId === 0) throw new ProtocolError('Bad stream ID 0')
  return { type, streamId }
}

// A copy of the frame with another stream ID; the payload is untouched. How the relay moves a frame
// from one link to the other without decoding it.
export function withStreamId(buf: Buffer, streamId: number): Buffer {
  const copy = Buffer.from(buf)
  copy.writeUInt32BE(streamId, 1)
  return copy
}

export function decodeFrame(buf: Buffer): Frame {
  if (buf.length > MAX_MESSAGE_BYTES) throw new ProtocolError('Frame too large')
  const { type, streamId } = peekHeader(buf)
  const payload = buf.subarray(HEADER_BYTES)
  switch (type) {
    case FrameType.Open: {
      const v = parseJson(payload)
      const target: OpenTarget = { host: v.host as string, port: v.port as number }
      if (v.runId !== undefined) target.runId = v.runId as string
      if (v.projectName !== undefined) target.projectName = v.projectName as string
      if (v.suiteName !== undefined) target.suiteName = v.suiteName as string
      if (v.tls !== undefined) {
        const tls = v.tls as { alpn?: unknown } | null
        if (!tls || typeof tls !== 'object' || Array.isArray(tls)) throw new ProtocolError('Bad OPEN tls')
        target.tls = tls.alpn === undefined ? {} : { alpn: tls.alpn as string[] }  // validated below
      }
      validateTarget(target)
      return { type, streamId, target }
    }
    case FrameType.OpenFail: {
      const v = parseJson(payload)
      if (!OPEN_FAIL_REASONS.includes(v.reason as OpenFailReason)) throw new ProtocolError('Bad OPEN_FAIL reason')
      if (v.message !== undefined && typeof v.message !== 'string') throw new ProtocolError('Bad OPEN_FAIL message')
      return { type, streamId, reason: v.reason as OpenFailReason, ...(v.message ? { message: v.message as string } : {}) }
    }
    case FrameType.Data:
      if (payload.length === 0) throw new ProtocolError('Empty DATA')
      return { type, streamId, data: payload }
    case FrameType.Window: {
      if (payload.length !== 4) throw new ProtocolError('Bad WINDOW length')
      const credit = payload.readUInt32BE(0)
      if (credit === 0) throw new ProtocolError('Bad WINDOW credit')
      return { type, streamId, credit }
    }
    case FrameType.OpenOk: {
      if (payload.length === 0) return { type, streamId }
      const v = parseJson(payload)
      if (!isAlpn(v.alpn)) throw new ProtocolError('Bad OPEN_OK alpn')
      return { type, streamId, alpn: v.alpn }
    }
    case FrameType.End:
    case FrameType.Reset:
      if (payload.length !== 0) throw new ProtocolError('Unexpected payload')
      return { type, streamId } as Frame
  }
}
