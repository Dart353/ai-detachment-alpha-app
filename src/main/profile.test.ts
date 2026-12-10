import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { claudeDir, configureWsl, isWsl } from './platform'
import {
  adaHome,
  hookTarget,
  isolatedAdaHome,
  labelledName,
  mayWrite,
  pathRefused,
  profile,
  profilePaths,
  profileSettingsFile,
  readRealSetup,
  REFUSED_HOME_ENTRIES,
  refusedRoots,
  resolveProfile,
  safeProfileName,
  setProfileForTests,
  signalFile,
  toWslPath,
  userDataDirFor,
  writeRealSetup,
  userDataRefused,
  type ProfileSpec
} from './profile'

/**
 * A test profile must never write the user's real setup, and the default profile
 * must behave exactly as before profiles existed. The guard is checked with
 * literal POSIX, drive and WSL share paths on whatever OS runs the tests, and
 * once through real temp folders so a symlink cannot smuggle a write past it.
 */

// WSL discovery runs `wsl.exe`; no test may reach a real one (this host may have it).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: vi.fn(() => {
      throw new Error('wsl.exe is not run by tests')
    })
  }
})

const DEV: ProfileSpec = { kind: 'named', name: 'dev', rawName: 'dev' }

let tmp = ''
let fakeHome = ''
let userData = ''

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-profile-'))
  fakeHome = path.join(tmp, 'home')
  userData = path.join(tmp, 'userdata')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(userData, { recursive: true })
})

afterEach(() => {
  setProfileForTests(null)
})

afterAll(() => {
  setProfileForTests(null)
  fs.rmSync(tmp, { recursive: true, force: true })
})

function runAs(spec: ProfileSpec, realSetup: boolean): void {
  setProfileForTests({ spec, realSetup, userDataDir: userData, appData: tmp, home: fakeHome })
}

function isolatedAs(spec: ProfileSpec): void {
  runAs(spec, false)
}

function devIn(home: string, userDataDir: string, realSetup = false): void {
  setProfileForTests({ spec: DEV, realSetup, userDataDir, appData: tmp, home })
}

describe('resolveProfile', () => {
  it('is the default profile for the installed app with no environment', () => {
    const spec = resolveProfile({ packaged: true })
    expect(spec).toEqual({ kind: 'default', name: '', rawName: '' })
    expect(userDataDirFor(spec, '/appdata')).toBeNull()
  })

  it('is dev for a run from source', () => {
    const spec = resolveProfile({ packaged: false })
    expect(spec).toEqual({ kind: 'named', name: 'dev', rawName: 'dev' })
    expect(userDataDirFor(spec, '/appdata')).toBe(
      path.join('/appdata', 'AI Detachment Alpha (dev)')
    )
  })

  it('takes ADA_PROFILE, packaged or not', () => {
    const spec = resolveProfile({ packaged: true, envProfile: 'work' })
    expect(spec).toEqual({ kind: 'named', name: 'work', rawName: 'work' })
    expect(userDataDirFor(spec, '/appdata')).toBe(
      path.join('/appdata', 'AI Detachment Alpha (work)')
    )
  })

  it('names the userData folder from the raw ADA_PROFILE, as before profiles existed', () => {
    const spec = resolveProfile({ packaged: true, envProfile: 'a b' })
    expect(spec.name).not.toBe('a b')
    expect(userDataDirFor(spec, '/appdata')).toBe(
      path.join('/appdata', 'AI Detachment Alpha (a b)')
    )
  })

  it('lets ADA_USER_DATA win over ADA_PROFILE', () => {
    const spec = resolveProfile({ packaged: false, envProfile: 'work', envUserData: '/tmp/x' })
    expect(spec.kind).toBe('userData')
    expect(spec.rawName).toBe('/tmp/x')
    expect(spec.name).toMatch(/^x-[0-9a-f]{6}$/)
    expect(userDataDirFor(spec, '/appdata', '/tmp/x')).toBe(path.resolve('/tmp/x'))
  })

  it('reports an uninitialised module as the default profile', () => {
    expect(profile()).toEqual({
      kind: 'default',
      name: '',
      test: false,
      realSetup: false,
      isolated: false
    })
    expect(profilePaths()).toBeNull()
  })
})

describe('safeProfileName', () => {
  it('keeps a safe name as it is', () => {
    expect(safeProfileName('dev')).toBe('dev')
    expect(safeProfileName('work_2.x-y')).toBe('work_2.x-y')
  })

  it.each(['a b', '../x', 'ä', '', 'n'.repeat(100), '...', 'a/b\\c:d'])(
    'makes %j safe for a file name',
    (raw) => {
      const name = safeProfileName(raw)
      expect(name).toMatch(/^[A-Za-z0-9._-]+$/)
      expect(name.length).toBeLessThanOrEqual(39)
      expect(name).not.toMatch(/^[.-]/)
    }
  )

  it('keeps names that sanitise alike apart', () => {
    expect(safeProfileName('a b')).not.toBe(safeProfileName('a-b'))
  })

  it('never leaves a name that looks hashed as it is', () => {
    const hashed = safeProfileName('a b')
    expect(hashed).toMatch(/^a-b-[0-9a-f]{6}$/)
    expect(safeProfileName(hashed)).not.toBe(hashed)
    expect(safeProfileName(hashed)).toMatch(/^[A-Za-z0-9._-]+$/)
    expect(safeProfileName('x'.repeat(25) + '-abcdef').length).toBeLessThanOrEqual(39)
  })
})

describe('pathRefused', () => {
  function rootsFor(home: string, separator: string): string[] {
    return REFUSED_HOME_ENTRIES.map((entry) => `${home}${separator}${entry}`)
  }

  describe('a POSIX home', () => {
    const roots = rootsFor('/home/me', '/')

    it.each([
      '/home/me/.claude',
      '/home/me/.claude/settings.json',
      '/home/me/.claude.json',
      '/home/me/.codex/config.toml',
      '/home/me/.agents/skills/x/SKILL.md',
      '/home/me/.ada',
      '/home/me/.ada/memory/x.md',
      '/home/me/proj/../.claude/settings.json',
      '/home/me/./.codex'
    ])('refuses %s', (target) => {
      expect(pathRefused(target, roots)).toBe(true)
    })

    it.each([
      '/home/me/.ada-dev/ada-hooks.jsonl',
      '/home/me/.claudeX',
      '/home/me/proj/.claude/rules/x.md',
      '/home/me/.config/AI Detachment Alpha (dev)/state.json',
      '/tmp/ada-x/file'
    ])('allows %s', (target) => {
      expect(pathRefused(target, roots)).toBe(false)
    })

    it('compares case-sensitively, as Linux does, unless told the volume is not', () => {
      expect(pathRefused('/home/me/.CLAUDE/x', roots)).toBe(false)
      expect(pathRefused('/home/me/.CLAUDE/x', roots, { posixCaseInsensitive: true })).toBe(true)
      expect(pathRefused('/HOME/ME/.Codex', roots, { posixCaseInsensitive: true })).toBe(true)
    })
  })

  describe('a Windows home', () => {
    const roots = rootsFor('C:\\Users\\Me', '\\')

    it.each([
      'C:\\Users\\Me\\.claude',
      'c:/users/me/.CLAUDE/x',
      'C:\\Users\\Me\\proj\\..\\.claude\\settings.json',
      'C:\\Users\\Me\\.claude.json',
      'C:\\Users\\Me\\.codex\\auth.json',
      'C:\\Users\\Me\\.agents',
      'C:\\USERS\\ME\\.ADA\\x'
    ])('refuses %s', (target) => {
      expect(pathRefused(target, roots)).toBe(true)
    })

    it.each([
      'C:\\Users\\Me\\AppData\\Roaming\\AI Detachment Alpha (dev)\\state.json',
      'C:\\Users\\Me\\.ada-dev\\ada-hooks.jsonl',
      'C:\\Users\\Me\\.claudeX',
      'C:\\Users\\Me\\proj\\.claude\\rules\\x.md',
      'C:\\Users\\Me\\AppData\\Local\\Temp\\ada-x',
      'D:\\Users\\Me\\.claude',
      '/c/Users/Me/.claude',
      'C:\\Users\\Me\\.claude2\\x',
      '\\\\?\\C:\\Users\\Me\\proj\\.claude\\x',
      '\\\\otherhost\\C$\\Users\\Me\\.claude\\x'
    ])('allows %s', (target) => {
      expect(pathRefused(target, roots)).toBe(false)
    })

    it.each([
      '\\\\?\\C:\\Users\\Me\\.claude\\x',
      '\\\\.\\C:\\Users\\Me\\.claude\\x',
      '//?/c:/users/me/.codex',
      'C:\\Users\\Me\\.claude.\\x',
      'C:\\Users\\Me\\.claude \\x',
      'C:\\Users\\Me\\.claude. .\\x',
      'C:\\Users\\Me\\.claude.json::$DATA',
      'C:\\Users\\Me\\.claude\\settings.json:hidden',
      '\\\\localhost\\C$\\Users\\Me\\.claude\\x',
      '\\\\127.0.0.1\\c$\\Users\\Me\\.agents',
      '\\\\?\\UNC\\localhost\\C$\\Users\\Me\\.ada\\x'
    ])('refuses the alias %s', (target) => {
      expect(pathRefused(target, roots)).toBe(true)
    })
  })

  describe('a WSL share home', () => {
    const localhostRoots = rootsFor('\\\\wsl.localhost\\Ubuntu\\home\\me', '\\')
    const legacyRoots = rootsFor('\\\\wsl$\\Ubuntu\\home\\me', '\\')

    it.each([
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\settings.json',
      '\\\\wsl$\\Ubuntu\\home\\me\\.claude\\settings.json',
      '//wsl.localhost/ubuntu/home/me/.codex',
      '\\\\WSL$\\Ubuntu\\home\\me\\.agents\\x',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.ada',
      '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\.claude'
    ])('refuses %s in either share form', (target) => {
      expect(pathRefused(target, localhostRoots)).toBe(true)
      expect(pathRefused(target, legacyRoots)).toBe(true)
    })

    it.each([
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.ada-dev\\ada-hooks.jsonl',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claudeX',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\.claude\\rules\\x.md',
      '\\\\wsl.localhost\\Debian\\home\\me\\.claude',
      '/tmp/ada-x/file',
      '/home/me/.claude'
    ])('allows %s', (target) => {
      expect(pathRefused(target, localhostRoots)).toBe(false)
      expect(pathRefused(target, legacyRoots)).toBe(false)
    })
  })

  it('resolves a relative target before comparing', () => {
    const roots = [path.resolve('.claude')]
    expect(pathRefused('.claude/settings.json', roots)).toBe(true)
    expect(pathRefused('proj/.claude/settings.json', roots)).toBe(false)
  })
})

describe('toWslPath and labelledName', () => {
  it('turns a share path or a drive path into the path a WSL shell sees', () => {
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\x')).toBe('/home/me/x')
    expect(toWslPath('\\\\wsl$\\Ubuntu\\home\\me\\x')).toBe('/home/me/x')
    expect(toWslPath('C:\\Users\\Me\\AppData\\x.jsonl')).toBe('/mnt/c/Users/Me/AppData/x.jsonl')
    expect(toWslPath('D:/a/b')).toBe('/mnt/d/a/b')
    expect(toWslPath('/home/me/x')).toBeNull()
    expect(toWslPath('\\\\server\\share\\x')).toBeNull()
  })

  it('labels only a test profile', () => {
    expect(labelledName('AI Detachment Alpha', '')).toBe('AI Detachment Alpha')
    expect(labelledName('AI Detachment Alpha', 'dev')).toBe('AI Detachment Alpha (dev)')
  })
})

describe('the default profile', () => {
  it('writes where the app always has', () => {
    if (!isWsl()) {
      expect(adaHome()).toBe(path.join(os.homedir(), '.ada'))
      expect(signalFile()).toBe(path.join(os.homedir(), '.claude', 'ada-hooks.jsonl'))
    }
    expect(hookTarget()).toEqual({ kind: 'home', segments: ['.claude', 'ada-hooks.jsonl'] })
    expect(profileSettingsFile()).toBeNull()
    expect(refusedRoots()).toEqual([])
    expect(mayWrite(path.join(os.homedir(), '.claude', 'settings.json'))).toBe(true)
  })
})

describe('an isolated named profile', () => {
  it('keeps its own ADA home beside the real one', () => {
    isolatedAs(DEV)
    expect(profile()).toEqual({
      kind: 'named',
      name: 'dev',
      test: true,
      realSetup: false,
      isolated: true
    })
    expect(profilePaths()).toEqual({ userDataDir: userData, appData: tmp })
    expect(adaHome()).toBe(path.join(fakeHome, '.ada-dev'))
    expect(signalFile()).toBe(path.join(fakeHome, '.ada-dev', 'ada-hooks.jsonl'))
    expect(hookTarget()).toEqual({ kind: 'home', segments: ['.ada-dev', 'ada-hooks.jsonl'] })
    expect(profileSettingsFile()).toBe(path.join(fakeHome, '.ada-dev', 'claude-settings.json'))
  })

  it('refuses every real-setup entry in the home it stands in for', () => {
    isolatedAs(DEV)
    expect(refusedRoots()).toEqual(REFUSED_HOME_ENTRIES.map((entry) => path.join(fakeHome, entry)))
  })
})

describe('an isolated ADA_USER_DATA profile', () => {
  it('keeps its ADA home inside userData and gives the hook an absolute path', () => {
    isolatedAs(resolveProfile({ packaged: true, envUserData: userData }))
    const home = path.join(userData, 'ada-home')
    expect(adaHome()).toBe(home)
    expect(signalFile()).toBe(path.join(home, 'ada-hooks.jsonl'))
    expect(hookTarget()).toEqual({ kind: 'absolute', path: path.join(home, 'ada-hooks.jsonl') })
    expect(profileSettingsFile()).toBe(path.join(home, 'claude-settings.json'))
  })
})

describe('a test profile using the real setup', () => {
  it('is not isolated and may write anywhere', () => {
    runAs(DEV, true)
    expect(profile().isolated).toBe(false)
    expect(profile().test).toBe(true)
    expect(adaHome()).toMatch(/\.ada$/)
    expect(refusedRoots()).toEqual([])
    expect(profileSettingsFile()).toBeNull()
    expect(mayWrite(path.join(fakeHome, '.claude', 'settings.json'))).toBe(true)
    expect(mayWrite(path.join(os.homedir(), '.claude.json'))).toBe(true)
    expect(mayWrite('C:\\Users\\Me\\.codex\\auth.json')).toBe(true)
  })
})

describe('mayWrite through real folders', () => {
  it('refuses the real setup and a symlink into it, and allows the profile’s own files', () => {
    isolatedAs(DEV)
    const realClaude = path.join(fakeHome, '.claude')
    fs.mkdirSync(realClaude, { recursive: true })
    const account = path.join(tmp, 'acct')
    fs.mkdirSync(account, { recursive: true })
    // Dangling on purpose: writing through it would create the real settings file.
    fs.symlinkSync(path.join(realClaude, 'settings.json'), path.join(account, 'settings.json'))
    // A whole folder linked in, the way an account shares pieces of the real setup.
    fs.symlinkSync(realClaude, path.join(account, 'shared'), 'dir')

    expect(mayWrite(path.join(realClaude, 'settings.json'))).toBe(false)
    expect(mayWrite(path.join(fakeHome, '.claude.json'))).toBe(false)
    expect(mayWrite(path.join(account, 'settings.json'))).toBe(false)
    expect(mayWrite(path.join(account, 'shared', 'skills', 'x', 'SKILL.md'))).toBe(false)

    expect(mayWrite(path.join(fakeHome, '.ada-dev', 'ada-hooks.jsonl'))).toBe(true)
    expect(mayWrite(path.join(userData, 'x.json'))).toBe(true)
    expect(mayWrite(path.join(account, 'other.json'))).toBe(true)
  })
})

describe('the real-setup switch', () => {
  it('round-trips through userData', () => {
    const dir = path.join(tmp, 'switch', 'nested')
    writeRealSetup(dir, true)
    expect(readRealSetup(dir)).toBe(true)
    writeRealSetup(dir, false)
    expect(readRealSetup(dir)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual(['ada-profile.json'])
  })

  it('reads a missing or corrupt file as off', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'switch-'))
    expect(readRealSetup(dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'ada-profile.json'), '{ not json')
    expect(readRealSetup(dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'ada-profile.json'), '{"useRealSetup":"yes"}')
    expect(readRealSetup(dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'ada-profile.json'), 'true')
    expect(readRealSetup(dir)).toBe(false)
  })
})

describe('mayWrite with other spellings and links', () => {
  const onPosix = it.skipIf(process.platform === 'win32')

  onPosix('refuses a //-prefixed POSIX path into the real setup', () => {
    isolatedAs(DEV)
    expect(mayWrite(`/${path.join(fakeHome, '.claude', 'settings.json')}`)).toBe(false)
    expect(mayWrite(`///${path.join(fakeHome, '.codex')}`)).toBe(false)
    expect(mayWrite(`/${path.join(fakeHome, '.ada-dev', 'ada-hooks.jsonl')}`)).toBe(true)
  })

  it('refuses the real setup written through the real path of a linked home', () => {
    const realHome = path.join(tmp, 'real-home')
    fs.mkdirSync(path.join(realHome, '.claude'), { recursive: true })
    const linkedHome = path.join(tmp, 'linked-home')
    fs.symlinkSync(realHome, linkedHome, 'dir')
    devIn(linkedHome, userData)
    expect(mayWrite(path.join(realHome, '.claude', 'settings.json'))).toBe(false)
    expect(mayWrite(path.join(realHome, '.codex', 'config.toml'))).toBe(false)
    expect(mayWrite(path.join(realHome, '.ada-dev', 'ada-hooks.jsonl'))).toBe(true)
  })

  it('does not carry cached roots from one profile to the next', () => {
    const otherHome = path.join(tmp, 'other-home')
    fs.mkdirSync(otherHome, { recursive: true })
    isolatedAs(DEV)
    expect(mayWrite(path.join(fakeHome, '.claude', 'x'))).toBe(false)
    devIn(otherHome, userData)
    expect(refusedRoots()).toEqual(REFUSED_HOME_ENTRIES.map((entry) => path.join(otherHome, entry)))
    expect(mayWrite(path.join(fakeHome, '.claude', 'x'))).toBe(true)
    expect(mayWrite(path.join(otherHome, '.claude', 'x'))).toBe(false)
  })
})

describe('userDataRefused', () => {
  it('stops a test profile whose data folder lies in the real setup', () => {
    const inside = path.join(fakeHome, '.claude', 'ud')
    devIn(fakeHome, inside)
    expect(userDataRefused()).toBe(true)
  })

  it('lets a normal data folder, the real setup switch and the default profile through', () => {
    isolatedAs(DEV)
    expect(userDataRefused()).toBe(false)
    const inside = path.join(fakeHome, '.claude', 'ud')
    devIn(fakeHome, inside, true)
    expect(userDataRefused()).toBe(false)
    setProfileForTests(null)
    expect(userDataRefused()).toBe(false)
  })
})

describe('the refused-roots cache', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    configureWsl({ enabled: false })
  })

  // Every allowed mayWrite resolves its own target once; building the cache
  // resolves each refused root once more. So the count shows the builds.
  function realpathCallsFor(run: () => void): number {
    const spy = vi.spyOn(fs, 'realpathSync')
    run()
    const calls = spy.mock.calls.length
    spy.mockRestore()
    return calls
  }

  const allowed = (): string => path.join(fakeHome, '.ada-dev', 'ada-hooks.jsonl')

  it('builds once for a run of checks', () => {
    isolatedAs(DEV)
    const calls = realpathCallsFor(() => {
      for (let check = 0; check < 20; check++) expect(mayWrite(allowed())).toBe(true)
    })
    expect(calls).toBe(20 + REFUSED_HOME_ENTRIES.length)
  })

  it('rebuilds when the WSL settings it was built from change', () => {
    isolatedAs(DEV)
    expect(mayWrite(allowed())).toBe(true)
    expect(realpathCallsFor(() => mayWrite(allowed()))).toBe(1)
    // Off Windows WSL mode stays off, but the distro is part of the cache key.
    configureWsl({ enabled: false, distro: 'Ubuntu-test' })
    expect(realpathCallsFor(() => mayWrite(allowed()))).toBe(1 + REFUSED_HOME_ENTRIES.length)
    expect(realpathCallsFor(() => mayWrite(allowed()))).toBe(1)
  })
})

describe('isolatedAdaHome', () => {
  it('names the isolated home even while the real setup is on', () => {
    runAs(DEV, true)
    expect(adaHome()).toMatch(/[\\/]\.ada$/)
    expect(isolatedAdaHome()).toBe(path.join(fakeHome, '.ada-dev'))
    isolatedAs(DEV)
    expect(isolatedAdaHome()).toBe(adaHome())
    isolatedAs(resolveProfile({ packaged: true, envUserData: userData }))
    expect(isolatedAdaHome()).toBe(path.join(userData, 'ada-home'))
  })

  it('is null for the default profile', () => {
    expect(isolatedAdaHome()).toBeNull()
  })
})

describe('mayWrite through a path with a backslash in a name', () => {
  const onPosix = it.skipIf(process.platform === 'win32')

  // On POSIX a backslash is an ordinary filename character: the path opens, so
  // its symlinks have to be followed like any other.
  onPosix('follows a symlink reached through such a folder, or named so itself', () => {
    isolatedAs(DEV)
    const realClaude = path.join(fakeHome, '.claude')
    fs.mkdirSync(realClaude, { recursive: true })
    const oddDir = path.join(tmp, 'odd\\dir')
    fs.mkdirSync(oddDir, { recursive: true })
    fs.symlinkSync(realClaude, path.join(oddDir, 'link'), 'dir')
    fs.symlinkSync(realClaude, path.join(tmp, 'a\\b'), 'dir')

    expect(mayWrite(path.join(oddDir, 'link', 'settings.json'))).toBe(false)
    expect(mayWrite(path.join(tmp, 'a\\b', 'rules', 'x.md'))).toBe(false)
    expect(mayWrite(path.join(oddDir, 'own.json'))).toBe(true)
  })

  // Only a drive or share root has no realpath on POSIX; a home with a
  // backslash in it still has its linked entries followed to where they live.
  onPosix('follows a refused root that is a symlink in a home named so', () => {
    const oddHome = path.join(tmp, 'odd\\home')
    const elsewhere = path.join(tmp, 'dotfiles-claude')
    fs.mkdirSync(oddHome, { recursive: true })
    fs.mkdirSync(elsewhere, { recursive: true })
    fs.symlinkSync(elsewhere, path.join(oddHome, '.claude'), 'dir')
    devIn(oddHome, userData)

    expect(mayWrite(path.join(elsewhere, 'settings.json'))).toBe(false)
    expect(mayWrite(path.join(oddHome, '.ada-dev', 'ada-hooks.jsonl'))).toBe(true)
  })
})

/**
 * The roots a real launch builds, without the `home` override that stands in for
 * every home: the native homes, the Linux copy inside WSL (Windows homes through
 * the automount) and the Windows build in WSL mode (the Linux home through the
 * share). The Windows build is driven by reporting `win32` for the test's length
 * and answering `wsl.exe` through the mocked `execFileSync`.
 */
describe('the refused roots a real launch builds', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  const wslExe = vi.mocked(execFileSync)
  const shareHome = '\\\\wsl.localhost\\Ubuntu\\home\\me'

  function launchAs(wslMount: string | null | undefined): void {
    setProfileForTests({
      spec: DEV,
      realSetup: false,
      userDataDir: userData,
      appData: tmp,
      ...(wslMount === undefined ? {} : { wslMount })
    })
  }

  function asWindowsProcess(): void {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  }

  function entriesOf(home: string, separator: string): string[] {
    return REFUSED_HOME_ENTRIES.map((entry) => `${home}${separator}${entry}`)
  }

  afterEach(() => {
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor)
    configureWsl({ enabled: false })
    vi.unstubAllEnvs()
    wslExe.mockClear()
    wslExe.mockImplementation(() => {
      throw new Error('wsl.exe is not run by tests')
    })
  })

  describe('a native launch', () => {
    it('refuses the OS home and %USERPROFILE%', () => {
      vi.stubEnv('USERPROFILE', 'C:\\Users\\Me')
      launchAs(null)
      const roots = refusedRoots()
      expect(roots).toEqual(
        expect.arrayContaining([
          ...REFUSED_HOME_ENTRIES.map((entry) => path.join(os.homedir(), entry)),
          ...entriesOf('C:\\Users\\Me', '\\')
        ])
      )
      expect(mayWrite(path.join(os.homedir(), '.codex', 'config.toml'))).toBe(false)
      expect(mayWrite('c:/users/me/.CLAUDE/settings.json')).toBe(false)
      expect(mayWrite(path.join(os.homedir(), '.ada-dev', 'ada-hooks.jsonl'))).toBe(true)
    })
  })

  describe('a Linux copy inside WSL', () => {
    let mount = ''
    let windowsHome = ''

    beforeAll(() => {
      mount = path.join(tmp, 'mnt')
      windowsHome = path.join(mount, 'c', 'Users', 'Me')
      fs.mkdirSync(path.join(windowsHome, '.claude'), { recursive: true })
    })

    it('refuses every Windows home under the automount', () => {
      vi.stubEnv('USERPROFILE', undefined)
      launchAs(mount)
      expect(refusedRoots()).toEqual(expect.arrayContaining(entriesOf(windowsHome, '/')))
    })

    it.each([
      'c/Users/Me/.claude/settings.json',
      'c/users/me/.CLAUDE/rules/x.md',
      'c/USERS/ME/.Codex',
      'c/Users/Me/.claude./x',
      'c/Users/Me/.claude /x',
      'c/Users/Me/.claude.json::$DATA',
      'C/Users/Me/.agents/x',
      'c/Users/Me/CLAUDE~1/rules/x.md',
      'c/Users/Me/CLAUDE~1.JSO',
      'c/users/someone/claude~1/x',
      'c/Users/SOMEUS~1/.claude/x',
      'c/Users/someus~1/.CLAUDE.JSON',
      'c/Users/SOMEUS~1/.codex.',
      'c/Users/SOMEUS~1/CLAUDE~1/x'
    ])('reads <mount>/%s with the Windows rules and refuses it', (tail) => {
      launchAs(mount)
      expect(mayWrite(`${mount}/${tail}`)).toBe(false)
    })

    it.each([
      'c/Users/Me/proj/.claude/x',
      'c/Users/Me/.ada-dev/x',
      'd/Users/Me/.claude/x',
      'c/Users/Me/proj/FOO~1/x',
      'c/Users/SOMEUS~1/proj/x',
      'c/Users/SOMEUS~1/.ada-dev/x',
      'c/Users/SOMEUS~1'
    ])(
      'allows <mount>/%s',
      (tail) => {
        launchAs(mount)
        expect(mayWrite(`${mount}/${tail}`)).toBe(true)
      }
    )

    describe('detected without an injected mount', () => {
      const linuxDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
      // A drive letter no machine mounts: nothing under the real /mnt/c is read.
      const absentDriveHome = '/mnt/q/Users/Me'

      function launchDetected(kernel: string, distro: string | undefined): void {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
        vi.spyOn(os, 'release').mockReturnValue(kernel)
        vi.stubEnv('WSL_DISTRO_NAME', distro)
        setProfileForTests({
          spec: DEV,
          realSetup: false,
          userDataDir: userData,
          appData: tmp,
          home: absentDriveHome
        })
      }

      afterEach(() => {
        if (linuxDescriptor) Object.defineProperty(process, 'platform', linuxDescriptor)
        vi.restoreAllMocks()
      })

      it.each([
        ['6.1.0-generic', 'Ubuntu'],
        ['5.15.153.1-microsoft-standard-WSL2', undefined]
      ])('reads /mnt with the Windows rules on kernel %s, distro %s', (kernel, distro) => {
        launchDetected(kernel, distro)
        expect(mayWrite(`${absentDriveHome}/.claude/x`)).toBe(false)
        expect(mayWrite('/mnt/q/users/me/.CLAUDE/x')).toBe(false)
        expect(mayWrite('/mnt/q/Users/Me/CLAUDE~1/x')).toBe(false)
      })

      it('keeps plain Linux rules outside WSL', () => {
        launchDetected('6.1.0-generic', undefined)
        expect(mayWrite(`${absentDriveHome}/.claude/x`)).toBe(false)
        expect(mayWrite('/mnt/q/users/me/.CLAUDE/x')).toBe(true)
        expect(mayWrite('/mnt/q/Users/Me/CLAUDE~1/x')).toBe(true)
      })

      it('scans the Windows homes under /mnt/c/Users', () => {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
        vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu')
        vi.stubEnv('USERPROFILE', undefined)
        // Stubbed, so the real /mnt/c/Users is never listed.
        const listing = vi
          .spyOn(fs, 'readdirSync')
          .mockImplementation((() => ['Someone']) as unknown as typeof fs.readdirSync)
        launchAs(undefined)
        expect(refusedRoots()).toEqual(
          expect.arrayContaining(entriesOf('/mnt/c/Users/Someone', '/'))
        )
        expect(listing).toHaveBeenCalledWith('/mnt/c/Users')
      })
    })

    it('keeps the Windows rules to the automount root', () => {
      const roots = entriesOf('/mnt/c/Users/Me', '/')
      expect(pathRefused('/mnt/c/users/me/.CLAUDE/x', roots, { wslMount: '/mnt' })).toBe(true)
      expect(pathRefused('/mnt/c/users/me/.CLAUDE/x', roots)).toBe(false)
      const elsewhere = entriesOf('/srv/c/Users/Me', '/')
      expect(pathRefused('/srv/c/users/me/.CLAUDE/x', elsewhere, { wslMount: '/mnt' })).toBe(false)
    })
  })

  describe('a Windows build in WSL mode', () => {
    it('discovers once per build and rebuilds as soon as discovery succeeds', () => {
      asWindowsProcess()
      vi.stubEnv('USERPROFILE', 'C:\\Users\\Me')
      configureWsl({ enabled: true, distro: 'Ubuntu' })
      // WSL is still booting: the first lookup times out, the next one answers.
      wslExe.mockImplementationOnce(() => {
        throw new Error('timed out')
      })
      wslExe.mockImplementation(() => '/home/me')
      launchAs(null)

      expect(refusedRoots()).not.toContain(`${shareHome}\\.claude`)
      expect(wslExe).toHaveBeenCalledTimes(1)
      // Refused by shape even while the home is unknown.
      expect(mayWrite(`${shareHome}\\.claude\\settings.json`)).toBe(false)

      // Another caller finds the home; the roots follow at once, not 30 s later.
      expect(claudeDir()).toBe(`${shareHome}\\.claude`)
      const roots = refusedRoots()
      expect(roots).toEqual(
        expect.arrayContaining([
          ...entriesOf(shareHome, '\\'),
          ...entriesOf('/home/me', '/'),
          ...entriesOf('C:\\Users\\Me', '\\'),
          ...entriesOf('/mnt/c/Users/Me', '/'),
          ...entriesOf('\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Me', '\\')
        ])
      )
      expect(wslExe).toHaveBeenCalledTimes(2)
      expect(mayWrite('/home/me/.claude/settings.json')).toBe(false)
      expect(mayWrite('\\\\wsl$\\Ubuntu\\home\\me\\.codex\\auth.json')).toBe(false)
      // Another distro reaches the same Windows home through its own share.
      expect(mayWrite('\\\\wsl.localhost\\Debian\\mnt\\c\\Users\\Me\\.claude\\x')).toBe(false)
      expect(mayWrite('\\\\wsl$\\Debian\\mnt\\c\\Users\\Me\\.claude.json')).toBe(false)
      expect(adaHome()).toBe(path.join(shareHome, '.ada-dev'))
    })

    it('never puts the Windows home in place of a Linux home it could not find', () => {
      asWindowsProcess()
      configureWsl({ enabled: true, distro: 'Ubuntu' })
      launchAs(null)
      expect(adaHome()).toBeNull()
      expect(isolatedAdaHome()).toBeNull()
    })
  })

  describe('a WSL share when the Linux home is unknown', () => {
    const shapes = [
      '\\\\wsl.localhost\\Ubuntu\\home\\me',
      '\\\\wsl$\\Debian\\home\\someone',
      '//wsl.localhost/Ubuntu/home/me',
      '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me',
      '\\\\wsl.localhost\\Ubuntu\\root',
      '\\\\WSL$\\Ubuntu\\ROOT',
      // The Windows homes, as the share reaches them through the automount.
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Me',
      '\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\Me',
      '\\\\wsl.localhost\\Debian\\mnt\\c\\Users\\Me',
      '\\\\WSL.LOCALHOST\\Arch\\MNT\\D\\users\\SOMEONE',
      '//wsl.localhost/Ubuntu/mnt/c/Users/Me',
      '\\\\?\\UNC\\wsl$\\Ubuntu\\mnt\\c\\Users\\Me'
    ]
    const refusedTargets = shapes.flatMap((home) =>
      REFUSED_HOME_ENTRIES.flatMap((entry) => [`${home}\\${entry}`, `${home}\\${entry}\\x\\y`])
    )
    const allowedTargets = [
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\.claude\\x',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.ada-dev\\ada-hooks.jsonl',
      '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claudeX',
      '\\\\wsl.localhost\\Ubuntu\\srv\\.claude\\x',
      '\\\\wsl.localhost\\Ubuntu\\home\\.claude',
      '\\\\server\\share\\home\\me\\.claude',
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Me\\proj\\.claude\\x',
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Me\\proj\\FOO~1\\x',
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\.claude',
      '\\\\wsl.localhost\\Ubuntu\\mnt\\cd\\Users\\Me\\.claude'
    ]

    function expectRefusedByShape(): void {
      for (const target of refusedTargets) expect(mayWrite(target), target).toBe(false)
      expect(mayWrite('\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude.\\x')).toBe(false)
      // 8.3 short names of the Windows home's entries.
      expect(mayWrite('\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Me\\CLAUDE~1\\x')).toBe(false)
      expect(mayWrite('\\\\wsl$\\Debian\\mnt\\c\\Users\\Me\\CLAUDE~1.JSO')).toBe(false)
      // …and of a short-named user folder.
      expect(mayWrite('\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\SOMEUS~1\\.claude\\x')).toBe(false)
      expect(mayWrite('\\\\wsl$\\Debian\\mnt\\c\\Users\\SOMEUS~1\\CLAUDE~1\\x')).toBe(false)
      expect(mayWrite('\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\SOMEUS~1\\proj\\x')).toBe(true)
      for (const target of allowedTargets) expect(mayWrite(target), target).toBe(true)
    }

    it('refuses by shape with WSL mode off', () => {
      launchAs(null)
      expectRefusedByShape()
    })

    it('refuses by shape on a Windows build with WSL mode off', () => {
      asWindowsProcess()
      launchAs(null)
      expectRefusedByShape()
    })

    it('refuses by shape on a Windows build with "Default distro"', () => {
      asWindowsProcess()
      configureWsl({ enabled: true })
      launchAs(null)
      expectRefusedByShape()
      expect(wslExe).not.toHaveBeenCalled()
    })

    it('leaves the default profile and the real setup alone', () => {
      expect(mayWrite(`${shareHome}\\.claude\\settings.json`)).toBe(true)
      runAs(DEV, true)
      expect(mayWrite(`${shareHome}\\.claude\\settings.json`)).toBe(true)
    })
  })
})
