import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountProjectsRoot, addAccount, setAccountsDir, setSecretCodec } from './accounts'
import { copySessionIfMissing, transcriptReadyForResume } from './sessionCarry'
import { encodeCwd, transcriptExists } from './sessionWatcher'
import { DEFAULT_ACCOUNT_ID } from '../shared/types'

/**
 * WSL mode cannot really be switched on in a test run, so platform and the account
 * store are wrapped: with `fakeWsl.on` false every call goes to the real
 * implementation; with it true the WSL answers come from these temp-dir values.
 */
const fakeWsl = vi.hoisted(() => ({
  on: false,
  homeDir: null as string | null,
  projectsRoot: '',
  accountFolderReady: true,
  accountRoots: new Map<string, string>(),
  ensureAccountFolderCalls: 0,
  onEnsureAccountFolder: (): void => {}
}))

vi.mock('./platform', async (importOriginal) => {
  const original = await importOriginal<typeof import('./platform')>()
  return {
    ...original,
    isWsl: (): boolean => (fakeWsl.on ? true : original.isWsl()),
    wslHomeDir: (): string | null => (fakeWsl.on ? fakeWsl.homeDir : original.wslHomeDir()),
    projectsRoot: (configDir?: string): string =>
      fakeWsl.on && !configDir ? fakeWsl.projectsRoot : original.projectsRoot(configDir)
  }
})

vi.mock('./accounts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./accounts')>()
  return {
    ...original,
    ensureAccountFolder: (accountId?: string): boolean => {
      fakeWsl.ensureAccountFolderCalls += 1
      if (!fakeWsl.on) return original.ensureAccountFolder(accountId)
      fakeWsl.onEnsureAccountFolder()
      return fakeWsl.accountFolderReady
    },
    accountProjectsRoot: (accountId?: string): string | undefined =>
      fakeWsl.on
        ? fakeWsl.accountRoots.get(accountId ?? '')
        : original.accountProjectsRoot(accountId)
  }
})

const FAKE_CODEC = {
  encrypt: (secret: string): string => Buffer.from(secret, 'utf8').toString('base64'),
  decrypt: (ciphertext: string): string => Buffer.from(ciphertext, 'base64').toString('utf8')
}

const API_KEY = 'sk-ant-api03-test-key-value'
const SESSION_ID = '0123abcd-4567-89ef-0123-456789abcdef'
const ENCODED_CWD = '-home-me-project'

let dir = ''
let fromRoot = ''
let toRoot = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-session-carry-'))
  fromRoot = path.join(dir, 'default', 'projects')
  toRoot = path.join(dir, 'account', 'projects')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function read(file: string): string {
  return fs.readFileSync(file, 'utf8')
}

function isPresent(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch {
    return false
  }
}

function sourceTranscript(): string {
  return path.join(fromRoot, ENCODED_CWD, SESSION_ID + '.jsonl')
}

function destinationTranscript(): string {
  return path.join(toRoot, ENCODED_CWD, SESSION_ID + '.jsonl')
}

function sourceSubagent(): string {
  return path.join(fromRoot, ENCODED_CWD, SESSION_ID, 'subagents', 'a.jsonl')
}

function destinationSubagent(): string {
  return path.join(toRoot, ENCODED_CWD, SESSION_ID, 'subagents', 'a.jsonl')
}

/** Every regular file under the temp dir, relative to it (links are not followed). */
function allFiles(): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((entry) =>
    fs.lstatSync(path.join(dir, entry)).isFile()
  )
}

function transcriptsNamed(sessionId: string): string[] {
  return allFiles().filter((entry) => path.basename(entry) === sessionId + '.jsonl')
}

function expectNoTempFiles(): void {
  expect(allFiles().filter((entry) => entry.endsWith('.tmp'))).toEqual([])
}

function carry(overrides: Partial<{ encodedCwd: string; sessionId: string }> = {}): Promise<boolean> {
  return copySessionIfMissing({
    fromRoot,
    toRoot,
    encodedCwd: ENCODED_CWD,
    sessionId: SESSION_ID,
    ...overrides
  })
}

describe('copySessionIfMissing', () => {
  it('copies a session that is only in the default root and leaves the source alone', async () => {
    writeFile(sourceTranscript(), '{"line":1}\n{"line":2}\n')
    writeFile(sourceSubagent(), '{"agent":"a"}\n')

    expect(await carry()).toBe(true)

    expect(fs.readFileSync(destinationTranscript())).toEqual(fs.readFileSync(sourceTranscript()))
    expect(fs.readFileSync(destinationSubagent())).toEqual(fs.readFileSync(sourceSubagent()))
    expect(read(sourceTranscript())).toBe('{"line":1}\n{"line":2}\n')
    expect(read(sourceSubagent())).toBe('{"agent":"a"}\n')
    expectNoTempFiles()
  })

  it('never overwrites a transcript already at the destination', async () => {
    writeFile(sourceTranscript(), 'source\n')
    writeFile(destinationTranscript(), 'already here\n')

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('already here\n')
    expect(read(sourceTranscript())).toBe('source\n')
    expectNoTempFiles()
  })

  it('keeps files already in the destination session folder and adds the missing ones', async () => {
    writeFile(sourceTranscript(), 'source\n')
    writeFile(sourceSubagent(), 'source agent a\n')
    writeFile(path.join(fromRoot, ENCODED_CWD, SESSION_ID, 'subagents', 'b.jsonl'), 'source agent b\n')
    writeFile(destinationSubagent(), 'destination agent a\n')

    expect(await carry()).toBe(true)

    expect(read(destinationSubagent())).toBe('destination agent a\n')
    expect(read(path.join(toRoot, ENCODED_CWD, SESSION_ID, 'subagents', 'b.jsonl'))).toBe(
      'source agent b\n'
    )
    expect(read(destinationTranscript())).toBe('source\n')
    expectNoTempFiles()
  })

  it('skips links inside the session folder and copies the rest', async () => {
    writeFile(sourceTranscript(), 'source\n')
    writeFile(sourceSubagent(), 'source agent a\n')
    const outside = path.join(dir, 'outside')
    writeFile(path.join(outside, 'secret.txt'), 'outside\n')
    const sourceSessionFolder = path.join(fromRoot, ENCODED_CWD, SESSION_ID)
    fs.symlinkSync(path.join('subagents', 'a.jsonl'), path.join(sourceSessionFolder, 'relative-link'))
    fs.symlinkSync(outside, path.join(sourceSessionFolder, 'folder-link'))

    expect(await carry()).toBe(true)

    const destinationSessionFolder = path.join(toRoot, ENCODED_CWD, SESSION_ID)
    expect(read(destinationSubagent())).toBe('source agent a\n')
    expect(isPresent(path.join(destinationSessionFolder, 'relative-link'))).toBe(false)
    expect(isPresent(path.join(destinationSessionFolder, 'folder-link'))).toBe(false)
    expect(fs.lstatSync(path.join(sourceSessionFolder, 'folder-link')).isSymbolicLink()).toBe(true)
    expectNoTempFiles()
  })

  it('skips the session folder when it is itself a link', async () => {
    writeFile(sourceTranscript(), 'source\n')
    const realFolder = path.join(dir, 'elsewhere')
    writeFile(path.join(realFolder, 'subagents', 'a.jsonl'), 'elsewhere\n')
    fs.symlinkSync(realFolder, path.join(fromRoot, ENCODED_CWD, SESSION_ID))

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('source\n')
    expect(isPresent(path.join(toRoot, ENCODED_CWD, SESSION_ID))).toBe(false)
    expectNoTempFiles()
  })

  it('copies once when two calls for the same session overlap', async () => {
    writeFile(sourceTranscript(), 'source\n')
    writeFile(sourceSubagent(), 'source agent a\n')

    const first = carry()
    const second = carry()
    expect(second).toBe(first)
    expect(await Promise.all([first, second])).toEqual([true, true])

    expect(read(destinationTranscript())).toBe('source\n')
    expect(transcriptsNamed(SESSION_ID)).toEqual([
      path.relative(dir, sourceTranscript()),
      path.relative(dir, destinationTranscript())
    ].sort())
    expectNoTempFiles()
  })

  it('returns false and leaves no temp file when the copy fails', async () => {
    writeFile(sourceTranscript(), 'source\n')
    // A regular file where the destination's project folder belongs.
    writeFile(path.join(toRoot, ENCODED_CWD), 'in the way\n')

    expect(await carry()).toBe(false)

    expect(read(path.join(toRoot, ENCODED_CWD))).toBe('in the way\n')
    expect(read(sourceTranscript())).toBe('source\n')
    expectNoTempFiles()
  })

  it('returns false and creates no transcript when the source is missing', async () => {
    expect(await carry()).toBe(false)

    expect(fs.existsSync(destinationTranscript())).toBe(false)
    expectNoTempFiles()
  })

  it.each([
    { sessionId: '../../x' },
    { encodedCwd: 'a/b' },
    { encodedCwd: '..' },
    { encodedCwd: '../-home-me-project' }
  ])('refuses unsafe names %o and creates nothing', async (overrides) => {
    writeFile(sourceTranscript(), 'source\n')
    const before = allFiles()

    expect(await carry(overrides)).toBe(false)

    expect(allFiles()).toEqual(before)
    expect(fs.existsSync(toRoot)).toBe(false)
  })
})

describe('placing the transcript', () => {
  const realCopyFile = fs.promises.copyFile.bind(fs.promises)
  const realLink = fs.promises.link.bind(fs.promises)

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function tempTranscript(): string {
    return `${destinationTranscript()}.${process.pid}.tmp`
  }

  function failWith(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code })
  }

  it('leaves no transcript when the copy stops midway', async () => {
    writeFile(sourceTranscript(), '{"line":1}\n{"line":2}\n')
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to) => {
      await fs.promises.writeFile(to, '{"line":1}\n{"li')
      throw failWith('EIO')
    })

    expect(await carry()).toBe(false)

    expect(isPresent(destinationTranscript())).toBe(false)
    expect(read(sourceTranscript())).toBe('{"line":1}\n{"line":2}\n')
    expectNoTempFiles()
  })

  it('leaves no transcript when placing it fails both ways', async () => {
    writeFile(sourceTranscript(), 'source\n')
    vi.spyOn(fs.promises, 'link').mockRejectedValue(failWith('EPERM'))
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(failWith('EIO'))

    expect(await carry()).toBe(false)

    expect(isPresent(destinationTranscript())).toBe(false)
    expectNoTempFiles()
  })

  it('keeps a transcript placed meanwhile, whatever it holds', async () => {
    writeFile(sourceTranscript(), 'source\n')
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      writeFile(String(to), 'placed meanwhile\n')
      return realLink(from, to)
    })

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('placed meanwhile\n')
    expect(read(sourceTranscript())).toBe('source\n')
    expectNoTempFiles()
  })

  it('places the transcript by rename where hard links are not supported', async () => {
    writeFile(sourceTranscript(), 'source\n')
    vi.spyOn(fs.promises, 'link').mockRejectedValue(failWith('EPERM'))

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('source\n')
    expect(read(sourceTranscript())).toBe('source\n')
    expectNoTempFiles()
  })

  it('does not rename over a transcript placed meanwhile where hard links are not supported', async () => {
    writeFile(sourceTranscript(), 'source\n')
    vi.spyOn(fs.promises, 'link').mockImplementation(async (_from, to) => {
      writeFile(String(to), 'placed meanwhile\n')
      throw failWith('EPERM')
    })
    const rename = vi.spyOn(fs.promises, 'rename')

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('placed meanwhile\n')
    expect(rename).not.toHaveBeenCalled()
    expectNoTempFiles()
  })

  it('replaces a stale temp file without writing through it', async () => {
    writeFile(sourceTranscript(), 'source\n')
    const unrelated = path.join(dir, 'unrelated.txt')
    writeFile(unrelated, 'unrelated\n')
    // A crashed run can leave the temp file as a hard link to another file.
    fs.mkdirSync(path.dirname(tempTranscript()), { recursive: true })
    fs.linkSync(unrelated, tempTranscript())

    expect(await carry()).toBe(true)

    expect(read(destinationTranscript())).toBe('source\n')
    expect(read(unrelated)).toBe('unrelated\n')
    expectNoTempFiles()
  })

  it('never counts a stale temp file as the transcript', () => {
    writeFile(tempTranscript(), 'half a transcript')

    expect(transcriptsNamed(SESSION_ID)).toEqual([])
    expect(path.basename(tempTranscript()).endsWith('.jsonl')).toBe(false)
  })

  it('copies the source to the temp file once, then links it into place', async () => {
    writeFile(sourceTranscript(), 'source\n')
    const copyFile = vi.spyOn(fs.promises, 'copyFile').mockImplementation(realCopyFile)
    const link = vi.spyOn(fs.promises, 'link')

    expect(await carry()).toBe(true)

    expect(copyFile.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      [sourceTranscript(), tempTranscript()]
    ])
    expect(link.mock.calls).toEqual([[tempTranscript(), destinationTranscript()]])
    expect(read(destinationTranscript())).toBe('source\n')
    expectNoTempFiles()
  })
})

describe('transcriptReadyForResume off WSL', () => {
  beforeEach(() => {
    // The default projects root follows the home folder; point it into the temp dir
    // so the test never reads or writes the real one.
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(dir, 'home'))
    setAccountsDir(path.join(dir, 'userData'))
    setSecretCodec(FAKE_CODEC)
    fakeWsl.ensureAccountFolderCalls = 0
  })

  afterEach(() => {
    setSecretCodec(null)
    vi.restoreAllMocks()
  })

  it('answers like transcriptExists and copies nothing', async () => {
    const cwd = path.join(dir, 'project')
    const defaultTranscript = path.join(
      dir,
      'home',
      '.claude',
      'projects',
      encodeCwd(cwd),
      SESSION_ID + '.jsonl'
    )
    writeFile(defaultTranscript, 'default only\n')
    const account = addAccount({ label: 'Work', backend: 'api-key', apiKey: API_KEY })
    const accountRoot = accountProjectsRoot(account.id) ?? ''
    expect(accountRoot.startsWith(dir)).toBe(true)
    const accountTranscript = path.join(accountRoot, encodeCwd(cwd), SESSION_ID + '.jsonl')

    expect(transcriptExists(cwd, SESSION_ID, account.id)).toBe(false)
    expect(await transcriptReadyForResume(cwd, SESSION_ID, account.id)).toBe(false)
    expect(await transcriptReadyForResume(cwd, SESSION_ID)).toBe(transcriptExists(cwd, SESSION_ID))
    expect(await transcriptReadyForResume(cwd, SESSION_ID)).toBe(true)

    expect(fakeWsl.ensureAccountFolderCalls).toBe(0)
    expect(fs.existsSync(accountTranscript)).toBe(false)
    expect(transcriptsNamed(SESSION_ID)).toEqual([path.relative(dir, defaultTranscript)])
    expectNoTempFiles()
  })
})

describe('transcriptReadyForResume in WSL mode', () => {
  const ACCOUNT_ID = 'work'
  // A pane folder that reached main as the Windows share path.
  const SHARE_CWD = '\\\\wsl.localhost\\Distro\\home\\tester\\proj'
  const LINUX_ENCODED_CWD = '-home-tester-proj'

  let wslProjects = ''
  let accountProjects = ''

  beforeEach(() => {
    wslProjects = path.join(dir, 'wsl-home', '.claude', 'projects')
    accountProjects = path.join(dir, 'ada-home', 'accounts', ACCOUNT_ID, 'projects')
    fakeWsl.on = true
    fakeWsl.homeDir = path.join(dir, 'wsl-home')
    fakeWsl.projectsRoot = wslProjects
    fakeWsl.accountFolderReady = true
    fakeWsl.accountRoots = new Map([[ACCOUNT_ID, accountProjects]])
    fakeWsl.onEnsureAccountFolder = (): void => {}
    fakeWsl.ensureAccountFolderCalls = 0
    writeFile(path.join(wslProjects, LINUX_ENCODED_CWD, SESSION_ID + '.jsonl'), 'older session\n')
  })

  afterEach(() => {
    fakeWsl.on = false
  })

  function accountTranscript(): string {
    return path.join(accountProjects, LINUX_ENCODED_CWD, SESSION_ID + '.jsonl')
  }

  it('copies the session into an extra account, encoding the cwd from its Linux form', async () => {
    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)).toBe(true)

    expect(read(accountTranscript())).toBe('older session\n')
    expect(fs.readdirSync(accountProjects)).toEqual([LINUX_ENCODED_CWD])
    expect(read(path.join(wslProjects, LINUX_ENCODED_CWD, SESSION_ID + '.jsonl'))).toBe(
      'older session\n'
    )
    expectNoTempFiles()
  })

  it('copies nothing for the default account', async () => {
    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, DEFAULT_ACCOUNT_ID)).toBe(true)
    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID)).toBe(true)

    expect(fakeWsl.ensureAccountFolderCalls).toBe(0)

    expect(fs.existsSync(accountProjects)).toBe(false)
  })

  it('copies nothing when the account folder cannot be prepared', async () => {
    fakeWsl.accountFolderReady = false

    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)).toBe(false)

    expect(fs.existsSync(accountProjects)).toBe(false)
  })

  it('prepares the account folder before trusting a transcript in its current folder', async () => {
    fakeWsl.accountFolderReady = false
    writeFile(accountTranscript(), 'in the old folder\n')

    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)).toBe(false)

    expect(fakeWsl.ensureAccountFolderCalls).toBe(1)
    expect(read(accountTranscript())).toBe('in the old folder\n')
  })

  it('copies nothing when the WSL home is unknown', async () => {
    fakeWsl.homeDir = null

    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)).toBe(false)

    expect(fs.existsSync(accountProjects)).toBe(false)
  })

  it('makes a second caller wait for the copy in flight, and both see the complete file', async () => {
    const realLink = fs.promises.link.bind(fs.promises)
    let releaseLink = (): void => {}
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve
    })
    const copyFile = vi.spyOn(fs.promises, 'copyFile')
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      await linkGate
      return realLink(from, to)
    })

    const first = transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)
    let secondAnswered = false
    const second = transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID).then((ready) => {
      secondAnswered = true
      return ready
    })
    await vi.waitFor(() => expect(copyFile).toHaveBeenCalled())
    expect(secondAnswered).toBe(false)
    expect(isPresent(accountTranscript())).toBe(false)

    releaseLink()
    expect(await Promise.all([first, second])).toEqual([true, true])

    expect(read(accountTranscript())).toBe('older session\n')
    expect(copyFile).toHaveBeenCalledTimes(1)
    expectNoTempFiles()
    vi.restoreAllMocks()
  })

  it('looks again after preparing the folder, and copies nothing when it is already there', async () => {
    const preparedProjects = path.join(dir, 'prepared', 'projects')
    fakeWsl.onEnsureAccountFolder = (): void => {
      writeFile(path.join(preparedProjects, LINUX_ENCODED_CWD, SESSION_ID + '.jsonl'), 'moved\n')
      fakeWsl.accountRoots.set(ACCOUNT_ID, preparedProjects)
    }

    expect(await transcriptReadyForResume(SHARE_CWD, SESSION_ID, ACCOUNT_ID)).toBe(true)

    expect(read(path.join(preparedProjects, LINUX_ENCODED_CWD, SESSION_ID + '.jsonl'))).toBe(
      'moved\n'
    )
    expect(fs.existsSync(accountProjects)).toBe(false)
  })
})
