import { parseArgs } from 'node:util'
import { Session, AuthError, login, openBrowser } from './auth'
import { forgetLogin } from './credentials'
import { Approvals, terminalAsker } from './approvals'
import { parseAllow, parseIdleTimeout, UsageError } from './options'
import { startTunnel, type TunnelHandle } from './tunnel'
import { DEFAULT_API, DEFAULT_IDLE, overview, commandHelp, isCommand } from './help'

// litmuslab tunnel [--allow 5173,3001] [--idle-timeout 1h]
// litmuslab login | logout
// litmuslab [<command>] --help, litmuslab help [<command>]

const VERSION = process.env.LITMUSLAB_CLI_VERSION ?? 'dev'

const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)

function apiOrigin(flag: string | undefined): string {
  const raw = flag ?? process.env.LITMUSLAB_API_URL ?? DEFAULT_API
  let url: URL
  try { url = new URL(raw) } catch { throw new UsageError(`--api: "${raw}" isn't a URL`) }
  return url.origin
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      allow: { type: 'string', multiple: true },
      'idle-timeout': { type: 'string' },
      verbose: { type: 'boolean' },
      api: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.version) {
    out(VERSION)
    return 0
  }
  const command = positionals[0]
  if (command === 'help') {
    const topic = positionals[1]
    if (topic !== undefined && !isCommand(topic)) throw new UsageError(`Unknown command: ${topic}. Run npx @litmuslab/cli --help.`)
    out(topic ? commandHelp(topic) : overview(VERSION))
    return 0
  }
  if (values.help) {
    if (command !== undefined && !isCommand(command)) throw new UsageError(`Unknown command: ${command}. Run npx @litmuslab/cli --help.`)
    out(command ? commandHelp(command) : overview(VERSION))
    return 0
  }
  if (!command) {
    out(overview(VERSION))
    return 1
  }
  if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}`)

  const api = apiOrigin(values.api)
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)

  switch (command) {
    case 'login':
      await login(api, { out, openBrowser })
      out('Signed in.')
      return 0
    case 'logout':
      out(forgetLogin(api) ? 'Signed out on this machine.' : 'Not signed in.')
      return 0
    case 'tunnel': {
      const allow = (values.allow ?? []).flatMap(parseAllow)
      const idleMs = parseIdleTimeout(values['idle-timeout'] ?? DEFAULT_IDLE)
      const session = new Session(api, { out, openBrowser }, interactive)
      // Signing in first (if needed) keeps the browser step out of the tunnel's own messages
      await session.accessToken()

      // The first Ctrl-C closes the tunnel cleanly; a second one quits at once. (A signal can't
      // arrive before startTunnel returns, so handle is always set when this runs.)
      let interrupts = 0
      const interrupt = () => {
        if (++interrupts > 1) process.exit(130)
        handle.stop()
      }
      const handle: TunnelHandle = startTunnel({
        api,
        token: opts => session.accessToken(opts),
        approvals: new Approvals({ allow, ask: interactive ? terminalAsker(interrupt) : null, out }),
        idleMs,
        out,
        verbose: values.verbose,
      })
      process.on('SIGINT', interrupt)
      process.on('SIGTERM', interrupt)
      return handle.done
    }
    default:
      throw new UsageError(`Unknown command: ${command}. Run npx @litmuslab/cli --help.`)
  }
}

main(process.argv.slice(2)).then(code => process.exit(code), e => {
  const usage = e instanceof UsageError || String((e as { code?: string }).code).startsWith('ERR_PARSE_ARGS')
  err(usage || e instanceof AuthError ? (e as Error).message : `litmuslab: ${(e as Error).message ?? String(e)}`)
  process.exit(usage ? 2 : 1)
})
