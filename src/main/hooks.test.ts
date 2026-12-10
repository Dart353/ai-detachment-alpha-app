import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  HookWatcher,
  areBellHooksInstalled,
  hookCommand,
  hookCommandFor,
  installHooks,
  isHookInstalled,
  parentSessionOf,
  parseHookLine,
  powershellHookCarries,
  setHooksDir,
  turnContextFromTail
} from './hooks'
import { setProfileForTests } from './profile'
import type { HookEvent } from '../shared/types'

/**
 * Two things have to hold here: a hook line is read exactly as Claude Code wrote
 * it (including the subagent Stop we drop), and installing into a real
 * settings.json is safe to run twice over a file the user also owns.
 */

let dir = ''

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-hooks-'))
  setHooksDir(dir)
})

afterAll(() => {
  setHooksDir(null)
  fs.rmSync(dir, { recursive: true, force: true })
})

function readSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
}

function hookGroups(event: string): unknown[] {
  const hooks = readSettings().hooks as Record<string, unknown>
  return hooks[event] as unknown[]
}

describe('parseHookLine', () => {
  it('reads a Stop', () => {
    const line = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'abc-123',
      cwd: '/home/dev/project',
      transcript_path: '/home/dev/.claude/projects/-home-dev-project/abc-123.jsonl',
      prompt_id: 'prompt-1'
    })
    const event = parseHookLine(line, 1000)
    expect(event).toMatchObject({
      event: 'Stop',
      sessionId: 'abc-123',
      cwd: '/home/dev/project',
      promptId: 'prompt-1',
      parentSessionId: null,
      agentsRunning: false,
      ts: 1000
    })
  })

  it('reads a Notification with its message', () => {
    const line = JSON.stringify({
      hook_event_name: 'Notification',
      session_id: 'abc-123',
      message: 'Claude needs your permission to use Bash'
    })
    const event = parseHookLine(line, 2000)
    expect(event?.event).toBe('Notification')
    expect(event?.message).toBe('Claude needs your permission to use Bash')
  })

  it('reads a SubagentStop even when it quotes the subagent transcript', () => {
    const line = JSON.stringify({
      hook_event_name: 'SubagentStop',
      session_id: 'sub-9',
      transcript_path: '/p/abc-123/subagents/agent-7.jsonl'
    })
    const event = parseHookLine(line, 3000)
    expect(event?.event).toBe('SubagentStop')
    expect(event?.parentSessionId).toBe('abc-123')
  })

  it('drops a plain Stop fired by a subagent session', () => {
    const line = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'sub-9',
      transcript_path: '/p/abc-123/subagents/agent-7.jsonl'
    })
    expect(parseHookLine(line, 4000)).toBeNull()
  })

  it('ignores anything that is not one of our events', () => {
    expect(parseHookLine('', 0)).toBeNull()
    expect(parseHookLine('not json', 0)).toBeNull()
    expect(parseHookLine(JSON.stringify({ hook_event_name: 'PreToolUse' }), 0)).toBeNull()
  })

  it('flags a still-running background agent', () => {
    const line = JSON.stringify({
      hook_event_name: 'Stop',
      background_tasks: [
        { type: 'shell', status: 'running' },
        { type: 'agent', status: 'running' }
      ]
    })
    expect(parseHookLine(line, 0)?.agentsRunning).toBe(true)
  })

  it('carries the turn context a Stop is given', () => {
    const line = JSON.stringify({ hook_event_name: 'Stop', transcript_path: '/p/abc.jsonl' })
    const event = parseHookLine(line, 0, () => ({
      fromTaskNotification: true,
      agentsLaunched: true
    }))
    expect(event?.fromTaskNotification).toBe(true)
    expect(event?.agentsLaunched).toBe(true)
  })
})

describe('parentSessionOf', () => {
  it('names the session above a subagent transcript', () => {
    expect(parentSessionOf('/p/abc-123/subagents/agent-7.jsonl')).toBe('abc-123')
  })

  it('handles Windows separators', () => {
    expect(parentSessionOf('C:\\p\\abc-123\\subagents\\agent-7.jsonl')).toBe('abc-123')
  })

  it('is null for an ordinary transcript', () => {
    expect(parentSessionOf('/p/enc/abc-123.jsonl')).toBeNull()
    expect(parentSessionOf(null)).toBeNull()
  })
})

describe('turnContextFromTail', () => {
  it('spots a turn woken by a subagent reporting in', () => {
    const tail = [
      JSON.stringify({ type: 'user', origin: { kind: 'task-notification' } }),
      JSON.stringify({ type: 'assistant' })
    ].join('\n')
    expect(turnContextFromTail(tail)).toEqual({
      fromTaskNotification: true,
      agentsLaunched: false
    })
  })

  it('spots background agents launched by the turn', () => {
    const tail = [
      JSON.stringify({ type: 'user', promptSource: 'user' }),
      JSON.stringify({ type: 'user', toolUseResult: { status: 'async_launched' } })
    ].join('\n')
    expect(turnContextFromTail(tail)).toEqual({
      fromTaskNotification: false,
      agentsLaunched: true
    })
  })
})

describe('installHooks', () => {
  it('writes all three events into a fresh settings file', () => {
    expect(isHookInstalled()).toBe(false)
    expect(installHooks()).toEqual({ ok: true, alreadyInstalled: false })
    expect(isHookInstalled()).toBe(true)
    expect(areBellHooksInstalled()).toBe(true)
    expect(hookGroups('Stop')).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: hookCommand() }] }
    ])
  })

  it('is idempotent', () => {
    expect(installHooks()).toEqual({ ok: true, alreadyInstalled: true })
    expect(hookGroups('Notification')).toHaveLength(1)
  })

  it('tops up only the missing event and keeps the user their own hooks', () => {
    const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        model: 'claude-opus-5[1m]',
        hooks: {
          Stop: [userHook, { matcher: '', hooks: [{ type: 'command', command: hookCommand() }] }],
          Notification: [{ matcher: '', hooks: [{ type: 'command', command: hookCommand() }] }]
        }
      })
    )
    expect(isHookInstalled()).toBe(false)
    expect(areBellHooksInstalled()).toBe(true)

    expect(installHooks()).toEqual({ ok: true, alreadyInstalled: false })
    expect(hookGroups('Stop')).toHaveLength(2)
    expect(hookGroups('Stop')[0]).toEqual(userHook)
    expect(hookGroups('Notification')).toHaveLength(1)
    expect(hookGroups('SubagentStop')).toHaveLength(1)
    // unrelated settings survive the merge
    expect(readSettings().model).toBe('claude-opus-5[1m]')
  })
})

describe('hookCommandFor', () => {
  const defaultTarget = { kind: 'home' as const, segments: ['.claude', 'ada-hooks.jsonl'] }
  const profileTarget = { kind: 'home' as const, segments: ['.ada-dev', 'ada-hooks.jsonl'] }

  it.runIf(process.platform !== 'win32')('keeps the default POSIX command exactly as it was', () => {
    expect(hookCommand()).toBe(`{ cat; printf '\\n'; } >> "$HOME/.claude/ada-hooks.jsonl"`)
  })

  it('keeps the default PowerShell command exactly as it was', () => {
    expect(hookCommandFor(defaultTarget, 'powershell')).toBe(
      `powershell -NoProfile -Command "$in=[Console]::In.ReadToEnd(); Add-Content -Path \\"$env:USERPROFILE\\.claude\\ada-hooks.jsonl\\" -Value $in"`
    )
  })

  it("names a profile's own signal file in its home", () => {
    expect(hookCommandFor(profileTarget, 'posix')).toBe(
      `{ cat; printf '\\n'; } >> "$HOME/.ada-dev/ada-hooks.jsonl"`
    )
    expect(hookCommandFor(profileTarget, 'powershell')).toBe(
      `powershell -NoProfile -Command "$in=[Console]::In.ReadToEnd(); Add-Content -Path \\"$env:USERPROFILE\\.ada-dev\\ada-hooks.jsonl\\" -Value $in"`
    )
  })

  it('quotes an absolute path, spaces and quotes included', () => {
    const posixTarget = { kind: 'absolute' as const, path: "/tmp/ada test/it's/ada-hooks.jsonl" }
    expect(hookCommandFor(posixTarget, 'posix')).toBe(
      `{ cat; printf '\\n'; } >> '/tmp/ada test/it'\\''s/ada-hooks.jsonl'`
    )
    const windowsTarget = {
      kind: 'absolute' as const,
      path: "C:\\Users\\Dev\\AppData\\Roaming\\ADA test\\it's\\ada-hooks.jsonl"
    }
    expect(hookCommandFor(windowsTarget, 'powershell')).toBe(
      `powershell -NoProfile -Command "$in=[Console]::In.ReadToEnd(); Add-Content -LiteralPath 'C:\\Users\\Dev\\AppData\\Roaming\\ADA test\\it''s\\ada-hooks.jsonl' -Value $in"`
    )
  })

  it('doubles every character PowerShell reads as a single quote', () => {
    const quotes = "'\u2018\u2019\u201A\u201B"
    const target = { kind: 'absolute' as const, path: `C:\\ADA ${quotes}\\ada-hooks.jsonl` }
    expect(hookCommandFor(target, 'powershell')).toContain(
      `-LiteralPath 'C:\\ADA ''\u2018\u2018\u2019\u2019\u201A\u201A\u201B\u201B\\ada-hooks.jsonl'`
    )
  })
})

describe('powershellHookCarries', () => {
  it('carries a home target and a plain absolute path', () => {
    expect(powershellHookCarries({ kind: 'home', segments: ['.ada-dev', 'ada-hooks.jsonl'] })).toBe(true)
    expect(
      powershellHookCarries({ kind: 'absolute', path: "C:\\ADA test\\it's\\ada-hooks.jsonl" })
    ).toBe(true)
  })

  it('refuses a path an outer shell could expand or end', () => {
    for (const special of ['%', '$', '`', '"']) {
      const target = { kind: 'absolute' as const, path: `C:\\ADA${special}x\\ada-hooks.jsonl` }
      expect(powershellHookCarries(target)).toBe(false)
    }
  })
})

describe('under an isolated test profile', () => {
  let root = ''
  let home = ''
  let realDir = ''
  let realSettings: Buffer = Buffer.alloc(0)

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-hooks-profile-'))
    home = path.join(root, 'home')
    realDir = path.join(root, 'real-claude')
    fs.mkdirSync(home)
    fs.mkdirSync(realDir)
    const ours = { matcher: '', hooks: [{ type: 'command', command: hookCommand() }] }
    fs.writeFileSync(
      path.join(realDir, 'settings.json'),
      JSON.stringify({ hooks: { Stop: [ours], Notification: [ours], SubagentStop: [ours] } })
    )
    realSettings = fs.readFileSync(path.join(realDir, 'settings.json'))
    setHooksDir(realDir)
    setProfileForTests({
      spec: { kind: 'named', name: 'dev', rawName: 'dev' },
      realSetup: false,
      userDataDir: path.join(root, 'userData'),
      appData: root,
      home
    })
  })

  afterAll(() => {
    setProfileForTests(null)
    setHooksDir(dir)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const profileSettingsPath = (): string => path.join(home, '.ada-dev', 'claude-settings.json')

  it('never reads the real settings file', () => {
    expect(isHookInstalled()).toBe(false)
    expect(areBellHooksInstalled()).toBe(false)
  })

  it("installs into the profile's own settings file only", () => {
    expect(installHooks()).toEqual({ ok: true, alreadyInstalled: false })
    const settings = JSON.parse(fs.readFileSync(profileSettingsPath(), 'utf8'))
    for (const event of ['Stop', 'Notification', 'SubagentStop']) {
      const groups = settings.hooks[event] as { hooks: { command: string }[] }[]
      expect(groups).toHaveLength(1)
      expect(groups[0].hooks[0].command).toMatch(/\.ada-dev[\\/]ada-hooks\.jsonl/)
    }
    expect(isHookInstalled()).toBe(true)
    expect(areBellHooksInstalled()).toBe(true)
    expect(fs.readFileSync(path.join(realDir, 'settings.json'))).toEqual(realSettings)
    expect(fs.readdirSync(realDir)).toEqual(['settings.json'])
  })

  it('is idempotent in the profile file too', () => {
    expect(installHooks()).toEqual({ ok: true, alreadyInstalled: true })
    const settings = JSON.parse(fs.readFileSync(profileSettingsPath(), 'utf8'))
    expect(settings.hooks.Stop).toHaveLength(1)
    expect(settings.hooks.Notification).toHaveLength(1)
    expect(settings.hooks.SubagentStop).toHaveLength(1)
  })

  it("tails the profile's own signal file", () => {
    const sessions: (string | null)[] = []
    const watcher = new HookWatcher((event) => sessions.push(event.sessionId))
    try {
      watcher.start()
      const signal = path.join(home, '.ada-dev', 'ada-hooks.jsonl')
      expect(fs.existsSync(signal)).toBe(true)
      fs.appendFileSync(signal, JSON.stringify({ hook_event_name: 'Stop', session_id: 'dev-1' }) + '\n')
      watcher['drain']()
      expect(sessions).toEqual(['dev-1'])
      expect(fs.readdirSync(realDir)).toEqual(['settings.json'])
    } finally {
      watcher.dispose()
    }
  })
})

describe('under an isolated profile whose ADA home links into the real .claude', () => {
  let home = ''
  let realClaude = ''
  const history = JSON.stringify({ hook_event_name: 'Stop', session_id: 'installed-ada' }) + '\n'

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-hooks-link-'))
    realClaude = path.join(home, '.claude')
    fs.mkdirSync(realClaude)
    fs.writeFileSync(path.join(realClaude, 'ada-hooks.jsonl'), history)
    fs.symlinkSync(realClaude, path.join(home, '.ada-dev'), 'dir')
    setProfileForTests({
      spec: { kind: 'named', name: 'dev', rawName: 'dev' },
      realSetup: false,
      userDataDir: path.join(home, 'userData'),
      appData: home,
      home
    })
  })

  afterAll(() => {
    setProfileForTests(null)
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('neither reads, replays nor creates anything there', () => {
    const events: HookEvent[] = []
    const watcher = new HookWatcher((event) => events.push(event))
    try {
      watcher.start()
      watcher['drain']()
      // a line the installed ADA's hook adds later is not this copy's to read either
      fs.appendFileSync(path.join(realClaude, 'ada-hooks.jsonl'), history)
      watcher['drain']()
      expect(events).toEqual([])
      expect(fs.readFileSync(path.join(realClaude, 'ada-hooks.jsonl'), 'utf8')).toBe(history + history)
      expect(fs.readdirSync(realClaude)).toEqual(['ada-hooks.jsonl'])
    } finally {
      watcher.dispose()
    }
  })

  it('refuses to install there', () => {
    expect(installHooks()).toEqual({ ok: false, error: 'A test profile may not write there.' })
    expect(fs.readdirSync(realClaude)).toEqual(['ada-hooks.jsonl'])
  })
})

describe('HookWatcher when the signal path changes', () => {
  let first = ''
  let second = ''
  const stopLine = (session: string): string =>
    JSON.stringify({ hook_event_name: 'Stop', session_id: session }) + '\n'

  beforeAll(() => {
    first = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-hooks-first-'))
    second = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-hooks-second-'))
    fs.writeFileSync(path.join(second, 'ada-hooks.jsonl'), stopLine('old-1') + stopLine('old-2'))
  })

  afterAll(() => {
    setHooksDir(dir)
    fs.rmSync(first, { recursive: true, force: true })
    fs.rmSync(second, { recursive: true, force: true })
  })

  it("skips the new file's history and reads only what arrives after the switch", () => {
    const sessions: (string | null)[] = []
    const watcher = new HookWatcher((event) => sessions.push(event.sessionId))
    try {
      setHooksDir(first)
      watcher.start()
      fs.appendFileSync(path.join(first, 'ada-hooks.jsonl'), stopLine('first-1'))
      watcher['drain']()
      expect(sessions).toEqual(['first-1'])

      setHooksDir(second)
      watcher['drain']()
      expect(sessions).toEqual(['first-1'])

      fs.appendFileSync(path.join(second, 'ada-hooks.jsonl'), stopLine('second-1'))
      watcher['drain']()
      expect(sessions).toEqual(['first-1', 'second-1'])
    } finally {
      watcher.dispose()
    }
  })
})
