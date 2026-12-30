import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { login, Session, AuthError, CLIENT_ID } from '../src/auth'
import { openTunnel, ApiError } from '../src/api'
import { readLogin } from '../src/credentials'

// Signing in and opening a tunnel against a stand-in for the LitmusLab API, which checks what the
// real one checks: the registered client, a loopback redirect with a port, PKCE, the resource, and
// refresh-token rotation.

let server: Server
let api = ''
let configDir = ''

const state = {
  challenge: '', redirectUri: '', codes: 0,
  access: new Set<string>(), refresh: '', issued: 0,
  // /api/tunnels behaviour
  startingPolls: 0, polls: 0, tunnelStatus: 200, posts: 0,
}

function issue() {
  state.issued++
  const access = `access-${state.issued}`
  state.refresh = `refresh-${state.issued}`
  state.access.add(access)
  return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: state.refresh }
}

before(async () => {
  configDir = mkdtempSync(join(tmpdir(), 'litmuslab-cli-test-'))
  process.env.LITMUSLAB_CONFIG_DIR = configDir
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x')
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      const q = Object.fromEntries(url.searchParams)
      const ok = q.client_id === CLIENT_ID && /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(q.redirect_uri) &&
        q.response_type === 'code' && q.code_challenge_method === 'S256' && q.resource === `${api}/api/tunnels` && q.state
      if (!ok) return json(400, { error: 'invalid_request' })
      state.challenge = q.code_challenge
      state.redirectUri = q.redirect_uri
      res.writeHead(302, { location: `${q.redirect_uri}?code=code-${++state.codes}&state=${encodeURIComponent(q.state)}` }).end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      let raw = ''
      for await (const c of req) raw += c
      const b = Object.fromEntries(new URLSearchParams(raw))
      if (b.client_id !== CLIENT_ID) return json(400, { error: 'invalid_client' })
      if (b.grant_type === 'authorization_code') {
        const pkce = createHash('sha256').update(b.code_verifier ?? '').digest('base64url') === state.challenge
        if (!pkce || b.redirect_uri !== state.redirectUri || b.resource !== `${api}/api/tunnels`) return json(400, { error: 'invalid_grant' })
        return json(200, issue())
      }
      if (b.grant_type === 'refresh_token') {
        if (b.refresh_token !== state.refresh) return json(400, { error: 'invalid_grant' })
        return json(200, issue())
      }
      return json(400, { error: 'unsupported_grant_type' })
    }
    if (url.pathname.startsWith('/api/tunnels')) {
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '')
      if (!state.access.has(bearer)) return json(401, { error: 'Invalid or expired access token' })
      if (state.tunnelStatus !== 200) return json(state.tunnelStatus, { error: 'nope' })
      if (req.method === 'POST') state.posts++
      else state.polls++
      if (state.polls < state.startingPolls) return json(202, { tunnelId: 't-1', status: 'starting', pollAfterMs: 5 })
      return json(200, { tunnelId: 't-1', status: 'ready', relay: { url: 'wss://203.0.113.9:443', fingerprint256: 'AB:CD' }, token: 'connect-token', tokenExpiresAt: 'x' })
    }
    json(404, {})
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => {
  server.close()
  rmSync(configDir, { recursive: true, force: true })
})

beforeEach(() => {
  Object.assign(state, { startingPolls: 0, polls: 0, tunnelStatus: 200, posts: 0 })
})

// The person's browser: follows LitmusLab's redirect back to the CLI's loopback port
const browser = (url: string) => {
  void fetch(url, { redirect: 'manual' }).then(r => fetch(r.headers.get('location')!))
}

describe('signing in', () => {
  it('signs in through the browser with PKCE and saves the sign-in for this server only', async () => {
    const lines: string[] = []
    const stored = await login(api, { out: l => lines.push(l), openBrowser: browser })
    assert.equal(stored.accessToken, `access-${state.issued}`)
    assert.match(lines[1], /^If it doesn't open, go to: http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?/)
    assert.deepEqual(readLogin(api)?.refreshToken, state.refresh)
    assert.equal(readLogin('https://api.litmus-lab.com'), null)
    const file = join(configDir, 'credentials.json')
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.ok(!readFileSync(file, 'utf8').includes('code-'), 'no authorization code is kept')
  })

  it('refreshes an expired access token, and when forced', async () => {
    await login(api, { out: () => {}, openBrowser: browser })
    const session = new Session(api, { out: () => {}, openBrowser: () => assert.fail('no browser needed') }, false)
    const first = await session.accessToken()
    const forced = await session.accessToken({ forceRefresh: true })
    assert.notEqual(forced, first)
    assert.equal(readLogin(api)?.accessToken, forced)
  })

  it('without a terminal, says to sign in instead of opening a browser', async () => {
    await login(api, { out: () => {}, openBrowser: browser })
    state.refresh = 'rotated-elsewhere'
    const lines: string[] = []
    const session = new Session(api, { out: l => lines.push(l), openBrowser: () => assert.fail('no browser') }, false)
    await assert.rejects(session.accessToken({ forceRefresh: true }), AuthError)
    assert.deepEqual(lines, ['Your LitmusLab sign-in has expired.'])
  })
})

describe('opening a tunnel', () => {
  const tokenFor = async () => {
    await login(api, { out: () => {}, openBrowser: browser })
    const session = new Session(api, { out: () => {}, openBrowser: browser }, false)
    return (o?: { forceRefresh?: boolean }) => session.accessToken(o)
  }

  it('returns the relay at once when one is running', async () => {
    const t = await openTunnel(api, await tokenFor())
    assert.deepEqual(t, { tunnelId: 't-1', relay: { url: 'wss://203.0.113.9:443', fingerprint256: 'AB:CD' }, token: 'connect-token' })
  })

  it('polls while the relay starts, saying so once', async () => {
    state.startingPolls = 3
    let starting = 0
    const t = await openTunnel(api, await tokenFor(), { onStarting: () => starting++ })
    assert.equal(t.token, 'connect-token')
    assert.equal(starting, 1)
    assert.equal(state.polls, 3)
  })

  it('refreshes once when the access token is refused', async () => {
    const token = await tokenFor()
    state.access.clear()
    const t = await openTunnel(api, token)
    assert.equal(t.tunnelId, 't-1')
  })

  it('explains a refusal', async () => {
    state.tunnelStatus = 503
    await assert.rejects(openTunnel(api, await tokenFor()), (e: unknown) => e instanceof ApiError && e.status === 503 && /aren't available/.test(e.message))
  })
})
