import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IPty } from 'node-pty'
import { PtyManager, scanPromptSignal, type PtyManagerDeps, type PtySpawn } from './ptyManager'
import type { SpawnOpts } from '../shared/types'

// node-pty is a native module built for Electron's ABI; the manager only ever
// touches it through the injectable spawn seam, so the import is stubbed out.
// The prompt-ready gate is a Unix affair: a native Windows pane starts
// `ready: true` by design (PowerShell has no bracketed-paste signal to wait
// for), so the tests that watch the gate hold describe behaviour that does
// not exist there. WSL panes on Windows do wait, but the tests run native.
const unixOnly = it.skipIf(process.platform === 'win32')

vi.mock('node-pty', () => ({
  spawn: () => {
    throw new Error('node-pty must not be spawned from tests')
  }
}))

// WSL mode is switched per test; every other test runs native.
const wsl = vi.hoisted(() => ({ on: false }))
vi.mock('./platform', () => ({ isWsl: () => wsl.on, wslDistro: () => 'TestDistro' }))

const PROMPT_READY_SIGNAL = '\x1b[?2004h'

interface FakePty {
  proc: IPty
  writes: string[]
  killed: boolean
  emitData(data: string): void
  emitExit(exitCode: number): void
}

/** A stand-in for one node-pty process, with its callbacks driven by hand. */
function fakePty(pid: number): FakePty {
  let dataHandler: ((data: string) => void) | null = null
  let exitHandler: ((event: { exitCode: number }) => void) | null = null
  const fake = {
    proc: {
      pid,
      write: (data: string) => fake.writes.push(data),
      kill: () => {
        fake.killed = true
      },
      pause: () => undefined,
      resume: () => undefined,
      resize: () => undefined,
      onData: (handler: (data: string) => void) => {
        dataHandler = handler
      },
      onExit: (handler: (event: { exitCode: number }) => void) => {
        exitHandler = handler
      }
    } as unknown as IPty,
    writes: [] as string[],
    killed: false,
    emitData: (data: string) => dataHandler?.(data),
    emitExit: (exitCode: number) => exitHandler?.({ exitCode })
  }
  return fake
}

/** What one call to the spawn seam was given. */
interface SpawnCall {
  file: string
  args: string[]
  options: Parameters<PtySpawn>[2]
}

/** A manager whose spawns are fakes, plus the fakes and the spawn calls in order. */
function managerWithFakes(
  overrides: Partial<Pick<PtyManagerDeps, 'fullscreenTui' | 'accountEnv'>> = {}
): { manager: PtyManager; spawned: FakePty[]; calls: SpawnCall[] } {
  const spawned: FakePty[] = []
  const calls: SpawnCall[] = []
  const spawnPty: PtySpawn = (file, args, options) => {
    calls.push({ file, args, options })
    const fake = fakePty(1000 + spawned.length)
    spawned.push(fake)
    return fake.proc
  }
  const manager = new PtyManager({
    fullscreenTui: () => true,
    shellPath: () => undefined,
    accountEnv: () => undefined,
    spawnPty,
    ...overrides
  })
  return { manager, spawned, calls }
}

const claudePane: SpawnOpts = { id: 'pane-1', kind: 'claude', command: 'claude' }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  wsl.on = false
})

describe('scanPromptSignal', () => {
  it('finds the signal inside one chunk', () => {
    const scan = scanPromptSignal('', `noise${PROMPT_READY_SIGNAL}more`)
    expect(scan.found).toBe(true)
    expect(scan.tail).toBe('')
  })

  it('finds the signal split across two chunks at every byte boundary', () => {
    for (let cut = 1; cut < PROMPT_READY_SIGNAL.length; cut++) {
      const first = scanPromptSignal('', `prefix${PROMPT_READY_SIGNAL.slice(0, cut)}`)
      expect(first.found).toBe(false)
      const second = scanPromptSignal(first.tail, `${PROMPT_READY_SIGNAL.slice(cut)}suffix`)
      expect(second.found, `boundary ${cut}`).toBe(true)
    }
  })

  it('reports nothing for output without the signal', () => {
    expect(scanPromptSignal('', 'plain output\r\n').found).toBe(false)
    // A lone bracketed-paste DISABLE is not the enable sequence.
    expect(scanPromptSignal('', '\x1b[?2004l').found).toBe(false)
  })

  it('keeps the tail bounded to one byte short of the signal', () => {
    let tail = ''
    for (let chunk = 0; chunk < 50; chunk++) {
      tail = scanPromptSignal(tail, 'x'.repeat(4096)).tail
      expect(tail.length).toBeLessThanOrEqual(PROMPT_READY_SIGNAL.length - 1)
    }
  })
})

describe('PtyManager command injection', () => {
  unixOnly('holds the launch command until the shell signals it is reading', () => {
    const { manager, spawned } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)
    const shell = spawned[0]

    shell.emitData('Last login: today\r\n')
    expect(shell.writes).toEqual([])

    shell.emitData(PROMPT_READY_SIGNAL)
    expect(shell.writes).toEqual(['claude\r'])
  })

  it('writes the command once even when the signal arrives twice', () => {
    const { manager, spawned } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)
    const shell = spawned[0]

    shell.emitData(PROMPT_READY_SIGNAL)
    shell.emitData(PROMPT_READY_SIGNAL)
    expect(shell.writes).toEqual(['claude\r'])
  })

  unixOnly('writes the command after the fallback timeout for a shell that never signals', () => {
    vi.useFakeTimers()
    const { manager, spawned } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)
    const shell = spawned[0]

    vi.advanceTimersByTime(4999)
    expect(shell.writes).toEqual([])

    vi.advanceTimersByTime(1)
    expect(shell.writes).toEqual(['claude\r'])
  })

  unixOnly('does not type into a pane that was killed before it became ready', () => {
    vi.useFakeTimers()
    const { manager, spawned } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)
    const shell = spawned[0]

    manager.kill(claudePane.id)
    vi.advanceTimersByTime(10_000)
    expect(shell.writes).toEqual([])
    expect(shell.killed).toBe(true)
  })
})

describe('PtyManager proc identity', () => {
  it("ignores a stale exit so it cannot evict a respawn under the same id", () => {
    const { manager, spawned } = managerWithFakes()
    const exits: string[] = []
    const onExit = (id: string): void => {
      exits.push(id)
    }
    manager.spawn(claudePane, () => undefined, onExit)
    manager.spawn(claudePane, () => undefined, onExit)
    const [first, second] = spawned

    // The killed shell's exit lands after the replacement has registered.
    first.emitExit(0)
    expect(exits).toEqual([])

    manager.write(claudePane.id, 'echo hi\r')
    expect(second.writes).toContain('echo hi\r')

    second.emitExit(0)
    expect(exits).toEqual([claudePane.id])
  })

  unixOnly('drops output-driven readiness from a stale proc', () => {
    const { manager, spawned } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)
    manager.spawn(claudePane, () => undefined, () => undefined)
    const [first, second] = spawned

    first.emitData(PROMPT_READY_SIGNAL)
    expect(first.writes).toEqual([])

    second.emitData(PROMPT_READY_SIGNAL)
    expect(second.writes).toEqual(['claude\r'])
  })
})

const FAKE_OAUTH_TOKEN = 'sk-ant-oat01-' + 'a'.repeat(67)
const FAKE_API_KEY = 'sk-ant-api03-' + 'b'.repeat(40)
const WORKBENCH_FILE = '/home/tester/proj/.workbench/agents/pane-1.html'
const RESUME_COMMAND = 'claude --resume 0123abcd-ef'

/** Inherited variables ADA must strip, replace or leave alone. */
function stubInheritedEnv(): void {
  vi.stubEnv('ANTHROPIC_API_KEY', FAKE_API_KEY)
  vi.stubEnv('CLAUDECODE', '1')
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'parent-session')
  vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', '1')
  vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli')
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
  vi.stubEnv('CLAUDE_CODE_NO_FLICKER', '1')
  vi.stubEnv('ADA_WORKBENCH', '/home/tester/other/.workbench/agents/other.html')
  vi.stubEnv('ADA_PANE_ID', 'other-pane')
  vi.stubEnv('WSLENV', 'FOO/p')
}

/** process.env as the test stubbed it, minus every name ADA always strips. */
function inheritedBase(): Record<string, string> {
  const base = { ...process.env } as Record<string, string>
  for (const name of [
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_ENTRYPOINT',
    'ELECTRON_RUN_AS_NODE',
    'CLAUDE_CODE_NO_FLICKER',
    'ADA_WORKBENCH',
    'ADA_PANE_ID'
  ]) {
    delete base[name]
  }
  return base
}

/** The first thing typed into the pane once its shell shows a prompt. */
function typedAfterPrompt(shell: FakePty): string | undefined {
  shell.emitData(PROMPT_READY_SIGNAL)
  return shell.writes[0]
}

function wslenvEntries(env: Record<string, string>): string[] {
  return (env.WSLENV ?? '').split(':').filter((entry) => entry)
}

describe('PtyManager pane environment off WSL', () => {
  it('gives a subscription Claude pane exactly today\'s env plus its pane id', () => {
    stubInheritedEnv()
    const { manager, spawned, calls } = managerWithFakes({
      accountEnv: () => ({ configDir: '/tmp/acct', oauthToken: FAKE_OAUTH_TOKEN })
    })
    manager.spawn(
      { id: 'pane-1', kind: 'claude', command: RESUME_COMMAND, accountId: 'work', workbenchFile: WORKBENCH_FILE },
      () => undefined,
      () => undefined
    )

    const expected = inheritedBase()
    delete expected.ANTHROPIC_API_KEY
    delete expected.ANTHROPIC_AUTH_TOKEN
    expect(calls[0].options.env).toEqual({
      ...expected,
      TERM: 'xterm-256color',
      DISABLE_AUTO_UPDATE: 'true',
      CLAUDE_CODE_NO_FLICKER: '1',
      ADA_WORKBENCH: WORKBENCH_FILE,
      CLAUDE_CONFIG_DIR: '/tmp/acct',
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
      ADA_PANE_ID: 'pane-1',
      WSLENV: 'FOO/p'
    })
    expect(calls[0].options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(typedAfterPrompt(spawned[0])).toBe(`${RESUME_COMMAND}\r`)
  })

  it('gives a default-account Claude pane every inherited credential unchanged', () => {
    stubInheritedEnv()
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'fake-auth-token')
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', FAKE_OAUTH_TOKEN)
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/home/tester/.claude-own')
    const { manager, calls } = managerWithFakes()
    manager.spawn(claudePane, () => undefined, () => undefined)

    expect(calls[0].options.env).toEqual({
      ...inheritedBase(),
      TERM: 'xterm-256color',
      DISABLE_AUTO_UPDATE: 'true',
      CLAUDE_CODE_NO_FLICKER: '1',
      ADA_PANE_ID: 'pane-1',
      ANTHROPIC_API_KEY: FAKE_API_KEY,
      ANTHROPIC_AUTH_TOKEN: 'fake-auth-token',
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
      CLAUDE_CONFIG_DIR: '/home/tester/.claude-own',
      WSLENV: 'FOO/p'
    })
  })

  it('gives an API-key account pane its own key and none of the inherited tokens', () => {
    stubInheritedEnv()
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'fake-auth-token')
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', FAKE_OAUTH_TOKEN)
    const accountKey = 'sk-ant-api03-' + 'c'.repeat(40)
    const { manager, calls } = managerWithFakes({
      accountEnv: () => ({ configDir: '/tmp/acct-key', apiKey: accountKey })
    })
    manager.spawn({ ...claudePane, accountId: 'key' }, () => undefined, () => undefined)

    const expected = inheritedBase()
    delete expected.ANTHROPIC_AUTH_TOKEN
    delete expected.CLAUDE_CODE_OAUTH_TOKEN
    expect(calls[0].options.env).toEqual({
      ...expected,
      TERM: 'xterm-256color',
      DISABLE_AUTO_UPDATE: 'true',
      CLAUDE_CODE_NO_FLICKER: '1',
      ADA_PANE_ID: 'pane-1',
      CLAUDE_CONFIG_DIR: '/tmp/acct-key',
      ANTHROPIC_API_KEY: accountKey
    })
  })

  it('gives a terminal pane the inherited env plus the startup variables only', () => {
    stubInheritedEnv()
    const { manager, calls } = managerWithFakes()
    manager.spawn(
      { id: 'pane-2', kind: 'terminal', workbenchFile: WORKBENCH_FILE },
      () => undefined,
      () => undefined
    )

    expect(calls[0].options.env).toEqual({
      ...inheritedBase(),
      TERM: 'xterm-256color',
      DISABLE_AUTO_UPDATE: 'true'
    })
  })

  it('gives an ssh pane the inherited env plus the startup variables and types its command as is', () => {
    stubInheritedEnv()
    const { manager, spawned, calls } = managerWithFakes()
    manager.spawn(
      { id: 'pane-3', kind: 'ssh', command: 'ssh host', workbenchFile: WORKBENCH_FILE },
      () => undefined,
      () => undefined
    )

    expect(calls[0].options.env).toEqual({
      ...inheritedBase(),
      TERM: 'xterm-256color',
      DISABLE_AUTO_UPDATE: 'true'
    })
    expect(typedAfterPrompt(spawned[0])).toBe('ssh host\r')
  })

  it('strips an inherited fullscreen flag when the setting is off', () => {
    stubInheritedEnv()
    const { manager, calls } = managerWithFakes({ fullscreenTui: () => false })
    manager.spawn(claudePane, () => undefined, () => undefined)

    expect(calls[0].options.env).not.toHaveProperty('CLAUDE_CODE_NO_FLICKER')
  })
})

describe('PtyManager pane environment in WSL mode', () => {
  it('launches wsl.exe into the pane\'s Linux folder', () => {
    wsl.on = true
    const { manager, calls } = managerWithFakes()
    manager.spawn({ ...claudePane, cwd: '/home/tester/proj' }, () => undefined, () => undefined)

    expect(calls[0].file).toBe('wsl.exe')
    expect(calls[0].args).toEqual(['-d', 'TestDistro', '--cd', '/home/tester/proj'])
  })

  it('types plain variables and lists every variable in WSLENV', () => {
    wsl.on = true
    stubInheritedEnv()
    const { manager, spawned, calls } = managerWithFakes({
      accountEnv: () => ({ configDir: '/home/tester/.ada/accounts/claude/work', oauthToken: FAKE_OAUTH_TOKEN })
    })
    manager.spawn(
      { id: 'pane-1', kind: 'claude', command: RESUME_COMMAND, accountId: 'work', workbenchFile: WORKBENCH_FILE },
      () => undefined,
      () => undefined
    )

    const typed = typedAfterPrompt(spawned[0]) ?? ''
    expect(typed.startsWith('env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN ')).toBe(true)
    expect(typed.endsWith(" 'claude' --resume 0123abcd-ef\r")).toBe(true)
    expect(typed).toContain('CLAUDE_CONFIG_DIR=/home/tester/.ada/accounts/claude/work')
    expect(typed).toContain('ADA_PANE_ID=pane-1')
    expect(typed).not.toContain(FAKE_OAUTH_TOKEN)

    const entries = wslenvEntries(calls[0].options.env)
    for (const entry of [
      'FOO/p',
      'TERM/u',
      'DISABLE_AUTO_UPDATE/u',
      'CLAUDE_CODE_NO_FLICKER/u',
      'ADA_WORKBENCH/u',
      'ADA_PANE_ID/u',
      'CLAUDE_CONFIG_DIR/u',
      'CLAUDE_CODE_OAUTH_TOKEN/u'
    ]) {
      expect(entries.filter((listed) => listed === entry), entry).toHaveLength(1)
    }
  })

  it('types an API-key account\'s config dir and lists its key in WSLENV without typing it', () => {
    wsl.on = true
    stubInheritedEnv()
    const accountKey = 'sk-ant-api03-' + 'c'.repeat(40)
    const configDir = '/home/tester/.ada/accounts/claude/key'
    const { manager, spawned, calls } = managerWithFakes({ accountEnv: () => ({ configDir, apiKey: accountKey }) })
    manager.spawn({ ...claudePane, accountId: 'key' }, () => undefined, () => undefined)

    const typed = typedAfterPrompt(spawned[0]) ?? ''
    expect(typed.startsWith('env -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ')).toBe(true)
    expect(typed).toContain(` CLAUDE_CONFIG_DIR=${configDir} `)
    expect(typed).not.toContain(accountKey)
    expect(typed).not.toContain(FAKE_API_KEY)
    expect(typed).not.toContain('ANTHROPIC_API_KEY')

    const env = calls[0].options.env
    expect(env.ANTHROPIC_API_KEY).toBe(accountKey)
    const entries = wslenvEntries(env)
    expect(entries.filter((listed) => listed === 'ANTHROPIC_API_KEY/u')).toHaveLength(1)
    expect(entries.filter((listed) => listed === 'CLAUDE_CONFIG_DIR/u')).toHaveLength(1)
  })

  it('types a Claude pane\'s workbench file and lists it in WSLENV', () => {
    wsl.on = true
    stubInheritedEnv()
    const { manager, spawned, calls } = managerWithFakes()
    manager.spawn({ ...claudePane, workbenchFile: WORKBENCH_FILE }, () => undefined, () => undefined)

    const typed = typedAfterPrompt(spawned[0]) ?? ''
    expect(typed).toBe(`CLAUDE_CODE_NO_FLICKER=1 ADA_WORKBENCH=${WORKBENCH_FILE} ADA_PANE_ID=pane-1 claude\r`)
    const env = calls[0].options.env
    expect(env.ADA_WORKBENCH).toBe(WORKBENCH_FILE)
    expect(wslenvEntries(env).filter((listed) => listed === 'ADA_WORKBENCH/u')).toHaveLength(1)
  })

  it('types the mint run\'s staging folder and clears every credential', () => {
    wsl.on = true
    stubInheritedEnv()
    const { manager, spawned } = managerWithFakes()
    manager.spawn(
      {
        id: 'mint-1',
        kind: 'terminal',
        command: 'claude setup-token',
        mint: { configDir: '/home/tester/.ada/accounts/claude/.mint-abc' }
      },
      () => undefined,
      () => undefined
    )

    expect(typedAfterPrompt(spawned[0])).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
        "CLAUDE_CONFIG_DIR=/home/tester/.ada/accounts/claude/.mint-abc 'claude' setup-token\r"
    )
  })

  it('types nothing into a terminal pane without a command and lists its variables in WSLENV', () => {
    wsl.on = true
    const { manager, spawned, calls } = managerWithFakes()
    manager.spawn({ id: 'pane-2', kind: 'terminal' }, () => undefined, () => undefined)

    spawned[0].emitData(PROMPT_READY_SIGNAL)
    expect(spawned[0].writes).toEqual([])
    const entries = wslenvEntries(calls[0].options.env)
    expect(entries).toContain('TERM/u')
    expect(entries).toContain('DISABLE_AUTO_UPDATE/u')
  })
})
