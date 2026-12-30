// The text messages that open a link, and the close codes the relay ends one with. Everything
// after the hello is binary frames (see frames.ts).

import { PROTOCOL_VERSION } from './frames'

export interface Hello {
  type: 'hello'
  version: number
  token: string
  // CLI only: how long the relay holds this tunnel as "away" after its link drops without a clean
  // close, so a machine waking from sleep reconnects to the same relay without a cold start. The
  // CLI's own idle timeout. The relay holds it for at most MAX_TUNNEL_SESSION_MS, which is also
  // what 0 means.
  awayHoldMs?: number
}

export interface Welcome { type: 'welcome' }

export function helloMessage(token: string, awayHoldMs?: number): string {
  const hello: Hello = { type: 'hello', version: PROTOCOL_VERSION, token, ...(awayHoldMs !== undefined ? { awayHoldMs } : {}) }
  return JSON.stringify(hello)
}

export function parseHello(text: string): Hello | null {
  let v: unknown
  try { v = JSON.parse(text) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const h = v as Record<string, unknown>
  if (h.type !== 'hello' || typeof h.version !== 'number' || typeof h.token !== 'string') return null
  if (h.awayHoldMs !== undefined && (typeof h.awayHoldMs !== 'number' || h.awayHoldMs < 0 || !Number.isFinite(h.awayHoldMs))) return null
  return h as unknown as Hello
}

export const WELCOME = JSON.stringify({ type: 'welcome' } satisfies Welcome)

// The longest a tunnel stays open, counted by the CLI from when it first opened, across sleeps and
// reconnects. It catches a tunnel left running and forgotten; starting a new one is always allowed.
// The relay also closes any one CLI link this long after its hello, a little later, as a backstop.
export const MAX_TUNNEL_SESSION_MS = 24 * 60 * 60 * 1000

// WebSocket close codes in the private range (4000–4999). 1000 is a clean close: for a CLI, the
// tunnel is over (Ctrl-C, idle timeout); any other close of a CLI link leaves the tunnel away.
export const CloseCode = {
  Normal: 1000,
  BadHello: 4000,
  BadToken: 4001,
  Replaced: 4002,        // a newer tunnel for the same user took this one's place
  UnsupportedVersion: 4003,
  ProtocolError: 4004,
  ShuttingDown: 4005,
  PingTimeout: 4006,
  SessionLimit: 4007,    // open for MAX_TUNNEL_SESSION_MS
} as const

export function closeReasonText(code: number): string {
  switch (code) {
    case CloseCode.BadToken: return 'The relay refused the sign-in token.'
    case CloseCode.Replaced: return 'A newer tunnel for your account replaced this one.'
    case CloseCode.UnsupportedVersion: return 'This version of the CLI is too old for the relay. Update it.'
    case CloseCode.ShuttingDown: return 'The relay is shutting down.'
    case CloseCode.PingTimeout: return 'The connection to the relay stopped answering.'
    case CloseCode.SessionLimit: return 'The tunnel has been open for 24 hours, the longest it stays open, so it closed. Start it again with npx @litmuslab/cli tunnel.'
    default: return `The relay closed the connection (code ${code}).`
  }
}
