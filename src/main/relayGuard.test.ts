import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USER_DATA_NAME, setProfileForTests } from './profile'
import {
  RELAY_CHECK_NOTE,
  installedSettingsFiles,
  isInstalledRelay,
  isQuietReadError,
  readInstalledRelays,
  relayVerdict
} from './relayGuard'

/**
 * A test profile must not open either link to the relay the installed ADA
 * uses. The comparison is by origin, and the read of the installed settings
 * says when it could not see everything rather than guessing.
 */

describe('isInstalledRelay', () => {
  it('ignores case and a trailing slash', () => {
    expect(isInstalledRelay('HTTPS://Ada.Example.com/', ['https://ada.example.com'])).toBe(true)
  })

  it('ignores one trailing dot on the host', () => {
    expect(isInstalledRelay('https://x.com.', ['https://x.com'])).toBe(true)
    expect(isInstalledRelay('x.com', ['https://x.com./'])).toBe(true)
  })

  it('reads a bare host as https', () => {
    expect(isInstalledRelay('ada.example.com', ['https://ada.example.com/'])).toBe(true)
  })

  it('tells a different host, port or scheme apart', () => {
    const installed = ['https://ada.example.com']
    expect(isInstalledRelay('https://other.example.com', installed)).toBe(false)
    expect(isInstalledRelay('https://ada.example.com:8443', installed)).toBe(false)
    expect(isInstalledRelay('http://ada.example.com', installed)).toBe(false)
  })

  it('never matches an empty or unparseable url', () => {
    expect(isInstalledRelay('', ['https://ada.example.com'])).toBe(false)
    expect(isInstalledRelay('   ', [''])).toBe(false)
    expect(isInstalledRelay('ftp://ada.example.com', ['ftp://ada.example.com'])).toBe(false)
    expect(isInstalledRelay('https://exa mple.com', ['https://exa mple.com'])).toBe(false)
  })
})

describe('relayVerdict', () => {
  // Host and viewer links read the same `settings.relay.url`, so one verdict covers both.
  const sharedUrl = 'https://ada.example.com/'

  it('refuses the installed origin', () => {
    expect(relayVerdict(sharedUrl, { urls: ['ada.example.com'], complete: true })).toEqual({ refuse: true })
  })

  it('passes another origin without a note when the read was complete', () => {
    expect(relayVerdict('https://test-relay.example.com', { urls: [sharedUrl], complete: true })).toEqual({
      refuse: false
    })
  })

  it('adds the note only when the read was incomplete', () => {
    expect(relayVerdict('https://test-relay.example.com', { urls: [sharedUrl], complete: false })).toEqual({
      refuse: false,
      note: RELAY_CHECK_NOTE
    })
    expect(relayVerdict(sharedUrl, { urls: [sharedUrl], complete: false })).toEqual({ refuse: true })
  })
})

describe('installedSettingsFiles', () => {
  const appData = path.join('app', 'data')
  const defaultFile = path.join(appData, DEFAULT_USER_DATA_NAME, 'ada-settings.json')

  it("is the default profile's settings file outside WSL", () => {
    expect(installedSettingsFiles({ appData, inWsl: false, windowsUsers: ['alex'] })).toEqual([defaultFile])
  })

  it("adds each Windows user's file inside WSL", () => {
    expect(installedSettingsFiles({ appData, inWsl: true, windowsUsers: ['alex', 'Public'] })).toEqual([
      defaultFile,
      '/mnt/c/Users/alex/AppData/Roaming/AI Detachment Alpha/ada-settings.json',
      '/mnt/c/Users/Public/AppData/Roaming/AI Detachment Alpha/ada-settings.json'
    ])
  })
})

describe('isQuietReadError', () => {
  it('reads a missing file as no installed ADA anywhere', () => {
    for (const source of ['appData', 'windowsUser'] as const) {
      expect(isQuietReadError('ENOENT', source)).toBe(true)
      expect(isQuietReadError('ENOTDIR', source)).toBe(true)
    }
  })

  it("is quiet about another Windows user's profile it may not read", () => {
    expect(isQuietReadError('EACCES', 'windowsUser')).toBe(true)
    expect(isQuietReadError('EPERM', 'windowsUser')).toBe(true)
  })

  it('counts a denial beside this profile, and any other failure, as incomplete', () => {
    expect(isQuietReadError('EACCES', 'appData')).toBe(false)
    expect(isQuietReadError('EPERM', 'appData')).toBe(false)
    expect(isQuietReadError('EISDIR', 'windowsUser')).toBe(false)
    expect(isQuietReadError('EIO', 'windowsUser')).toBe(false)
    expect(isQuietReadError(undefined, 'windowsUser')).toBe(false)
  })
})

describe('readInstalledRelays', () => {
  let tmp = ''
  let appData = ''

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-relayguard-'))
  })

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  beforeEach(() => {
    // Keep the read to the temp appData: inside WSL it would also read the
    // real Windows users' settings.
    vi.stubEnv('WSL_DISTRO_NAME', '')
    vi.spyOn(os, 'release').mockReturnValue('6.0.0-generic')
    appData = fs.mkdtempSync(path.join(tmp, 'appdata-'))
    setProfileForTests({
      spec: { kind: 'named', name: 'dev', rawName: 'dev' },
      realSetup: false,
      userDataDir: path.join(appData, 'AI Detachment Alpha (dev)'),
      appData,
      home: path.join(tmp, 'home')
    })
  })

  afterEach(() => {
    setProfileForTests(null)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  function writeInstalledSettings(contents: string): void {
    const dir = path.join(appData, DEFAULT_USER_DATA_NAME)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'ada-settings.json'), contents)
  }

  it('finds nothing, completely, when there is no installed ADA', async () => {
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: true })
  })

  it("reads the installed ADA's relay url, enabled or not", async () => {
    writeInstalledSettings(JSON.stringify({ relay: { enabled: false, url: 'https://ada.example.com', name: '' } }))
    expect(await readInstalledRelays()).toEqual({ urls: ['https://ada.example.com'], complete: true })
  })

  it('ignores an empty url', async () => {
    writeInstalledSettings(JSON.stringify({ relay: { enabled: true, url: '' } }))
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: true })
  })

  it('reads no url, completely, when relay.url is null or a number', async () => {
    writeInstalledSettings(JSON.stringify({ relay: { url: null } }))
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: true })
    writeInstalledSettings(JSON.stringify({ relay: { url: 443 } }))
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: true })
  })

  it('returns only the url from a file with other keys beside it', async () => {
    writeInstalledSettings(
      JSON.stringify({
        theme: 'dark',
        relay: { enabled: true, url: 'https://ada.example.com', name: 'desk', key: 'not-read' },
        wsl: { enabled: true }
      })
    )
    expect(await readInstalledRelays()).toEqual({ urls: ['https://ada.example.com'], complete: true })
  })

  it('reports a folder where the settings file should be as an incomplete read', async () => {
    fs.mkdirSync(path.join(appData, DEFAULT_USER_DATA_NAME, 'ada-settings.json'), { recursive: true })
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: false })
  })

  it('gives up at the timeout with what it has, incomplete', async () => {
    // A read that never settles stands in for a sleeping /mnt/c.
    vi.spyOn(fs.promises, 'readFile').mockReturnValue(new Promise<string>(() => {}))
    const started = Date.now()
    expect(await readInstalledRelays(20)).toEqual({ urls: [], complete: false })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('reports invalid JSON as an incomplete read', async () => {
    writeInstalledSettings('{ not json')
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: false })
  })

  it('reads nothing for the default profile', async () => {
    setProfileForTests(null)
    expect(await readInstalledRelays()).toEqual({ urls: [], complete: true })
  })
})
