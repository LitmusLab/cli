// Asking LitmusLab for a tunnel: POST /api/tunnels answers "ready" with the relay's address, its
// certificate fingerprint and a 5-minute connect token, or "starting" while a relay boots (30–60 s
// from cold), in which case the CLI polls GET /api/tunnels/:id. The API sits behind a 30-second
// request limit, so it never waits for the relay itself.

export interface ReadyTunnel {
  tunnelId: string
  relay: { url: string; fingerprint256: string }
  token: string
}

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

type TokenSource = (opts?: { forceRefresh?: boolean }) => Promise<string>

interface TunnelAnswer {
  tunnelId?: string
  status?: 'starting' | 'ready'
  pollAfterMs?: number
  relay?: { url: string; fingerprint256: string }
  token?: string
  error?: string
}

// A cold relay takes 30–60 s; give up well after that
const START_TIMEOUT_MS = 3 * 60_000

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true })
})

async function call(api: string, path: string, method: 'GET' | 'POST', token: TokenSource, signal?: AbortSignal): Promise<{ status: number; body: TunnelAnswer; retryAfter?: number }> {
  const send = async (bearer: string) => fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, 'user-agent': `litmuslab-cli/${process.env.LITMUSLAB_CLI_VERSION ?? 'dev'}` },
    signal,
  })
  let res = await send(await token())
  // The saved access token may have been revoked or rotated elsewhere: refresh once and retry
  if (res.status === 401) res = await send(await token({ forceRefresh: true }))
  const body = await res.json().catch(() => ({})) as TunnelAnswer
  const retryAfter = Number(res.headers.get('retry-after')) * 1000 || undefined
  return { status: res.status, body, retryAfter }
}

function failure(status: number, body: TunnelAnswer): ApiError {
  if (status === 401) return new ApiError('LitmusLab no longer accepts this sign-in. Run `npx @litmuslab/cli login` to sign in again.', status)
  if (status === 403) return new ApiError(`LitmusLab refused to open a tunnel: ${body.error ?? 'forbidden'}`, status)
  if (status === 503) return new ApiError("Tunnels aren't available on this LitmusLab server right now.", status)
  return new ApiError(`LitmusLab couldn't open a tunnel (HTTP ${status}${body.error ? `: ${body.error}` : ''}).`, status)
}

/** Asks for a tunnel and waits until its relay is ready. `onStarting` fires once if it has to wait. */
export async function openTunnel(api: string, token: TokenSource, opts: { signal?: AbortSignal; onStarting?: () => void } = {}): Promise<ReadyTunnel> {
  const deadline = Date.now() + START_TIMEOUT_MS
  let { status, body, retryAfter } = await call(api, '/api/tunnels', 'POST', token, opts.signal)
  let announced = false
  for (;;) {
    if ((status === 200 || status === 202) && body.status === 'ready' && body.tunnelId && body.relay && body.token) {
      return { tunnelId: body.tunnelId, relay: body.relay, token: body.token }
    }
    if (status !== 202 || !body.tunnelId) throw failure(status, body)
    if (!announced) {
      announced = true
      opts.onStarting?.()
    }
    if (Date.now() > deadline) throw new ApiError('The LitmusLab relay took too long to start. Try again in a minute.')
    await sleep(body.pollAfterMs ?? retryAfter ?? 2000, opts.signal)
    ;({ status, body, retryAfter } = await call(api, `/api/tunnels/${encodeURIComponent(body.tunnelId)}`, 'GET', token, opts.signal))
  }
}
