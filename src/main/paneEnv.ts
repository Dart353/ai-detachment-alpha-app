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
 * So in WSL mode:
 *
 * - every variable is listed in `WSLENV` as `NAME/u`, so the shell itself has
 *   it too: a `claude` started by hand after `/exit` gets them, unless the
 *   shell profile exports one of these names, and without the first launch's
 *   `env -u` clearing;
 * - a plain, non-startup variable is also typed in front of the pane's command
 *   (`NAME=value … claude …`) so it beats anything the shell profile exports,
 *   but only when its value is safe to type: bare, or bare plus spaces
 *   (single-quoted). Any other value travels by `WSLENV` alone, because fish
 *   reads `\'` and `\\` inside single quotes. A value with a control character
 *   is refused (the line editor acts on those before the shell parses quotes),
 *   except the workbench file, which is dropped. Secrets are never typed: they
 *   would show on screen, stream to the relay and land in shell history.
 *
 * Known limit: a login shell that cannot parse `NAME=value command` (csh/tcsh,
 * fish before 3.1, pwsh) cannot run the prefix form.
 *
 * Off WSL nothing here changes the environment or the command. Nothing here
 * logs, and no error message carries a value or a path.
 */

export const PANE_ID_ENV = 'ADA_PANE_ID'
export const CREDENTIAL_ENV_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const

const NO_FLICKER_ENV = 'CLAUDE_CODE_NO_FLICKER'
const CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR'
/** Hooks key their reports on this id; anything outside the set is dropped rather than escaped. */
const PANE_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/
/** C0 controls and DEL: readline and zle act on them while the line is still being typed. */
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/
/** What a native pane refuses in the workbench path, unchanged: nothing there is typed. */
const LINE_BREAK_OR_NUL_RE = /[\0\r\n]/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/**
 * Values made only of these characters read the same to the shell unquoted.
 * `=` is left out on purpose: zsh expands `=cmd` and `:=cmd` inside an
 * unquoted assignment value into a command path.
 */
const BARE_VALUE_RE = /^[A-Za-z0-9_\/.:@%+,-]+$/
/** The bare set plus space: typed single-quoted, which every POSIX shell and fish read alike. */
const QUOTABLE_VALUE_RE = /^[A-Za-z0-9_\/.:@%+,\- ]+$/
/**
 * A program name zsh's `correct_all` may offer to "fix" (`claude` to
 * `.claude`); quoted, it is left alone. No slash, tilde or quote.
 */
const BARE_PROGRAM_RE = /^[A-Za-z0-9_.+-]+$/
/**
 * The program words the `env` form accepts: a plain path (optionally `~/…`),
 * or one single-quoted string as launch.ts writes a path with a space. Never
 * `=` (env would read an assignment and, with no program left, print its whole
 * environment, credentials included), never a leading `-` (env would read an
 * option), and nothing the shell would expand or split first: `$`, globs,
 * backslashes (fish reads them inside single quotes), inner quotes, operators
 * or controls. Letters and digits may be non-ASCII.
 */
const ENV_PROGRAM_RE = /^(?:~\/)?[\p{L}\p{N}_.\/+,:@%][\p{L}\p{N}_.\/+,:@%-]*$|^'(?!-)[^'=\\\x00-\x1F\x7F-\x9F]+'$/u
/** C0, DEL and C1 anywhere on an `env` line: the line editor or terminal would act on them. */
const LINE_CONTROL_RE = /[\x00-\x1F\x7F-\x9F]/

/** A refusal written for the user: fixed text, never a path, value or credential. */
export class PaneLaunchError extends Error {}

export function userFacingLaunchMessage(error: unknown): string | null {
  return error instanceof PaneLaunchError ? error.message : null
}

export interface PaneVar {
  name: string
  value: string
  /** Never typed: it would show on screen, stream to the relay and land in shell history. */
  secret: boolean
  /** Needed while the shell starts, before anything can be typed: listed in WSLENV, never typed. */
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
  // In WSL mode the path may be typed, so every control character drops it.
  const unsafe = input.wsl ? CONTROL_CHAR_RE : LINE_BREAK_OR_NUL_RE
  if (input.workbenchFile && !unsafe.test(input.workbenchFile)) {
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
    if (!ENV_NAME_RE.test(paneVar.name) || CONTROL_CHAR_RE.test(paneVar.value)) {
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

/** Typed in front of the command as well as listed in WSLENV, so it wins over the shell profile. */
function isTyped(paneVar: PaneVar): boolean {
  if (paneVar.secret || paneVar.startup === true) return false
  return QUOTABLE_VALUE_RE.test(paneVar.value)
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
 * The command's first word as the shell reads it, quotes and backslashes
 * included: it ends at the first unquoted blank.
 */
function firstWord(command: string): string {
  // Shells split words on space and tab only, never on other Unicode spaces.
  const line = command.replace(/^[ \t]+/, '')
  let quote: string | null = null
  let end = 0
  for (; end < line.length; end++) {
    const char = line[end]
    if (quote) {
      if (char === quote) quote = null
      else if (char === '\\' && quote === '"') end++
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === '\\') {
      end++
    } else if (char === ' ' || char === '\t') {
      break
    }
  }
  return line.slice(0, end)
}

/**
 * The `env` form runs only a program word `ENV_PROGRAM_RE` accepts, on a line
 * with no control character (a line break or Ctrl-U would start a second
 * command, which could be a bare `env`).
 */
function assertSafeEnvProgram(command: string): void {
  if (LINE_CONTROL_RE.test(command) || !ENV_PROGRAM_RE.test(firstWord(command))) {
    throw new PaneLaunchError(
      'In WSL mode, Settings > CLI path must be a plain path such as ~/.local/bin/claude, or empty.'
    )
  }
}

/** `env … 'claude'`: quoting a bare program name keeps zsh's spelling correction quiet. */
function quoteBareProgram(command: string): string {
  const line = command.trimStart()
  const program = firstWord(line)
  if (!BARE_PROGRAM_RE.test(program)) return command
  return shellQuote(program) + line.slice(program.length)
}

/**
 * `env -u` only when there is a name to clear: the plain prefix form keeps a
 * shell alias or function named `claude` working, which `env claude` would
 * skip (so only the `env` form quotes the program name).
 */
function typedCommand(command: string, typedVars: PaneVar[], clear: string[]): string {
  const assignments = typedVars.map((paneVar) => `${paneVar.name}=${typedValue(paneVar.value)}`)
  if (clear.length === 0 && assignments.length === 0) return command
  if (clear.length > 0) {
    assertSafeEnvProgram(command)
    const unsets = clear.map((name) => `-u ${name}`)
    return ['env', ...unsets, ...assignments, quoteBareProgram(command)].join(' ')
  }
  return [...assignments, command].join(' ')
}

function buildWslLaunch(input: PaneLaunchInput): { env: Record<string, string>; command?: string } {
  assertSafeVars(input.vars, input.clear)
  const env = { ...input.env }
  const inherited = takeInheritedWslenv(env)
  const wslenv = mergeWslenv(inherited, input.vars.map((paneVar) => paneVar.name))
  if (wslenv) env.WSLENV = wslenv

  if (!hasRealCommand(input.command)) return { env }
  const typedVars = input.vars.filter(isTyped)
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
