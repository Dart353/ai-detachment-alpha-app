import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  adoptWslStagingDir,
  createWslAccountDir,
  createWslStagingDir,
  ensureWslAccountDir,
  removeWslStagingDirs,
  setWslBridgeForTests,
  wslAccountsRoot,
  wslAccountsWanted,
  wslBridge,
  WslFolderExistsError,
  wslRootNames,
  type WslBridge
} from './accountsWsl'
import { setProfileForTests, type ProfileKind } from './profile'

const NONCE = 'a1b2c3d4'

let tmp = ''
let home = ''
let scripts: string[] = []

/** A bridge over the temp dir: identity paths, and the scripts run by the local `sh`. */
function fakeBridge(bridgeHome = home): WslBridge {
  return {
    distro: 'Test',
    home: bridgeHome,
    toHost: (linuxPath) => linuxPath,
    toLinux: (hostPath) => hostPath,
    run: (script) => {
      scripts.push(script)
      return execFileSync('sh', ['-s'], { input: script, encoding: 'utf8' })
    }
  }
}

function useProfile(kind: ProfileKind, realSetup: boolean): void {
  setProfileForTests({
    spec: { kind, name: 'qa', rawName: 'qa' },
    realSetup,
    userDataDir: path.join(tmp, 'ud'),
    appData: tmp,
    home
  })
}

function claudePath(name: string): string {
  return path.join(home, '.claude', name)
}

function defaultRoot(): string {
  return path.join(home, '.ada', 'accounts', 'claude')
}

function seedClaudeDir(settings = '{"theme":"dark"}'): void {
  fs.mkdirSync(claudePath('skills'), { recursive: true })
  fs.mkdirSync(claudePath('plugins'), { recursive: true })
  fs.writeFileSync(claudePath('settings.json'), settings)
}

function isLink(target: string): boolean {
  return fs.lstatSync(target).isSymbolicLink()
}

describe.skipIf(process.platform === 'win32')('accountsWsl', () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-wsl-'))
    home = path.join(tmp, 'home', 'tester')
    fs.mkdirSync(home, { recursive: true })
    scripts = []
    setProfileForTests(null)
  })

  afterEach(() => {
    setProfileForTests(null)
    setWslBridgeForTests(undefined)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  describe('the bridge', () => {
    it('is null on Linux with no override, and account folders are not wanted', () => {
      expect(wslBridge()).toBeNull()
      expect(wslAccountsWanted()).toBe(false)
    })

    it('is wanted with an override of null, and the bridge is then null', () => {
      setWslBridgeForTests(null)
      expect(wslAccountsWanted()).toBe(true)
      expect(wslBridge()).toBeNull()
    })

    it('returns the override when one is set', () => {
      const bridge = fakeBridge()
      setWslBridgeForTests(bridge)
      expect(wslBridge()).toBe(bridge)
    })
  })

  describe('the accounts root', () => {
    it('is under ~/.ada for the default profile', () => {
      expect(wslAccountsRoot(fakeBridge())).toBe(defaultRoot())
    })

    it('is under ~/.ada-<name> for an isolated named profile, with staging dirs there', () => {
      useProfile('named', false)
      const bridge = fakeBridge()
      const root = path.join(home, '.ada-qa', 'accounts', 'claude')
      expect(wslAccountsRoot(bridge)).toBe(root)
      const staging = createWslStagingDir(bridge, NONCE)
      expect(staging).toBe(path.join(root, `.mint-${NONCE}`))
      expect(fs.statSync(staging).isDirectory()).toBe(true)
    })

    it('is under ~/.ada for a named profile with the real setup on', () => {
      useProfile('named', true)
      expect(wslAccountsRoot(fakeBridge())).toBe(defaultRoot())
    })

    it('is inside userData for an isolated userData profile', () => {
      useProfile('userData', false)
      expect(wslAccountsRoot(fakeBridge())).toBe(
        path.join(tmp, 'ud', 'ada-home', 'accounts', 'claude')
      )
    })

    it('lists the names in the root, and none when it is missing', () => {
      const bridge = fakeBridge()
      expect(wslRootNames(bridge)).toEqual([])
      fs.mkdirSync(path.join(defaultRoot(), 'work'), { recursive: true })
      expect(wslRootNames(bridge)).toEqual(['work'])
    })
  })

  describe('ensureWslAccountDir', () => {
    it('adopts: links the shared pieces with ln -s and moves a real piece aside', () => {
      seedClaudeDir()
      const bridge = fakeBridge()
      // The mint flow: the staging folder gets mode 700 from the script, not from the test.
      const staging = createWslStagingDir(bridge, NONCE)
      fs.writeFileSync(path.join(staging, 'settings.json'), '{"own":true}')
      const dir = adoptWslStagingDir(bridge, staging, 'work')
      ensureWslAccountDir(bridge, dir, 'adopt')

      expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
      for (const name of ['skills', 'plugins', 'settings.json']) {
        expect(isLink(path.join(dir, name))).toBe(true)
        expect(fs.readlinkSync(path.join(dir, name))).toBe(claudePath(name))
      }
      expect(fs.existsSync(path.join(dir, 'commands'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'settings.json.pre-share'), 'utf8')).toBe('{"own":true}')
      expect(scripts.some((script) => script.includes('ln -s'))).toBe(true)
    })

    it('adopts: leaves a real piece in place when its .pre-share already exists', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'skills.pre-share'))
      fs.writeFileSync(path.join(dir, 'skills', 'own.md'), 'mine')

      ensureWslAccountDir(fakeBridge(), dir, 'adopt')
      expect(isLink(path.join(dir, 'skills'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'skills', 'own.md'), 'utf8')).toBe('mine')
      expect(isLink(path.join(dir, 'plugins'))).toBe(true)
    })

    it('creates a new folder at mode 700 with its parents', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'fresh')
      ensureWslAccountDir(fakeBridge(), dir, 'adopt')
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
      expect(isLink(path.join(dir, 'skills'))).toBe(true)
    })

    it('heals: recreates a deleted link and replaces one pointing elsewhere', () => {
      seedClaudeDir()
      const bridge = fakeBridge()
      const dir = path.join(defaultRoot(), 'work')
      ensureWslAccountDir(bridge, dir, 'adopt')
      fs.rmSync(path.join(dir, 'skills'))
      fs.rmSync(path.join(dir, 'plugins'))
      fs.mkdirSync(path.join(tmp, 'elsewhere'))
      fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(dir, 'plugins'))

      ensureWslAccountDir(bridge, dir, 'heal')
      expect(fs.readlinkSync(path.join(dir, 'skills'))).toBe(claudePath('skills'))
      expect(fs.readlinkSync(path.join(dir, 'plugins'))).toBe(claudePath('plugins'))
    })

    it('heals: writes a diverged valid settings.json back to the source and relinks', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'settings.json'), '{"theme":"light"}')

      ensureWslAccountDir(fakeBridge(), dir, 'heal')
      expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"light"}')
      expect(isLink(path.join(dir, 'settings.json'))).toBe(true)
      expect(fs.readlinkSync(path.join(dir, 'settings.json'))).toBe(claudePath('settings.json'))
    })

    it('heals: quarantines an invalid settings.json and relinks', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'settings.json'), '{not json')

      ensureWslAccountDir(fakeBridge(), dir, 'heal')
      expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"dark"}')
      expect(fs.readFileSync(path.join(dir, 'settings.json.pre-share'), 'utf8')).toBe('{not json')
      expect(isLink(path.join(dir, 'settings.json'))).toBe(true)
    })

    it('heals: leaves an invalid settings.json alone when its .pre-share already exists', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'settings.json'), '{not json')
      fs.writeFileSync(path.join(dir, 'settings.json.pre-share'), 'older')

      expect(() => ensureWslAccountDir(fakeBridge(), dir, 'heal')).not.toThrow()
      expect(isLink(path.join(dir, 'settings.json'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('{not json')
      expect(fs.readFileSync(path.join(dir, 'settings.json.pre-share'), 'utf8')).toBe('older')
    })

    it.skipIf(process.getuid?.() === 0)(
      'heals: a write-back that fails does not throw and keeps the diverged copy',
      () => {
        seedClaudeDir()
        fs.chmodSync(claudePath('settings.json'), 0o444)
        const dir = path.join(defaultRoot(), 'work')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'settings.json'), '{"theme":"light"}')

        expect(() => ensureWslAccountDir(fakeBridge(), dir, 'heal')).not.toThrow()
        expect(isLink(path.join(dir, 'settings.json'))).toBe(false)
        expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('{"theme":"light"}')
        expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"dark"}')
      }
    )

    it('writes through a shared settings.json that is itself a link', () => {
      seedClaudeDir()
      const dotfile = path.join(tmp, 'dotfiles-settings.json')
      fs.renameSync(claudePath('settings.json'), dotfile)
      fs.symlinkSync(dotfile, claudePath('settings.json'))
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'settings.json'), '{"theme":"light"}')

      ensureWslAccountDir(fakeBridge(), dir, 'heal')
      expect(isLink(claudePath('settings.json'))).toBe(true)
      expect(fs.readFileSync(dotfile, 'utf8')).toBe('{"theme":"light"}')
      expect(fs.readlinkSync(path.join(dir, 'settings.json'))).toBe(claudePath('settings.json'))
    })

    it('heals: leaves the shared file intact when the copy became a link to it meanwhile', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      const link = path.join(dir, 'settings.json')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(link, '{"theme":"light"}')
      const plain = fakeBridge()
      // A second ADA heals the same account between the read and the write-back.
      const bridge: WslBridge = {
        ...plain,
        run: (script) => {
          const output = plain.run(script)
          if (script.startsWith('cat ')) {
            fs.rmSync(link)
            fs.symlinkSync(claudePath('settings.json'), link)
          }
          return output
        }
      }

      ensureWslAccountDir(bridge, dir, 'heal')
      expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"dark"}')
      expect(fs.readlinkSync(link)).toBe(claudePath('settings.json'))
      expect(fs.existsSync(claudePath('settings.json.ada-tmp'))).toBe(false)
    })

    it('heals: leaves a real skills folder alone', () => {
      seedClaudeDir()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'skills', 'own.md'), 'mine')

      ensureWslAccountDir(fakeBridge(), dir, 'heal')
      expect(isLink(path.join(dir, 'skills'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'skills', 'own.md'), 'utf8')).toBe('mine')
      expect(fs.existsSync(path.join(dir, 'skills.pre-share'))).toBe(false)
    })

    it('keeps a diverged settings.json under an isolated profile and leaves ~/.claude alone', () => {
      useProfile('named', false)
      seedClaudeDir()
      const bridge = fakeBridge()
      const dir = path.join(home, '.ada-qa', 'accounts', 'claude', 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'settings.json'), '{"theme":"light"}')

      ensureWslAccountDir(bridge, dir, 'heal')
      expect(isLink(path.join(dir, 'settings.json'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('{"theme":"light"}')
      expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"dark"}')
    })

    it('refuses a folder in the live ADA home under an isolated profile, running no script', () => {
      useProfile('named', false)
      expect(() =>
        ensureWslAccountDir(fakeBridge(), path.join(defaultRoot(), 'work'), 'adopt')
      ).toThrow('may not be written')
      expect(scripts).toEqual([])
      expect(fs.existsSync(defaultRoot())).toBe(false)
    })

    it('refuses a root inside the real setup, by mayWrite, running no script', () => {
      setProfileForTests({
        spec: { kind: 'userData', name: 'qa', rawName: 'qa' },
        realSetup: false,
        userDataDir: path.join(home, '.claude', 'ud'),
        appData: tmp,
        home
      })
      const bridge = fakeBridge()
      const root = wslAccountsRoot(bridge) ?? ''
      expect(() => ensureWslAccountDir(bridge, path.join(root, 'work'), 'adopt')).toThrow(
        'may not be written'
      )
      expect(() => createWslStagingDir(bridge, NONCE)).toThrow('may not be written')
      expect(scripts).toEqual([])
    })

    it('refuses an account folder that links to ~/.claude, in heal and adopt', () => {
      seedClaudeDir()
      fs.mkdirSync(defaultRoot(), { recursive: true })
      const dir = path.join(defaultRoot(), 'work')
      fs.symlinkSync(path.join(home, '.claude'), dir)
      const bridge = fakeBridge()

      for (const mode of ['heal', 'adopt'] as const) {
        expect(() => ensureWslAccountDir(bridge, dir, mode)).toThrow('may not be written')
      }
      expect(isLink(claudePath('settings.json'))).toBe(false)
      expect(fs.readFileSync(claudePath('settings.json'), 'utf8')).toBe('{"theme":"dark"}')
      expect(fs.statSync(claudePath('skills')).isDirectory()).toBe(true)
      expect(isLink(claudePath('skills'))).toBe(false)
      expect(fs.existsSync(claudePath('skills.pre-share'))).toBe(false)
    })

    it('refuses an accounts root that really is inside ~/.claude', () => {
      seedClaudeDir()
      fs.mkdirSync(path.join(home, '.ada', 'accounts'), { recursive: true })
      fs.mkdirSync(claudePath('nested'))
      fs.symlinkSync(claudePath('nested'), defaultRoot())
      const bridge = fakeBridge()

      expect(() => ensureWslAccountDir(bridge, path.join(defaultRoot(), 'work'), 'adopt')).toThrow(
        'may not be written'
      )
      expect(() => createWslStagingDir(bridge, NONCE)).toThrow('may not be written')
      expect(fs.readdirSync(claudePath('nested'))).toEqual([])
    })

    it('refuses an isolated ADA home that links to the live one, creating nothing there', () => {
      useProfile('named', false)
      seedClaudeDir()
      fs.mkdirSync(path.join(home, '.ada'))
      const isolatedHome = path.join(home, '.ada-qa')
      fs.symlinkSync(path.join(home, '.ada'), isolatedHome)
      // Over the Windows share Node cannot see the Linux link, so `mayWrite`'s
      // realpath chase passes: stand in for that with a plain folder.
      const shareView = path.join(tmp, 'share-view')
      fs.mkdirSync(shareView)
      const bridge: WslBridge = {
        ...fakeBridge(),
        toHost: (linuxPath) =>
          linuxPath.startsWith(isolatedHome)
            ? path.join(shareView, linuxPath.slice(isolatedHome.length))
            : linuxPath
      }
      const root = path.join(isolatedHome, 'accounts', 'claude')

      expect(() => ensureWslAccountDir(bridge, path.join(root, 'work'), 'adopt')).toThrow(
        'may not be written'
      )
      expect(() => createWslStagingDir(bridge, NONCE)).toThrow('may not be written')
      // Only the resolving scripts ran; neither carried a write.
      expect(scripts).toHaveLength(2)
      expect(scripts.some((script) => script.includes('mkdir'))).toBe(false)
      expect(fs.readdirSync(path.join(home, '.ada'))).toEqual([])
    })

    it('works through a symlinked home', () => {
      seedClaudeDir()
      const linkedHome = path.join(tmp, 'link')
      fs.symlinkSync(home, linkedHome)
      const bridge = fakeBridge(linkedHome)
      const dir = path.join(linkedHome, '.ada', 'accounts', 'claude', 'work')

      ensureWslAccountDir(bridge, dir, 'adopt')
      expect(fs.readlinkSync(path.join(dir, 'skills'))).toBe(path.join(linkedHome, '.claude', 'skills'))
      const staging = createWslStagingDir(bridge, NONCE)
      expect(adoptWslStagingDir(bridge, staging, 'second')).toBe(
        path.join(linkedHome, '.ada', 'accounts', 'claude', 'second')
      )
      removeWslStagingDirs(bridge, [`.mint-${NONCE}`])
    })

    it('reports a failed script without the paths it carried', () => {
      const bridge: WslBridge = {
        ...fakeBridge(),
        run: () => {
          throw new Error(`Command failed: sh ${home}/secret-path`)
        }
      }
      expect(() => ensureWslAccountDir(bridge, path.join(defaultRoot(), 'work'), 'heal')).toThrow(
        'The account folder could not be prepared inside WSL.'
      )
    })

    it('creates an account folder exclusively at mode 700', () => {
      const bridge = fakeBridge()
      const dir = path.join(defaultRoot(), 'work')
      expect(createWslAccountDir(bridge, dir)).toBe(true)
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    })

    it('does not take over a folder that is already there', () => {
      const bridge = fakeBridge()
      const dir = path.join(defaultRoot(), 'work')
      fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
      fs.writeFileSync(path.join(dir, '.claude.json'), '{"old":true}')

      expect(createWslAccountDir(bridge, dir)).toBe(false)
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755)
      expect(fs.readdirSync(dir)).toEqual(['.claude.json'])
    })

    it('does not create through a dangling link at that path', () => {
      fs.mkdirSync(defaultRoot(), { recursive: true })
      const dir = path.join(defaultRoot(), 'work')
      const missing = path.join(tmp, 'missing')
      fs.symlinkSync(missing, dir)

      expect(createWslAccountDir(fakeBridge(), dir)).toBe(false)
      expect(fs.existsSync(missing)).toBe(false)
      expect(isLink(dir)).toBe(true)
    })

    it('reports a link into ~/.claude at that path as already there, before refusing', () => {
      seedClaudeDir()
      fs.mkdirSync(defaultRoot(), { recursive: true })
      const dir = path.join(defaultRoot(), 'work')
      fs.symlinkSync(path.join(home, '.claude'), dir)

      expect(createWslAccountDir(fakeBridge(), dir)).toBe(false)
      expect(isLink(dir)).toBe(true)
      expect(fs.readdirSync(path.join(home, '.claude')).sort()).toEqual([
        'plugins',
        'settings.json',
        'skills'
      ])
    })

    it('reports such a link as already there under an isolated profile too', () => {
      useProfile('named', false)
      seedClaudeDir()
      const root = path.join(home, '.ada-qa', 'accounts', 'claude')
      fs.mkdirSync(root, { recursive: true })
      const dir = path.join(root, 'work')
      fs.symlinkSync(path.join(home, '.claude'), dir)

      expect(createWslAccountDir(fakeBridge(), dir)).toBe(false)
      expect(isLink(dir)).toBe(true)

      // Over the Windows share Node may not see the link: the distro's check answers.
      const shareView = path.join(tmp, 'share-view')
      fs.mkdirSync(shareView)
      const blindBridge: WslBridge = {
        ...fakeBridge(),
        toHost: (linuxPath) =>
          linuxPath.startsWith(root)
            ? path.join(shareView, linuxPath.slice(root.length))
            : linuxPath
      }
      scripts = []
      expect(createWslAccountDir(blindBridge, dir)).toBe(false)
      expect(scripts).toHaveLength(1)
      expect(scripts.some((script) => script.includes('mkdir -m 700'))).toBe(false)
      expect(isLink(dir)).toBe(true)
    })

    it('reports a folder made by someone else between the check and the mkdir as there', () => {
      const plain = fakeBridge()
      // The exclusive `mkdir -m 700` loses a race: the folder appears, then mkdir fails.
      const racingMkdir = [
        'mkdir() {',
        '  if [ "$1" = -m ]; then command mkdir -p "$3"; return 1; fi',
        '  command mkdir "$@"',
        '}',
        ''
      ].join('\n')
      const bridge: WslBridge = { ...plain, run: (script) => plain.run(racingMkdir + script) }
      const dir = path.join(defaultRoot(), 'work')

      expect(createWslAccountDir(bridge, dir)).toBe(false)
      expect(fs.statSync(dir).isDirectory()).toBe(true)
    })

    it('refuses exclusive creation in the live ADA home under an isolated profile', () => {
      useProfile('named', false)
      expect(() => createWslAccountDir(fakeBridge(), path.join(defaultRoot(), 'work'))).toThrow(
        'may not be written'
      )
      expect(scripts).toEqual([])
      expect(fs.existsSync(defaultRoot())).toBe(false)
    })

    it('refuses a folder that is not a direct child of the root', () => {
      const bridge = fakeBridge()
      expect(() => ensureWslAccountDir(bridge, path.join(defaultRoot(), 'a', 'b'), 'adopt')).toThrow()
      expect(() => ensureWslAccountDir(bridge, `${defaultRoot()}/..`, 'adopt')).toThrow()
      expect(() => ensureWslAccountDir(bridge, defaultRoot(), 'adopt')).toThrow()
      expect(scripts).toEqual([])
    })
  })

  describe('staging folders', () => {
    it('creates one at mode 700 and refuses a bad nonce', () => {
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      expect(fs.statSync(staging).mode & 0o777).toBe(0o700)
      expect(() => createWslStagingDir(bridge, 'ZZ/../x')).toThrow()
    })

    it('adopts one as an account folder, keeping its content', () => {
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      fs.writeFileSync(path.join(staging, '.claude.json'), '{}')
      const target = adoptWslStagingDir(bridge, staging, 'work')
      expect(target).toBe(path.join(defaultRoot(), 'work'))
      expect(fs.existsSync(staging)).toBe(false)
      expect(fs.readFileSync(path.join(target, '.claude.json'), 'utf8')).toBe('{}')
    })

    it('adopts with a mv that has no -T, as on BusyBox', () => {
      const plain = fakeBridge()
      const noTargetFlag = 'mv() { if [ "$1" = -T ]; then return 1; fi; command mv "$@"; }\n'
      const bridge: WslBridge = { ...plain, run: (script) => plain.run(noTargetFlag + script) }
      const staging = createWslStagingDir(bridge, NONCE)
      fs.writeFileSync(path.join(staging, '.claude.json'), '{}')

      const target = adoptWslStagingDir(bridge, staging, 'work')
      expect(fs.existsSync(staging)).toBe(false)
      expect(fs.readFileSync(path.join(target, '.claude.json'), 'utf8')).toBe('{}')
    })

    it('refuses to adopt over an existing folder', () => {
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      fs.mkdirSync(path.join(defaultRoot(), 'work'))
      expect(() => adoptWslStagingDir(bridge, staging, 'work')).toThrow()
      expect(fs.existsSync(staging)).toBe(true)
    })

    it('tells an existing target apart from other failures', () => {
      seedClaudeDir()
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      fs.mkdirSync(path.join(defaultRoot(), 'work'))
      fs.symlinkSync(path.join(home, '.claude'), path.join(defaultRoot(), 'linked'))

      expect(() => adoptWslStagingDir(bridge, staging, 'work')).toThrow(WslFolderExistsError)
      expect(() => adoptWslStagingDir(bridge, staging, 'linked')).toThrow(WslFolderExistsError)
      expect(fs.existsSync(staging)).toBe(true)

      const failing: WslBridge = {
        ...bridge,
        run: () => {
          throw new Error('wsl.exe failed')
        }
      }
      expect(() => adoptWslStagingDir(failing, staging, 'other')).toThrow()
      expect(() => adoptWslStagingDir(failing, staging, 'other')).not.toThrow(WslFolderExistsError)
    })

    it('refuses a folder that is not a staging folder, or a bad id', () => {
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      fs.mkdirSync(path.join(defaultRoot(), 'other'))
      expect(() => adoptWslStagingDir(bridge, path.join(defaultRoot(), 'other'), 'work')).toThrow()
      expect(() => adoptWslStagingDir(bridge, staging, '../work')).toThrow()
      expect(fs.existsSync(staging)).toBe(true)
    })

    it('removes only .mint- names', () => {
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      fs.mkdirSync(path.join(defaultRoot(), 'work'))
      fs.mkdirSync(path.join(defaultRoot(), '.mint-nested', 'inner'), { recursive: true })

      removeWslStagingDirs(bridge, [`.mint-${NONCE}`, 'work', '.mint-nested/inner'])
      expect(fs.existsSync(staging)).toBe(false)
      expect(fs.existsSync(path.join(defaultRoot(), 'work'))).toBe(true)
      expect(fs.existsSync(path.join(defaultRoot(), '.mint-nested', 'inner'))).toBe(true)
    })

    it('skips a staging name that is a link and removes the others', () => {
      seedClaudeDir()
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      const linked = path.join(defaultRoot(), '.mint-linked')
      fs.symlinkSync(path.join(home, '.claude'), linked)

      removeWslStagingDirs(bridge, ['.mint-linked', `.mint-${NONCE}`])

      expect(fs.existsSync(staging)).toBe(false)
      expect(isLink(linked)).toBe(true)
      expect(fs.existsSync(claudePath('settings.json'))).toBe(true)
      expect(fs.statSync(claudePath('skills')).isDirectory()).toBe(true)
    })

    it('skips a link under an isolated profile too', () => {
      useProfile('named', false)
      seedClaudeDir()
      const bridge = fakeBridge()
      const staging = createWslStagingDir(bridge, NONCE)
      const linked = path.join(path.dirname(staging), '.mint-linked')
      fs.symlinkSync(path.join(home, '.claude'), linked)

      removeWslStagingDirs(bridge, ['.mint-linked', `.mint-${NONCE}`])

      expect(fs.existsSync(staging)).toBe(false)
      expect(isLink(linked)).toBe(true)
      expect(fs.existsSync(claudePath('settings.json'))).toBe(true)
    })

    it('does nothing for an empty list', () => {
      removeWslStagingDirs(fakeBridge(), [])
      expect(scripts).toEqual([])
    })
  })
})
