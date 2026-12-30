// What --help prints: an overview for the CLI, and a page for each command with its options and
// their limits. Kept to 100 columns, and free of anything that changes per run, so tests can check it.

export const DEFAULT_API = 'https://api.litmus-lab.com'
export const DEFAULT_IDLE = '1h'

export const COMMANDS = ['tunnel', 'login', 'logout'] as const
export type Command = typeof COMMANDS[number]

export function isCommand(name: string | undefined): name is Command {
  return (COMMANDS as readonly string[]).includes(name ?? '')
}

const COMMON = `Everything else:
  --api <url>             The LitmusLab API to use (default ${DEFAULT_API},
                          or LITMUSLAB_API_URL)
  -h, --help              Show this help
  -v, --version           Show the version`

export function overview(version: string): string {
  return `LitmusLab CLI ${version}

Usage:
  npx @litmuslab/cli tunnel [options]   Let test runs you start in LitmusLab reach apps on
                                        this machine, and the private hosts your project lists
  npx @litmuslab/cli login              Sign in through the browser
  npx @litmuslab/cli logout             Forget the sign-in on this machine

Installed with npm install -g @litmuslab/cli, the command is litmuslab: litmuslab tunnel.

Run npx @litmuslab/cli <command> --help for a command's options and limits.

${COMMON}
`
}

const PAGES: Record<Command, string> = {
  tunnel: `Usage: npx @litmuslab/cli tunnel [options]

Opens a tunnel from this machine to LitmusLab, so test runs you start can reach apps here:
localhost, and the hosts your project lists in Project Settings → Network → Tunnel hosts (a
staging server only your VPN reaches, say). Every step still runs in LitmusLab's cloud runner.
Nothing listens on this machine: the tunnel is one outbound connection. The first time, it signs
you in through the browser.

Options:
  --allow <list>          Approve these up front, without asking. A comma-separated list of
                          ports on localhost (5173) or host:port pairs (staging.corp.internal:443,
                          10.0.4.12:8080, [fd00::5]:8443). Ports run from 1 to 65535. The flag can
                          be given more than once. With no terminal (in the background, or from a
                          script), anything not listed is refused, not asked about.
                          Example: --allow 5173,3001,staging.corp.internal:443
  --idle-timeout <time>   Close after this long with no traffic through the tunnel. Default
                          ${DEFAULT_IDLE}. A number and a unit, s, m, h or d (90s, 30m, 4h, 1.5h), at most
                          24h. 0 never closes for inactivity. Time asleep counts as no traffic.
  --verbose               Print every connection a run opens

Approving what runs reach:
  The first time a run reaches a port or host, the tunnel rings the bell and asks: y allows it
  for that run, n refuses it for that run, a (always) allows it for every run until the tunnel
  closes. An unanswered question counts as no after 30 seconds. localhost, 127.0.0.1 and ::1 are
  one host; two ports on it are two approvals.

Limits:
  - One tunnel per account. Starting another, here or on another machine, closes this one.
  - A tunnel closes 24 hours after it opens, whatever --idle-timeout says. Start it again to
    carry on.
  - A tunnel survives sleep and network drops: it reconnects on its own, keeping its approvals.
  - Only runs you start reach your tunnel: from the app, a step preview, or through MCP. Runs
    started on a schedule, with an API key or by a Monitor can't, and say why.
  - At most 256 connections through the tunnel at once.

Ctrl-C closes the tunnel; a second Ctrl-C quits at once.

${COMMON}
`,
  login: `Usage: npx @litmuslab/cli login

Signs in through the browser and keeps the sign-in on this machine for 30 days, renewed as you
use it. npx @litmuslab/cli tunnel signs in by itself when it needs to, so this is only needed to
sign in ahead of time. The sign-in can only open tunnels: it can't view or change your projects.

${COMMON}
`,
  logout: `Usage: npx @litmuslab/cli logout

Forgets the sign-in on this machine. The next npx @litmuslab/cli tunnel signs in through the
browser again.

${COMMON}
`,
}

export function commandHelp(command: Command): string {
  return PAGES[command]
}
