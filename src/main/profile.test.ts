import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { configureWsl, isWsl } from './platform'
import {
  adaHome,
  hookTarget,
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
