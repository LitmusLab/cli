import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { readLogin, saveLogin, type StoredLogin } from './credentials'

// Signing in through the browser (OAuth authorization code with PKCE, RFC 8252): the CLI listens
// on a loopback port it picks, opens LitmusLab's sign-in page, and catches the redirect there. The
// tokens it gets work only on the tunnel routes: they can't read or change anyone's projects.

export const CLIENT_ID = 'litmuslab-cli'
const LOGIN_TIMEOUT_MS = 5 * 60_000
// Refresh a little before the access token runs out, so a request never carries an expired one
const EXPIRY_MARGIN_MS = 60_000

export class AuthError extends Error {}

export interface AuthIo {
  out: (line: string) => void
  openBrowser: (url: string) => void
}

export function openBrowser(url: string): void {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
      : ['xdg-open', [url]]
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch { /* the URL is printed too */ }
}

interface TokenResponse { access_token: string; refresh_token: string; expires_in: number }

async function postToken(api: string, body: Record<string, string>): Promise<TokenResponse | { error: string }> {
  const res = await fetch(`${api}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  })
  const json = await res.json().catch(() => ({})) as Partial<TokenResponse> & { error?: string }
  if (res.ok && json.access_token && json.refresh_token) return json as TokenResponse
  return { error: json.error ?? `HTTP ${res.status}` }
}

function toLogin(t: TokenResponse): StoredLogin {
  return { refreshToken: t.refresh_token, accessToken: t.access_token, accessExpiresAt: Date.now() + t.expires_in * 1000 }
}

const PAGE = (title: string, line: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;line-height:1.5">` +
  `<h1 style="font-size:1.25rem">${title}</h1><p>${line}</p></body>`

/** Signs in through the browser and saves the result. */
export async function login(api: string, io: AuthIo): Promise<StoredLogin> {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(16).toString('base64url')

  let server: Server | undefined
  let redirectUri = ''
  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthError('Sign-in timed out after 5 minutes. Run the command again to retry.')), LOGIN_TIMEOUT_MS)
    const done = (fn: () => void) => { clearTimeout(timer); fn() }
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }
      const error = url.searchParams.get('error')
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('Sign-in failed', 'This sign-in link is not the one the CLI started. Run the command again.'))
        return
      }
      if (error) {
        res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE('Sign-in cancelled', 'The CLI was not signed in. You can close this tab.'))
        done(() => reject(new AuthError(error === 'access_denied' ? 'Sign-in was cancelled in the browser.' : `Sign-in failed: ${error}`)))
        return
      }
      const got = url.searchParams.get('code')
      if (!got) {
        res.writeHead(400).end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE('LitmusLab CLI signed in', 'You can close this tab and go back to your terminal.'))
      done(() => resolve(got))
    })
    server.on('error', err => done(() => reject(err)))
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/callback`
      const authorize = new URL(`${api}/oauth/authorize`)
      for (const [k, v] of Object.entries({
        response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirectUri,
        code_challenge: challenge, code_challenge_method: 'S256', resource: `${api}/api/tunnels`, state,
      })) authorize.searchParams.set(k, v)
      io.out('Opening your browser to sign in to LitmusLab.')
      io.out(`If it doesn't open, go to: ${authorize}`)
      io.openBrowser(authorize.toString())
    })
  }).finally(() => {
    server?.closeAllConnections()
    server?.close()
  })

  const tokens = await postToken(api, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: CLIENT_ID,
    code_verifier: verifier, resource: `${api}/api/tunnels`,
  })
  if ('error' in tokens) throw new AuthError(`Sign-in failed: ${tokens.error}`)
  const stored = toLogin(tokens)
  saveLogin(api, stored)
  return stored
}

/** A fresh login from the refresh token, or null if the server no longer accepts it. */
async function refresh(api: string, current: StoredLogin): Promise<StoredLogin | null> {
  // Another CLI process may have refreshed since this one read the file. Its newer refresh token
  // is the one to use: presenting a rotated-away one would sign out every copy.
  const latest = readLogin(api)
  const refreshToken = latest && latest.refreshToken !== current.refreshToken ? latest.refreshToken : current.refreshToken
  if (latest && latest.refreshToken !== current.refreshToken && latest.accessToken && (latest.accessExpiresAt ?? 0) - EXPIRY_MARGIN_MS > Date.now()) {
    return latest
  }
  const tokens = await postToken(api, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID })
  if ('error' in tokens) {
    if (tokens.error === 'invalid_grant') return null
    throw new AuthError(`Couldn't refresh the sign-in: ${tokens.error}`)
  }
  const stored = toLogin(tokens)
  saveLogin(api, stored)
  return stored
}

/**
 * Hands out access tokens for one server: the saved one while it's good, a refreshed one when it
 * isn't, and a browser sign-in when there's nothing to refresh (only if `interactive`).
 */
export class Session {
  private current: StoredLogin | null

  constructor(private api: string, private io: AuthIo, private interactive: boolean) {
    this.current = readLogin(api)
  }

  async accessToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const c = this.current
    if (c?.accessToken && !opts.forceRefresh && (c.accessExpiresAt ?? 0) - EXPIRY_MARGIN_MS > Date.now()) return c.accessToken
    if (c) {
      const refreshed = await refresh(this.api, c)
      if (refreshed?.accessToken) {
        this.current = refreshed
        return refreshed.accessToken
      }
      this.io.out('Your LitmusLab sign-in has expired.')
    }
    if (!this.interactive) throw new AuthError('Not signed in. Run `npx @litmuslab/cli login` in a terminal first.')
    this.current = await login(this.api, this.io)
    return this.current.accessToken!
  }
}
