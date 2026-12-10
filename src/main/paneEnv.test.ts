import { describe, expect, it } from 'vitest'
import type { PaneKind } from '../shared/types'
import type { AccountEnv } from './accounts'
import {
  buildPaneLaunch,
  PaneLaunchError,
  paneVars,
  userFacingLaunchMessage,
  type PaneVar,
  type PaneVarsInput
} from './paneEnv'

const HOME = '/home/tester'
const CLAUDE_COMMAND = 'claude --resume 0123abcd-ef'
const WORKBENCH_FILE = `${HOME}/proj/.workbench/agents/p1.html`
const ACCOUNT_DIR = `${HOME}/.ada/accounts/claude/work`
const MINT_DIR = `${HOME}/.ada/accounts/claude/.mint-abc`
const FAKE_OAUTH_TOKEN = 'sk-ant-oat01-' + 'a'.repeat(67)
const FAKE_API_KEY = 'sk-ant-api03-' + 'b'.repeat(80)

interface PaneCase {
  label: string
  kind: PaneKind
  command?: string
  accounts: { label: string; account?: AccountEnv }[]
}

const STANDARD_ACCOUNTS: PaneCase['accounts'] = [
  { label: 'default account' },
  { label: 'subscription account', account: { configDir: ACCOUNT_DIR, oauthToken: FAKE_OAUTH_TOKEN } },
  { label: 'API key account', account: { configDir: ACCOUNT_DIR, apiKey: FAKE_API_KEY } }
]

const PANES: PaneCase[] = [
  { label: 'claude pane', kind: 'claude', command: CLAUDE_COMMAND, accounts: STANDARD_ACCOUNTS },
  { label: 'terminal without a command', kind: 'terminal', accounts: STANDARD_ACCOUNTS },
  {
    label: 'mint run',
    kind: 'terminal',
    command: 'claude setup-token',
    accounts: [{ label: 'mint staging dir', account: { configDir: MINT_DIR } }]
  }
]

const INHERITED_WSLENVS: (string | undefined)[] = [
  undefined,
  'FOO/p:BAR',
  'FOO/p:FOO/u:ADA_WORKBENCH/u:CLAUDE_CODE_OAUTH_TOKEN'
]

interface MatrixCase {
  label: string
  wsl: boolean
  varsInput: PaneVarsInput
  command?: string
  inheritedWslenv?: string
}

function matrixCases(): MatrixCase[] {
  const cases: MatrixCase[] = []
  for (const wsl of [false, true]) {
    for (const pane of PANES) {
      for (const { label: accountLabel, account } of pane.accounts) {
        for (const fullscreen of [true, false]) {
          for (const workbenchFile of [undefined, WORKBENCH_FILE]) {
            for (const inheritedWslenv of INHERITED_WSLENVS) {
              cases.push({
                label: [
                  wsl ? 'wsl' : 'native',
                  pane.label,
                  accountLabel,
                  fullscreen ? 'fullscreen' : 'classic',
                  workbenchFile ? 'workbench' : 'no workbench',
                  `WSLENV=${inheritedWslenv ?? '(absent)'}`
                ].join(', '),
                wsl,
                varsInput: { wsl, kind: pane.kind, paneId: 'p1', fullscreen, workbenchFile, account },
                command: pane.command,
                inheritedWslenv
              })
            }
          }
        }
      }
    }
  }
  return cases
}

/** The child environment as ADA hands it over: the vars set, the cleared names gone. */
function childEnv(vars: PaneVar[], clear: string[], inheritedWslenv?: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME,
    ANTHROPIC_API_KEY: 'inherited-key',
    CLAUDE_CODE_NO_FLICKER: '1'
  }
  if (inheritedWslenv !== undefined) env.WSLENV = inheritedWslenv
  for (const paneVar of vars) env[paneVar.name] = paneVar.value
  for (const name of clear) delete env[name]
  return env
}

function launch(matrixCase: MatrixCase) {
  const { vars, clear } = paneVars(matrixCase.varsInput)
  const env = childEnv(vars, clear, matrixCase.inheritedWslenv)
  const input = { wsl: matrixCase.wsl, env, vars, clear, command: matrixCase.command }
  const inputSnapshot = structuredClone(input)
  const result = buildPaneLaunch(input)
  return { vars, clear, env, input, inputSnapshot, result }
}

function wslenvEntries(env: Record<string, string>): string[] {
  return env.WSLENV ? env.WSLENV.split(':') : []
}

function entryName(entry: string): string {
  return entry.split('/')[0]
}

function isTyped(command: string | undefined, name: string): boolean {
  if (!command) return false
  return command.split(' ').some((word) => word.startsWith(`${name}=`))
}

/** What the test expects ADA to set for a pane, worked out from the case input alone. */
interface ExpectedVar {
  name: string
  value: string
  secret: boolean
  startup: boolean
}

function expectedVars(input: PaneVarsInput): ExpectedVar[] {
  const plain = (name: string, value: string): ExpectedVar => ({ name, value, secret: false, startup: false })
  const expected: ExpectedVar[] = [
    { name: 'TERM', value: 'xterm-256color', secret: false, startup: true },
    { name: 'DISABLE_AUTO_UPDATE', value: 'true', secret: false, startup: true }
  ]
  if (input.kind === 'claude') {
    if (input.fullscreen) expected.push(plain('CLAUDE_CODE_NO_FLICKER', '1'))
    if (input.workbenchFile) expected.push(plain('ADA_WORKBENCH', input.workbenchFile))
    expected.push(plain('ADA_PANE_ID', input.paneId))
  }
  const account = input.account
  if (account?.configDir) expected.push(plain('CLAUDE_CONFIG_DIR', account.configDir))
  if (account?.apiKey) expected.push({ name: 'ANTHROPIC_API_KEY', value: account.apiKey, secret: true, startup: false })
  if (account?.oauthToken) {
    expected.push({ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: account.oauthToken, secret: true, startup: false })
  }
  return expected
}

type AccountKind = 'default' | 'subscription' | 'apiKey' | 'configDirOnly'

function accountKind(account: AccountEnv | undefined): AccountKind {
  if (!account) return 'default'
  if (account.oauthToken) return 'subscription'
  if (account.apiKey) return 'apiKey'
  return 'configDirOnly'
}

/** The credentials a pane must not inherit, by the kind of account it runs under. */
const CLEARED_CREDENTIALS: Record<AccountKind, string[]> = {
  default: [],
  subscription: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  apiKey: ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  configDirOnly: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
}

function expectedClear(input: PaneVarsInput): string[] {
  const flicker = input.kind === 'claude' && !input.fullscreen ? ['CLAUDE_CODE_NO_FLICKER'] : []
  return [...CLEARED_CREDENTIALS[accountKind(input.account)], ...flicker]
}

/** The line the test expects typed: env form quotes the bare `claude` word, the plain prefix form does not. */
function expectedTypedLine(input: PaneVarsInput, command: string): string {
  const clear = expectedClear(input)
  const assignments = expectedVars(input)
    .filter((expected) => !expected.secret && !expected.startup)
    .map((expected) => `${expected.name}=${expected.value}`)
  if (clear.length === 0) return [...assignments, command].join(' ')
  const program = command.replace(/^claude(?= |$)/, `'claude'`)
  return ['env', ...clear.map((name) => `-u ${name}`), ...assignments, program].join(' ')
}

function typedUnsets(command: string | undefined): string[] {
  if (!command) return []
  const words = command.split(' ')
  if (words[0] !== 'env') return []
  const unsets: string[] = []
  for (let index = 1; words[index] === '-u'; index += 2) unsets.push(words[index + 1])
  return unsets
}

function subscriptionClaudeVars(overrides: Partial<PaneVarsInput> = {}) {
  return paneVars({
    wsl: true,
    kind: 'claude',
    paneId: 'p1',
    fullscreen: true,
    workbenchFile: WORKBENCH_FILE,
    account: { configDir: ACCOUNT_DIR, oauthToken: FAKE_OAUTH_TOKEN },
    ...overrides
  })
}

function wslLaunch(varsInput: PaneVarsInput, command: string) {
  const { vars, clear } = paneVars(varsInput)
  return buildPaneLaunch({ wsl: true, env: childEnv(vars, clear), vars, clear, command })
}

function wslCommand(varsInput: PaneVarsInput, command: string): string | undefined {
  return wslLaunch(varsInput, command).command
}

describe('paneVars', () => {
  it('lists the startup vars first for every pane', () => {
    const { vars } = paneVars({ wsl: false, kind: 'ssh', paneId: 'p1', fullscreen: true })
    expect(vars).toEqual([
      { name: 'TERM', value: 'xterm-256color', secret: false, startup: true },
      { name: 'DISABLE_AUTO_UPDATE', value: 'true', secret: false, startup: true }
    ])
  })

  it('orders a subscription Claude pane and clears the credentials it does not carry', () => {
    const { vars, clear } = subscriptionClaudeVars()
    expect(vars.map((paneVar) => paneVar.name)).toEqual([
      'TERM',
      'DISABLE_AUTO_UPDATE',
      'CLAUDE_CODE_NO_FLICKER',
      'ADA_WORKBENCH',
      'ADA_PANE_ID',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_OAUTH_TOKEN'
    ])
    expect(vars.find((paneVar) => paneVar.name === 'CLAUDE_CODE_OAUTH_TOKEN')?.secret).toBe(true)
    expect(clear).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
  })

  it('clears the other credentials for an API key account, and fullscreen off clears the flicker flag last', () => {
    const { vars, clear } = paneVars({
      wsl: true,
      kind: 'claude',
      paneId: 'p1',
      fullscreen: false,
      account: { configDir: ACCOUNT_DIR, apiKey: FAKE_API_KEY }
    })
    expect(vars.find((paneVar) => paneVar.name === 'ANTHROPIC_API_KEY')?.secret).toBe(true)
    expect(vars.some((paneVar) => paneVar.name === 'CLAUDE_CODE_NO_FLICKER')).toBe(false)
    expect(clear).toEqual(['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_NO_FLICKER'])
  })

  it('clears nothing for the default account with fullscreen on', () => {
    expect(paneVars({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true }).clear).toEqual([])
  })

  it('gives non-Claude panes no flicker, workbench or pane id vars', () => {
    const { vars, clear } = paneVars({
      wsl: true,
      kind: 'terminal',
      paneId: 'p1',
      fullscreen: false,
      workbenchFile: WORKBENCH_FILE
    })
    expect(vars.map((paneVar) => paneVar.name)).toEqual(['TERM', 'DISABLE_AUTO_UPDATE'])
    expect(clear).toEqual([])
  })

  it('drops a workbench file with a line break and a pane id outside the safe set', () => {
    const { vars } = paneVars({
      wsl: false,
      kind: 'claude',
      paneId: 'p1; rm -rf ~',
      fullscreen: true,
      workbenchFile: `${HOME}/a\nb.html`
    })
    expect(vars.map((paneVar) => paneVar.name)).toEqual(['TERM', 'DISABLE_AUTO_UPDATE', 'CLAUDE_CODE_NO_FLICKER'])
  })

  it.each([
    ['NAK', `${HOME}/a\x15b.html`],
    ['ESC', `${HOME}/a\x1bb.html`],
    ['DEL', `${HOME}/a\x7fb.html`]
  ])('drops a workbench file with the control character %s, so a WSL pane still launches', (_label, workbenchFile) => {
    const { vars, clear } = paneVars({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true, workbenchFile })
    expect(vars.some((paneVar) => paneVar.name === 'ADA_WORKBENCH')).toBe(false)
    const result = buildPaneLaunch({ wsl: true, env: childEnv(vars, clear), vars, clear, command: 'claude' })
    expect(result.command).toBe('CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 claude')
    expect(wslenvEntries(result.env)).not.toContain('ADA_WORKBENCH/u')
  })

  it('refuses a Windows config dir in WSL mode without naming it', () => {
    const windowsDir = 'C:\\Users\\tester\\x'
    const attempt = () =>
      paneVars({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true, account: { configDir: windowsDir } })
    expect(attempt).toThrow('CLAUDE_CONFIG_DIR must be an absolute Linux path in WSL mode')
    try {
      attempt()
    } catch (error) {
      expect((error as Error).message).not.toContain(windowsDir)
    }
  })

  it('accepts a Windows config dir off WSL', () => {
    const { vars } = paneVars({
      wsl: false,
      kind: 'claude',
      paneId: 'p1',
      fullscreen: true,
      account: { configDir: 'C:\\Users\\tester\\x' }
    })
    expect(vars.find((paneVar) => paneVar.name === 'CLAUDE_CONFIG_DIR')?.value).toBe('C:\\Users\\tester\\x')
  })
})

describe('buildPaneLaunch matrix', () => {
  const cases = matrixCases()

  it.each(cases.filter((matrixCase) => !matrixCase.wsl).map((matrixCase) => [matrixCase.label, matrixCase]))(
    'leaves the launch untouched: %s',
    (_label, matrixCase) => {
      const { env, input, result } = launch(matrixCase)
      expect(result.env).toEqual(env)
      expect(result.env).not.toBe(input.env)
      expect(result.command).toBe(matrixCase.command)
    }
  )

  it.each(cases.filter((matrixCase) => matrixCase.wsl).map((matrixCase) => [matrixCase.label, matrixCase]))(
    'routes every var by the case input: %s',
    (_label, matrixCase) => {
      const { input, inputSnapshot, result } = launch(matrixCase)
      const expected = expectedVars(matrixCase.varsInput)
      const clear = expectedClear(matrixCase.varsInput)
      const entries = wslenvEntries(result.env)
      const inheritedEntries = (matrixCase.inheritedWslenv ?? '').split(':').filter(Boolean)
      const firstInherited = new Map<string, string>()
      for (const entry of inheritedEntries) {
        if (!firstInherited.has(entryName(entry))) firstInherited.set(entryName(entry), entry)
      }

      // (a) every var the input calls for crosses with its value, listed once as NAME/u
      for (const expectedVar of expected) {
        expect(result.env[expectedVar.name], expectedVar.name).toBe(expectedVar.value)
        expect(entries.filter((entry) => entryName(entry) === expectedVar.name), expectedVar.name).toEqual([
          `${expectedVar.name}/u`
        ])
      }

      // (b) the typed line is exactly the input's plain vars and cleared names in front of the command
      if (matrixCase.command === undefined) {
        expect('command' in result).toBe(false)
      } else {
        expect(result.command).toBe(expectedTypedLine(matrixCase.varsInput, matrixCase.command))
        expect(typedUnsets(result.command)).toEqual(clear)
        if (clear.length === 0) expect(result.command?.split(' ')).not.toContain('env')
      }

      // (c) no secret, startup var or cleared name is typed as an assignment, and no secret value at all
      const untypedNames = [
        ...expected.filter((candidate) => candidate.secret || candidate.startup).map((candidate) => candidate.name),
        ...clear
      ]
      for (const name of untypedNames) expect(isTyped(result.command, name), name).toBe(false)
      for (const secret of [matrixCase.varsInput.account?.apiKey, matrixCase.varsInput.account?.oauthToken]) {
        if (secret) expect(result.command ?? '').not.toContain(secret)
      }

      // (d) inherited entries ADA does not manage survive once, as spelled
      const managedNames = new Set([...expected.map((expectedVar) => expectedVar.name), ...clear])
      for (const [name, entry] of firstInherited) {
        if (managedNames.has(name)) continue
        expect(entries.filter((candidate) => entryName(candidate) === name)).toEqual([entry])
      }

      // (e) no name twice in WSLENV, and nothing beyond the inherited and expected names
      const names = entries.map(entryName)
      expect(new Set(names).size).toBe(names.length)
      for (const name of names) expect(managedNames.has(name) || firstInherited.has(name), name).toBe(true)

      expect(input).toEqual(inputSnapshot)
    }
  )
})

const MINT_INPUT: PaneVarsInput = {
  wsl: true,
  kind: 'terminal',
  paneId: 'p1',
  fullscreen: true,
  account: { configDir: MINT_DIR }
}
const CLEAR_ALL_CREDENTIALS = 'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN'

function mintWithConfigDir(configDir: string): PaneVarsInput {
  return { ...MINT_INPUT, account: { configDir } }
}

describe('buildPaneLaunch typed line', () => {
  it('types the plain vars of a subscription Claude pane, clears the unused credentials and lists every var', () => {
    const { vars, clear } = subscriptionClaudeVars()
    const result = buildPaneLaunch({
      wsl: true,
      env: childEnv(vars, clear),
      vars,
      clear,
      command: CLAUDE_COMMAND
    })
    expect(result.command).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_NO_FLICKER=1 ' +
        `ADA_WORKBENCH=${WORKBENCH_FILE} ADA_PANE_ID=p1 CLAUDE_CONFIG_DIR=${ACCOUNT_DIR} ` +
        "'claude' --resume 0123abcd-ef"
    )
    expect(result.env.WSLENV).toBe(
      'TERM/u:DISABLE_AUTO_UPDATE/u:CLAUDE_CODE_NO_FLICKER/u:ADA_WORKBENCH/u:ADA_PANE_ID/u:' +
        'CLAUDE_CONFIG_DIR/u:CLAUDE_CODE_OAUTH_TOKEN/u'
    )
  })

  it('uses the plain prefix for the default account with fullscreen on, leaving claude unquoted for an alias', () => {
    expect(wslCommand({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true }, 'claude')).toBe(
      'CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 claude'
    )
  })

  it('clears the flicker flag for the default account with fullscreen off', () => {
    expect(wslCommand({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: false }, 'claude')).toBe(
      "env -u CLAUDE_CODE_NO_FLICKER ADA_PANE_ID=p1 'claude'"
    )
  })

  it('clears every credential for the mint run', () => {
    expect(wslCommand(MINT_INPUT, 'claude setup-token')).toBe(
      `${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR=${MINT_DIR} 'claude' setup-token`
    )
  })

  it('quotes a bare program name after leading blanks in the env form', () => {
    expect(wslCommand(MINT_INPUT, '  claude setup-token')).toBe(
      `${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR=${MINT_DIR} 'claude' setup-token`
    )
  })

  it.each([['~/bin/claude setup-token'], ['/usr/local/bin/claude setup-token'], ["'claude' setup-token"]])(
    'never quotes a path, a ~ word or a quoted word in the env form: %s',
    (command) => {
      expect(wslCommand(MINT_INPUT, command)).toBe(`${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR=${MINT_DIR} ${command}`)
    }
  )

  it('single-quotes a config dir with a space', () => {
    expect(wslCommand(mintWithConfigDir(`${HOME}/my dir`), 'claude setup-token')).toBe(
      `${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR='${HOME}/my dir' 'claude' setup-token`
    )
  })

  it.each([
    ['a backslash-quote fish would read as an escape', `${HOME}/it\\'s`],
    ['a plain quote', `${HOME}/my dir/it's`],
    ['= or := zsh would expand', `${HOME}/a:=ls`],
    ['shell expansions', `${HOME}/$x \`y\` !z ~w -q`]
  ])('sends a value with %s by WSLENV only, never typed', (_label, configDir) => {
    const result = wslLaunch(mintWithConfigDir(configDir), 'claude setup-token')
    expect(result.command).toBe(`${CLEAR_ALL_CREDENTIALS} 'claude' setup-token`)
    expect(result.command).not.toContain(configDir)
    expect(result.env.CLAUDE_CONFIG_DIR).toBe(configDir)
    expect(wslenvEntries(result.env)).toContain('CLAUDE_CONFIG_DIR/u')
  })

  it('returns the command unchanged when nothing is typed or cleared', () => {
    expect(wslCommand({ wsl: true, kind: 'terminal', paneId: 'p1', fullscreen: true }, 'ls')).toBe('ls')
  })

  it('keeps an = after the program word', () => {
    expect(wslCommand(MINT_INPUT, 'claude --settings=x')).toBe(
      `${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR=${MINT_DIR} 'claude' --settings=x`
    )
  })
})

describe('buildPaneLaunch program word in the env form', () => {
  const PROGRAM_ERROR = 'In WSL mode, Settings > CLI path must be a plain path such as ~/.local/bin/claude, or empty.'
  const subscriptionPane: PaneVarsInput = {
    wsl: true,
    kind: 'claude',
    paneId: 'p1',
    fullscreen: true,
    account: { configDir: ACCOUNT_DIR, oauthToken: FAKE_OAUTH_TOKEN }
  }
  const defaultPane: PaneVarsInput = { wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true }

  it.each([
    ['an = in the path', '~/tools/claude=2/claude --resume 0123abcd-ef'],
    ['a quoted word', "'a=b/claude' --resume 0123abcd-ef"],
    ['a quoted word with a space', `'${HOME}/my tools=2/claude' --resume 0123abcd-ef`],
    ['leading blanks', `   ${HOME}/x=y/claude`],
    ['a glob', '~/tools/claude*/claude'],
    ['a variable', '$CLAUDE_BIN'],
    ['an ANSI-C quote', "$'a\\x3db'"],
    ['a backslash', 'a\\=b'],
    ['a double quote', '"/x y/claude"'],
    ['a command substitution', '$(echo a=b)'],
    ['a leading operator', ';claude'],
    ['a redirection', '>out'],
    ['a quote inside', "'/x/it'\\''s/claude'"],
    ['a no-break space before =', 'claude\u00a0='],
    ['a vertical tab before =', '/x/claude\v='],
    ['a line break later on', "claude --resume 0123\nenv"],
    ['a Ctrl-U later on', 'claude x\x15env'],
    ['a C1 control later on', 'claude x\u009b2J'],
    ['a backslash inside quotes', "'/x y/claude\\'"],
    ['a C1 control inside quotes', "'/x y/cl\u0085aude'"]
  ])('refuses %s without naming the path or a secret', (_label, command) => {
    const attempt = () => wslCommand(subscriptionPane, command)
    expect(attempt).toThrow(PaneLaunchError)
    try {
      attempt()
    } catch (error) {
      const message = (error as Error).message
      expect(message).toBe(PROGRAM_ERROR)
      expect(message).not.toContain(FAKE_OAUTH_TOKEN)
      expect(message).not.toContain(HOME)
      expect(userFacingLaunchMessage(error)).toBe(PROGRAM_ERROR)
    }
  })

  it.each([
    ['a bare name', 'claude --resume 0123abcd-ef', "'claude' --resume 0123abcd-ef"],
    ['a ~ path', '~/.local/bin/claude', '~/.local/bin/claude'],
    ['an absolute path', `${HOME}/.local/bin/claude -p x=y`, `${HOME}/.local/bin/claude -p x=y`],
    ['a quoted path with a space', `'${HOME}/my tools/claude'`, `'${HOME}/my tools/claude'`],
    ['a non-ASCII path', '/home/josé/bin/claude', '/home/josé/bin/claude']
  ])('accepts %s', (_label, command, typed) => {
    expect(wslCommand(subscriptionPane, command)).toBe(
      `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 CLAUDE_CONFIG_DIR=${ACCOUNT_DIR} ${typed}`
    )
  })

  it('types an = path in the plain prefix form, which cannot print the environment', () => {
    expect(wslCommand(defaultPane, '~/tools/claude=2/claude')).toBe(
      'CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 ~/tools/claude=2/claude'
    )
  })

  it('leaves the command alone when nothing would be prefixed', () => {
    const command = '~/tools/claude=2/claude'
    expect(wslCommand({ wsl: true, kind: 'terminal', paneId: 'p1', fullscreen: true }, command)).toBe(command)
  })

  it('leaves the command alone off WSL', () => {
    const { vars, clear } = paneVars({ ...subscriptionPane, wsl: false })
    const command = '~/tools/claude=2/claude'
    expect(buildPaneLaunch({ wsl: false, env: childEnv(vars, clear), vars, clear, command }).command).toBe(command)
  })

  it('says nothing for any other error', () => {
    expect(userFacingLaunchMessage(new Error('unsafe pane variable X'))).toBeNull()
  })
})

describe('buildPaneLaunch without a command', () => {
  it('lists every var of a terminal pane in WSLENV and returns no command', () => {
    const { vars, clear } = paneVars({
      wsl: true,
      kind: 'terminal',
      paneId: 'p1',
      fullscreen: true,
      account: { configDir: ACCOUNT_DIR, oauthToken: FAKE_OAUTH_TOKEN }
    })
    const result = buildPaneLaunch({ wsl: true, env: childEnv(vars, clear, 'FOO/p'), vars, clear })
    expect(result.command).toBeUndefined()
    expect('command' in result).toBe(false)
    expect(result.env.WSLENV).toBe(
      'FOO/p:TERM/u:DISABLE_AUTO_UPDATE/u:CLAUDE_CONFIG_DIR/u:CLAUDE_CODE_OAUTH_TOKEN/u'
    )
  })

  it('omits the command off WSL when there is none', () => {
    const result = buildPaneLaunch({ wsl: false, env: { PATH: '/usr/bin' }, vars: [], clear: [] })
    expect(result).toEqual({ env: { PATH: '/usr/bin' } })
    expect('command' in result).toBe(false)
  })

  it.each([[''], ['   ']])('treats the blank command %j as no command', (blank) => {
    const { vars, clear } = paneVars({
      wsl: true,
      kind: 'claude',
      paneId: 'p1',
      fullscreen: true,
      account: { configDir: ACCOUNT_DIR, oauthToken: FAKE_OAUTH_TOKEN }
    })
    const result = buildPaneLaunch({ wsl: true, env: childEnv(vars, clear), vars, clear, command: blank })
    expect('command' in result).toBe(false)
    expect(result.env.WSLENV).toBe(
      'TERM/u:DISABLE_AUTO_UPDATE/u:CLAUDE_CODE_NO_FLICKER/u:ADA_PANE_ID/u:CLAUDE_CONFIG_DIR/u:CLAUDE_CODE_OAUTH_TOKEN/u'
    )
  })

  it('folds every spelling of WSLENV into one key', () => {
    const vars: PaneVar[] = [{ name: 'TERM', value: 'xterm-256color', secret: false, startup: true }]
    const result = buildPaneLaunch({
      wsl: true,
      env: { PATH: '/usr/bin', WslEnv: 'FOO/p', WSLENV: 'BAR' },
      vars,
      clear: [],
      command: 'claude'
    })
    expect(Object.keys(result.env).filter((key) => key.toUpperCase() === 'WSLENV')).toEqual(['WSLENV'])
    expect(result.env.WSLENV).toBe('FOO/p:BAR:TERM/u')
  })

  it('drops WSLENV when there is nothing to list', () => {
    const result = buildPaneLaunch({ wsl: true, env: { PATH: '/usr/bin', WSLENV: '::' }, vars: [], clear: [] })
    expect('WSLENV' in result.env).toBe(false)
  })
})

describe('buildPaneLaunch program word starting with -', () => {
  const PROGRAM_ERROR = 'In WSL mode, Settings > CLI path must be a plain path such as ~/.local/bin/claude, or empty.'

  it.each([['-i claude'], ['  --split-string claude'], ["'-claude' setup-token"], ['\\-claude setup-token']])(
    'refuses %j in the env form without naming it',
    (command) => {
      const attempt = () => wslCommand(MINT_INPUT, command)
      expect(attempt).toThrow(PROGRAM_ERROR)
      try {
        attempt()
      } catch (error) {
        const message = (error as Error).message
        expect(message).not.toContain(command.trim())
        expect(message).not.toContain(MINT_DIR)
      }
    }
  )

  it('leaves it alone in the plain prefix form', () => {
    expect(wslCommand({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true }, '-claude')).toBe(
      'CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 -claude'
    )
  })

  it('accepts a - later on the line', () => {
    expect(wslCommand(MINT_INPUT, 'claude -p x')).toBe(`${CLEAR_ALL_CREDENTIALS} CLAUDE_CONFIG_DIR=${MINT_DIR} 'claude' -p x`)
  })
})

describe('the workbench path off and on WSL', () => {
  const withTab = '/work/a\tb/.workbench/agents/p1.html'
  const names = (wsl: boolean) =>
    paneVars({ wsl, kind: 'claude', paneId: 'p1', fullscreen: true, workbenchFile: withTab }).vars.map((v) => v.name)

  it('keeps a path with a tab natively, as before', () => {
    expect(names(false)).toContain('ADA_WORKBENCH')
  })

  it('drops it in WSL mode, where it may be typed', () => {
    expect(names(true)).not.toContain('ADA_WORKBENCH')
  })

  it('drops a path with a line break everywhere', () => {
    for (const wsl of [false, true]) {
      const { vars } = paneVars({ wsl, kind: 'claude', paneId: 'p1', fullscreen: true, workbenchFile: '/w/a\nb.html' })
      expect(vars.map((v) => v.name)).not.toContain('ADA_WORKBENCH')
    }
  })
})

describe('buildPaneLaunch safety', () => {
  it('refuses a value with a newline without naming the value', () => {
    const badValue = `${HOME}/a\nrm -rf ~`
    const vars: PaneVar[] = [{ name: 'CLAUDE_CONFIG_DIR', value: badValue, secret: false }]
    const attempt = () => buildPaneLaunch({ wsl: true, env: {}, vars, clear: [], command: 'claude' })
    expect(attempt).toThrow('unsafe pane variable CLAUDE_CONFIG_DIR')
    try {
      attempt()
    } catch (error) {
      expect((error as Error).message).not.toContain(badValue)
    }
  })

  it.each([
    ['NAK', `${HOME}/a\x15b`],
    ['ESC', `${HOME}/a\x1bb`],
    ['tab', `${HOME}/a\tb`],
    ['DEL', `${HOME}/a\x7fb`]
  ])('refuses a value with the control character %s', (_label, badValue) => {
    const vars: PaneVar[] = [{ name: 'CLAUDE_CONFIG_DIR', value: badValue, secret: false }]
    expect(() => buildPaneLaunch({ wsl: true, env: {}, vars, clear: [], command: 'claude' })).toThrow(
      'unsafe pane variable CLAUDE_CONFIG_DIR'
    )
  })

  it('refuses a control character in a value even without a command', () => {
    const vars: PaneVar[] = [{ name: 'CLAUDE_CONFIG_DIR', value: `${HOME}/a\x15b`, secret: false }]
    expect(() => buildPaneLaunch({ wsl: true, env: {}, vars, clear: [] })).toThrow(
      'unsafe pane variable CLAUDE_CONFIG_DIR'
    )
  })

  it('refuses a cleared name that is not a shell identifier', () => {
    expect(() =>
      buildPaneLaunch({ wsl: true, env: {}, vars: [], clear: ['X;rm'], command: 'claude' })
    ).toThrow('unsafe pane variable X;rm')
  })

  it('refuses a name that is not a shell identifier', () => {
    const vars: PaneVar[] = [{ name: 'BAD-NAME', value: 'x', secret: false }]
    expect(() => buildPaneLaunch({ wsl: true, env: {}, vars, clear: [], command: 'claude' })).toThrow(
      'unsafe pane variable BAD-NAME'
    )
  })
})
