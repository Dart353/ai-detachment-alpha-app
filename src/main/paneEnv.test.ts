import { describe, expect, it } from 'vitest'
import { shellQuote } from '../shared/shellQuote'
import type { PaneKind } from '../shared/types'
import type { AccountEnv } from './accounts'
import { buildPaneLaunch, paneVars, type PaneVar, type PaneVarsInput } from './paneEnv'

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

/** The assignment as it must appear in the typed line: bare when safe, single-quoted otherwise. */
function expectedAssignment(paneVar: PaneVar): string {
  const bare = /^[A-Za-z0-9_\/.:@%+,-]+$/.test(paneVar.value)
  return `${paneVar.name}=${bare ? paneVar.value : shellQuote(paneVar.value)}`
}

function typesAssignment(command: string, assignment: string): boolean {
  return command.startsWith(`${assignment} `) || command.includes(` ${assignment} `)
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

function wslCommand(varsInput: PaneVarsInput, command: string): string | undefined {
  const { vars, clear } = paneVars(varsInput)
  return buildPaneLaunch({ wsl: true, env: childEnv(vars, clear), vars, clear, command }).command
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
    'routes every var once: %s',
    (_label, matrixCase) => {
      const { vars, clear, input, inputSnapshot, result } = launch(matrixCase)
      const entries = wslenvEntries(result.env)
      const inheritedEntries = (matrixCase.inheritedWslenv ?? '').split(':').filter(Boolean)
      const firstInherited = new Map<string, string>()
      for (const entry of inheritedEntries) {
        if (!firstInherited.has(entryName(entry))) firstInherited.set(entryName(entry), entry)
      }

      // (a) with a command every plain var is typed with its value and not
      // added to WSLENV by ADA; secret and startup vars (and every var when
      // there is no command) are listed exactly once as NAME/u
      for (const paneVar of vars) {
        const sendsByWslenv = paneVar.secret || paneVar.startup === true || result.command === undefined
        if (sendsByWslenv) {
          expect(isTyped(result.command, paneVar.name)).toBe(false)
          expect(entries.filter((entry) => entry === `${paneVar.name}/u`)).toHaveLength(1)
        } else {
          expect(typesAssignment(result.command ?? '', expectedAssignment(paneVar))).toBe(true)
          const inheritedEntry = firstInherited.get(paneVar.name)
          expect(entries.filter((entry) => entryName(entry) === paneVar.name)).toEqual(
            inheritedEntry ? [inheritedEntry] : []
          )
        }
      }

      // (b) no secret value is typed
      for (const paneVar of vars.filter((candidate) => candidate.secret)) {
        expect(result.command ?? '').not.toContain(paneVar.value)
      }

      // (c) inherited entries ADA does not manage survive once, as spelled
      const managedNames = new Set([...vars.map((paneVar) => paneVar.name), ...clear])
      for (const [name, entry] of firstInherited) {
        if (managedNames.has(name)) continue
        expect(entries.filter((candidate) => entryName(candidate) === name)).toEqual([entry])
      }

      // (d) no name twice in WSLENV
      const names = entries.map(entryName)
      expect(new Set(names).size).toBe(names.length)

      // (e) the env -u set is exactly clear, and no env word without it
      if (result.command !== undefined) {
        expect(typedUnsets(result.command)).toEqual(clear)
        if (clear.length === 0) expect(result.command.split(' ')).not.toContain('env')
      }

      expect(result.command === undefined).toBe(matrixCase.command === undefined)
      expect(input).toEqual(inputSnapshot)
    }
  )
})

describe('buildPaneLaunch typed line', () => {
  it('types the plain vars of a subscription Claude pane and clears the unused credentials', () => {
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
        CLAUDE_COMMAND
    )
    expect(result.env.WSLENV).toBe('TERM/u:DISABLE_AUTO_UPDATE/u:CLAUDE_CODE_OAUTH_TOKEN/u')
  })

  it('uses the plain prefix for the default account with fullscreen on', () => {
    expect(wslCommand({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: true }, 'claude')).toBe(
      'CLAUDE_CODE_NO_FLICKER=1 ADA_PANE_ID=p1 claude'
    )
  })

  it('clears the flicker flag for the default account with fullscreen off', () => {
    expect(wslCommand({ wsl: true, kind: 'claude', paneId: 'p1', fullscreen: false }, 'claude')).toBe(
      'env -u CLAUDE_CODE_NO_FLICKER ADA_PANE_ID=p1 claude'
    )
  })

  it('clears every credential for the mint run', () => {
    expect(
      wslCommand(
        { wsl: true, kind: 'terminal', paneId: 'p1', fullscreen: true, account: { configDir: MINT_DIR } },
        'claude setup-token'
      )
    ).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
        `CLAUDE_CONFIG_DIR=${MINT_DIR} claude setup-token`
    )
  })

  it('single-quotes a config dir with a space and a quote', () => {
    const command = wslCommand(
      {
        wsl: true,
        kind: 'terminal',
        paneId: 'p1',
        fullscreen: true,
        account: { configDir: `${HOME}/my dir/it's` }
      },
      'claude setup-token'
    )
    expect(command).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
        `CLAUDE_CONFIG_DIR='${HOME}/my dir/it'\\''s' claude setup-token`
    )
  })

  it('single-quotes a value zsh would expand after = or :=', () => {
    const command = wslCommand(
      { wsl: true, kind: 'terminal', paneId: 'p1', fullscreen: true, account: { configDir: `${HOME}/a:=ls` } },
      'claude setup-token'
    )
    expect(command).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
        `CLAUDE_CONFIG_DIR='${HOME}/a:=ls' claude setup-token`
    )
  })

  it('single-quotes a hostile value so nothing in it is expanded', () => {
    const command = wslCommand(
      {
        wsl: true,
        kind: 'terminal',
        paneId: 'p1',
        fullscreen: true,
        account: { configDir: `${HOME}/$x \`y\` !z ~w -q` }
      },
      'claude setup-token'
    )
    expect(command).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
        "CLAUDE_CONFIG_DIR='/home/tester/$x `y` !z ~w -q' claude setup-token"
    )
  })

  it('returns the command unchanged when nothing is typed or cleared', () => {
    expect(wslCommand({ wsl: true, kind: 'terminal', paneId: 'p1', fullscreen: true }, 'ls')).toBe('ls')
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
