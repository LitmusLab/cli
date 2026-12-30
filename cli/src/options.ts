import { isIP } from 'node:net'
import { MAX_TUNNEL_SESSION_MS } from 'litmus-lab-tunnel/protocol/control'

// Parsing what people type: --allow lists and durations, and the key a target is approved under.

/**
 * The name a target is approved under. Every spelling of this machine's localhost (localhost,
 * 127.0.0.1, ::1) is one target, since a dev server reached one way is usually reachable the other;
 * any other host is its own target. Ports always count: two ports are two targets.
 */
export function targetKey(host: string, port: number): string {
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (h === 'localhost' || isLoopbackIp(h)) return `localhost:${port}`
  return isIP(h) === 6 ? `[${h}]:${port}` : `${h}:${port}`
}

function isLoopbackIp(h: string): boolean {
  if (isIP(h) === 4) return h.startsWith('127.')
  if (isIP(h) === 6) return h === '::1' || h === '0:0:0:0:0:0:0:1' || /^::ffff:127\./.test(h)
  return false
}

export class UsageError extends Error {}

/** "5173,3001,staging.corp.internal:443" → target keys. A bare port means localhost. */
export function parseAllow(list: string): string[] {
  return list.split(',').map(s => s.trim()).filter(Boolean).map(entry => {
    const bare = /^\d+$/.test(entry) ? `localhost:${entry}` : entry
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(bare)
    const port = m ? Number(m[2]) : NaN
    if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError(`--allow: "${entry}" isn't a port or host:port (for example 5173 or staging.corp.internal:443)`)
    }
    return targetKey(m[1], port)
  })
}

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** "90s", "30m", "4h", "1d" → milliseconds; "0" → 0 (never). */
export function parseDuration(text: string, flag: string): number {
  const t = text.trim().toLowerCase()
  if (t === '0') return 0
  const m = /^(\d+(?:\.\d+)?)\s*([smhd])$/.exec(t)
  if (!m) throw new UsageError(`${flag}: "${text}" isn't a duration (for example 30m, 4h, or 0 for never)`)
  return Math.round(Number(m[1]) * UNITS[m[2]])
}

/** --idle-timeout: a duration up to 24 hours, the longest a tunnel stays open; 0 → never for inactivity. */
export function parseIdleTimeout(text: string): number {
  const ms = parseDuration(text, '--idle-timeout')
  if (ms > MAX_TUNNEL_SESSION_MS) {
    throw new UsageError(`--idle-timeout: "${text}" is longer than 24h, the longest a tunnel stays open. Use 24h or less, or 0 to close only at 24 hours.`)
  }
  return ms
}

/** 3_600_000 → "1 hour", 5_400_000 → "90 minutes" */
export function describeDuration(ms: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
  if (ms % UNITS.d === 0) return plural(ms / UNITS.d, 'day')
  if (ms % UNITS.h === 0) return plural(ms / UNITS.h, 'hour')
  if (ms % UNITS.m === 0) return plural(ms / UNITS.m, 'minute')
  return plural(Math.round(ms / 1000), 'second')
}
