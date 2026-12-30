import { createInterface } from 'node:readline'
import type { OpenTarget } from 'litmus-lab-tunnel/protocol/frames'
import { stripControlChars } from 'litmus-lab-tunnel/text'
import { targetKey } from './options'

// Who decides what a run may reach on this machine: the person at the terminal. The first time a
// run asks for a port or host, the CLI rings the bell and asks:
//
//   y  allow it for this run
//   n  refuse it for this run
//   a  allow it for every run until the CLI closes
//
// --allow approves targets up front. Without a terminal (in the background or from a script),
// anything not on that list is refused rather than left waiting. A question nobody answers within
// 30 seconds counts as no: a page load won't wait longer than that anyway.

export type Reply = 'y' | 'n' | 'a'

// Asks one question and returns the reply, or null if none came in time
export type Asker = (question: string, timeoutMs: number) => Promise<Reply | null>

export const APPROVAL_TIMEOUT_MS = 30_000

export interface ApprovalOptions {
  allow: Iterable<string>   // target keys from --allow
  ask: Asker | null         // null: no terminal to ask
  out: (line: string) => void
  timeoutMs?: number
}

export class Approvals {
  private always: Set<string>
  private perRun = new Map<string, boolean>()          // "<run>|<target>" → decided
  private pending = new Map<string, Promise<boolean>>()
  private queue: Promise<unknown> = Promise.resolve()  // one question on screen at a time

  constructor(private opts: ApprovalOptions) {
    this.always = new Set(opts.allow)
  }

  async decide(target: OpenTarget): Promise<boolean> {
    if (!isPrintableHost(target.host)) {
      // No real host has these, so it can't be a run reaching an app: never shown, never allowed
      this.opts.out(`Refused a connection for ${runName(target)}: its host isn't a valid name.`)
      return false
    }
    const key = targetKey(target.host, target.port)
    if (this.always.has(key)) return true
    const runKey = `${target.runId ?? ''}|${key}`
    const decided = this.perRun.get(runKey)
    if (decided !== undefined) return decided
    const waiting = this.pending.get(runKey)
    if (waiting) return waiting

    const run = runName(target)
    let decision: Promise<boolean>
    if (!this.opts.ask) {
      this.opts.out(`Refused ${key} for ${run}: it isn't in --allow, and there's no terminal to ask.`)
      decision = Promise.resolve(false)
    } else {
      decision = this.enqueue(() => this.askAbout(key, run))
    }
    this.pending.set(runKey, decision)
    const allowed = await decision
    this.pending.delete(runKey)
    this.perRun.set(runKey, allowed)
    return allowed
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => {})
    return next
  }

  private async askAbout(key: string, run: string): Promise<boolean> {
    // An "always" given while this question waited its turn already answers it
    if (this.always.has(key)) return true
    const timeoutMs = this.opts.timeoutMs ?? APPROVAL_TIMEOUT_MS
    // localhost is on this machine; a project's tunnel host (a VPN-only staging server) is reached through it
    const where = key.startsWith('localhost:') ? 'on this machine' : 'through this machine'
    // The target on a line of its own, after the names, so nothing in a name can crowd it out
    const reply = await this.opts.ask!(`\x07${run} wants to reach\n  ${key} ${where}.\nAllow? [y]es for this run, [n]o, [a]lways: `, timeoutMs)
    if (reply === 'a') {
      this.always.add(key)
      this.opts.out(`Allowed ${key} for every run until the tunnel closes.`)
      return true
    }
    if (reply === 'y') return true
    if (reply === null) {
      this.opts.out(`No answer within ${Math.round(timeoutMs / 1000)} seconds, so ${run} can't reach ${key}. Start the CLI with --allow ${key.replace(/^localhost:/, '')} to skip the question.`)
    }
    return false
  }
}

// Names are text project members wrote, so they're printed only once control characters are out
// (a name could otherwise hide or redraw the question) and at most this long
const MAX_NAME_CHARS = 80

function shown(name: string | undefined): string | undefined {
  const clean = name === undefined ? '' : stripControlChars(name).trim()
  if (!clean) return undefined
  const chars = [...clean]
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS - 1).join('')}…` : clean
}

function runName(target: OpenTarget): string {
  const suite = shown(target.suiteName)
  const project = shown(target.projectName)
  const run = suite ? `Run '${suite}'` : target.runId ? `Run ${shown(target.runId.slice(0, 8))}` : 'A run'
  return project ? `${run} in project '${project}'` : run
}

/** stdin, or a stand-in for it in tests: a terminal can be put in raw mode */
type TerminalInput = NodeJS.ReadableStream & { isTTY?: boolean, setRawMode?: (raw: boolean) => unknown }

function isPrintableHost(host: string): boolean {
  return host.length > 0 && stripControlChars(host) === host && !/\s/.test(host)
}

/**
 * Asks at the terminal. Anything but y, yes, a or always is a no.
 *
 * Only what's typed after a question appears answers it. Between questions stdin keeps flowing and
 * what arrives is thrown away; otherwise a stray "a" and Enter typed earlier (or pasted into the
 * wrong window) would sit in the buffer and approve the next request, unseen.
 *
 * A terminal in its usual line mode holds a line until Enter and only then hands it over, so a key
 * typed without Enter would wait there and turn up in the next answer, once readline switches the
 * terminal to raw mode. So the terminal stays in raw mode the whole time, which hands over every key
 * at once, to be thrown away. Raw mode also stops Ctrl-C from sending a signal, so between questions
 * it's caught here; during one, readline catches it.
 */
export function terminalAsker(
  onInterrupt: () => void,
  input: TerminalInput = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Asker {
  const holdRaw = () => { if (input.isTTY && input.setRawMode) input.setRawMode(true) }
  let asking = false
  input.on('data', (chunk: Buffer | string) => {
    // Between questions: discarded, but for Ctrl-C (readline reads its own copy during one)
    if (!asking && String(chunk).includes('\x03')) onInterrupt()
  })
  holdRaw()
  input.resume()
  return (question, timeoutMs) => new Promise(resolve => {
    asking = true
    const rl = createInterface({ input, output })
    const done = (reply: Reply | null) => {
      clearTimeout(timer)
      rl.close()   // which leaves raw mode and pauses stdin: back to raw, and keep draining
      asking = false
      holdRaw()
      input.resume()
      resolve(reply)
    }
    // While it reads a line, readline catches Ctrl-C itself: pass it on
    rl.on('SIGINT', () => { done('n'); onInterrupt() })
    const timer = setTimeout(() => { output.write('\n'); done(null) }, timeoutMs)
    rl.question(question, answer => {
      const a = answer.trim().toLowerCase()
      done(a === 'y' || a === 'yes' ? 'y' : a === 'a' || a === 'always' ? 'a' : 'n')
    })
  })
}
