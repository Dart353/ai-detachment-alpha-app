import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_USER_DATA_NAME, profilePaths } from './profile'
import { normalizeRelayUrl } from './relay'

/**
 * The relay guard — a test profile must not connect to the relay the installed
 * ADA uses.
 *
 * The relay knows a host by its key and a viewer by the keys it holds; a test
 * profile on the installed ADA's relay would show up on the user's phone beside
 * the real desktop, or watch the real desktop's panes from a copy under test.
 * So before an isolated profile opens either link it reads the installed ADA's
 * settings and compares origins.
 *
 * Only `relay.url` is read: never the installed ADA's key, and nothing read here
 * is ever copied into this profile's settings. It imports no `electron`.
 */

export const INSTALLED_RELAY_ERROR = "This is your installed ADA's relay. A test profile uses a relay of its own."
export const RELAY_CHECK_NOTE = "Could not check this address against your installed ADA's relay."

/** Where the WSL automount puts the Windows users' folders (default `/mnt` root, drive C). */
const WSL_WINDOWS_USERS_DIR = '/mnt/c/Users'
const SETTINGS_FILE_NAME = 'ada-settings.json'
const DEFAULT_TIMEOUT_MS = 2000

/** The installed ADA's relay addresses, and whether every place it could be was read. */
export interface InstalledRelays {
  urls: string[]
  complete: boolean
}

/** Where a settings file sits: beside this profile, or in another Windows user's profile. */
export type SettingsSource = 'appData' | 'windowsUser'

/** The origin `normalizeRelayUrl` gives, with one trailing dot dropped from the host (`x.com.` is `x.com`). */
function comparableOrigin(input: string): string | null {
  const origin = normalizeRelayUrl(input)
  if (!origin) return null
  const url = new URL(origin)
  if (url.hostname.endsWith('.')) url.hostname = url.hostname.slice(0, -1)
  return url.origin
}

/**
 * Pure. True when `url` is the same origin as any installed url, so a trailing
 * slash, a trailing dot on the host, letter case or a missing scheme cannot slip
 * the same relay past the guard. This guards against an accident, not an
 * adversary: `localhost` vs `127.0.0.1`, other IPs for the same server and DNS
 * aliases are deliberately not resolved.
 */
export function isInstalledRelay(url: string, installed: readonly string[]): boolean {
  const origin = comparableOrigin(url)
  if (!origin) return false
  return installed.some((installedUrl) => comparableOrigin(installedUrl) === origin)
}

/**
 * Pure. What a test profile does with `url`: refuse the installed relay, and
 * otherwise connect — saying so when the check could not see everything.
 */
export function relayVerdict(url: string, installed: InstalledRelays): { refuse: boolean; note?: string } {
  if (isInstalledRelay(url, installed.urls)) return { refuse: true }
  return installed.complete ? { refuse: false } : { refuse: false, note: RELAY_CHECK_NOTE }
}

/**
 * Pure. The settings files an installed ADA could keep its relay address in:
 * the default profile's beside this one, and, inside WSL, each Windows user's —
 * the Windows build is the one usually installed there.
 */
export function installedSettingsFiles(env: { appData: string; inWsl: boolean; windowsUsers: string[] }): string[] {
  const files = [path.join(env.appData, DEFAULT_USER_DATA_NAME, SETTINGS_FILE_NAME)]
  if (!env.inWsl) return files
  for (const userName of env.windowsUsers) {
    const roaming = path.posix.join(WSL_WINDOWS_USERS_DIR, userName, 'AppData', 'Roaming')
    files.push(path.posix.join(roaming, DEFAULT_USER_DATA_NAME, SETTINGS_FILE_NAME))
  }
  return files
}

/** A Linux process inside WSL (not the Windows build's WSL mode, which runs on win32). */
function runningInWsl(): boolean {
  if (process.platform !== 'linux') return false
  return Boolean(process.env['WSL_DISTRO_NAME']) || /microsoft/i.test(os.release())
}

/**
 * Pure. Whether a failed read of a settings file just means "no installed ADA
 * there" (the check stays complete) rather than "could not check". A missing
 * file is quiet anywhere. Another Windows account's profile that we may not
 * read (EACCES/EPERM, e.g. `defaultuser0`) is quiet too: it is not ours, and
 * not a copy this one shares a relay with. Every other failure, and any denial
 * beside this profile, makes the check incomplete.
 */
export function isQuietReadError(code: string | undefined, source: SettingsSource): boolean {
  if (code === 'ENOENT' || code === 'ENOTDIR') return true
  return source === 'windowsUser' && (code === 'EACCES' || code === 'EPERM')
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

/**
 * The Windows user names under `/mnt/c/Users`. Assumes the default automount
 * root (`/mnt`) and that Windows is on drive C; elsewhere the listing fails and
 * the read is reported incomplete rather than guessed at.
 */
async function listWindowsUsers(found: InstalledRelays): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(WSL_WINDOWS_USERS_DIR, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    found.complete = false
    return []
  }
}

/** The relay address one settings file holds, if any; see `isQuietReadError` for what a failure means. */
async function readRelayUrl(file: string, source: SettingsSource, found: InstalledRelays): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch (err) {
    // Invalid JSON carries no code, so it is never quiet.
    if (!isQuietReadError(errorCode(err), source)) found.complete = false
    return
  }
  const relay = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['relay'] : undefined
  const url = typeof relay === 'object' && relay !== null ? (relay as Record<string, unknown>)['url'] : undefined
  if (typeof url === 'string' && url.trim()) found.urls.push(url)
}

async function collectInstalledRelays(appData: string, found: InstalledRelays): Promise<void> {
  const inWsl = runningInWsl()
  const windowsUsers = inWsl ? await listWindowsUsers(found) : []
  const files = installedSettingsFiles({ appData, inWsl, windowsUsers })
  // `installedSettingsFiles` puts the default profile's file first; the rest are Windows users'.
  await Promise.all(files.map((file, index) => readRelayUrl(file, index === 0 ? 'appData' : 'windowsUser', found)))
}

/**
 * Edge. The installed ADA's relay addresses, read within `timeoutMs`. Never
 * throws. A missing file, or another Windows user's file we may not read, is
 * simply no installed ADA there. A slow source (a sleeping `/mnt/c`, say), a
 * failed listing of `/mnt/c/Users`, invalid JSON or any other read failure ends
 * with what was found so far and `complete: false`.
 */
export async function readInstalledRelays(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<InstalledRelays> {
  const paths = profilePaths()
  if (!paths) return { urls: [], complete: true }
  const found: InstalledRelays = { urls: [], complete: true }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs)
  })
  const finished = collectInstalledRelays(paths.appData, found).then(
    () => false,
    () => {
      found.complete = false
      return false
    }
  )
  const didTimeOut = await Promise.race([finished, timedOut])
  clearTimeout(timer)
  return { urls: [...found.urls], complete: found.complete && !didTimeOut }
}
