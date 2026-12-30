> This repository is the source of the [`@litmuslab/cli`](https://www.npmjs.com/package/@litmuslab/cli)
> npm package, copied from LitmusLab's own repository on every change, and published from here with
> npm provenance. Pull requests can't be merged here, since the next copy would overwrite them.
> Issues are welcome.

# LitmusLab CLI

Test an app running on your own machine with [LitmusLab](https://litmus-lab.com), without deploying
it first.

```sh
npx @litmuslab/cli tunnel
```

The tunnel lets test runs you start in LitmusLab reach `localhost` on this machine, plus any private
hosts your project lists, such as a staging server only your VPN can reach. Every step still runs in
LitmusLab's cloud runner, so results match your cloud runs.

Nothing listens on your machine. The tunnel is one outbound connection, and the CLI asks you before
a run reaches each new port or host.

The full guide is [Testing a Local App](https://litmus-lab.com/docs/testing-a-local-app).

## Getting started

1. Run `npx @litmuslab/cli tunnel`. The first time, it signs you in through the browser.
2. In LitmusLab, point an environment at your app, for example `http://localhost:5173`.
3. Run a suite or preview a step. When a run first reaches a port, the CLI asks:
   - `y` allows it for that run.
   - `n` refuses it.
   - `a` allows it for every run until the tunnel closes.

To approve ports up front, list them: `npx @litmuslab/cli tunnel --allow 5173,3001`.

To reach a private host, list it under **Project Settings → Network → Tunnel hosts** as `host:port`.
The CLI connects to it from your machine, through your VPN and your company's DNS. For an
`https://` host, the CLI checks its certificate against your machine's trusted certificates, so
company and local development certificates work.

## Commands

| Command | What it does |
| --- | --- |
| `tunnel [options]` | Open the tunnel |
| `login` | Sign in through the browser ahead of time |
| `logout` | Forget the sign-in on this machine |

Run `npx @litmuslab/cli <command> --help` for a command's options and limits. If you install it
with `npm install -g @litmuslab/cli`, the command is `litmuslab`, as in `litmuslab tunnel`.

## Tunnel options

| Option | |
| --- | --- |
| `--allow <list>` | Approve these without asking: ports on localhost (`5173`) or `host:port` pairs, comma-separated. With no terminal (in the background or from a script), anything not listed is refused. |
| `--idle-timeout <time>` | Close after this long with no traffic. Default `1h`, at most `24h`, written like `30m` or `4h`. `0` never closes for inactivity. |
| `--verbose` | Print every connection a run opens. |

## Limits

- One tunnel per account. Starting another, on this machine or another one, closes this one.
- A tunnel closes 24 hours after it opens. Start it again to carry on.
- It survives sleep and network drops. It reconnects on its own and keeps its approvals.
- Only runs you start can reach your tunnel: from the app, a step preview, or through MCP. Runs
  started on a schedule, with an API key or by a Monitor can't.

## Requirements

Node.js 22.15 or newer.

## License

MIT. See [LICENSE](LICENSE).
