import fs from 'node:fs'
import path from 'node:path'
import { accountProjectsRoot, ensureAccountFolder } from './accounts'
import { isWsl, projectsRoot, wslHomeDir } from './platform'
import { mayWrite } from './profile'
import { encodeCwd, transcriptExists } from './sessionWatcher'
import { wslShareToLinux } from './wslPaths'
import { DEFAULT_ACCOUNT_ID } from '../shared/types'

/**
 * Carries an older session into an extra account's own projects folder.
 *
 * In WSL mode the panes of extra Claude accounts used to run under the default
 * sign-in by mistake, so their transcripts sit in the default WSL
 * `~/.claude/projects`. Now those panes really use the account's folder, and
 * `claude --resume <id>` looks only there. So right before the first resume the
 * session is copied across. The source is only ever read: nothing is moved,
 * overwritten or deleted. The copy is async so a large session never blocks the
 * main process.
 */

// Both values arrive from the renderer; these shapes keep them single path segments.
const SESSION_ID_RE = /^[0-9a-fA-F-]{8,}$/
const ENCODED_CWD_RE = /^[A-Za-z0-9-]+$/

// One copy per destination transcript: a second ask while it runs waits for the first.
const copiesInFlight = new Map<string, Promise<boolean>>()

interface SessionPaths {
  fromRoot: string
  toRoot: string
  sourceTranscript: string
  destinationTranscript: string
  sourceSessionFolder: string
  destinationSessionFolder: string
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file)
    return true
  } catch {
    return false
  }
}

async function isSymbolicLink(file: string): Promise<boolean> {
  return (await fs.promises.lstat(file)).isSymbolicLink()
}

/** A real directory, not a link to one. */
async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(dir)).isDirectory()
  } catch {
    return false
  }
}

async function removeQuietly(file: string): Promise<void> {
  try {
    await fs.promises.rm(file, { force: true })
  } catch {
    // A temp file that cannot be removed is left; it never looks resumable.
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
}

/**
 * Copy the session's sibling folder, keeping every file already at the destination.
 * Links are skipped: a copied link would point from the account's folder back into
 * the source tree.
 */
async function copySessionFolder(source: string, destination: string): Promise<void> {
  if (!(await isRealDirectory(source))) return
  await fs.promises.cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: async (entry) => !(await isSymbolicLink(entry))
  })
}

/** Place the transcript without ever replacing one; one placed meanwhile counts as success. */
async function placeTranscript(tempTranscript: string, destinationTranscript: string): Promise<void> {
  try {
    await fs.promises.copyFile(tempTranscript, destinationTranscript, fs.constants.COPYFILE_EXCL)
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
  }
}

async function carrySession(paths: SessionPaths): Promise<boolean> {
  if (await exists(paths.destinationTranscript)) return true
  if (!(await exists(paths.sourceTranscript))) return false
  if (path.resolve(paths.fromRoot) === path.resolve(paths.toRoot)) return false

  const tempTranscript = `${paths.destinationTranscript}.${process.pid}.tmp`
  try {
    await fs.promises.mkdir(path.dirname(paths.destinationTranscript), { recursive: true })
    await copySessionFolder(paths.sourceSessionFolder, paths.destinationSessionFolder)
    // The transcript is placed last, so a copy that stops early never looks resumable.
    await fs.promises.copyFile(paths.sourceTranscript, tempTranscript)
    await placeTranscript(tempTranscript, paths.destinationTranscript)
  } catch {
    // Reported through the answer below: the transcript is there or it is not.
  } finally {
    await removeQuietly(tempTranscript)
  }
  return exists(paths.destinationTranscript)
}

/** Copy one session from one projects root to another. True when the transcript is at the destination afterwards. */
export function copySessionIfMissing(input: {
  fromRoot: string
  toRoot: string
  encodedCwd: string
  sessionId: string
}): Promise<boolean> {
  const { fromRoot, toRoot, encodedCwd, sessionId } = input
  if (!SESSION_ID_RE.test(sessionId) || !ENCODED_CWD_RE.test(encodedCwd)) {
    return Promise.resolve(false)
  }
  const paths: SessionPaths = {
    fromRoot,
    toRoot,
    sourceTranscript: path.join(fromRoot, encodedCwd, sessionId + '.jsonl'),
    destinationTranscript: path.join(toRoot, encodedCwd, sessionId + '.jsonl'),
    sourceSessionFolder: path.join(fromRoot, encodedCwd, sessionId),
    destinationSessionFolder: path.join(toRoot, encodedCwd, sessionId)
  }
  const pending = copiesInFlight.get(paths.destinationTranscript)
  if (pending) return pending
  const copy = carrySession(paths).finally(() => {
    copiesInFlight.delete(paths.destinationTranscript)
  })
  copiesInFlight.set(paths.destinationTranscript, copy)
  return copy
}

/** Does a resumable transcript exist, after carrying an older one into the account's folder when WSL mode calls for it? */
export async function transcriptReadyForResume(
  cwd: string,
  sessionId: string,
  accountId?: string
): Promise<boolean> {
  if (!isWsl() || !accountId || accountId === DEFAULT_ACCOUNT_ID) {
    return transcriptExists(cwd, sessionId, accountId)
  }
  // Prepare first: an account not yet moved into the distro still reports its old
  // folder, and a transcript found there is not one its pane would resume.
  if (!ensureAccountFolder(accountId)) return false
  if (transcriptExists(cwd, sessionId, accountId)) return true
  const toRoot = accountProjectsRoot(accountId)
  if (toRoot === undefined) return false
  if (!mayWrite(toRoot)) return false
  // Without the WSL home, projectsRoot() would be the Windows one: never read from it.
  if (wslHomeDir() === null) return false
  const encodedCwd = encodeCwd(wslShareToLinux(cwd))
  return copySessionIfMissing({ fromRoot: projectsRoot(), toRoot, encodedCwd, sessionId })
}
