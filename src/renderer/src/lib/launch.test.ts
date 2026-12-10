import { describe, expect, it } from 'vitest'
import type { Pane, PaneKind } from '../../../shared/types'
import { buildLaunchCommand, paneShellFor } from './launch'

function pane(kind: PaneKind, over: Partial<Pane> = {}): Pane {
  return { id: 'pane-1', name: 'Pane', kind, cwd: '/p', createdAt: 0, ...over }
}

const SESSION_ID = '0f8c1b2a-3d4e-5f60-7182-93a4b5c6d7e8'

describe('buildLaunchCommand — claude', () => {
  it('is a bare `claude` with nothing to resume', () => {
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false })).toBe('claude')
  })

  it('resumes only when the transcript still exists', () => {
    const withSession = pane('claude', { sessionId: SESSION_ID })
    expect(buildLaunchCommand(withSession, { hasTranscript: true })).toBe(
      `claude --resume ${SESSION_ID}`
    )
    expect(buildLaunchCommand(withSession, { hasTranscript: false })).toBe('claude')
  })

  it('appends plan mode after the resume flag', () => {
    const planned = pane('claude', { sessionId: SESSION_ID, planMode: true })
    expect(buildLaunchCommand(planned, { hasTranscript: true })).toBe(
      `claude --resume ${SESSION_ID} --permission-mode plan`
    )
    expect(buildLaunchCommand(pane('claude', { planMode: true }), { hasTranscript: false })).toBe(
      'claude --permission-mode plan'
    )
  })

  it('passes model and effort through, and drops ones the CLI would not take', () => {
    expect(
      buildLaunchCommand(pane('claude', { model: 'sonnet', effort: 'max', planMode: true }), {
        hasTranscript: false
      })
    ).toBe('claude --permission-mode plan --model sonnet --effort max')
    expect(buildLaunchCommand(pane('claude', { model: 'claude-opus-5' }), { hasTranscript: false })).toBe(
      'claude --model claude-opus-5'
    )
    for (const model of ['opus; rm -rf /', 'Opus', ' sonnet', '']) {
      expect(buildLaunchCommand(pane('claude', { model }), { hasTranscript: false })).toBe('claude')
    }
    expect(
      buildLaunchCommand(pane('claude', { effort: 'turbo' as unknown as 'max' }), { hasTranscript: false })
    ).toBe('claude')
  })

  it('omits the resume flag for a session id that is not one', () => {
    for (const sessionId of ['../../etc/passwd', 'abc; rm -rf /', 'short', '']) {
      expect(buildLaunchCommand(pane('claude', { sessionId }), { hasTranscript: true })).toBe(
        'claude'
      )
    }
  })

  it('uses a configured CLI path, quoting it only when it has whitespace', () => {
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false, cliPath: '/opt/bin/claude' }))
      .toBe('/opt/bin/claude')
    expect(
      buildLaunchCommand(pane('claude'), { hasTranscript: false, cliPath: '/opt/my tools/claude' })
    ).toBe(`'/opt/my tools/claude'`)
  })
})

describe('buildLaunchCommand — a test profile settings file', () => {
  const SETTINGS = '/home/me/.ada-dev/claude-settings.json'

  it('appends --settings last, quoted, after model and effort', () => {
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile: SETTINGS })).toBe(
      `claude --settings '${SETTINGS}'`
    )
    const full = pane('claude', { sessionId: SESSION_ID, planMode: true, model: 'sonnet', effort: 'max' })
    expect(buildLaunchCommand(full, { hasTranscript: true, settingsFile: SETTINGS })).toBe(
      `claude --resume ${SESSION_ID} --permission-mode plan --model sonnet --effort max --settings '${SETTINGS}'`
    )
  })

  it('quotes a path with a space and a single quote', () => {
    expect(
      buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile: "/home/me/it's here/s.json" })
    ).toBe(`claude --settings '/home/me/it'\\''s here/s.json'`)
  })

  it('leaves the command alone for an empty path', () => {
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile: '' })).toBe('claude')
  })

  it('is ignored by ssh and terminal panes', () => {
    expect(
      buildLaunchCommand(pane('ssh', { sshHost: 'build-box' }), { hasTranscript: false, settingsFile: SETTINGS })
    ).toBe('ssh build-box')
    expect(buildLaunchCommand(pane('terminal'), { hasTranscript: false, settingsFile: SETTINGS })).toBeUndefined()
  })
})

describe('buildLaunchCommand — a settings file in a PowerShell pane', () => {
  const launch = (settingsFile: string): string | undefined =>
    buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile, shell: 'powershell' })

  it('single-quotes a plain Windows path as it is', () => {
    expect(launch('C:\\Users\\me\\.ada-dev\\claude-settings.json')).toBe(
      "claude --settings 'C:\\Users\\me\\.ada-dev\\claude-settings.json'"
    )
  })

  it('doubles an apostrophe and keeps a space inside the quotes', () => {
    expect(launch("C:\\Users\\O'Brien\\My Files\\s.json")).toBe(
      "claude --settings 'C:\\Users\\O''Brien\\My Files\\s.json'"
    )
  })

  it('doubles every character PowerShell reads as a single quote', () => {
    expect(launch('C:\\Users\\O\u2019Brien\\s.json')).toBe("claude --settings 'C:\\Users\\O\u2019\u2019Brien\\s.json'")
    expect(launch('C:\\a\u2018b\u201Ac\u201Bd\\s.json')).toBe(
      "claude --settings 'C:\\a\u2018\u2018b\u201A\u201Ac\u201B\u201Bd\\s.json'"
    )
  })

  it('keeps the POSIX form when the shell is posix or unset', () => {
    const file = "/home/me/it's here/s.json"
    const posix = `claude --settings '/home/me/it'\\''s here/s.json'`
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile: file, shell: 'posix' })).toBe(posix)
    expect(buildLaunchCommand(pane('claude'), { hasTranscript: false, settingsFile: file })).toBe(posix)
  })
})

describe('paneShellFor', () => {
  it('is posix off Windows with no Terminal setting, and in WSL mode', () => {
    expect(paneShellFor('linux', false, undefined)).toBe('posix')
    expect(paneShellFor('darwin', false, undefined)).toBe('posix')
    expect(paneShellFor('linux', false, '')).toBe('posix')
    expect(paneShellFor('win32', true, undefined)).toBe('posix')
    expect(paneShellFor('win32', true, 'powershell.exe')).toBe('posix')
  })

  it('is PowerShell off Windows when the Terminal setting is pwsh', () => {
    expect(paneShellFor('linux', false, 'pwsh')).toBe('powershell')
    expect(paneShellFor('darwin', false, '/usr/local/bin/pwsh')).toBe('powershell')
    expect(paneShellFor('linux', false, '/opt/microsoft/powershell/7/pwsh')).toBe('powershell')
  })

  it('ignores the WSL setting off Windows, where the PTY never runs wsl.exe', () => {
    expect(paneShellFor('linux', true, 'pwsh')).toBe('powershell')
    expect(paneShellFor('linux', true, undefined)).toBe('posix')
  })

  it('is posix off Windows with another shell set', () => {
    expect(paneShellFor('linux', false, '/bin/bash')).toBe('posix')
    expect(paneShellFor('darwin', false, '/bin/zsh')).toBe('posix')
  })

  it('is PowerShell on native Windows with no Terminal setting or a PowerShell one', () => {
    expect(paneShellFor('win32', false, undefined)).toBe('powershell')
    expect(paneShellFor('win32', false, '')).toBe('powershell')
    expect(paneShellFor('win32', false, 'powershell.exe')).toBe('powershell')
    expect(paneShellFor('win32', false, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('powershell')
  })

  it('is posix on native Windows with another shell set', () => {
    expect(paneShellFor('win32', false, 'C:\\Program Files\\Git\\bin\\bash.exe')).toBe('posix')
  })
})

describe('buildLaunchCommand — ssh', () => {
  it('opens a shell on the configured host', () => {
    expect(buildLaunchCommand(pane('ssh', { sshHost: 'build-box' }), { hasTranscript: false })).toBe(
      'ssh build-box'
    )
    expect(
      buildLaunchCommand(pane('ssh', { sshHost: 'me@10.0.0.4:2222' }), { hasTranscript: false })
    ).toBe('ssh me@10.0.0.4:2222')
  })

  it('refuses a missing or unsafe host', () => {
    expect(buildLaunchCommand(pane('ssh'), { hasTranscript: false })).toBeUndefined()
    for (const sshHost of ['box; rm -rf /', 'box $(whoami)', 'box host', '`id`']) {
      expect(buildLaunchCommand(pane('ssh', { sshHost }), { hasTranscript: false })).toBeUndefined()
    }
  })
})

describe('buildLaunchCommand — processless kinds', () => {
  it('leaves terminal panes to the login shell and viewer panes with no process', () => {
    expect(buildLaunchCommand(pane('terminal'), { hasTranscript: false })).toBeUndefined()
    expect(
      buildLaunchCommand(pane('viewer', { filePath: '/p/README.md' }), { hasTranscript: false })
    ).toBeUndefined()
  })
})
