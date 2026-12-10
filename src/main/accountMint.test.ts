import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountError,
  listAccounts,
  resolveAccountEnv,
  setAccountsDir,
  setSecretCodec
} from './accounts'
import {
  beginMint,
  cancelMint,
  completeMint,
  createOauthTokenScanner,
  feedMintOutput,
  mintCommandFor,
  mintEnvDirFor,
  mintForSpawn,
  sweepOrphanedMintDirs
} from './accountMint'
import { setWslBridgeForTests, type WslBridge } from './accountsWsl'
import { setProfileForTests } from './profile'
import { setStoreDir } from './store'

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

const FAKE_CODEC = {
  encrypt: (secret: string): string =>
    Buffer.from([...secret].reverse().join(''), 'utf8').toString('base64'),
  decrypt: (ciphertext: string): string =>
    [...Buffer.from(ciphertext, 'base64').toString('utf8')].reverse().join('')
}

const TOKEN = `sk-ant-oat01-${'a'.repeat(67)}`

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-mint-'))
  setAccountsDir(dir)
  setStoreDir(dir)
  setSecretCodec(FAKE_CODEC)
})

afterEach(() => {
  setSecretCodec(null)
  wslSetting.enabled = false
  wslSetting.distro = undefined
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the mint lifecycle', () => {
  it('stages a sign-in main itself created', () => {
    const mint = beginMint('Personal')
    expect(mint.ptyId).toMatch(/^mint:[0-9a-f]{12}$/)
    expect(mint.command).toBe('claude setup-token')
    expect(fs.statSync(mint.configDir).isDirectory()).toBe(true)
    expect(path.dirname(mint.configDir)).toBe(path.join(dir, 'claude-accounts'))
  })

  it('honours a spawn only for the pending id and its own staging dir', () => {
    const mint = beginMint('Personal')
    expect(mintForSpawn(mint.ptyId, mint.configDir)).toBe(true)
    expect(mintForSpawn(mint.ptyId, path.join(dir, 'elsewhere'))).toBe(false)
    expect(mintForSpawn('mint:deadbeefcafe', mint.configDir)).toBe(false)
  })

  it('hands out its own command rather than trusting the spawn request', () => {
    const mint = beginMint('Personal')
    expect(mintCommandFor(mint.ptyId, mint.configDir)).toBe('claude setup-token')
    expect(mintCommandFor(mint.ptyId, path.join(dir, 'elsewhere'))).toBeNull()
    expect(mintCommandFor('mint:deadbeefcafe', mint.configDir)).toBeNull()
    cancelMint(mint.ptyId)
    expect(mintCommandFor(mint.ptyId, mint.configDir)).toBeNull()
  })

  it('keeps plain claude off WSL even when a CLI path is set', () => {
    for (const claude of ['/home/tester/.local/bin/claude', '/home/tester/my tools/claude']) {
      fs.writeFileSync(path.join(dir, 'ada-settings.json'), JSON.stringify({ cliPaths: { claude } }))
      const mint = beginMint('Personal')
      expect(mint.command).toBe('claude setup-token')
      expect(mintCommandFor(mint.ptyId, mint.configDir)).toBe('claude setup-token')
    }
  })

  it('adopts the staging dir as the account config dir on completion', () => {
    const mint = beginMint('Personal')
    fs.writeFileSync(path.join(mint.configDir, 'signed-in.json'), '{"ok":true}')

    const account = completeMint(mint.ptyId, TOKEN)

    expect(account.label).toBe('Personal')
    expect(account.backend).toBe('subscription')
    expect(account.hasSecret).toBe(true)
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(fs.readFileSync(path.join(account.configDir, 'signed-in.json'), 'utf8')).toBe(
      '{"ok":true}'
    )
    expect(listAccounts().map((entry) => entry.id)).toEqual(['default', 'personal'])
    // The spawn claim is spent along with the mint.
    expect(mintForSpawn(mint.ptyId, mint.configDir)).toBe(false)
  })

  it('keeps the mint alive when the token is rejected', () => {
    const mint = beginMint('Personal')
    expect(() => completeMint(mint.ptyId, 'sk-ant-oat01-short')).toThrow()
    expect(mintForSpawn(mint.ptyId, mint.configDir)).toBe(true)
    expect(completeMint(mint.ptyId, TOKEN).id).toBe('personal')
  })

  it('swaps the token in place when the mint replaces an account', () => {
    const first = completeMint(beginMint('Personal').ptyId, TOKEN)
    const replacement = beginMint('Personal', first.id)
    const rotated = `sk-ant-oat01-${'b'.repeat(67)}`

    const account = completeMint(replacement.ptyId, rotated)

    expect(account.id).toBe(first.id)
    expect(account.configDir).toBe(first.configDir)
    expect(fs.existsSync(replacement.configDir)).toBe(false)
    expect(listAccounts()).toHaveLength(2)
  })

  it('refuses to replace an account that is not a subscription one', () => {
    expect(() => beginMint('Personal', 'nobody')).toThrow()
    expect(() => beginMint('   ')).toThrow()
  })

  it('removes the staging dir on cancel', () => {
    const mint = beginMint('Personal')
    cancelMint(mint.ptyId)
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(mintForSpawn(mint.ptyId, mint.configDir)).toBe(false)
    // Cancelling twice is not an error.
    cancelMint(mint.ptyId)
  })

  it('sweeps staging dirs a crash left behind, but never a live one', () => {
    const live = beginMint('Personal')
    const orphan = path.join(dir, 'claude-accounts', '.mint-0123456789ab')
    fs.mkdirSync(orphan, { recursive: true })

    sweepOrphanedMintDirs()

    expect(fs.existsSync(orphan)).toBe(false)
    expect(fs.existsSync(live.configDir)).toBe(true)
  })

  it('feeds the output of a pending mint through its own scanner', () => {
    const mint = beginMint('Personal')
    expect(feedMintOutput(mint.ptyId, `Your token: ${TOKEN.slice(0, 40)}`)).toBeNull()
    expect(feedMintOutput(mint.ptyId, `${TOKEN.slice(40)}\n`)).toBe(TOKEN)
    // Once only: the scanner still matches its tail on every later repaint.
    expect(feedMintOutput(mint.ptyId, 'redrawn\n')).toBeNull()
    expect(feedMintOutput('mint:deadbeefcafe', `${TOKEN}\n`)).toBeNull()
  })
})

describe('the oauth token scanner', () => {
  it('captures a whole token followed by a delimiter', () => {
    expect(createOauthTokenScanner().feed(`token: ${TOKEN}\n`)).toBe(TOKEN)
  })

  it('never captures a token that has not ended yet', () => {
    const scanner = createOauthTokenScanner()
    expect(scanner.feed(`token: ${TOKEN}`)).toBeNull()
    expect(scanner.feed(' ')).toBe(TOKEN)
  })

  it('captures a token split across chunks at any boundary', () => {
    for (const cut of [1, 13, 14, 40, 79]) {
      const scanner = createOauthTokenScanner()
      expect(scanner.feed(`token: ${TOKEN.slice(0, cut)}`)).toBeNull()
      expect(scanner.feed(`${TOKEN.slice(cut)}\r\n`)).toBe(TOKEN)
    }
  })

  it('captures a token byte by byte', () => {
    const scanner = createOauthTokenScanner()
    let captured: string | null = null
    for (const char of `${TOKEN}\n`) captured = scanner.feed(char) ?? captured
    expect(captured).toBe(TOKEN)
  })

  it('sees through styling emitted mid-token', () => {
    const styled = `\x1b[1mtoken:\x1b[0m ${TOKEN.slice(0, 30)}\x1b[32m${TOKEN.slice(30)}\x1b[0m\n`
    expect(createOauthTokenScanner().feed(styled)).toBe(TOKEN)
  })

  it('sees through an indented terminal line wrap', () => {
    const wrapped = `token: ${TOKEN.slice(0, 50)}\n    ${TOKEN.slice(50)}\n`
    expect(createOauthTokenScanner().feed(wrapped)).toBe(TOKEN)
  })

  it('never captures a prefix on its own', () => {
    const scanner = createOauthTokenScanner()
    expect(scanner.feed('sk-ant-oat01-\n')).toBeNull()
    expect(scanner.feed(`${TOKEN.slice(0, 60)}\n`)).toBeNull()
  })
})

describe.skipIf(process.platform === 'win32')('the mint lifecycle in WSL mode', () => {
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

  function storeFile(): string {
    return fs.readFileSync(path.join(dir, 'ada-accounts.json'), 'utf8')
  }

  beforeEach(() => {
    home = path.join(dir, 'home', 'tester')
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}')
    scripts = []
    setProfileForTests(null)
    setWslBridgeForTests(fakeBridge())
  })

  afterEach(() => {
    setProfileForTests(null)
    setWslBridgeForTests(undefined)
  })

  it('stages the sign-in in the distro root', () => {
    const mint = beginMint('Personal')
    const nonce = mint.ptyId.slice('mint:'.length)
    expect(mint.configDir).toBe(path.join(wslRoot(), `.mint-${nonce}`))
    expect(fs.statSync(mint.configDir).isDirectory()).toBe(true)
    expect(fs.existsSync(path.join(dir, 'claude-accounts'))).toBe(false)
  })

  it('hands the Linux staging path to a matching spawn only', () => {
    const mint = beginMint('Personal')
    expect(mintEnvDirFor(mint.ptyId, mint.configDir)).toBe(mint.configDir)
    expect(mintEnvDirFor('mint:deadbeefcafe', mint.configDir)).toBeNull()
    expect(mintEnvDirFor(mint.ptyId, path.join(dir, 'elsewhere'))).toBeNull()
  })

  it('moves the staging folder into place as the account folder on completion', () => {
    const mint = beginMint('Personal')
    fs.writeFileSync(path.join(mint.configDir, 'signed-in.json'), '{"ok":true}')

    const account = completeMint(mint.ptyId, TOKEN)

    const accountDir = path.join(wslRoot(), account.id)
    expect(account.configDir).toBe(accountDir)
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(fs.readFileSync(path.join(accountDir, 'signed-in.json'), 'utf8')).toBe('{"ok":true}')
    expect(fs.lstatSync(path.join(accountDir, 'skills')).isSymbolicLink()).toBe(true)
    expect(resolveAccountEnv(account.id)).toEqual({ configDir: accountDir, oauthToken: TOKEN })
    expect(storeFile()).not.toContain(TOKEN)
    for (const script of scripts) expect(script).not.toContain(TOKEN)
  })

  it('removes the staging folder when a reconnect completes', () => {
    const first = completeMint(beginMint('Personal').ptyId, TOKEN)
    const replacement = beginMint('Personal', first.id)
    const rotated = `sk-ant-oat01-${'b'.repeat(67)}`

    const account = completeMint(replacement.ptyId, rotated)

    expect(account.configDir).toBe(first.configDir)
    expect(fs.existsSync(replacement.configDir)).toBe(false)
    expect(storeFile()).not.toContain(rotated)
    for (const script of scripts) expect(script).not.toContain(rotated)
  })

  it('completes beside a leftover folder holding the name', () => {
    const leftover = path.join(wslRoot(), 'work')
    fs.mkdirSync(leftover, { recursive: true })
    fs.writeFileSync(path.join(leftover, 'marker.txt'), 'leftover')
    const mint = beginMint('Work')

    const account = completeMint(mint.ptyId, TOKEN)

    expect(account.id).toBe('work-2')
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(fs.statSync(path.join(wslRoot(), 'work-2')).isDirectory()).toBe(true)
    expect(fs.readdirSync(leftover)).toEqual(['marker.txt'])
  })

  it('completes beside a folder the listing missed, trying the next id', () => {
    const leftover = path.join(wslRoot(), 'work')
    const plain = fakeBridge()
    // The folder appears after the listing, just before the move.
    setWslBridgeForTests({
      ...plain,
      run: (script) => {
        if (script.includes('mv -T') && !fs.existsSync(leftover)) {
          fs.mkdirSync(leftover, { recursive: true })
          fs.writeFileSync(path.join(leftover, 'marker.txt'), 'leftover')
        }
        return plain.run(script)
      }
    })
    const mint = beginMint('Work')

    const account = completeMint(mint.ptyId, TOKEN)

    expect(account.id).toBe('work-2')
    expect(account.configDir).toBe(path.join(wslRoot(), 'work-2'))
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(fs.readdirSync(leftover)).toEqual(['marker.txt'])
    expect(fs.readFileSync(path.join(leftover, 'marker.txt'), 'utf8')).toBe('leftover')
  })

  it('removes the staging folder on cancel', () => {
    const mint = beginMint('Personal')
    cancelMint(mint.ptyId)
    expect(fs.existsSync(mint.configDir)).toBe(false)
    expect(mintEnvDirFor(mint.ptyId, mint.configDir)).toBeNull()
  })

  it('sweeps an old orphan staging folder but never a fresh, live or account folder', () => {
    const live = beginMint('Personal')
    const orphan = path.join(wslRoot(), '.mint-0123456789ab')
    const freshOrphan = path.join(wslRoot(), '.mint-ba9876543210')
    const accountDir = path.join(wslRoot(), 'work')
    for (const folder of [orphan, freshOrphan, accountDir]) {
      fs.mkdirSync(folder, { recursive: true })
    }
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    for (const folder of [orphan, live.configDir, accountDir]) {
      fs.utimesSync(folder, twoDaysAgo, twoDaysAgo)
    }
    const userDataOrphan = path.join(dir, 'claude-accounts', '.mint-0123456789ab')
    fs.mkdirSync(userDataOrphan, { recursive: true })

    sweepOrphanedMintDirs()

    expect(fs.existsSync(orphan)).toBe(false)
    // Another ADA on the real setup may be signing in there right now.
    expect(fs.existsSync(freshOrphan)).toBe(true)
    expect(fs.existsSync(live.configDir)).toBe(true)
    expect(fs.existsSync(accountDir)).toBe(true)
    // The userData root is left alone in WSL mode.
    expect(fs.existsSync(userDataOrphan)).toBe(true)
  })

  it('runs the CLI path from Settings when one is set', () => {
    fs.writeFileSync(
      path.join(dir, 'ada-settings.json'),
      JSON.stringify({ cliPaths: { claude: ' /home/tester/.local/bin/claude ' } })
    )
    const mint = beginMint('Personal')
    expect(mint.command).toBe('/home/tester/.local/bin/claude setup-token')
    expect(mintCommandFor(mint.ptyId, mint.configDir)).toBe(
      '/home/tester/.local/bin/claude setup-token'
    )
  })

  it('quotes a CLI path with a space in it, as a pane command does', () => {
    fs.writeFileSync(
      path.join(dir, 'ada-settings.json'),
      JSON.stringify({ cliPaths: { claude: '/home/tester/my tools/claude' } })
    )
    const mint = beginMint('Personal')
    expect(mintCommandFor(mint.ptyId, mint.configDir)).toBe(
      "'/home/tester/my tools/claude' setup-token"
    )
  })

  it('runs plain claude when the CLI path is unset, blank, not text or has a control character', () => {
    expect(beginMint('Personal').command).toBe('claude setup-token')
    for (const claude of ['   ', '/home/tester/claude\nrm -rf ~', '/home/tester/cl\x15aude', 42]) {
      fs.writeFileSync(path.join(dir, 'ada-settings.json'), JSON.stringify({ cliPaths: { claude } }))
      expect(beginMint('Personal').command).toBe('claude setup-token')
    }
  })

  it('stages under the profile ADA home and never under ~/.ada', () => {
    setProfileForTests({
      spec: { kind: 'named', name: 'qa', rawName: 'qa' },
      realSetup: false,
      userDataDir: dir,
      appData: dir,
      home
    })
    const mint = beginMint('Personal')
    expect(path.dirname(mint.configDir)).toBe(wslRoot('.ada-qa'))
    expect(fs.existsSync(path.join(home, '.ada'))).toBe(false)
  })

  it('refuses to start a sign-in when the distro cannot be reached', () => {
    setWslBridgeForTests(null)
    expect(() => beginMint('Personal')).toThrow(AccountError)
    expect(() => beginMint('Personal')).toThrow(/WSL home could not be found/)
    sweepOrphanedMintDirs()
  })

  it('asks for a distro when WSL mode is on with none chosen', () => {
    wslSetting.enabled = true
    setWslBridgeForTests(null)
    expect(() => beginMint('Personal')).toThrow(AccountError)
    expect(() => beginMint('Personal')).toThrow(
      'Choose a WSL distro in Settings > Terminal to use extra Claude accounts.'
    )
  })

  it('keeps the missing-home message for a chosen distro', () => {
    wslSetting.enabled = true
    wslSetting.distro = 'Ubuntu'
    setWslBridgeForTests(null)
    expect(() => beginMint('Personal')).toThrow(
      'The WSL home could not be found, so the sign-in cannot start.'
    )
  })
})

const onWindows = process.platform === 'win32'

describe.skipIf(onWindows)('the mint lifecycle in WSL mode with host paths', () => {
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

  it('shows the host path, runs the pane under the Linux path, and adopts through either', () => {
    const root = path.join(home, '.ada', 'accounts', 'claude')
    const mint = beginMint('Personal')
    const nonce = mint.ptyId.slice('mint:'.length)
    const linuxStaging = path.join(root, `.mint-${nonce}`)

    expect(mint.configDir).toBe(`${hostPrefix}${linuxStaging}`)
    expect(mintEnvDirFor(mint.ptyId, mint.configDir)).toBe(linuxStaging)
    expect(mintEnvDirFor(mint.ptyId, linuxStaging)).toBeNull()

    const account = completeMint(mint.ptyId, TOKEN)

    const linuxDir = path.join(root, account.id)
    expect(account.configDir).toBe(`${hostPrefix}${linuxDir}`)
    expect(fs.existsSync(linuxStaging)).toBe(false)
    expect(fs.statSync(linuxDir).isDirectory()).toBe(true)
    expect(resolveAccountEnv(account.id)).toEqual({ configDir: linuxDir, oauthToken: TOKEN })
  })
})
