import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { shellQuote } from '../shared/shellQuote'
import { isWsl, toHost, winToLinux, wslDistro, wslHomeDir } from './platform'
import { isolatedAdaHome, mayWrite, profile, toWslPath } from './profile'

/**
 * Account folders inside the WSL distro.
 *
 * In WSL mode ADA is a Windows process but Claude Code runs inside the distro,
 * so an extra account's config folder lives there too: `<ADA home>/accounts/claude/<id>`,
 * with the sign-in staging folder beside it as `.mint-<nonce>`. The shared
 * pieces of the WSL `~/.claude` are real Linux symlinks made with `ln -s`
 * inside the distro — never `fs.symlinkSync`, a junction or a copy — and they
 * are checked inside the distro too, because whether Windows reads a Linux
 * link correctly over `\\wsl.localhost` is unproven.
 *
 * Everything is done by one POSIX `sh` script per call, sent on stdin. Paths
 * enter a script only through `shellQuote`, and every write is first cleared
 * by `mayWrite`, so an isolated test profile never touches the real setup.
 * This module handles paths only; no secret ever passes through it.
 */

/** How this module reaches the distro. Injectable: vitest runs on Linux and never has wsl.exe. */
export interface WslBridge {
  distro: string
  /** The Linux $HOME, e.g. /home/tester */
  home: string
  /** Linux path → a path Node's fs can open. */
  toHost(linuxPath: string): string
  /** Host path → the path a shell inside the distro sees, or null. */
  toLinux(hostPath: string): string | null
  /** Run a POSIX sh script inside the distro (script on stdin); returns stdout; throws on a non-zero exit. */
  run(script: string): string
}

export const WSL_MINT_DIR_PREFIX = '.mint-'

/** Something is already at the folder an account was to be moved to; another id may work. */
export class WslFolderExistsError extends Error {
  override name = 'WslFolderExistsError'

  constructor() {
    super('The account folder already exists.')
  }
}

const SHARED_DIRS = ['skills', 'commands', 'agents', 'plugins']
const SHARED_FILES = ['settings.json', 'CLAUDE.md']
const SETTINGS_FILE = 'settings.json'
const DIVERGED_SETTINGS_LINE = `diverged ${SETTINGS_FILE}`
const PRE_SHARE_SUFFIX = '.pre-share'
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const NONCE_RE = /^[0-9a-f]{6,64}$/
const UNSAFE_PATH_CHARS_RE = /[\0\r\n]/
const RUN_TIMEOUT_MS = 15_000
const WRITE_REFUSED_MESSAGE = 'That folder may not be written under this profile.'
const RUN_FAILED_MESSAGE = 'The account folder could not be prepared inside WSL.'
const REFUSED_LINE = 'ada-refused'
const PHYSICAL_LINE_PREFIX = 'physical '
const EXISTS_LINE = 'ada-exists'
const SKIPPED_LINE = 'ada-skipped'
const SHARED_TEMP_SUFFIX = '.ada-tmp'

/**
 * Prints where a path really is: the deepest existing folder resolved with
 * `cd -P` / `pwd -P`, plus the part that does not exist yet.
 */
const PHYSICAL_PATH_FUNCTION = `physical_path() {
  probe=$1
  rest=
  while [ ! -d "$probe" ]; do
    rest="/\${probe##*/}$rest"
    probe=\${probe%/*}
    [ -n "$probe" ] || probe=/
  done
  resolved=$(cd -P -- "$probe" && pwd -P)
  printf '%s\\n' "\${resolved%/}$rest"
}`

/**
 * Refuses a folder that is a link, or that really is in (or is) `~/.claude`.
 * Needs `claude_physical`. A second argument changes what happens first:
 * `new` (exclusive creation) reports anything already at the path as
 * `ada-exists` and stops the script before any other check; `skip-link`
 * prints `ada-skipped` for a link and lets the script go on without it.
 */
const GUARD_PATH_FUNCTION = `guard_path() {
  if [ "$2" = new ] && { [ -e "$1" ] || [ -L "$1" ]; }; then
    echo ${EXISTS_LINE}
    exit 0
  fi
  if [ -L "$1" ]; then
    if [ "$2" = skip-link ]; then
      echo ${SKIPPED_LINE}
      return 0
    fi
    echo ${REFUSED_LINE}
    exit 0
  fi
  physical=$(physical_path "$1")
  case "$physical/" in
    "$claude_physical"/*)
      echo ${REFUSED_LINE}
      exit 0
      ;;
  esac
  printf '${PHYSICAL_LINE_PREFIX}%s\\n' "$physical"
}`

/**
 * Links one shared piece into an account folder. Arguments: the shared
 * source, the link's path, `dir` or `file`, and the piece's name. Reads the
 * global `mode` (`adopt` or `heal`). Prints `diverged settings.json` when a
 * real settings file sits where the link belongs in heal mode.
 */
const SHARE_PIECE_FUNCTION = `share_piece() {
  shared=$1
  link=$2
  kind=$3
  name=$4
  if [ "$kind" = dir ]; then
    [ -d "$shared" ] || return 0
  else
    [ -f "$shared" ] || return 0
  fi
  if [ -L "$link" ]; then
    if [ "$(readlink "$link")" = "$shared" ]; then
      return 0
    fi
    rm -f "$link"
    ln -s "$shared" "$link"
  elif [ ! -e "$link" ]; then
    ln -s "$shared" "$link"
  elif [ "$mode" = adopt ]; then
    if [ ! -e "$link${PRE_SHARE_SUFFIX}" ] && [ ! -L "$link${PRE_SHARE_SUFFIX}" ]; then
      mv "$link" "$link${PRE_SHARE_SUFFIX}"
      ln -s "$shared" "$link"
    fi
  elif [ "$kind" = file ] && [ "$name" = ${SETTINGS_FILE} ]; then
    echo '${DIVERGED_SETTINGS_LINE}'
  fi
}`

// ---------------------------------------------------------------------------
// the bridge
// ---------------------------------------------------------------------------

let bridgeOverride: WslBridge | null | undefined = undefined

/** Tests: a fake bridge, `null` for "WSL mode on but the distro cannot be reached", `undefined` to restore the real one. */
export function setWslBridgeForTests(bridge: WslBridge | null | undefined): void {
  bridgeOverride = bridge
}

/** True when account folders belong in the distro: WSL mode is on (or a test override is set, even null). */
export function wslAccountsWanted(): boolean {
  return bridgeOverride !== undefined || isWsl()
}

function runInDistro(distro: string, script: string): string {
  return execFileSync('wsl.exe', ['-d', distro, '-e', 'sh', '-s'], {
    input: script,
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
    windowsHide: true
  })
}

/** The bridge, or null when WSL mode is off, no distro is chosen or its home could not be found. */
export function wslBridge(): WslBridge | null {
  if (bridgeOverride !== undefined) return bridgeOverride
  if (!isWsl()) return null
  const distro = wslDistro()
  if (!distro) return null
  // Never the Windows home in its place: no Linux home, no bridge.
  const shareHome = wslHomeDir()
  if (shareHome === null) return null
  return {
    distro,
    home: winToLinux(shareHome),
    toHost,
    toLinux: toWslPath,
    run: (script) => runInDistro(distro, script)
  }
}

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

/**
 * The Linux path of this profile's ADA home. Built from the bridge's home, not
 * `adaHome()`: off Windows that would answer the machine's real home.
 */
export function wslAdaHome(bridge: WslBridge): string | null {
  const { kind, name, isolated } = profile()
  if (!isolated) return path.posix.join(bridge.home, '.ada')
  if (kind === 'named') return path.posix.join(bridge.home, `.ada-${name}`)
  const hostHome = isolatedAdaHome()
  return hostHome === null ? null : bridge.toLinux(hostHome)
}

export function wslAccountsRoot(bridge: WslBridge): string | null {
  const adaHome = wslAdaHome(bridge)
  return adaHome === null ? null : path.posix.join(adaHome, 'accounts', 'claude')
}

export function wslClaudeDir(bridge: WslBridge): string {
  return path.posix.join(bridge.home, '.claude')
}

/** Names in the accounts root, read over the share: only used as "taken" names and to find staging folders. */
export function wslRootNames(bridge: WslBridge): string[] {
  const root = wslAccountsRoot(bridge)
  if (root === null) return []
  try {
    return fs.readdirSync(bridge.toHost(root))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// guards
// ---------------------------------------------------------------------------

function isWritable(bridge: WslBridge, linuxPath: string): boolean {
  return (
    path.posix.isAbsolute(linuxPath) &&
    !UNSAFE_PATH_CHARS_RE.test(linuxPath) &&
    mayWrite(bridge.toHost(linuxPath))
  )
}

function assertWritable(bridge: WslBridge, linuxPath: string): void {
  if (!isWritable(bridge, linuxPath)) throw new Error(WRITE_REFUSED_MESSAGE)
}

/** Whether anything, a link included, is at the path as this process sees it. */
function presentOnHost(bridge: WslBridge, linuxPath: string): boolean {
  try {
    fs.lstatSync(bridge.toHost(linuxPath))
    return true
  } catch {
    return false
  }
}

function requireRoot(bridge: WslBridge): string {
  const root = wslAccountsRoot(bridge)
  if (root === null) throw new Error('The accounts folder in WSL could not be found.')
  return root
}

function isDirectChild(root: string, childPath: string): boolean {
  const name = path.posix.basename(childPath)
  return path.posix.dirname(childPath) === root && name !== '' && name !== '.' && name !== '..'
}

function isStagingName(name: string): boolean {
  return (
    name.startsWith(WSL_MINT_DIR_PREFIX) &&
    name.length > WSL_MINT_DIR_PREFIX.length &&
    !name.includes('/') &&
    !UNSAFE_PATH_CHARS_RE.test(name)
  )
}

/**
 * Shell lines that refuse before any write: a folder that is itself a link,
 * or one whose physical path (resolved inside the distro, where links are
 * real) is or lies under the physical `~/.claude`. A refusal prints
 * `ada-refused` and stops the script cleanly; otherwise each folder's
 * physical path is printed as `physical <path>`. A symlinked parent such as
 * `/home` is fine: only where the folder really is matters.
 */
function guardLines(claudeDir: string, linuxPaths: string[], flags: GuardFlags): string[] {
  return [
    PHYSICAL_PATH_FUNCTION,
    `claude_physical=$(physical_path ${shellQuote(claudeDir)})`,
    GUARD_PATH_FUNCTION,
    ...linuxPaths.map((linuxPath) => {
      const flag = flags[linuxPath]
      return `guard_path ${shellQuote(linuxPath)}${flag ? ` ${flag}` : ''}`
    })
  ]
}

/** Per path: `new` for exclusive creation, `skip-link` to leave a link alone, not refuse. */
type GuardFlags = Partial<Record<string, 'new' | 'skip-link'>>

function outputLines(output: string): string[] {
  return output.split('\n')
}

/** Run a script; a failure is rethrown without the child's stderr, which carries paths. */
function runChecked(bridge: WslBridge, script: string): string {
  try {
    return bridge.run(script)
  } catch {
    throw new Error(RUN_FAILED_MESSAGE)
  }
}

/**
 * An isolated profile also asks `mayWrite` about the physical paths: its
 * realpath chase cannot be trusted over the Windows share, so a `~/.ada-<name>`
 * that links into `~/.ada` is only caught by resolving it inside the distro.
 */
/** Returns true when a `new` path turned out to exist already; nothing was checked past it. */
function assertPhysicalPathsWritable(
  bridge: WslBridge,
  linuxPaths: string[],
  flags: GuardFlags
): boolean {
  const script = ['set -e', ...guardLines(wslClaudeDir(bridge), linuxPaths, flags), ''].join(
    '\n'
  )
  const lines = outputLines(runChecked(bridge, script))
  if (lines.includes(EXISTS_LINE)) return true
  if (lines.includes(REFUSED_LINE)) throw new Error(WRITE_REFUSED_MESSAGE)
  const skipped = lines.filter((line) => line === SKIPPED_LINE).length
  const physicalPaths = lines
    .filter((line) => line.startsWith(PHYSICAL_LINE_PREFIX))
    .map((line) => line.slice(PHYSICAL_LINE_PREFIX.length))
  const allWritable =
    physicalPaths.length + skipped === linuxPaths.length &&
    physicalPaths.every((physicalPath) => mayWrite(bridge.toHost(physicalPath)))
  if (!allWritable) throw new Error(WRITE_REFUSED_MESSAGE)
  return false
}

/**
 * Run a writing script behind the guard for `linuxPaths`. The guard sits at
 * the top of the same script, so the common case costs one `wsl.exe` call; an
 * isolated profile pays one more so Node can check the physical paths first.
 */
function runGuarded(
  bridge: WslBridge,
  linuxPaths: string[],
  body: string[],
  flags: GuardFlags = {}
): string {
  // Exclusive creation reports "already there" before any refusal, so the
  // caller can move on to another name; the script checks again inside.
  const newPaths = linuxPaths.filter((linuxPath) => flags[linuxPath] === 'new')
  if (newPaths.some((linuxPath) => presentOnHost(bridge, linuxPath))) return `${EXISTS_LINE}\n`
  for (const linuxPath of linuxPaths) assertWritable(bridge, linuxPath)
  if (profile().isolated && assertPhysicalPathsWritable(bridge, linuxPaths, flags)) {
    return `${EXISTS_LINE}\n`
  }
  const guard = guardLines(wslClaudeDir(bridge), linuxPaths, flags)
  const script = ['set -e', ...guard, ...body, ''].join('\n')
  const output = runChecked(bridge, script)
  if (outputLines(output).includes(REFUSED_LINE)) throw new Error(WRITE_REFUSED_MESSAGE)
  return output
}

// ---------------------------------------------------------------------------
// account folders
// ---------------------------------------------------------------------------

function sharePieceCalls(claudeDir: string, accountDir: string): string[] {
  const pieces = [
    ...SHARED_DIRS.map((name) => ({ name, kind: 'dir' })),
    ...SHARED_FILES.map((name) => ({ name, kind: 'file' }))
  ]
  return pieces.map(({ name, kind }) => {
    const shared = shellQuote(path.posix.join(claudeDir, name))
    const link = shellQuote(path.posix.join(accountDir, name))
    return `share_piece ${shared} ${link} ${kind} ${name}`
  })
}

function ensureLines(claudeDir: string, accountDir: string, mode: 'adopt' | 'heal'): string[] {
  return [
    `mode=${mode}`,
    SHARE_PIECE_FUNCTION,
    `mkdir -p -m 700 ${shellQuote(accountDir)}`,
    ...sharePieceCalls(claudeDir, accountDir)
  ]
}

// Only a real file is copied: one that has meanwhile become a link (another
// ADA healing the same account) may point at the shared file, and redirecting
// into the shared file would empty it before reading. The copy goes through a
// temp file beside the shared one, and the final redirect writes through the
// shared file, so a user whose settings file is itself a link keeps that link.
function writeBackLines(shared: string, link: string): string[] {
  const quotedShared = shellQuote(shared)
  const quotedLink = shellQuote(link)
  const quotedTemp = shellQuote(`${shared}${SHARED_TEMP_SUFFIX}`)
  return [
    `if [ -f ${quotedLink} ] && [ ! -L ${quotedLink} ]; then`,
    `  if cat ${quotedLink} > ${quotedTemp} && cat ${quotedTemp} > ${quotedShared}; then`,
    `    rm -f ${quotedTemp}`,
    '  else',
    `    rm -f ${quotedTemp}`,
    '    exit 1',
    '  fi',
    `  rm -f ${quotedLink} && ln -s ${quotedShared} ${quotedLink}`,
    'fi'
  ]
}

function quarantineLines(shared: string, link: string): string[] {
  const preShare = shellQuote(`${link}${PRE_SHARE_SUFFIX}`)
  return [
    `if [ ! -e ${preShare} ] && [ ! -L ${preShare} ]; then`,
    `  mv ${shellQuote(link)} ${preShare} && ln -s ${shellQuote(shared)} ${shellQuote(link)}`,
    'fi'
  ]
}

function readsAsJson(bridge: WslBridge, linuxPath: string): boolean {
  try {
    JSON.parse(runChecked(bridge, `cat ${shellQuote(linuxPath)}\n`))
    return true
  } catch {
    return false
  }
}

/**
 * A real `settings.json` in the account folder: propagate it back into the
 * shared source and relink, or quarantine it when it is not JSON or cannot be
 * read. A test profile that may not write the shared source keeps the
 * diverged copy as it is, and so does any failure here — mirroring
 * `ensureSharedUserPieces` in `accounts.ts`.
 */
function healDivergedSettings(bridge: WslBridge, accountDir: string): void {
  const shared = path.posix.join(wslClaudeDir(bridge), SETTINGS_FILE)
  const link = path.posix.join(accountDir, SETTINGS_FILE)
  if (!mayWrite(bridge.toHost(shared))) return
  try {
    const body = readsAsJson(bridge, link) ? writeBackLines(shared, link) : quarantineLines(shared, link)
    runGuarded(bridge, [accountDir], body)
  } catch {
    // A failed write-back leaves the diverged copy in place; the account still runs.
  }
}

/**
 * Create an account folder in the distro (mode 700) and link the shared
 * pieces of the WSL `~/.claude` into it. `adopt` moves a real piece that is in
 * the way to `<name>.pre-share`; `heal` leaves it, except a diverged
 * `settings.json`, which is written back to the shared source and relinked.
 */
export function ensureWslAccountDir(bridge: WslBridge, dir: string, mode: 'adopt' | 'heal'): void {
  const root = requireRoot(bridge)
  if (!isDirectChild(root, dir)) throw new Error(WRITE_REFUSED_MESSAGE)
  const output = runGuarded(bridge, [dir], ensureLines(wslClaudeDir(bridge), dir, mode))
  if (outputLines(output).includes(DIVERGED_SETTINGS_LINE)) healDivergedSettings(bridge, dir)
}

// Plain `mkdir` for the folder itself, so one created after the check fails too.
function createLines(root: string, dir: string): string[] {
  const quotedDir = shellQuote(dir)
  return [
    `mkdir -p ${shellQuote(root)}`,
    `if [ -e ${quotedDir} ] || [ -L ${quotedDir} ]; then`,
    `  echo ${EXISTS_LINE}`,
    '  exit 0',
    'fi',
    `if ! mkdir -m 700 ${quotedDir} 2>/dev/null; then`,
    `  if [ -e ${quotedDir} ] || [ -L ${quotedDir} ]; then`,
    `    echo ${EXISTS_LINE}`,
    '    exit 0',
    '  fi',
    '  exit 1',
    'fi'
  ]
}

/** Create an account folder that must not exist yet (mode 700). False when something is already at that path. */
export function createWslAccountDir(bridge: WslBridge, dir: string): boolean {
  const root = requireRoot(bridge)
  if (!isDirectChild(root, dir)) throw new Error(WRITE_REFUSED_MESSAGE)
  const output = runGuarded(bridge, [dir], createLines(root, dir), { [dir]: 'new' })
  return !outputLines(output).includes(EXISTS_LINE)
}

// ---------------------------------------------------------------------------
// sign-in staging folders
// ---------------------------------------------------------------------------

/** Create `<root>/.mint-<nonce>` (mode 700) and return its Linux path. */
export function createWslStagingDir(bridge: WslBridge, nonce: string): string {
  if (!NONCE_RE.test(nonce)) throw new Error('That sign-in folder name is not valid.')
  const stagingDir = path.posix.join(requireRoot(bridge), `${WSL_MINT_DIR_PREFIX}${nonce}`)
  runGuarded(bridge, [stagingDir], [`mkdir -p -m 700 ${shellQuote(stagingDir)}`])
  return stagingDir
}

// `mv -T`: a target that appears after the check cannot swallow the staging
// folder. BusyBox's `mv` has no `-T`; there, plain `mv` runs only while the
// target is still absent.
function adoptLines(stagingDir: string, target: string): string[] {
  const quotedStaging = shellQuote(stagingDir)
  const quotedTarget = shellQuote(target)
  const targetPresent = `[ -e ${quotedTarget} ] || [ -L ${quotedTarget} ]`
  return [
    `if ${targetPresent}; then`,
    `  echo ${EXISTS_LINE}`,
    '  exit 0',
    'fi',
    `if ! mv -T ${quotedStaging} ${quotedTarget} 2>/dev/null; then`,
    `  if ${targetPresent}; then`,
    `    echo ${EXISTS_LINE}`,
    '    exit 0',
    '  fi',
    `  mv ${quotedStaging} ${quotedTarget}`,
    'fi'
  ]
}

/**
 * Move a staging folder into place as account `id`. Throws `WslFolderExistsError`
 * when something is already at that path, so the caller can try another id.
 */
export function adoptWslStagingDir(bridge: WslBridge, stagingDir: string, id: string): string {
  const root = requireRoot(bridge)
  const stagingName = path.posix.basename(stagingDir)
  if (!isDirectChild(root, stagingDir) || !isStagingName(stagingName)) {
    throw new Error('Only a sign-in folder ADA created may become an account folder.')
  }
  if (!ACCOUNT_ID_RE.test(id)) throw new Error('That account id is not valid.')
  const target = path.posix.join(root, id)
  const output = runGuarded(bridge, [stagingDir, target], adoptLines(stagingDir, target), {
    [target]: 'new'
  })
  if (outputLines(output).includes(EXISTS_LINE)) throw new WslFolderExistsError()
  return target
}

/**
 * Delete staging folders by name. Names that are not `.mint-…` or contain `/`
 * are skipped, never removed; so is a name that is a link, without stopping
 * the others.
 */
export function removeWslStagingDirs(bridge: WslBridge, names: string[]): void {
  const root = wslAccountsRoot(bridge)
  if (root === null) return
  // A name this profile may not write (a link into the real setup, say) is
  // left on disk without stopping the others.
  const stagingDirs = names
    .filter(isStagingName)
    .map((name) => path.posix.join(root, name))
    .filter((stagingDir) => isWritable(bridge, stagingDir))
  if (stagingDirs.length === 0) return
  const skipLinks: GuardFlags = Object.fromEntries(
    stagingDirs.map((stagingDir) => [stagingDir, 'skip-link'])
  )
  const removals = stagingDirs.map(
    (stagingDir) => `[ -L ${shellQuote(stagingDir)} ] || rm -rf -- ${shellQuote(stagingDir)}`
  )
  runGuarded(bridge, stagingDirs, removals, skipLinks)
}
