import { connect as netConnect, isIP, type Socket } from 'node:net'
import * as tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { connectLink as defaultConnectLink, LinkError, type Link, type LinkClose } from 'litmus-lab-tunnel/link/link'
import { CloseCode, MAX_TUNNEL_SESSION_MS, closeReasonText } from 'litmus-lab-tunnel/protocol/control'
import type { OpenTarget } from 'litmus-lab-tunnel/protocol/frames'
import type { OpenDecision } from 'litmus-lab-tunnel/protocol/mux'
import { describeTlsError, isCertificateError } from 'litmus-lab-tunnel/tls/tls-errors'
import { openTunnel as defaultOpenTunnel, ApiError, type ReadyTunnel } from './api'
import { Approvals } from './approvals'
import { describeDuration } from './options'
import { stripControlChars } from 'litmus-lab-tunnel/text'

// The tunnel itself: one outbound link to the relay that every stream from every run of this user
// shares. For each stream a run opens, ask (see approvals.ts), connect to the target on this
// machine, and pipe bytes both ways. Nothing on this machine listens for connections.
//
// For an https:// target the run asks for TLS, and the CLI does it here: the target's certificate is
// checked against this machine's trust store, which knows the company's certificate authority, or a
// local one such as mkcert's, where the cloud runner can't. The run's browser does its own TLS with
// the runner, which then passes the bytes through the tunnel to be encrypted here.
//
// The tunnel survives sleep and network drops: when the link breaks without a clean close, the
// relay holds the tunnel as "away", and the CLI reconnects on its own as soon as it can (no new
// sign-in, approvals kept). It ends on Ctrl-C, after the idle timeout with no traffic (sleep counts,
// since nothing passes then), 24 hours after it opened, or when a newer tunnel for the same account
// replaces it.

export interface TunnelOptions {
  api: string
  token: (opts?: { forceRefresh?: boolean }) => Promise<string>
  approvals: Approvals
  idleMs: number                 // 0: never close for inactivity
  out: (line: string) => void
  verbose?: boolean
  // Swappable for tests
  openTunnel?: typeof defaultOpenTunnel
  connectLink?: typeof defaultConnectLink
  connectTarget?: (host: string, port: number) => Socket
  // The certificate authorities to trust for targets' TLS, instead of this machine's
  ca?: string[]
  tickMs?: number                // how often to check for sleep and idleness
  maxSessionMs?: number          // default MAX_TUNNEL_SESSION_MS
}

export interface TunnelHandle {
  // Resolves with the exit code once the tunnel is over
  done: Promise<number>
  // Ctrl-C: close cleanly, ending the tunnel on the relay too
  stop(reason?: string): void
}

const CONNECT_TIMEOUT_MS = 10_000
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

// Node's own authorities (with NODE_EXTRA_CA_CERTS) plus the ones this machine's system store adds
// or trusts: an MDM-installed company authority, mkcert's. Node before 22.15 can't read the system
// store, and gets its own authorities only.
let machineCAs: string[] | undefined
function trustedAuthorities(): string[] | undefined {
  const get = (tls as { getCACertificates?: (type: 'default' | 'system') => string[] }).getCACertificates
  if (!get) return undefined
  return machineCAs ??= [...new Set([...get('default'), ...get('system')])]
}

export function startTunnel(opts: TunnelOptions): TunnelHandle {
  const openTunnel = opts.openTunnel ?? defaultOpenTunnel
  const connectLink = opts.connectLink ?? defaultConnectLink
  const connectTarget = opts.connectTarget ?? ((host, port) => netConnect({ host: host.replace(/^\[|\]$/g, ''), port }))
  const tickMs = opts.tickMs ?? 5_000
  const maxSessionMs = opts.maxSessionMs ?? MAX_TUNNEL_SESSION_MS

  let link: Link | null = null
  let stopping: { code: number; message?: string } | null = null
  let lastActivity = Date.now()
  let openStreams = 0
  let openedAt: number | null = null    // when the tunnel first opened; reconnects don't reset it
  let wake: (() => void) | null = null   // interrupts a reconnect wait
  const abort = new AbortController()

  const stop = (code: number, message?: string) => {
    if (stopping) return
    stopping = { code, message }
    abort.abort(new Error('stopped'))
    link?.close(CloseCode.Normal, 'closed')
    wake?.()
  }

  // ── Each stream a run opens ────────────────────────────────────────────────
  const onOpen = (target: OpenTarget, d: OpenDecision) => {
    lastActivity = Date.now()
    opts.approvals.decide(target).then(allowed => {
      if (!allowed) return d.reject('not_allowed')
      const socket = connectTarget(target.host, target.port)
      const timer = setTimeout(() => socket.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), CONNECT_TIMEOUT_MS)
      socket.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        if (err.code === 'ECONNREFUSED') d.reject('connect_refused')
        else d.reject('connect_failed', err.code ?? err.message)
      })
      const start = (conn: Duplex, alpn?: string) => {
        clearTimeout(timer)
        const stream = d.accept(alpn ? { alpn } : {})
        if (!stream) return void conn.destroy()
        openStreams++
        if (opts.verbose) opts.out(`→ ${target.host}:${target.port}${target.tls ? ' (TLS)' : ''}${target.suiteName ? ` (${stripControlChars(target.suiteName)})` : ''}`)
        const touch = () => { lastActivity = Date.now() }
        conn.on('data', touch)
        stream.on('data', touch)
        let closed = false
        const finish = () => {
          if (closed) return
          closed = true
          openStreams--
          touch()
          conn.destroy()
          stream.destroy()
        }
        conn.on('error', finish)
        conn.on('close', finish)
        stream.on('error', finish)
        stream.on('close', finish)
        stream.pipe(conn)
        conn.pipe(stream)
      }
      socket.once('connect', () => {
        socket.removeAllListeners('error')
        if (!target.tls) return start(socket)
        const host = target.host.replace(/^\[|\]$/g, '')
        const ca = opts.ca ?? trustedAuthorities()
        const secure = tls.connect({
          socket,
          host,  // what the certificate must name
          ...(isIP(host) ? {} : { servername: host }),
          ...(target.tls.alpn?.length ? { ALPNProtocols: target.tls.alpn } : {}),
          ...(ca ? { ca } : {}),
        })
        secure.once('error', err => {
          clearTimeout(timer)
          socket.destroy()
          d.reject(isCertificateError(err) ? 'untrusted_certificate' : 'tls_failed', describeTlsError(err))
        })
        secure.once('secureConnect', () => {
          secure.removeAllListeners('error')
          start(secure, secure.alpnProtocol || undefined)
        })
      })
    }, () => d.reject('not_allowed'))
  }

  // ── Sleep and idleness ─────────────────────────────────────────────────────
  let lastTick = Date.now()
  const ticker = setInterval(() => {
    const now = Date.now()
    const slept = now - lastTick > tickMs * 4
    lastTick = now
    if (openedAt !== null && now - openedAt >= maxSessionMs) {
      stop(0, closeReasonText(CloseCode.SessionLimit))
      return
    }
    if (opts.idleMs > 0 && openStreams === 0 && now - lastActivity >= opts.idleMs) {
      const limit = describeDuration(opts.idleMs)
      const why = slept ? `This machine was asleep, and the tunnel had no traffic for over ${limit}` : `No traffic went through the tunnel for ${limit}`
      stop(0, `${why}, so it closed. Start it again with npx @litmuslab/cli tunnel; --idle-timeout changes the limit.`)
      return
    }
    if (slept && link) {
      // Just woke up: the link is almost certainly dead, and waiting for missed pings would take a
      // minute. Drop it and reconnect now; the relay has been holding the tunnel as away.
      link.terminate()
    } else if (slept) {
      wake?.()
    }
  }, tickMs)

  // ── Connect, and reconnect after drops ─────────────────────────────────────
  const waitBeforeRetry = (ms: number) => new Promise<void>(resolve => {
    const t = setTimeout(() => { wake = null; resolve() }, ms)
    wake = () => { clearTimeout(t); wake = null; resolve() }
  })

  const run = async (): Promise<number> => {
    let connectedOnce = false
    let attempt = 0
    let badTokens = 0
    while (!stopping) {
      let ready: ReadyTunnel
      try {
        ready = await openTunnel(opts.api, opts.token, {
          signal: abort.signal,
          onStarting: () => opts.out(connectedOnce ? 'Starting a new LitmusLab relay…' : 'Starting the LitmusLab relay (this takes up to a minute)…'),
        })
        link = await connectLink({
          url: ready.relay.url,
          token: ready.token,
          fingerprint256: ready.relay.fingerprint256,
          // The relay holds this tunnel as away for as long as the CLI would stay open idle
          // (with no idle timeout, as long as a tunnel stays open at all)
          awayHoldMs: opts.idleMs > 0 ? opts.idleMs : MAX_TUNNEL_SESSION_MS,
          onOpen,
        })
      } catch (err) {
        if (stopping) break
        if (err instanceof ApiError && err.status !== undefined && err.status < 500) {
          opts.out(err.message)
          return 1
        }
        if (err instanceof LinkError && err.code === 'pin_mismatch') {
          opts.out(err.message)
          return 1
        }
        if (err instanceof LinkError && err.closeCode === CloseCode.BadToken && ++badTokens < 2) continue
        if (!connectedOnce && attempt === 0) {
          opts.out(`Couldn't open the tunnel: ${err instanceof Error ? err.message : String(err)}`)
          return 1
        }
        const delay = BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]
        opts.out(`Couldn't reach LitmusLab (${err instanceof Error ? err.message : String(err)}). Retrying in ${Math.round(delay / 1000)}s…`)
        await waitBeforeRetry(delay)
        continue
      }

      if (stopping) {
        link.close(CloseCode.Normal, 'closed')
        break
      }
      opts.out(connectedOnce
        ? 'Reconnected.'
        : `Tunnel open. Runs you start in LitmusLab can reach this machine; you'll be asked before each new port.${opts.idleMs ? ` It closes after ${describeDuration(opts.idleMs)} with no traffic.` : ''} Press Ctrl-C to close it.`)
      connectedOnce = true
      openedAt ??= Date.now()
      attempt = 0
      badTokens = 0

      const closed: LinkClose = await link.closed
      link = null
      if (stopping) break
      if (closed.code === CloseCode.Replaced || closed.code === CloseCode.UnsupportedVersion) {
        opts.out(closeReasonText(closed.code))
        return 1
      }
      if (closed.code === CloseCode.SessionLimit) {
        opts.out(closeReasonText(closed.code))
        return 0
      }
      opts.out(closed.code === CloseCode.ShuttingDown
        ? 'The LitmusLab relay restarted. Reconnecting…'
        : 'Lost the connection to LitmusLab. Reconnecting…')
    }
    return stopping?.code ?? 0
  }

  const done = run().then(code => {
    clearInterval(ticker)
    if (stopping?.message) opts.out(stopping.message)
    return code
  }, err => {
    clearInterval(ticker)
    opts.out(`The tunnel stopped: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  })

  return {
    done,
    stop: (reason?: string) => stop(0, reason ?? 'Tunnel closed.'),
  }
}
