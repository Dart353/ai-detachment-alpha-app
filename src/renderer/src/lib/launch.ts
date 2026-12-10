/**
 * The command line a pane spawns with. Pure string assembly — the caller hands
 * it to the PTY.
 *
 * `undefined` means "no command": a `terminal` pane gets a plain login shell and
 * a `viewer` pane has no process at all.
 *
 * Everything interpolated here is typed into a shell, so the two values that can
 * come from outside the app — the session id read off a transcript and the ssh
 * host read from ~/.ssh/config — must look like what they claim to be before
 * they are woven in. A value that does not is left out rather than quoted: a
 * resume flag is optional, and a host that cannot be trusted is no launch. The
 * one path woven in — a test profile's settings file — is always quoted, since
 * any folder name is a legal one, and quoted for the shell the pane runs.
 */
import { EFFORTS, MODEL_RE } from '../../../shared/relayProtocol'
import type { Pane } from '../../../shared/types'
import { shellQuote } from '../../../shared/shellQuote'

/** A Claude transcript uuid: hex and dashes, long enough to be one. */
const SESSION_ID_RE = /^[0-9a-fA-F-]{8,}$/
/** An ssh host alias / user@host[:port] as ssh_config spells them. */
const SSH_HOST_RE = /^[A-Za-z0-9._@:-]+$/
/** PowerShell reads all of these as a single quote, so each one is doubled inside '…'. */
const POWERSHELL_SINGLE_QUOTES_RE = /['\u2018\u2019\u201A\u201B]/g
/** A Terminal setting that names Windows PowerShell or PowerShell 7, with or without a folder. */
const POWERSHELL_PATH_RE = /(^|[\\/])(powershell|pwsh)(\.exe)?$/i

/** How the pane's shell reads a quoted string: POSIX sh-family, or PowerShell. */
export type PaneShell = 'posix' | 'powershell'

export interface LaunchOpts {
  /** the transcript for `pane.sessionId` still exists on disk */
  hasTranscript: boolean
  /** an explicit CLI location from Settings, for when the login shell can't find it */
  cliPath?: string
  /** a settings file to layer on, in the pane shell's path form: a test profile's
   *  own hooks, so its panes signal it without touching the real ~/.claude */
  settingsFile?: string
  /** the shell the pane runs, which decides how that path is quoted; posix when unset */
  shell?: PaneShell
}

/**
 * Which shell a pane will run, from what the renderer knows: the same choice
 * the PTY manager makes. WSL mode, which only exists on Windows, always runs a
 * Linux shell through wsl.exe. Otherwise every platform runs the Terminal
 * setting, so a PowerShell one is PowerShell on Linux and macOS too. With no
 * setting, Windows falls back to PowerShell and the others to a POSIX shell.
 * The renderer cannot see main's own $SHELL, so a Windows app started from a
 * POSIX shell with no Terminal setting is read as PowerShell, like the default.
 */
export function paneShellFor(platform: string, wslMode: boolean, shellPath: string | undefined): PaneShell {
  const isWindows = platform === 'win32'
  if (isWindows && wslMode) return 'posix'
  if (!shellPath) return isWindows ? 'powershell' : 'posix'
  return POWERSHELL_PATH_RE.test(shellPath.trim()) ? 'powershell' : 'posix'
}

export function buildLaunchCommand(pane: Pane, opts: LaunchOpts): string | undefined {
  switch (pane.kind) {
    case 'claude':
      return claudeCommand(pane, opts)
    case 'ssh':
      return sshCommand(pane)
    case 'terminal':
    case 'viewer':
      return undefined
  }
}

function claudeCommand(pane: Pane, opts: LaunchOpts): string {
  // Resume a prior chat only when its transcript still exists on disk; otherwise
  // a fresh `claude`. Plan mode is appended after the resume rewrite, so fresh
  // AND resumed sessions both start in it.
  let command = binary(opts.cliPath)
  if (opts.hasTranscript && pane.sessionId && SESSION_ID_RE.test(pane.sessionId)) {
    command += ` --resume ${pane.sessionId}`
  }
  if (pane.planMode) command += ' --permission-mode plan'
  // Both are typed into a shell: a value that is not the plain token the CLI
  // takes is left out, like a session id that is not one.
  if (pane.model && MODEL_RE.test(pane.model)) command += ` --model ${pane.model}`
  if (pane.effort && (EFFORTS as readonly string[]).includes(pane.effort)) {
    command += ` --effort ${pane.effort}`
  }
  if (opts.settingsFile) command += ` --settings ${quoteFor(opts.shell ?? 'posix', opts.settingsFile)}`
  return command
}

/** A PowerShell single-quoted string expands nothing; its only escape is a doubled quote. */
function quoteFor(shell: PaneShell, value: string): string {
  if (shell === 'posix') return shellQuote(value)
  return `'${value.replace(POWERSHELL_SINGLE_QUOTES_RE, (quote) => quote + quote)}'`
}

/** A configured path only needs quoting when it carries whitespace; leaving a
 *  plain path bare keeps the command line readable in the pane header. */
function binary(cliPath: string | undefined): string {
  if (!cliPath) return 'claude'
  return /\s/.test(cliPath) ? shellQuote(cliPath) : cliPath
}

function sshCommand(pane: Pane): string | undefined {
  if (!pane.sshHost || !SSH_HOST_RE.test(pane.sshHost)) return undefined
  return `ssh ${pane.sshHost}`
}
