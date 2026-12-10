import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  claudeDir,
  homeDir,
  isWsl,
  joinWinShare,
  wslDiscoveryGeneration,
  wslDistro,
  wslHomeDir
} from './platform'
import { wslShareToLinux } from './wslPaths'

/**
 * Profiles — which copy of ADA this launch is, and what it may write outside
 * its own userData folder.
 *
 * The installed app runs the default profile and owns the user's real setup:
 * `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents` and `~/.ada`. Any other
 * launch is a test profile: a run from source (profile `dev`), `ADA_PROFILE=<name>`,
 * or `ADA_USER_DATA=<dir>` (the smoke test). A test profile is isolated unless its
 * "Use my real setup" switch is on, and an isolated profile must never write any
 * of those entries — in the native home, `%USERPROFILE%`, or the WSL Linux home.
 * It keeps its own ADA home (`~/.ada-<name>`, or `ada-home` inside userData)
 * instead, where its hook signal file and Claude settings live.
 *
 * This module is the one place that decides that. Steps 2, 10, 11, 12 and 18
 * extend `REFUSED_HOME_ENTRIES` / `refusedRoots()` as they add places ADA writes
 * (step 12 adds `Documents\ADA backups`). It guards ADA's own writes only: what
 * a Claude or Codex process started in a pane does is up to that process.
 *
 * It imports no `electron`, so the whole decision is unit-testable; `index.ts`
 * resolves the profile and hands the result to `initProfile` at launch.
 */

export const SIGNAL_FILE_NAME = 'ada-hooks.jsonl'
export const PROFILE_SETTINGS_FILE_NAME = 'claude-settings.json'
export const REAL_SETUP_FILE = 'ada-profile.json'
export const DEFAULT_USER_DATA_NAME = 'AI Detachment Alpha'

/** The one list of home entries an isolated profile never writes. Later steps extend it. */
export const REFUSED_HOME_ENTRIES: readonly string[] = [
  '.claude',
  '.claude.json',
  '.codex',
  '.agents',
  '.ada'
]

export type ProfileKind = 'default' | 'named' | 'userData'

export interface ProfileSpec {
  kind: ProfileKind
  /** Safe for file names and labels; '' for the default profile. */
  name: string
  /** What the environment said, untouched: the userData folder is named from it. */
  rawName: string
}

export interface ProfileInit {
  spec: ProfileSpec
  realSetup: boolean
  userDataDir: string
  appData: string
  /** Tests only: stands in for every home folder (native and WSL). */
  home?: string
  /**
   * Tests only: the automount root a Linux process inside WSL reaches the
   * Windows drives through (`/mnt`), or null for "not inside WSL". Left out,
   * it is detected.
   */
  wslMount?: string | null
}

export type HookTarget = { kind: 'home'; segments: string[] } | { kind: 'absolute'; path: string }

const MAX_NAME_LENGTH = 32
const HASH_LENGTH = 6
// Bounds the symlink chase in mayWrite, the way the OS bounds its own (ELOOP).
const MAX_LINK_HOPS = 40
// While WSL mode is on but its home could not be found, how often the refused
// roots may be rebuilt to retry discovery (each retry can cost `wsl.exe`'s 5 s timeout).
const WSL_RETRY_MS = 30_000

// ---------------------------------------------------------------------------
// pure
// ---------------------------------------------------------------------------

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, HASH_LENGTH)
}

function sanitizeName(raw: string): string {
  const trimEdges = (value: string): string => value.replace(/^[.-]+|[.-]+$/g, '')
  return trimEdges(trimEdges(raw.replace(/[^A-Za-z0-9._-]/g, '-')).slice(0, MAX_NAME_LENGTH))
}

const HASHED_SUFFIX_RE = /-[0-9a-f]{6}$/

/**
 * A profile name that is safe in a file name (`~/.ada-<name>`) and a label. A
 * name that had to change gets a hash of the original, so `a b` and `a-b` stay
 * two different profiles rather than silently sharing one home. A safe name
 * that already ends like a hash gets its own too, so no name left as it is can
 * collide with one that was hashed.
 */
export function safeProfileName(raw: string): string {
  const sanitized = sanitizeName(raw)
  if (sanitized !== '' && sanitized === raw && !HASHED_SUFFIX_RE.test(raw)) return raw
  const hash = shortHash(raw)
  return sanitized ? `${sanitized}-${hash}` : `profile-${hash}`
}

/**
 * Which profile this launch is. `ADA_USER_DATA` wins (the smoke test points it at
 * a temp dir); then `ADA_PROFILE`; a run from source defaults to `dev` so
 * experimenting never touches the installed copy.
 */
export function resolveProfile(input: {
  packaged: boolean
  envProfile?: string
  envUserData?: string
}): ProfileSpec {
  if (input.envUserData) {
    const resolved = path.resolve(input.envUserData)
    const base = sanitizeName(path.basename(resolved)) || 'profile'
    return { kind: 'userData', name: `${base}-${shortHash(resolved)}`, rawName: input.envUserData }
  }
  const raw = input.envProfile || (input.packaged ? '' : 'dev')
  if (!raw) return { kind: 'default', name: '', rawName: '' }
  return { kind: 'named', name: safeProfileName(raw), rawName: raw }
}

/**
 * The userData folder a profile owns, or null to leave Electron's own alone. A
 * named profile's folder uses the raw name, exactly as launches before profiles
 * existed named it, so an existing `dev` folder keeps its workspaces.
 */
export function userDataDirFor(
  spec: ProfileSpec,
  appData: string,
  envUserData?: string
): string | null {
  if (spec.kind === 'userData') return path.resolve(envUserData || spec.rawName)
  if (spec.kind === 'named') {
    return path.join(appData, `${DEFAULT_USER_DATA_NAME} (${spec.rawName})`)
  }
  return null
}

type PathForm = 'posix' | 'drive' | 'unc'

interface ParsedPath {
  form: PathForm
  /** '' for POSIX, `c:` for a drive, `server\share` for UNC — compared exactly. */
  root: string
  segments: string[]
  /** A drive reached through the WSL automount (`/mnt/c/…`), where drvfs resolves 8.3 names. */
  mounted?: boolean
}

export interface PathCompareOptions {
  /** Compare POSIX paths case-insensitively, as macOS's default volume does. */
  posixCaseInsensitive?: boolean
  /**
   * Inside WSL, the automount root (`/mnt`): a path under `<mount>/<letter>/` is
   * that Windows drive, so it is read with the Windows rules — case, trailing
   * dots and spaces, streams — as `<letter>:\…`.
   */
  wslMount?: string
}

const UNC_RE = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(.*)$/
const DRIVE_RE = /^([A-Za-z]):(.*)$/
// Win32 device paths: `\\?\C:\x`, `\\.\C:\x` and `\\?\UNC\server\share\x`.
const DEVICE_UNC_RE = /^[\\/]{2}[?.][\\/]UNC[\\/]/i
const DEVICE_RE = /^[\\/]{2}[?.][\\/]/
const ADMIN_SHARE_RE = /^([a-z])\$$/i
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1'])

function stripDevicePrefix(raw: string): string {
  if (DEVICE_UNC_RE.test(raw)) return `\\\\${raw.replace(DEVICE_UNC_RE, '')}`
  return raw.replace(DEVICE_RE, '')
}

// Windows ignores a `:stream` suffix and trailing dots and spaces when it opens
// a segment, so `.claude.json::$DATA` and `.claude.` are `.claude.json` and `.claude`.
function windowsSegment(segment: string): string {
  return segment.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase()
}

function normalizeSegments(
  rest: string,
  separators: RegExp,
  clean: (segment: string) => string
): string[] {
  const segments: string[] = []
  for (const segment of rest.split(separators)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    const cleaned = clean(segment)
    if (cleaned !== '') segments.push(cleaned)
  }
  return segments
}

// `\\wsl$\<distro>` is the legacy name of `\\wsl.localhost\<distro>`: one place.
function canonicalServer(server: string): string {
  const lower = server.toLowerCase()
  return lower === 'wsl$' ? 'wsl.localhost' : lower
}

function parseUnc(server: string, share: string, rest: string): ParsedPath {
  const segments = normalizeSegments(rest, /[\\/]/, windowsSegment)
  const adminShare = ADMIN_SHARE_RE.exec(share)
  if (adminShare && LOCAL_HOSTS.has(server.toLowerCase())) {
    return { form: 'drive', root: `${adminShare[1].toLowerCase()}:`, segments }
  }
  return { form: 'unc', root: `${canonicalServer(server)}\\${share.toLowerCase()}`, segments }
}

function parseAbsolute(raw: string, options: PathCompareOptions): ParsedPath | null {
  const stripped = stripDevicePrefix(raw)
  const unc = UNC_RE.exec(stripped)
  if (unc) return parseUnc(unc[1], unc[2], unc[3])
  const drive = DRIVE_RE.exec(stripped)
  if (drive) {
    return {
      form: 'drive',
      root: `${drive[1].toLowerCase()}:`,
      segments: normalizeSegments(drive[2], /[\\/]/, windowsSegment)
    }
  }
  if (stripped.startsWith('/')) return parsePosix(stripped, options)
  return null
}

// `/mnt/c/Users/Me` → `c:` + `users\me` when `/mnt` is the WSL automount root.
function mountedDrive(segments: string[], mount: string): ParsedPath | null {
  const mountSegments = normalizeSegments(mount, /\//, (segment) => segment)
  const letter = segments[mountSegments.length]
  if (letter === undefined || !/^[a-z]$/i.test(letter)) return null
  if (!mountSegments.every((segment, index) => segments[index] === segment)) return null
  const rest = segments.slice(mountSegments.length + 1).join('/')
  return {
    form: 'drive',
    root: `${letter.toLowerCase()}:`,
    segments: normalizeSegments(rest, /\//, windowsSegment),
    mounted: true
  }
}

function parsePosix(raw: string, options: PathCompareOptions): ParsedPath {
  const segments = normalizeSegments(raw, /\//, (segment) => segment)
  const drive = options.wslMount === undefined ? null : mountedDrive(segments, options.wslMount)
  if (drive) return drive
  if (!options.posixCaseInsensitive) return { form: 'posix', root: '', segments }
  return { form: 'posix', root: '', segments: segments.map((segment) => segment.toLowerCase()) }
}

function parsePath(raw: string, options: PathCompareOptions): ParsedPath {
  const resolved = path.resolve(raw)
  return (
    parseAbsolute(raw, options) ??
    parseAbsolute(resolved, options) ?? {
      form: 'posix',
      root: '',
      segments: normalizeSegments(resolved, /\//, (segment) => segment)
    }
  )
}

function isWithin(target: ParsedPath, root: ParsedPath): boolean {
  if (target.form !== root.form || target.root !== root.root) return false
  if (target.segments.length < root.segments.length) return false
  return root.segments.every((segment, index) => target.segments[index] === segment)
}

/**
 * True when `target` is one of `roots` or lies beneath one. Each path is read in
 * its own form whatever OS this runs on — POSIX case-sensitively unless asked
 * otherwise; drive and UNC paths case-insensitively, with either separator, the
 * device prefixes, local admin shares, trailing dots and spaces and `:stream`
 * suffixes Windows ignores — and whole segments are compared, so `.ada-dev` is
 * not under `.ada`.
 */
export function pathRefused(
  target: string,
  roots: readonly string[],
  options: PathCompareOptions = {}
): boolean {
  const parsedTarget = parsePath(target, options)
  return roots.some((root) => isWithin(parsedTarget, parsePath(root, options)))
}

/**
 * A host path as a shell inside WSL sees it: a `\\wsl…` share path becomes its
 * Linux path, `X:\a\b` becomes `/mnt/x/a/b`. Anything else has no WSL form: null.
 */
export function toWslPath(hostPath: string): string | null {
  if (/^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]/i.test(hostPath)) return wslShareToLinux(hostPath)
  const drive = DRIVE_RE.exec(hostPath)
  if (!drive) return null
  const segments = drive[2].split(/[\\/]/).filter((segment) => segment !== '')
  const tail = segments.length > 0 ? `/${segments.join('/')}` : ''
  return `/mnt/${drive[1].toLowerCase()}${tail}`
}

/** A window title, tray tip or device name, marked with the profile when it is a test one. */
export function labelledName(base: string, profileName: string): string {
  return profileName === '' ? base : `${base} (${profileName})`
}

// ---------------------------------------------------------------------------
// state — uninitialised means the default profile
// ---------------------------------------------------------------------------

let current: ProfileInit | null = null

interface RootsCache {
  /** The WSL state the roots were built from; a different one rebuilds them. */
  key: string
  builtAt: number
  wslHomeMissing: boolean
  /** The automount root when this is a Linux process inside WSL, else null. */
  wslMount: string | null
  roots: string[]
  realRoots: string[] | null
}

let rootsCache: RootsCache | null = null

/** Called once at launch by `index.ts`, before anything reads userData. */
export function initProfile(init: ProfileInit): void {
  current = init
  rootsCache = null
}

/** Run a test under a given profile; `null` puts the default back. */
export function setProfileForTests(init: ProfileInit | null): void {
  current = init
  rootsCache = null
}

/** What this launch is: a test profile is isolated unless "Use my real setup" is on. */
export function profile(): {
  kind: ProfileKind
  name: string
  test: boolean
  realSetup: boolean
  isolated: boolean
} {
  const kind = current?.spec.kind ?? 'default'
  const test = kind !== 'default'
  const realSetup = current?.realSetup ?? false
  return { kind, name: current?.spec.name ?? '', test, realSetup, isolated: test && !realSetup }
}

/** The folders `initProfile` was given, or null before it ran. */
export function profilePaths(): { userDataDir: string; appData: string } | null {
  if (!current) return null
  return { userDataDir: current.userDataDir, appData: current.appData }
}

// ---------------------------------------------------------------------------
// edge (fs, os, ./platform)
// ---------------------------------------------------------------------------

function namedProfileBase(): string | null {
  if (current?.home) return current.home
  if (isWsl()) return wslHomeDir()
  return os.homedir()
}

/**
 * ADA's own home folder for this profile. The default profile's is `~/.ada`; an
 * isolated named profile's is `~/.ada-<name>` in the home its Claude runs in —
 * null when that is the WSL home and it could not be found, never the Windows
 * home in its place; an isolated `ADA_USER_DATA` profile keeps it inside userData.
 */
export function adaHome(): string | null {
  if (!profile().isolated) return path.join(homeDir(), '.ada')
  return isolatedAdaHome()
}

/**
 * The ADA home this test profile uses while it is isolated, whatever "Use my
 * real setup" says now — so Settings can name it while the switch is on. A
 * named profile's is `~/.ada-<name>` (null when its WSL home could not be
 * found), an `ADA_USER_DATA` profile's is `ada-home` inside userData; the
 * default profile has none.
 */
export function isolatedAdaHome(): string | null {
  const { kind, name } = profile()
  if (kind === 'default' || !current) return null
  if (kind === 'userData') return path.join(current.userDataDir, 'ada-home')
  const base = namedProfileBase()
  return base === null ? null : path.join(base, `.ada-${name}`)
}

/** The file the Stop/Notification hooks append to and ADA tails, or null when there is none. */
export function signalFile(): string | null {
  if (!profile().isolated) return path.join(claudeDir(), SIGNAL_FILE_NAME)
  const home = adaHome()
  return home === null ? null : path.join(home, SIGNAL_FILE_NAME)
}

/**
 * Where the installed hook writes, as the hook's shell names it: relative to the
 * home Claude runs in when the signal file lives there, else an absolute path
 * (in WSL mode, its Linux form). Null when there is nowhere safe to write.
 */
export function hookTarget(): HookTarget | null {
  const { kind, name, isolated } = profile()
  if (!isolated) return { kind: 'home', segments: ['.claude', SIGNAL_FILE_NAME] }
  if (kind === 'named') {
    if (adaHome() === null) return null
    return { kind: 'home', segments: [`.ada-${name}`, SIGNAL_FILE_NAME] }
  }
  const hostPath = signalFile()
  if (hostPath === null) return null
  if (!isWsl()) return { kind: 'absolute', path: hostPath }
  const linuxPath = toWslPath(hostPath)
  return linuxPath === null ? null : { kind: 'absolute', path: linuxPath }
}

/** The Claude settings file an isolated profile's panes are started with, or null. */
export function profileSettingsFile(): string | null {
  if (!profile().isolated) return null
  const home = adaHome()
  return home === null ? null : path.join(home, PROFILE_SETTINGS_FILE_NAME)
}

function isWindowsForm(value: string): boolean {
  return DRIVE_RE.test(value) || /^[\\/]{2}/.test(value)
}

// Joined by the home's own form, so a share or drive home on a Linux test host
// still produces a path the guard reads in that form.
function joinHomeEntry(home: string, entry: string): string {
  if (isWindowsForm(home)) return `${home.replace(/[\\/]+$/, '')}\\${entry}`
  return `${home.replace(/\/+$/, '')}/${entry}`
}

function nativeHomes(): string[] {
  const homes = [os.homedir()]
  const userProfile = process.env['USERPROFILE']
  if (userProfile) homes.push(userProfile)
  return homes
}

// `\\wsl.localhost\Ubuntu\home\me` → `\\wsl.localhost\Ubuntu`, or null when the
// share path does not end in its own Linux home.
function wslShareRoot(wslHome: string): string | null {
  const linuxTail = wslShareToLinux(wslHome).replace(/\//g, '\\')
  if (linuxTail === '\\' || !wslHome.toLowerCase().endsWith(linuxTail.toLowerCase())) return null
  return wslHome.slice(0, wslHome.length - linuxTail.length) || null
}

// A Windows process in WSL mode: the Linux home in both spellings, and the
// Windows home as Linux reaches it (`/mnt/c/Users/Me`, also through the share).
function wslModeHomes(wslHome: string | null): string[] {
  const homes = wslHome ? [wslHome, wslShareToLinux(wslHome)] : []
  const shareRoot = wslHome ? wslShareRoot(wslHome) : null
  for (const windowsHome of nativeHomes()) {
    const mounted = toWslPath(windowsHome)
    if (mounted === null) continue
    homes.push(mounted)
    if (shareRoot) homes.push(joinWinShare(shareRoot, mounted))
  }
  return homes
}

function runsInsideWsl(): boolean {
  if (process.platform !== 'linux') return false
  return Boolean(process.env['WSL_DISTRO_NAME']) || /microsoft/i.test(os.release())
}

// WSL's default automount root; a custom `[automount] root` is not read.
const DEFAULT_WSL_MOUNT = '/mnt'

function wslMountRoot(): string | null {
  if (current?.wslMount !== undefined) return current.wslMount
  return runsInsideWsl() ? DEFAULT_WSL_MOUNT : null
}

// A Linux process inside WSL reaches every Windows user's home through the
// automount. This assumes the Windows homes are on drive C:.
function mountedWindowsHomes(mount: string): string[] {
  const users = path.posix.join(mount, 'c', 'Users')
  try {
    return fs.readdirSync(users).map((name) => path.posix.join(users, name))
  } catch {
    return []
  }
}

function refusedHomes(wslHome: string | null, wslMount: string | null): string[] {
  if (current?.home) return [current.home]
  const homes = nativeHomes()
  if (isWsl()) homes.push(...wslModeHomes(wslHome))
  if (wslMount !== null) homes.push(...mountedWindowsHomes(wslMount))
  return [...new Set(homes)]
}

function computeRefusedRoots(wslHome: string | null, wslMount: string | null): string[] {
  return refusedHomes(wslHome, wslMount).flatMap((home) =>
    REFUSED_HOME_ENTRIES.map((entry) => joinHomeEntry(home, entry))
  )
}

// The generation moves whenever discovery succeeds, from whichever caller, so
// the roots rebuild the moment `claudeDir()` can point into the Linux home.
function wslStateKey(): string {
  return JSON.stringify([isWsl(), wslDistro() ?? '', wslDiscoveryGeneration()])
}

// One discovery per build: the roots and "home missing" must come from the same answer.
function lookUpWslHome(): string | null {
  if (current?.home !== undefined || !isWsl()) return null
  return wslHomeDir()
}

function wslRetryDue(cache: RootsCache): boolean {
  return cache.wslHomeMissing && Date.now() - cache.builtAt >= WSL_RETRY_MS
}

/**
 * The refused roots, built once and kept while the WSL state they came from
 * holds — the `/mnt/c/Users` scan and the realpaths cost a noticeable stall over
 * WSL's file bridge, and the hook watcher checks every second. The trade-off: a
 * Windows account created while the app runs is not refused until the next
 * launch. Only a WSL home that could not be found is retried, at most every 30 s.
 */
function cachedRoots(): RootsCache {
  if (rootsCache && rootsCache.key === wslStateKey() && !wslRetryDue(rootsCache)) return rootsCache
  const wslHome = lookUpWslHome()
  const wslMount = wslMountRoot()
  rootsCache = {
    // Read after the lookup, so a lookup that just succeeded does not rebuild again.
    key: wslStateKey(),
    builtAt: Date.now(),
    wslHomeMissing: current?.home === undefined && isWsl() && wslHome === null,
    wslMount,
    roots: computeRefusedRoots(wslHome, wslMount),
    realRoots: null
  }
  return rootsCache
}

/** Every path an isolated profile must not write at or beneath; empty otherwise. */
export function refusedRoots(): string[] {
  if (!profile().isolated) return []
  return [...cachedRoots().roots]
}

// Whether this OS can open `target` at all: Windows opens every spelling; a
// POSIX system has no drive letters. A backslash there is an ordinary filename
// character, so such a path opens — and its symlinks must still be followed.
function hostCanOpen(target: string): boolean {
  if (process.platform === 'win32') return true
  return !DRIVE_RE.test(target)
}

// The spelling this OS actually opens: on Windows a rooted `/x` or `\x` gains
// the current drive; on POSIX `//x/y` (no backslash) is the plain path `/x/y`.
function hostSpelling(target: string): string {
  if (process.platform === 'win32') return path.resolve(target)
  if (!target.includes('\\') && /^\/{2,}/.test(target)) return target.replace(/^\/+/, '/')
  return target
}

// A Windows share spelling. On POSIX `//x/y` with no backslash is the plain
// path `/x/y`, so only a leading pair of separators with a backslash counts.
function isShareForm(value: string): boolean {
  return /^[\\/]{2}/.test(value) && value.includes('\\')
}

// A POSIX-form root on Windows is the WSL Linux spelling: it has no host realpath.
// On POSIX a drive or share root (a test's Windows-form home) has none either;
// any other root opens, backslash or not, so its symlinks are still followed.
function rootHostOpenable(root: string): boolean {
  if (process.platform === 'win32') return !(root.startsWith('/') && !root.startsWith('//'))
  return !DRIVE_RE.test(root) && !isShareForm(root)
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

/**
 * Where a write to `target` would really land: the nearest existing ancestor's
 * realpath with the missing tail put back. A dangling symlink is followed by
 * hand, because writing through one creates the file it points at.
 */
function realWriteTarget(target: string, realpath: (existing: string) => string): string | null {
  let pending = path.resolve(target)
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    let existing = pending
    const tail: string[] = []
    let stats = lstatOrNull(existing)
    while (!stats) {
      const parent = path.dirname(existing)
      if (parent === existing) return null
      tail.unshift(path.basename(existing))
      existing = parent
      stats = lstatOrNull(existing)
    }
    try {
      return path.join(realpath(existing), ...tail)
    } catch {
      if (!stats.isSymbolicLink()) return null
      pending = path.join(path.resolve(path.dirname(existing), fs.readlinkSync(existing)), ...tail)
    }
  }
  return null
}

/**
 * Every real spelling of `target`; errors give none. On Windows the native
 * realpath is added because it expands 8.3 short names (`CLAUDE~1`) the JS one
 * keeps — which cannot be exercised from the Linux test host.
 */
function realWriteTargets(target: string): string[] {
  const realpaths: ((existing: string) => string)[] = [(existing) => fs.realpathSync(existing)]
  if (process.platform === 'win32') realpaths.push((existing) => fs.realpathSync.native(existing))
  return realpaths.flatMap((realpath) => {
    try {
      const real = realWriteTarget(target, realpath)
      return real === null ? [] : [real]
    } catch {
      return []
    }
  })
}

function cachedRealRoots(): string[] {
  const cache = cachedRoots()
  cache.realRoots ??= cache.roots.filter(rootHostOpenable).flatMap(realWriteTargets)
  return cache.realRoots
}

function isWslShare(target: ParsedPath): boolean {
  return target.form === 'unc' && target.root.startsWith('wsl.localhost\\')
}

// `\mnt\<letter>\users\<user>\…` in a WSL share: a Windows home through the automount.
function inShareWindowsHome(segments: string[]): boolean {
  return (
    segments[0] === 'mnt' &&
    /^[a-z]$/.test(segments[1] ?? '') &&
    segments[2] === 'users' &&
    segments.length > 3
  )
}

// Where a WSL share keeps its homes: `\home\<user>\<entry>`, `\root\<entry>`, and
// the Windows homes through the automount, `\mnt\<letter>\users\<user>\<entry>`.
function shareHomeEntryIndex(segments: string[]): number | null {
  if (segments[0] === 'home' && segments.length > 1) return 2
  if (segments[0] === 'root') return 1
  if (inShareWindowsHome(segments)) return 4
  return null
}

/**
 * A real-setup entry in any home of any distro, by shape: `\\wsl.localhost\<any>\
 * home\<any>\<entry>` (or `\\wsl$\…`, or under `\root\`, or a Windows home at
 * `\mnt\<letter>\users\<any>\`) and anything beneath. It holds whether or not
 * the WSL home was found — "Default distro" never finds it, WSL mode off never
 * looks — and also covers every other user and distro.
 */
// Whether a real-setup entry starts at `segments[entryIndex]` (Windows segment rules).
function refusedEntryAt(segments: string[], entryIndex: number): boolean {
  return REFUSED_HOME_ENTRIES.some((entry) =>
    normalizeSegments(entry, /[\\/]/, windowsSegment).every(
      (segment, offset) => segments[entryIndex + offset] === segment
    )
  )
}

function inWslShareHome(target: ParsedPath): boolean {
  if (!isWslShare(target)) return false
  const entryIndex = shareHomeEntryIndex(target.segments)
  if (entryIndex === null) return false
  return refusedEntryAt(target.segments, entryIndex)
}

// Where the user segment of a Windows home sits as WSL reaches it — `<mount>/
// <letter>/users/<here>/`, or `\mnt\<letter>\users\<here>\` in a share — or
// null when `target` is not inside one.
function windowsHomeUserIndex(target: ParsedPath): number | null {
  if (target.mounted) return target.segments[0] === 'users' && target.segments.length > 1 ? 1 : null
  if (isWslShare(target) && inShareWindowsHome(target.segments)) return 3
  return null
}

const SHORT_NAME_RE = /~\d+/

/**
 * An 8.3 short name in a Windows home reached through WSL: `CLAUDE~1` or
 * `CLAUDE~1.JSO` directly under the home, or a real-setup entry (long or short)
 * under a short-named user folder (`SOMEUS~1\.claude`). drvfs resolves short
 * names and Linux realpath keeps the short spelling, so neither can be matched
 * to the long-named refused roots: they are refused by shape, the fail-safe in
 * place of an inode comparison. `SOMEUS~1\proj` stays allowed.
 */
function shortNameInWindowsHome(target: ParsedPath): boolean {
  const userIndex = windowsHomeUserIndex(target)
  if (userIndex === null) return false
  const child = target.segments[userIndex + 1]
  if (child === undefined) return false
  if (SHORT_NAME_RE.test(child)) return true
  return (
    SHORT_NAME_RE.test(target.segments[userIndex]) &&
    refusedEntryAt(target.segments, userIndex + 1)
  )
}

function refusedFor(
  target: string,
  roots: readonly string[],
  options: PathCompareOptions
): boolean {
  if (pathRefused(target, roots, options)) return true
  const parsed = parsePath(target, options)
  return inWslShareHome(parsed) || shortNameInWindowsHome(parsed)
}

/**
 * Whether ADA may write `target` under this profile. Always true for the default
 * profile and with the real setup on; an isolated profile is refused any refused
 * root or anything beneath one, however it is spelled, including through a
 * symlink that points there, any real-setup entry in a WSL share's homes, and
 * an 8.3 short-name spelling of a Windows home's entries reached through WSL.
 *
 * Once the literal check has passed, an error while chasing realpaths allows the
 * write on purpose: a link that cannot be read cannot be followed anywhere.
 */
export function mayWrite(target: string): boolean {
  if (!profile().isolated) return true
  const cache = cachedRoots()
  const options: PathCompareOptions = {
    posixCaseInsensitive: process.platform === 'darwin',
    ...(cache.wslMount === null ? {} : { wslMount: cache.wslMount })
  }
  const roots = cache.roots
  const spelled = hostSpelling(target)
  if (refusedFor(target, roots, options) || refusedFor(spelled, roots, options)) return false
  if (!hostCanOpen(target)) return true
  const realTargets = realWriteTargets(spelled)
  if (realTargets.length === 0) return true
  const allRoots = [...roots, ...cachedRealRoots()]
  return !realTargets.some((real) => refusedFor(real, allRoots, options))
}

/**
 * True when an isolated profile's own userData folder lies in the real setup
 * (`ADA_USER_DATA=~/.claude`, or `ADA_PROFILE` with `../` in it): such a launch
 * must not start at all. Never true for the default profile.
 */
export function userDataRefused(): boolean {
  if (!current || !profile().isolated) return false
  return !mayWrite(current.userDataDir)
}

/** The saved "Use my real setup" choice in a profile's userData; anything unreadable is off. */
export function readRealSetup(userDataDir: string): boolean {
  try {
    const text = fs.readFileSync(path.join(userDataDir, REAL_SETUP_FILE), 'utf8')
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return false
    return (parsed as { useRealSetup?: unknown }).useRealSetup === true
  } catch {
    return false
  }
}

/**
 * Save the "Use my real setup" choice. The next launch reads it, so a
 * half-written file must never exist: temp file, then rename.
 */
export function writeRealSetup(userDataDir: string, on: boolean): void {
  fs.mkdirSync(userDataDir, { recursive: true })
  const file = path.join(userDataDir, REAL_SETUP_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ useRealSetup: on }, null, 2))
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}
