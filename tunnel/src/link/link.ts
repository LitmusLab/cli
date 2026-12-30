import type { TLSSocket } from 'node:tls'
import WebSocket from 'ws'
import { MAX_MESSAGE_BYTES, ProtocolError } from '../protocol/frames'
import { CloseCode, helloMessage } from '../protocol/control'
import { Mux, type MuxOptions } from '../protocol/mux'

// One side's link to the relay: the CLI's (accepts streams) or a run's (opens them). Connects,
// checks the relay's pinned certificate before sending anything secret, sends the hello, and wraps
// the WebSocket in a Mux.

export interface LinkOptions {
  url: string                    // wss://<relay IP>:443
  token: string
  // SHA-256 fingerprint of the relay's certificate, as the API gives it ("AB:CD:…" or plain hex).
  // Required for wss://; the relay's certificate is self-signed and pinned, never checked against
  // public certificate authorities.
  fingerprint256?: string
  awayHoldMs?: number            // CLI only, see Hello
  onOpen?: MuxOptions['onOpen']  // CLI only: decide on each stream a run opens
  handshakeTimeoutMs?: number    // default 10 s
  pingIntervalMs?: number        // default 20 s; three missed pings close the link
}

export interface LinkClose {
  code: number
  reason: string
}

export interface Link {
  mux: Mux
  close(code?: number, reason?: string): void
  // Drop the connection without a closing handshake: for a link that's probably dead already (the
  // machine just woke up), where close() would wait for an answer that never comes. The relay
  // sees no clean close, so a CLI's tunnel is held as away.
  terminate(): void
  closed: Promise<LinkClose>
}

export class LinkError extends Error {
  constructor(public code: 'pin_mismatch' | 'handshake_failed' | 'closed_during_hello', message: string, public closeCode?: number) {
    super(message)
  }
}

export function normalizeFingerprint(fp: string): string {
  return fp.replace(/[^0-9a-f]/gi, '').toUpperCase()
}

export function connectLink(opts: LinkOptions): Promise<Link> {
  const secure = opts.url.startsWith('wss://')
  if (secure && !opts.fingerprint256) throw new Error('A wss:// link needs the relay certificate fingerprint')
  const pingIntervalMs = opts.pingIntervalMs ?? 20_000

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.url, {
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: opts.handshakeTimeoutMs ?? 10_000,
      // The pin below replaces certificate-authority checks: the relay's certificate is
      // self-signed, and only its exact fingerprint is accepted.
      ...(secure ? { rejectUnauthorized: false } : {}),
    })
    let pinned = !secure
    let welcomed = false
    let settled = false
    let missedPings = 0
    let pinger: NodeJS.Timeout | undefined
    let resolveClosed!: (c: LinkClose) => void
    const closed = new Promise<LinkClose>((r) => { resolveClosed = r })

    const mux = new Mux({
      send: (frame) => { if (ws.readyState === WebSocket.OPEN) ws.send(frame) },
      onOpen: opts.onOpen,
    })

    const failHandshake = (err: LinkError) => {
      if (settled) return
      settled = true
      reject(err)
    }

    ws.on('upgrade', (res) => {
      const cert = (res.socket as TLSSocket).getPeerCertificate?.()
      if (secure && cert && normalizeFingerprint(cert.fingerprint256 ?? '') === normalizeFingerprint(opts.fingerprint256!)) {
        pinned = true
      }
    })

    ws.on('open', () => {
      if (!pinned) {
        ws.terminate()
        failHandshake(new LinkError('pin_mismatch', "The relay's certificate doesn't match the one LitmusLab gave. Refusing to connect."))
        return
      }
      ws.send(helloMessage(opts.token, opts.awayHoldMs))
    })

    ws.on('message', (data, isBinary) => {
      missedPings = 0
      if (!welcomed) {
        if (isBinary || !isWelcome(String(data))) {
          ws.close(CloseCode.ProtocolError, 'expected welcome')
          return
        }
        welcomed = true
        settled = true
        pinger = setInterval(() => {
          if (missedPings >= 3) {
            ws.terminate()
            return
          }
          missedPings++
          ws.ping()
        }, pingIntervalMs)
        resolve({
          mux,
          closed,
          close: (code = CloseCode.Normal, reason = '') => ws.close(code, reason),
          terminate: () => ws.terminate(),
        })
        return
      }
      if (!isBinary) {
        ws.close(CloseCode.ProtocolError, 'unexpected text')
        return
      }
      try {
        mux.handleMessage(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
      } catch (err) {
        ws.close(CloseCode.ProtocolError, err instanceof ProtocolError ? err.message.slice(0, 100) : 'protocol error')
      }
    })

    ws.on('pong', () => { missedPings = 0 })

    ws.on('close', (code, reason) => {
      clearInterval(pinger)
      mux.close()
      const text = reason.toString()
      if (!welcomed) failHandshake(new LinkError('closed_during_hello', text || `closed with code ${code}`, code))
      resolveClosed({ code, reason: text })
    })

    ws.on('error', (err) => {
      if (!welcomed) failHandshake(new LinkError('handshake_failed', err.message))
    })
  })
}

function isWelcome(text: string): boolean {
  try { return JSON.parse(text)?.type === 'welcome' } catch { return false }
}
