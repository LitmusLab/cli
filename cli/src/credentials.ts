import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The CLI's sign-in, kept in the user's config folder and readable only by them. One entry per
// LitmusLab server (the API's origin), so signing in to staging doesn't sign you out of production.

export interface StoredLogin {
  refreshToken: string
  accessToken?: string
  accessExpiresAt?: number  // ms
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LITMUSLAB_CONFIG_DIR) return env.LITMUSLAB_CONFIG_DIR
  if (process.platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'litmuslab')
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'litmuslab')
}

function credentialsFile(): string {
  return join(configDir(), 'credentials.json')
}

function readAll(): Record<string, StoredLogin> {
  try {
    const parsed = JSON.parse(readFileSync(credentialsFile(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeAll(all: Record<string, StoredLogin>): void {
  const dir = configDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = credentialsFile()
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch { /* Windows */ }
}

export function readLogin(api: string): StoredLogin | null {
  const entry = readAll()[api]
  return entry && typeof entry.refreshToken === 'string' ? entry : null
}

export function saveLogin(api: string, login: StoredLogin): void {
  writeAll({ ...readAll(), [api]: login })
}

export function forgetLogin(api: string): boolean {
  const all = readAll()
  if (!all[api]) return false
  delete all[api]
  writeAll(all)
  return true
}
