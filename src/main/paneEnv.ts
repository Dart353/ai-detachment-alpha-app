import { shellQuote } from '../shared/shellQuote'
import type { PaneKind } from '../shared/types'
import { WORKBENCH_ENV } from '../shared/workbench'
import type { AccountEnv } from './accounts'

/**
 * How each variable ADA sets for a pane reaches the agent.
 *
 * Natively the child environment is the whole story: whatever ADA puts in it,
 * the agent sees. In WSL mode ADA spawns `wsl.exe` with that environment, and
 * Windows passes a variable into the distro only when `WSLENV` lists its name.
 * So for every variable this module decides one of two routes:
 *
 * - typed in front of the pane's command (`NAME=value … claude …`), which also
 *   beats anything the WSL shell profile exports, or
 * - listed in `WSLENV` as `NAME/u`, for values that must never appear on screen
 *   (secrets), values the shell needs before a prompt exists (startup), and
 *   every value of a pane that has no command to type into.
 *
 * Off WSL nothing here changes the environment or the command. Nothing here
 * logs, and no error message carries a value.
 */

export const PANE_ID_ENV = 'ADA_PANE_ID'
export const CREDENTIAL_ENV_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const

const NO_FLICKER_ENV = 'CLAUDE_CODE_NO_FLICKER'
const CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR'
/** Hooks key their reports on this id; anything outside the set is dropped rather than escaped. */
const PANE_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/
const LINE_BREAK_OR_NUL_RE = /[\0\r\n]/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/**
 * Values made only of these characters read the same to the shell unquoted.
 * `=` is left out on purpose: zsh expands `=cmd` and `:=cmd` inside an
 * unquoted assignment value into a command path.
 */
const BARE_VALUE_RE = /^[A-Za-z0-9_\/.:@%+,-]+$/

export interface PaneVar {
  name: string
  value: string
  /** Never typed: it would show on screen, stream to the relay and land in shell history. */
  secret: boolean
  /** Needed while the shell starts, before anything can be typed: always WSLENV. */
  startup?: boolean
}

export interface PaneVarsInput {
  wsl: boolean
  kind: PaneKind
  paneId: string
  fullscreen: boolean
  workbenchFile?: string
  /** The account the pane runs under, or the mint staging dir as `{ configDir }`; undefined = default. */
  account?: AccountEnv
}

export interface PaneLaunchInput {
  wsl: boolean
  /** The child environment after ADA's edits (the vars are already in it, cleared names already deleted). */
  env: Record<string, string>
  vars: PaneVar[]
  clear: string[]
  command?: string
}

function plainVar(name: string, value: string): PaneVar {
  return { name, value, secret: false }
}

function secretVar(name: string, value: string): PaneVar {
  return { name, value, secret: true }
}

/**
 * The shell's own startup reads these, so they cannot wait to be typed.
 * `DISABLE_AUTO_UPDATE` keeps oh-my-zsh's update prompt from swallowing the
 * prompt-ready gate.
 */
function startupVars(): PaneVar[] {
  return [
    { name: 'TERM', value: 'xterm-256color', secret: false, startup: true },
    { name: 'DISABLE_AUTO_UPDATE', value: 'true', secret: false, startup: true }
  ]
}

function claudeVars(input: PaneVarsInput): PaneVar[] {
  if (input.kind !== 'claude') return []
  const vars: PaneVar[] = []
  if (input.fullscreen) vars.push(plainVar(NO_FLICKER_ENV, '1'))
  if (input.workbenchFile && !LINE_BREAK_OR_NUL_RE.test(input.workbenchFile)) {
    vars.push(plainVar(WORKBENCH_ENV, input.workbenchFile))
  }
  if (PANE_ID_RE.test(input.paneId)) vars.push(plainVar(PANE_ID_ENV, input.paneId))
  return vars
}

function accountVars(account: AccountEnv | undefined): PaneVar[] {
  if (!account) return []
  const vars: PaneVar[] = []
  if (account.configDir) vars.push(plainVar(CONFIG_DIR_ENV, account.configDir))
  if (account.apiKey) vars.push(secretVar('ANTHROPIC_API_KEY', account.apiKey))
  if (account.oauthToken) vars.push(secretVar('CLAUDE_CODE_OAUTH_TOKEN', account.oauthToken))
  return vars
}

/**
 * A pane bound to an account must not fall back to a credential it inherited
 * from the user's own environment, so every credential name it does not carry
 * is cleared. The default account changes nothing.
 */
function credentialNamesToClear(account: AccountEnv | undefined): string[] {
  if (!account) return []
  const carried = new Set<string>()
  if (account.apiKey) carried.add('ANTHROPIC_API_KEY')
  if (account.oauthToken) carried.add('CLAUDE_CODE_OAUTH_TOKEN')
  return CREDENTIAL_ENV_NAMES.filter((name) => !carried.has(name))
}

/** Fullscreen off strips an inherited value so classic rendering wins, as it does natively. */
function flickerNamesToClear(input: PaneVarsInput): string[] {
  return input.kind === 'claude' && !input.fullscreen ? [NO_FLICKER_ENV] : []
}

/** A Windows folder means nothing to the Linux agent; better to refuse than run under the wrong config. */
function assertLinuxConfigDir(input: PaneVarsInput): void {
  const configDir = input.account?.configDir
  if (input.wsl && configDir && !configDir.startsWith('/')) {
    throw new Error('CLAUDE_CONFIG_DIR must be an absolute Linux path in WSL mode')
  }
}

/** Every variable ADA sets for this pane, and the names the agent must not inherit. */
export function paneVars(input: PaneVarsInput): { vars: PaneVar[]; clear: string[] } {
  assertLinuxConfigDir(input)
  return {
    vars: [...startupVars(), ...claudeVars(input), ...accountVars(input.account)],
    clear: [...credentialNamesToClear(input.account), ...flickerNamesToClear(input)]
  }
}

function assertSafeVars(vars: PaneVar[], clear: string[]): void {
  for (const paneVar of vars) {
    if (!ENV_NAME_RE.test(paneVar.name) || LINE_BREAK_OR_NUL_RE.test(paneVar.value)) {
      throw new Error(`unsafe pane variable ${paneVar.name}`)
    }
  }
  for (const name of clear) {
    if (!ENV_NAME_RE.test(name)) throw new Error(`unsafe pane variable ${name}`)
  }
}

/**
 * Windows variable names are case-insensitive but this object is not: a user's
 * `WslEnv` would sit beside ADA's `WSLENV` and `wsl.exe` would read either.
 * Every spelling is folded into one list (in key order) and removed, so the
 * caller writes back a single `WSLENV`.
 */
function takeInheritedWslenv(env: Record<string, string>): string {
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === 'WSLENV')
  const values = keys.map((key) => env[key])
  for (const key of keys) delete env[key]
  return values.join(':')
}

function travelsByWslenv(paneVar: PaneVar, hasCommand: boolean): boolean {
  return paneVar.secret || paneVar.startup === true || !hasCommand
}

function wslenvEntryName(entry: string): string {
  const slash = entry.indexOf('/')
  return slash === -1 ? entry : entry.slice(0, slash)
}

/**
 * The inherited list keeps its own entries as spelled (first one per name
 * wins), loses any entry for a name ADA sends itself, and gains `NAME/u` for
 * each of those so the value crosses untranslated.
 */
function mergeWslenv(inherited: string, sentNames: string[]): string {
  const sent = new Set(sentNames)
  const seen = new Set<string>()
  const kept: string[] = []
  for (const entry of inherited.split(':')) {
    if (!entry) continue
    const name = wslenvEntryName(entry)
    if (seen.has(name)) continue
    seen.add(name)
    if (!sent.has(name)) kept.push(entry)
  }
  return [...kept, ...sentNames.map((name) => `${name}/u`)].join(':')
}

function typedValue(value: string): string {
  return BARE_VALUE_RE.test(value) ? value : shellQuote(value)
}

/** A blank command would leave `env` with no program, and `env` alone prints the whole environment. */
function hasRealCommand(command: string | undefined): command is string {
  return command !== undefined && command.trim() !== ''
}

/**
 * `env -u` only when there is a name to clear: the plain prefix form keeps a
 * shell alias or function named `claude` working, which `env claude` would skip.
 */
function typedCommand(command: string, typedVars: PaneVar[], clear: string[]): string {
  const assignments = typedVars.map((paneVar) => `${paneVar.name}=${typedValue(paneVar.value)}`)
  if (clear.length > 0) {
    const unsets = clear.map((name) => `-u ${name}`)
    return ['env', ...unsets, ...assignments, command].join(' ')
  }
  if (assignments.length > 0) return [...assignments, command].join(' ')
  return command
}

function buildWslLaunch(input: PaneLaunchInput): { env: Record<string, string>; command?: string } {
  assertSafeVars(input.vars, input.clear)
  const hasCommand = hasRealCommand(input.command)
  const sentVars = input.vars.filter((paneVar) => travelsByWslenv(paneVar, hasCommand))
  const typedVars = input.vars.filter((paneVar) => !travelsByWslenv(paneVar, hasCommand))

  const env = { ...input.env }
  const inherited = takeInheritedWslenv(env)
  const wslenv = mergeWslenv(inherited, sentVars.map((paneVar) => paneVar.name))
  if (wslenv) env.WSLENV = wslenv

  if (!hasRealCommand(input.command)) return { env }
  return { env, command: typedCommand(input.command, typedVars, input.clear) }
}

/**
 * The environment and command to spawn the pane with. Off WSL it is the input
 * unchanged — the regression guarantee for native Windows, Linux and macOS.
 */
export function buildPaneLaunch(input: PaneLaunchInput): { env: Record<string, string>; command?: string } {
  if (input.wsl) return buildWslLaunch(input)
  if (input.command === undefined) return { env: { ...input.env } }
  return { env: { ...input.env }, command: input.command }
}
