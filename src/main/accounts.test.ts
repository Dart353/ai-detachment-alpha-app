import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ACCOUNT_ID } from '../shared/types'
import {
  AccountError,
  accountProjectsRoot,
  accountsRoot,
  addAccount,
  addAccountFromMint,
  applyAccountEnv,
  ensureAccountFolder,
  ensureSharedUserPieces,
  findAccount,
  hasExtraAccounts,
  listAccounts,
  reconcileAccountShares,
  removeAccount,
  resolveAccountEnv,
  setAccountsDir,
  setSecretCodec,
  userFacingAccountMessage,
  validateAddAccountInput,
  type AccountEnv
} from './accounts'
import { createWslStagingDir, setWslBridgeForTests, type WslBridge } from './accountsWsl'
import { setProfileForTests } from './profile'

/** WSL mode as Settings has it; off unless a test turns it on. */
const wslSetting = vi.hoisted(() => ({ enabled: false, distro: undefined as string | undefined }))

vi.mock('./platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./platform')>()
  return {
    ...actual,
    isWsl: () => wslSetting.enabled || actual.isWsl(),
    wslDistro: () => (wslSetting.enabled ? wslSetting.distro : actual.wslDistro())
  }
})

/**
 * A stand-in for the OS keychain: reversible, and — the point of reversing the
 * string before encoding — never leaves the plaintext readable in the file the
 * "no plaintext on disk" assertions grep.
 */
const FAKE_CODEC = {
  encrypt: (secret: string): string =>
    Buffer.from([...secret].reverse().join(''), 'utf8').toString('base64'),
  decrypt: (ciphertext: string): string =>
    [...Buffer.from(ciphertext, 'base64').toString('utf8')].reverse().join('')
}

const API_KEY = 'sk-ant-api03-test-key-value'
const TOKEN = `sk-ant-oat01-${'a'.repeat(67)}`

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-accounts-'))
  setAccountsDir(dir)
  setSecretCodec(FAKE_CODEC)
})

afterEach(() => {
  setSecretCodec(null)
  wslSetting.enabled = false
  wslSetting.distro = undefined
  fs.rmSync(dir, { recursive: true, force: true })
})

function storeFile(): string {
  return fs.readFileSync(path.join(dir, 'ada-accounts.json'), 'utf8')
}

describe('applyAccountEnv', () => {
  const inherited = (): Record<string, string | undefined> => ({
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'sk-ant-inherited',
    ANTHROPIC_AUTH_TOKEN: 'inherited',
    CLAUDE_CODE_OAUTH_TOKEN: 'inherited',
    CLAUDE_CONFIG_DIR: '/inherited'
  })

  it('leaves the environment untouched for the default account', () => {
    const env = inherited()
    applyAccountEnv(env, undefined)
    expect(env).toEqual(inherited())
  })

  it('replaces every inherited credential with an api-key account', () => {
    const env = inherited()
    applyAccountEnv(env, { configDir: '/accounts/work', apiKey: API_KEY })
    expect(env).toEqual({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/accounts/work',
      ANTHROPIC_API_KEY: API_KEY
    })
  })

  it('replaces every inherited credential with a subscription account', () => {
    const env = inherited()
    applyAccountEnv(env, { configDir: '/accounts/personal', oauthToken: TOKEN })
    expect(env).toEqual({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/accounts/personal',
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN
    })
  })

  it('strips inherited credentials even when the account carries none', () => {
    const env = inherited()
    applyAccountEnv(env, { configDir: '/accounts/staging' } satisfies AccountEnv)
    expect(env).toEqual({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/accounts/staging' })
  })
})

describe('addAccount', () => {
  it('rejects credentials that are not what they claim to be', () => {
    expect(() => addAccount({ label: 'Work', backend: 'api-key', apiKey: 'nope' })).toThrow()
    expect(() => addAccount({ label: 'Work', backend: 'api-key', apiKey: '' })).toThrow()
    expect(() =>
      addAccount({
        label: 'Work',
        backend: 'subscription',
        oauthToken: `sk-ant-api03-${'a'.repeat(67)}`
      })
    ).toThrow()
    // Long enough to look real, short enough to be a truncated PTY capture.
    expect(() =>
      addAccount({
        label: 'Work',
        backend: 'subscription',
        oauthToken: `sk-ant-oat01-${'a'.repeat(20)}`
      })
    ).toThrow()
    expect(() => addAccount({ label: '  ', backend: 'api-key', apiKey: API_KEY })).toThrow()
    expect(listAccounts()).toHaveLength(1)
  })

  it('keeps the secret off disk and out of the list', () => {
    const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    expect(account.hasSecret).toBe(true)
    expect(storeFile()).not.toContain(API_KEY)
    const listed = listAccounts()
    expect(listed[0]?.id).toBe(DEFAULT_ACCOUNT_ID)
    expect(listed[1]).toEqual({
      id: 'work',
      label: 'Work',
      backend: 'api-key',
      configDir: path.join(dir, 'claude-accounts', 'work'),
      addedAt: account.addedAt,
      hasSecret: true
    })
    expect(JSON.stringify(listed)).not.toContain(API_KEY)
    expect(hasExtraAccounts()).toBe(true)
  })

  it('creates the account config dir', () => {
    const account = addAccount({ label: 'Personal', backend: 'subscription', oauthToken: TOKEN })
    expect(fs.statSync(account.configDir).isDirectory()).toBe(true)
  })

  it('uniquifies ids, and a removed account keeps its name taken', () => {
    const first = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    const second = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    expect(first.id).toBe('work')
    expect(second.id).toBe('work-2')

    removeAccount('work')
    expect(findAccount('work')).toBeNull()
    // The removed dir is still on disk (its transcripts are user history), so
    // the next "Work" must not adopt it.
    const third = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    expect(third.id).toBe('work-3')
    expect(fs.existsSync(path.join(dir, 'claude-accounts', 'work'))).toBe(true)
  })

  it('refuses to remove the default account', () => {
    expect(() => removeAccount(DEFAULT_ACCOUNT_ID)).toThrow()
  })

  it('leaves no directory and no burnt name behind when the keychain refuses', () => {
    setSecretCodec({
      encrypt: () => {
        throw new Error('keychain locked')
      },
      decrypt: () => ''
    })
    expect(() => addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })).toThrow()
    expect(fs.existsSync(path.join(dir, 'claude-accounts', 'work'))).toBe(false)
    expect(listAccounts()).toHaveLength(1)

    // The retry takes the name the failed attempt would otherwise have burnt.
    setSecretCodec(FAKE_CODEC)
    expect(addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY }).id).toBe('work')
  })

  it('reports a failed write instead of a phantom account', () => {
    // A directory where the store file belongs: the rename onto it cannot work.
    fs.mkdirSync(path.join(dir, 'ada-accounts.json'), { recursive: true })
    expect(() => addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })).toThrow()
  })
})

describe('validateAddAccountInput', () => {
  it('rebuilds the request from known fields only', () => {
    expect(
      validateAddAccountInput({
        label: 'Work',
        backend: 'api-key',
        apiKey: API_KEY,
        adoptConfigDir: '/etc',
        extra: 1
      })
    ).toEqual({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
  })

  it('rejects anything it cannot read as a request', () => {
    expect(() => validateAddAccountInput(null)).toThrow()
    expect(() => validateAddAccountInput('work')).toThrow()
    expect(() => validateAddAccountInput({ backend: 'api-key' })).toThrow()
    expect(() => validateAddAccountInput({ label: '   ', backend: 'api-key' })).toThrow()
    expect(() => validateAddAccountInput({ label: 'a'.repeat(81), backend: 'api-key' })).toThrow()
    expect(() => validateAddAccountInput({ label: 'Work', backend: 'default' })).toThrow()
    expect(() => validateAddAccountInput({ label: 'Work' })).toThrow()
  })
})

describe('addAccountFromMint', () => {
  const input = { label: 'Personal', backend: 'subscription' as const, oauthToken: TOKEN }

  it('adopts only a staging dir inside the accounts root', () => {
    const outsider = path.join(dir, '.mint-elsewhere')
    fs.mkdirSync(outsider, { recursive: true })
    expect(() => addAccountFromMint(input, outsider)).toThrow(/staging area/)
    expect(fs.existsSync(outsider)).toBe(true)

    const notStaging = path.join(accountsRoot(), 'someone-elses-account')
    fs.mkdirSync(notStaging, { recursive: true })
    expect(() => addAccountFromMint(input, notStaging)).toThrow(/staging area/)
    expect(fs.existsSync(notStaging)).toBe(true)

    const nested = path.join(accountsRoot(), 'nested', '.mint-abc')
    fs.mkdirSync(nested, { recursive: true })
    expect(() => addAccountFromMint(input, nested)).toThrow(/staging area/)
  })

  it('adopts a real staging dir', () => {
    const staging = path.join(accountsRoot(), '.mint-abcdef012345')
    fs.mkdirSync(staging, { recursive: true })
    fs.writeFileSync(path.join(staging, 'signed-in.json'), '{}')
    const account = addAccountFromMint(input, staging)
    expect(fs.existsSync(path.join(account.configDir, 'signed-in.json'))).toBe(true)
    expect(fs.existsSync(staging)).toBe(false)
  })
})

describe('resolveAccountEnv', () => {
  it('answers undefined for the default account and for unknown ids', () => {
    expect(resolveAccountEnv()).toBeUndefined()
    expect(resolveAccountEnv(DEFAULT_ACCOUNT_ID)).toBeUndefined()
    expect(resolveAccountEnv('gone')).toBeUndefined()
  })

  it('answers the stored credential for an extra account', () => {
    const apiAccount = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    const tokenAccount = addAccount({
      label: 'Personal',
      backend: 'subscription',
      oauthToken: TOKEN
    })
    expect(resolveAccountEnv(apiAccount.id)).toEqual({
      configDir: apiAccount.configDir,
      apiKey: API_KEY
    })
    expect(resolveAccountEnv(tokenAccount.id)).toEqual({
      configDir: tokenAccount.configDir,
      oauthToken: TOKEN
    })
  })

  it('throws when the account exists but its credential does not', () => {
    const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    const file = path.join(dir, 'ada-accounts.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { secrets: Record<string, string> }
    stored.secrets = {}
    fs.writeFileSync(file, JSON.stringify(stored))
    expect(() => resolveAccountEnv(account.id)).toThrow(/no stored credential/)
  })
})

describe('accountProjectsRoot', () => {
  it('is undefined for the default account and a subdir for an extra one', () => {
    expect(accountProjectsRoot()).toBeUndefined()
    expect(accountProjectsRoot(DEFAULT_ACCOUNT_ID)).toBeUndefined()
    expect(accountProjectsRoot('gone')).toBeUndefined()
    const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    expect(accountProjectsRoot(account.id)).toBe(path.join(account.configDir, 'projects'))
  })
})

describe('ensureSharedUserPieces', () => {
  let sourceDir = ''
  let configDir = ''

  beforeEach(() => {
    sourceDir = path.join(dir, 'home-claude')
    configDir = path.join(dir, 'account-claude')
    fs.mkdirSync(path.join(sourceDir, 'skills'), { recursive: true })
    fs.writeFileSync(path.join(sourceDir, 'settings.json'), JSON.stringify({ model: 'opus' }))
    fs.mkdirSync(configDir, { recursive: true })
  })

  it('adopts: links the shared pieces in and moves anything in the way aside', () => {
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{"model":"own"}')
    ensureSharedUserPieces(configDir, sourceDir, 'adopt')

    expect(fs.lstatSync(path.join(configDir, 'skills')).isSymbolicLink()).toBe(true)
    expect(fs.lstatSync(path.join(configDir, 'settings.json')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(configDir, 'settings.json.pre-share'), 'utf8')).toBe(
      '{"model":"own"}'
    )
    // A piece the source does not have is simply not linked.
    expect(fs.existsSync(path.join(configDir, 'CLAUDE.md'))).toBe(false)
  })

  it('heals: recreates a link that went missing', () => {
    ensureSharedUserPieces(configDir, sourceDir, 'adopt')
    fs.rmSync(path.join(configDir, 'skills'))
    ensureSharedUserPieces(configDir, sourceDir, 'heal')
    expect(fs.lstatSync(path.join(configDir, 'skills')).isSymbolicLink()).toBe(true)
  })

  it('heals: un-forks a settings.json a CLI write replaced with a real file', () => {
    ensureSharedUserPieces(configDir, sourceDir, 'adopt')
    // What a temp-file-plus-rename write leaves behind: a real file, not a link.
    fs.rmSync(path.join(configDir, 'settings.json'))
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{"model":"sonnet"}')

    ensureSharedUserPieces(configDir, sourceDir, 'heal')

    expect(fs.lstatSync(path.join(configDir, 'settings.json')).isSymbolicLink()).toBe(true)
    const healed = '{"model":"sonnet"}'
    expect(fs.readFileSync(path.join(sourceDir, 'settings.json'), 'utf8')).toBe(healed)
    expect(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).toBe(healed)
  })

  it('heals: replaces a link that points somewhere other than the shared source', () => {
    const impostor = path.join(dir, 'impostor-settings.json')
    fs.writeFileSync(impostor, '{"model":"impostor"}')
    fs.symlinkSync(impostor, path.join(configDir, 'settings.json'))

    ensureSharedUserPieces(configDir, sourceDir, 'heal')

    expect(fs.realpathSync(path.join(configDir, 'settings.json'))).toBe(
      fs.realpathSync(path.join(sourceDir, 'settings.json'))
    )
    expect(fs.readFileSync(impostor, 'utf8')).toBe('{"model":"impostor"}')
  })

  it('heals: quarantines a diverged settings.json that is not valid JSON', () => {
    ensureSharedUserPieces(configDir, sourceDir, 'adopt')
    fs.rmSync(path.join(configDir, 'settings.json'))
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{ not json')

    ensureSharedUserPieces(configDir, sourceDir, 'heal')

    expect(fs.lstatSync(path.join(configDir, 'settings.json')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(configDir, 'settings.json.pre-share'), 'utf8')).toBe(
      '{ not json'
    )
    expect(fs.readFileSync(path.join(sourceDir, 'settings.json'), 'utf8')).toBe('{"model":"opus"}')
  })
})

describe('ensureSharedUserPieces under a test profile', () => {
  let home = ''
  let realSettings = ''
  let accountDir = ''

  beforeEach(() => {
    home = path.join(dir, 'home')
    realSettings = path.join(home, '.claude', 'settings.json')
    accountDir = path.join(dir, 'account-claude')
    fs.mkdirSync(path.dirname(realSettings), { recursive: true })
    fs.writeFileSync(realSettings, '{"a":1}')
    fs.mkdirSync(accountDir, { recursive: true })
    fs.writeFileSync(path.join(accountDir, 'settings.json'), '{"b":2}')
  })

  afterEach(() => {
    setProfileForTests(null)
  })

  it('leaves a diverged settings.json and the real one alone when isolated', () => {
    setProfileForTests({
      spec: { kind: 'named', name: 'dev', rawName: 'dev' },
      realSetup: false,
      userDataDir: dir,
      appData: dir,
      home
    })

    ensureSharedUserPieces(accountDir, path.join(home, '.claude'), 'heal')

    expect(fs.readFileSync(realSettings, 'utf8')).toBe('{"a":1}')
    const accountSettings = path.join(accountDir, 'settings.json')
    expect(fs.lstatSync(accountSettings).isFile()).toBe(true)
    expect(fs.readFileSync(accountSettings, 'utf8')).toBe('{"b":2}')
    expect(fs.existsSync(`${accountSettings}.pre-share`)).toBe(false)
  })

  it('still propagates and relinks under the default profile', () => {
    setProfileForTests(null)

    ensureSharedUserPieces(accountDir, path.join(home, '.claude'), 'heal')

    expect(fs.readFileSync(realSettings, 'utf8')).toBe('{"b":2}')
    const accountSettings = path.join(accountDir, 'settings.json')
    expect(fs.lstatSync(accountSettings).isSymbolicLink()).toBe(true)
    expect(path.resolve(accountDir, fs.readlinkSync(accountSettings))).toBe(realSettings)
  })
})

describe.skipIf(process.platform === 'win32')('accounts in WSL mode', () => {
  let home = ''
  let scripts: string[] = []

  /** A bridge over the temp dir: identity paths, and the scripts run by the local `sh`. */
  function fakeBridge(): WslBridge {
    return {
      distro: 'Test',
      home,
      toHost: (linuxPath) => linuxPath,
      toLinux: (hostPath) => hostPath,
      run: (script) => {
        scripts.push(script)
        return execFileSync('sh', ['-s'], { input: script, encoding: 'utf8' })
      }
    }
  }

  function wslRoot(adaDir = '.ada'): string {
    return path.join(home, adaDir, 'accounts', 'claude')
  }

  interface StoredRecord {
    id: string
    configDir: string
    wsl?: { distro: string; configDir: string }
  }

  function storedRecord(id: string): StoredRecord | undefined {
    const stored = JSON.parse(storeFile()) as { accounts: StoredRecord[] }
    return stored.accounts.find((entry) => entry.id === id)
  }

  function expectNoSecretAnywhere(): void {
    expect(storeFile()).not.toContain(API_KEY)
    expect(storeFile()).not.toContain(TOKEN)
    for (const script of scripts) {
      expect(script).not.toContain(API_KEY)
      expect(script).not.toContain(TOKEN)
    }
  }

  beforeEach(() => {
    home = path.join(dir, 'home', 'tester')
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"theme":"dark"}')
    fs.writeFileSync(path.join(home, '.claude.json'), '{"theme":"dark"}')
    scripts = []
    setProfileForTests(null)
  })

  afterEach(() => {
    setProfileForTests(null)
    setWslBridgeForTests(undefined)
  })

  describe('migration', () => {
    it('prepares an existing account in the distro once and keeps its userData folder', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const marker = path.join(account.configDir, 'marker.txt')
      fs.writeFileSync(marker, 'kept')

      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()

      const distroDir = path.join(wslRoot(), account.id)
      expect(fs.statSync(distroDir).isDirectory()).toBe(true)
      for (const piece of ['skills', 'plugins', 'settings.json']) {
        expect(fs.lstatSync(path.join(distroDir, piece)).isSymbolicLink()).toBe(true)
        expect(fs.readlinkSync(path.join(distroDir, piece))).toBe(path.join(home, '.claude', piece))
      }
      expect(scripts.some((script) => script.includes('ln -s'))).toBe(true)
      const seeded = JSON.parse(fs.readFileSync(path.join(distroDir, '.claude.json'), 'utf8')) as {
        hasCompletedOnboarding?: boolean
      }
      expect(seeded.hasCompletedOnboarding).toBe(true)
      expect(storedRecord(account.id)).toMatchObject({
        configDir: account.configDir,
        wsl: { distro: 'Test', configDir: distroDir }
      })
      expect(fs.readFileSync(marker, 'utf8')).toBe('kept')
      expectNoSecretAnywhere()
    })

    it('changes nothing on a second run and only heals', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()
      const storeBefore = storeFile()
      scripts = []

      reconcileAccountShares()

      expect(storeFile()).toBe(storeBefore)
      expect(scripts).toHaveLength(1)
      expect(scripts[0]).toContain('mode=heal')
      expect(scripts[0]).not.toContain('mode=adopt')
      const distroDir = path.join(wslRoot(), account.id)
      expect(fs.readdirSync(distroDir).some((name) => name.endsWith('.pre-share'))).toBe(false)
    })

    it('does nothing at startup when the distro cannot be reached', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(null)
      reconcileAccountShares()
      expect(storedRecord(account.id)?.wsl).toBeUndefined()
    })
  })

  describe('the folder in use', () => {
    it('is the distro folder with WSL on and the userData folder with WSL off', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const distroDir = path.join(wslRoot(), account.id)

      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()
      expect(listAccounts()[1]?.configDir).toBe(distroDir)
      expect(accountProjectsRoot(account.id)).toBe(path.join(distroDir, 'projects'))
      expect(resolveAccountEnv(account.id)).toEqual({ configDir: distroDir, apiKey: API_KEY })

      setWslBridgeForTests(undefined)
      expect(listAccounts()[1]?.configDir).toBe(account.configDir)
      expect(accountProjectsRoot(account.id)).toBe(path.join(account.configDir, 'projects'))
      expect(resolveAccountEnv(account.id)).toEqual({
        configDir: account.configDir,
        apiKey: API_KEY
      })
      expectNoSecretAnywhere()
    })

    it('prepares an unmigrated account on its first spawn', () => {
      const account = addAccount({ label: 'Personal', backend: 'subscription', oauthToken: TOKEN })
      setWslBridgeForTests(fakeBridge())

      const distroDir = path.join(wslRoot(), account.id)
      expect(resolveAccountEnv(account.id)).toEqual({ configDir: distroDir, oauthToken: TOKEN })
      expect(storedRecord(account.id)?.wsl).toEqual({ distro: 'Test', configDir: distroDir })
      expectNoSecretAnywhere()
    })

    it('migrates again for a different distro, into a folder of its own', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()
      setWslBridgeForTests({ ...fakeBridge(), distro: 'Other' })
      reconcileAccountShares()
      // Both fake distros share one home, so the first folder is already there.
      expect(storedRecord(account.id)?.wsl).toEqual({
        distro: 'Other',
        configDir: path.join(wslRoot(), 'work-2')
      })
    })

    it('prepares again under an isolated profile instead of using the real setup tree', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()
      expect(storedRecord(account.id)?.wsl?.configDir).toBe(path.join(wslRoot(), 'work'))

      setProfileForTests({
        spec: { kind: 'named', name: 'qa', rawName: 'qa' },
        realSetup: false,
        userDataDir: dir,
        appData: dir,
        home
      })
      const isolatedDir = path.join(wslRoot('.ada-qa'), 'work')
      expect(resolveAccountEnv(account.id)).toEqual({ configDir: isolatedDir, apiKey: API_KEY })
      expect(listAccounts()[1]?.configDir).toBe(isolatedDir)
      expect(accountProjectsRoot(account.id)).toBe(path.join(isolatedDir, 'projects'))
      expect(fs.statSync(isolatedDir).isDirectory()).toBe(true)
    })

    it('ignores a recorded distro folder with a line break in it', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const file = path.join(dir, 'ada-accounts.json')
      const stored = JSON.parse(storeFile()) as { accounts: StoredRecord[] }
      const tampered = path.join(wslRoot(), 'work\nevil')
      stored.accounts[0] = { ...stored.accounts[0]!, wsl: { distro: 'Test', configDir: tampered } }
      fs.writeFileSync(file, JSON.stringify(stored))
      setWslBridgeForTests(fakeBridge())
      expect(listAccounts()[1]?.configDir).toBe(account.configDir)
    })
  })

  describe('folders already in the distro', () => {
    it('never takes over a leftover folder for a new account', () => {
      const leftover = path.join(wslRoot(), 'work')
      fs.mkdirSync(leftover, { recursive: true })
      fs.writeFileSync(path.join(leftover, 'marker.txt'), 'leftover')
      setWslBridgeForTests(fakeBridge())

      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })

      expect(account.id).toBe('work-2')
      expect(account.configDir).toBe(path.join(wslRoot(), 'work-2'))
      expect(fs.readdirSync(leftover)).toEqual(['marker.txt'])
      expect(fs.readFileSync(path.join(leftover, 'marker.txt'), 'utf8')).toBe('leftover')
    })

    it('migrates beside a folder already holding the account name, and stays there', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const leftover = path.join(wslRoot(), 'work')
      fs.mkdirSync(leftover, { recursive: true })
      fs.writeFileSync(path.join(leftover, 'marker.txt'), 'leftover')
      setWslBridgeForTests(fakeBridge())

      reconcileAccountShares()
      const migrated = path.join(wslRoot(), 'work-2')
      expect(storedRecord(account.id)?.wsl).toEqual({ distro: 'Test', configDir: migrated })
      expect(fs.readdirSync(leftover)).toEqual(['marker.txt'])

      reconcileAccountShares()
      expect(storedRecord(account.id)?.wsl?.configDir).toBe(migrated)
      expect(fs.existsSync(path.join(wslRoot(), 'work-3'))).toBe(false)
      expect(resolveAccountEnv(account.id)?.configDir).toBe(migrated)
    })
  })

  describe('creating an account', () => {
    it('makes its folder in the distro and records both folders', () => {
      setWslBridgeForTests(fakeBridge())
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })

      const distroDir = path.join(wslRoot(), 'work')
      expect(account.configDir).toBe(distroDir)
      expect(fs.statSync(distroDir).isDirectory()).toBe(true)
      expect(fs.lstatSync(path.join(distroDir, 'skills')).isSymbolicLink()).toBe(true)
      const userDataDir = path.join(dir, 'claude-accounts', 'work')
      expect(storedRecord('work')).toMatchObject({
        configDir: userDataDir,
        wsl: { distro: 'Test', configDir: distroDir }
      })
      expect(fs.existsSync(userDataDir)).toBe(false)
      expectNoSecretAnywhere()

      setWslBridgeForTests(undefined)
      expect(findAccount('work')?.configDir).toBe(userDataDir)
      expect(resolveAccountEnv('work')).toEqual({ configDir: userDataDir, apiKey: API_KEY })
      expect(fs.statSync(userDataDir).isDirectory()).toBe(true)
    })

    it('is seeded when it is later used natively', () => {
      setWslBridgeForTests(fakeBridge())
      addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(undefined)

      const userDataDir = path.join(dir, 'claude-accounts', 'work')
      expect(resolveAccountEnv('work')?.configDir).toBe(userDataDir)
      const seeded = JSON.parse(
        fs.readFileSync(path.join(userDataDir, '.claude.json'), 'utf8')
      ) as { hasCompletedOnboarding?: boolean }
      expect(seeded.hasCompletedOnboarding).toBe(true)
    })

    it('treats names in the distro root as taken', () => {
      setWslBridgeForTests(fakeBridge())
      fs.mkdirSync(path.join(wslRoot(), 'work'), { recursive: true })
      expect(addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY }).id).toBe('work-2')
    })

    it('adopts only a staging folder inside the distro root', () => {
      setWslBridgeForTests(fakeBridge())
      const input = { label: 'Personal', backend: 'subscription' as const, oauthToken: TOKEN }
      const outsider = path.join(dir, 'claude-accounts', '.mint-abcdef')
      fs.mkdirSync(outsider, { recursive: true })
      expect(() => addAccountFromMint(input, outsider)).toThrow(/staging area/)
      expect(listAccounts()).toHaveLength(1)
    })

    it('lands under the profile ADA home and never under ~/.ada', () => {
      setProfileForTests({
        spec: { kind: 'named', name: 'qa', rawName: 'qa' },
        realSetup: false,
        userDataDir: dir,
        appData: dir,
        home
      })
      setWslBridgeForTests(fakeBridge())
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      expect(account.configDir).toBe(path.join(wslRoot('.ada-qa'), 'work'))
      expect(fs.statSync(account.configDir).isDirectory()).toBe(true)
      expect(fs.existsSync(path.join(home, '.ada'))).toBe(false)
    })
  })

  describe('a sign-in whose links fail after the move', () => {
    it('still becomes an account, and the next spawn finishes the links', () => {
      const base = fakeBridge()
      let moved = false
      let failed = false
      const flaky: WslBridge = {
        ...base,
        run: (script) => {
          if (moved && !failed && script.includes('share_piece')) {
            failed = true
            throw new Error('wsl.exe failed')
          }
          const output = base.run(script)
          if (script.includes('mv -T')) moved = true
          return output
        }
      }
      setWslBridgeForTests(flaky)
      const staging = createWslStagingDir(flaky, 'abcdef012345')

      const account = addAccountFromMint(
        { label: 'Personal', backend: 'subscription', oauthToken: TOKEN },
        staging
      )

      const accountDir = path.join(wslRoot(), account.id)
      expect(failed).toBe(true)
      expect(listAccounts().map((entry) => entry.id)).toEqual([DEFAULT_ACCOUNT_ID, account.id])
      expect(fs.statSync(accountDir).isDirectory()).toBe(true)
      expect(fs.existsSync(staging)).toBe(false)
      expect(fs.existsSync(path.join(accountDir, 'skills'))).toBe(false)

      expect(resolveAccountEnv(account.id)).toEqual({ configDir: accountDir, oauthToken: TOKEN })
      expect(fs.lstatSync(path.join(accountDir, 'skills')).isSymbolicLink()).toBe(true)
      expectNoSecretAnywhere()
    })

    it('leaves no record when the move itself fails', () => {
      setWslBridgeForTests(fakeBridge())
      const missing = path.join(wslRoot(), '.mint-abcdef012345')
      expect(() =>
        addAccountFromMint(
          { label: 'Personal', backend: 'subscription', oauthToken: TOKEN },
          missing
        )
      ).toThrow(AccountError)
      expect(listAccounts()).toHaveLength(1)
    })
  })

  describe('an unreachable distro', () => {
    it('refuses the spawn rather than running under the default sign-in', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(null)
      expect(() => resolveAccountEnv(account.id)).toThrow(AccountError)
      expect(() => resolveAccountEnv(account.id)).toThrow(/WSL home could not be found/)
    })

    it('refuses to add an account and leaves no record', () => {
      setWslBridgeForTests(null)
      expect(() => addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })).toThrow(
        AccountError
      )
      expect(listAccounts()).toHaveLength(1)
      expect(fs.existsSync(path.join(dir, 'ada-accounts.json'))).toBe(false)
    })

    it('asks for a distro when WSL mode is on with none chosen', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      wslSetting.enabled = true
      setWslBridgeForTests(null)
      const distroMessage = 'Choose a WSL distro in Settings > Terminal to use extra Claude accounts.'
      expect(() => resolveAccountEnv(account.id)).toThrow(AccountError)
      expect(() => resolveAccountEnv(account.id)).toThrow(distroMessage)
      expect(() => addAccount({ label: 'Tester', backend: 'api-key', apiKey: API_KEY })).toThrow(
        distroMessage
      )
      expect(listAccounts()).toHaveLength(2)
    })

    it('keeps the missing-home message for a chosen distro', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      wslSetting.enabled = true
      wslSetting.distro = 'Ubuntu'
      setWslBridgeForTests(null)
      expect(() => resolveAccountEnv(account.id)).toThrow(
        'The WSL home could not be found, so this Claude account cannot start.'
      )
      expect(() => addAccount({ label: 'Tester', backend: 'api-key', apiKey: API_KEY })).toThrow(
        'The WSL home could not be found, so the account cannot be created.'
      )
    })

    it('reports an account that cannot be prepared as an AccountError', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests({
        ...fakeBridge(),
        run: () => {
          throw new Error('wsl.exe failed')
        }
      })
      expect(() => resolveAccountEnv(account.id)).toThrow(/could not be prepared inside WSL/)
    })
  })

  describe('healing on spawn', () => {
    it('runs no script on spawn after the startup reconcile healed the folder', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(fakeBridge())
      reconcileAccountShares()
      setAccountsDir(dir)
      reconcileAccountShares()
      scripts = []

      resolveAccountEnv(account.id)
      resolveAccountEnv(account.id)

      expect(scripts).toHaveLength(0)
      expectNoSecretAnywhere()
    })

    it('heals once on the first spawn of a launch and not on the second', () => {
      setWslBridgeForTests(fakeBridge())
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      // A new launch: nothing healed in this process yet.
      setAccountsDir(dir)
      scripts = []

      resolveAccountEnv(account.id)
      expect(scripts).toHaveLength(1)
      expect(scripts[0]).toContain('mode=heal')

      resolveAccountEnv(account.id)
      expect(scripts).toHaveLength(1)
      expectNoSecretAnywhere()
    })

    it('retries a failed heal on the next spawn', () => {
      setWslBridgeForTests(fakeBridge())
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setAccountsDir(dir)
      const base = fakeBridge()
      let failNext = true
      setWslBridgeForTests({
        ...base,
        run: (script) => {
          if (failNext) {
            failNext = false
            scripts.push(script)
            throw new Error('wsl.exe failed')
          }
          return base.run(script)
        }
      })
      scripts = []

      resolveAccountEnv(account.id)
      resolveAccountEnv(account.id)
      resolveAccountEnv(account.id)

      expect(scripts).toHaveLength(2)
      expect(scripts.every((script) => script.includes('mode=heal'))).toBe(true)
    })

    it('seeds a missing .claude.json again, even when the heal is skipped', () => {
      setWslBridgeForTests(fakeBridge())
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const seedFile = path.join(wslRoot(), account.id, '.claude.json')
      expect(fs.existsSync(seedFile)).toBe(true)
      fs.rmSync(seedFile)
      scripts = []

      expect(resolveAccountEnv(account.id)).toEqual({
        configDir: path.join(wslRoot(), account.id),
        apiKey: API_KEY
      })

      expect(scripts).toHaveLength(0)
      const seeded = JSON.parse(fs.readFileSync(seedFile, 'utf8')) as {
        hasCompletedOnboarding?: boolean
        theme?: string
      }
      expect(seeded).toMatchObject({ hasCompletedOnboarding: true, theme: 'dark' })
      expect(fs.readFileSync(seedFile, 'utf8')).not.toContain(API_KEY)
      expectNoSecretAnywhere()
    })
  })

  describe('ensureAccountFolder', () => {
    it('is true for the default account and for unknown ids', () => {
      setWslBridgeForTests(null)
      expect(ensureAccountFolder()).toBe(true)
      expect(ensureAccountFolder(DEFAULT_ACCOUNT_ID)).toBe(true)
      expect(ensureAccountFolder('gone')).toBe(true)
    })

    it('is true off WSL and runs nothing', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      const storeBefore = storeFile()
      expect(ensureAccountFolder(account.id)).toBe(true)
      expect(storeFile()).toBe(storeBefore)
      expect(scripts).toHaveLength(0)
    })

    it('prepares an unmigrated account once, without its credential', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setSecretCodec({
        encrypt: () => {
          throw new Error('not used')
        },
        decrypt: () => {
          throw new Error('the credential must not be read')
        }
      })
      setWslBridgeForTests(fakeBridge())

      expect(ensureAccountFolder(account.id)).toBe(true)
      const distroDir = path.join(wslRoot(), account.id)
      expect(fs.statSync(distroDir).isDirectory()).toBe(true)
      expect(storedRecord(account.id)?.wsl).toEqual({ distro: 'Test', configDir: distroDir })

      scripts = []
      expect(ensureAccountFolder(account.id)).toBe(true)
      expect(scripts).toHaveLength(0)
      expectNoSecretAnywhere()
    })

    it('is false when the distro cannot be reached or the folder cannot be made', () => {
      const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
      setWslBridgeForTests(null)
      expect(ensureAccountFolder(account.id)).toBe(false)
      setWslBridgeForTests({
        ...fakeBridge(),
        run: () => {
          throw new Error('wsl.exe failed')
        }
      })
      expect(ensureAccountFolder(account.id)).toBe(false)
      expect(storedRecord(account.id)?.wsl).toBeUndefined()
    })
  })
})

describe.skipIf(process.platform === 'win32')('accounts in WSL mode with host paths', () => {
  let hostPrefix = ''
  let home = ''

  /** Host paths differ from Linux ones: `<tmp>/host` links to `/`, so both open the same folder. */
  function hostBridge(): WslBridge {
    return {
      distro: 'Test',
      home,
      toHost: (linuxPath) => `${hostPrefix}${linuxPath}`,
      toLinux: (hostPath) =>
        hostPath.startsWith(hostPrefix) ? hostPath.slice(hostPrefix.length) : null,
      run: (script) => execFileSync('sh', ['-s'], { input: script, encoding: 'utf8' })
    }
  }

  beforeEach(() => {
    hostPrefix = path.join(dir, 'host')
    fs.symlinkSync('/', hostPrefix)
    home = path.join(dir, 'home', 'tester')
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    setProfileForTests(null)
    setWslBridgeForTests(hostBridge())
  })

  afterEach(() => {
    setWslBridgeForTests(undefined)
  })

  it('reports host paths to readers and the Linux path to the pane', () => {
    const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    const linuxDir = path.join(home, '.ada', 'accounts', 'claude', 'work')
    const hostDir = `${hostPrefix}${linuxDir}`

    expect(account.configDir).toBe(hostDir)
    expect(listAccounts()[1]?.configDir).toBe(hostDir)
    expect(accountProjectsRoot(account.id)).toBe(path.join(hostDir, 'projects'))
    expect(resolveAccountEnv(account.id)).toEqual({ configDir: linuxDir, apiKey: API_KEY })
    expect(fs.lstatSync(path.join(linuxDir, 'skills')).isSymbolicLink()).toBe(true)
    const sharedSkills = path.join(home, '.claude', 'skills')
    expect(fs.readlinkSync(path.join(linuxDir, 'skills'))).toBe(sharedSkills)
  })
})

describe('userFacingAccountMessage', () => {
  it('passes an AccountError message and nothing else', () => {
    expect(userFacingAccountMessage(new AccountError('Choose a distro.'))).toBe('Choose a distro.')
    expect(userFacingAccountMessage(new Error('EACCES: /home/tester/.ada'))).toBeNull()
    expect(userFacingAccountMessage('sk-ant-api03-fake')).toBeNull()
  })
})
