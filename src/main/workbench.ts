import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  WORKBENCH_CAPTURES_DIR,
  WORKBENCH_FILE,
  WORKBENCH_INSTRUCTIONS,
  WORKBENCH_INSTRUCTIONS_VERSION,
  WORKBENCH_MAX_BYTES,
  WORKBENCH_EMPTY_PAGE,
  WORKBENCH_RULES_FILE,
  paneOfPageFile,
  parseWorkbench
} from '../shared/workbench'
import type {
  WorkbenchRulesState,
  WorkbenchSetupResult,
  WorkbenchSetupState,
  WorkbenchSnapshot,
  WorkbenchTask
} from '../shared/types'
import { toHost } from './platform'
import { mayWrite, profile } from './profile'

/**
 * The workbench on disk: setting a workspace up for one, and watching the
 * pages its agents keep — the shared one at the root, and one per Claude pane
 * under `.workbench/`.
 *
 * Setup is the only time ADA writes into the user's project, and it writes
 * three things: the rule Claude reads (`.claude/rules/ada-workbench.md`), an
 * empty root page (only if there is no page yet), and the folder the agents'
 * own pages and captures go in. All three are listed in the repository's `.git/info/exclude` — never
 * `.gitignore`, which is the user's and is usually committed — so nothing ADA
 * adds shows up in `git status`.
 *
 * After setup the pages belong to the agents. The watcher only ever reads them.
 *
 * Paths arrive in stored form (Linux, in WSL mode) and are translated with
 * `toHost` at the disk touch, as everywhere else in main.
 */

/** The first line of an installed rule: which version, and the hash of what we wrote. */
const MARKER_RE = /^<!-- ada:workbench v(\d+) sha256:([0-9a-f]{64}) -->\r?\n/

const EXCLUDE_HEADER = '# AI Detachment Alpha workbench (local only, never committed)'

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** The rule file's full text as this build installs it. */
export function rulesFileText(): string {
  return `<!-- ada:workbench v${WORKBENCH_INSTRUCTIONS_VERSION} sha256:${sha256(WORKBENCH_INSTRUCTIONS)} -->\n${WORKBENCH_INSTRUCTIONS}`
}

/** Compare an installed rule file's text with the one this build ships. */
export function rulesStateOf(text: string | null): WorkbenchRulesState {
  if (text === null) return 'missing'
  const marker = MARKER_RE.exec(text)
  // No marker: a file someone else put at our path. Never ours to overwrite.
  if (!marker) return 'modified'
  const body = text.slice(marker[0].length)
  if (sha256(body) !== marker[2]) return 'modified'
  return body === WORKBENCH_INSTRUCTIONS ? 'current' : 'outdated'
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** True only when nothing at all is at the path: an unreadable file or a folder is still something. */
function nothingAt(target: string): boolean {
  try {
    fs.lstatSync(target)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/* === git exclude ======================================================== */

interface RepoInfo {
  /** Where `info/exclude` lives: the common git dir, shared by every worktree. */
  infoDir: string
  /** The workspace root relative to the repository's top, '/'-separated, '' at the top. */
  prefix: string
}

/**
 * The repository a folder belongs to, found by walking up to the nearest
 * `.git`. A `.git` *file* is a worktree or submodule pointer (`gitdir: …`);
 * a worktree's git dir names the shared one in `commondir`, and `info/exclude`
 * is read from there.
 */
export function findRepo(hostRoot: string): RepoInfo | null {
  let dir = path.resolve(hostRoot)
  for (;;) {
    const dotGit = path.join(dir, '.git')
    let gitDir: string | null = null
    try {
      const stat = fs.statSync(dotGit)
      if (stat.isDirectory()) gitDir = dotGit
      else if (stat.isFile()) {
        const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))
        if (pointer) gitDir = path.resolve(dir, pointer[1])
      }
    } catch {
      /* no .git here — keep walking */
    }
    if (gitDir) {
      const common = readText(path.join(gitDir, 'commondir'))?.trim()
      const commonDir = common ? path.resolve(gitDir, common) : gitDir
      const prefix = path.relative(dir, path.resolve(hostRoot)).split(path.sep).join('/')
      return { infoDir: path.join(commonDir, 'info'), prefix }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** The exclude patterns for a workspace at `prefix` within its repository. */
export function excludePatterns(prefix: string): string[] {
  const base = prefix ? `/${prefix}/` : '/'
  return [`${base}${WORKBENCH_FILE}`, `${base}${WORKBENCH_CAPTURES_DIR}/`, `${base}${WORKBENCH_RULES_FILE}`]
}

function excludedState(hostRoot: string): boolean | null {
  const repo = findRepo(hostRoot)
  if (!repo) return null
  const lines = new Set((readText(path.join(repo.infoDir, 'exclude')) ?? '').split(/\r?\n/))
  return excludePatterns(repo.prefix).every((pattern) => lines.has(pattern))
}

/** Append whichever of our patterns `info/exclude` lacks. Idempotent. */
function ensureExcluded(hostRoot: string): void {
  const repo = findRepo(hostRoot)
  if (!repo) return
  const file = path.join(repo.infoDir, 'exclude')
  // A repository inside a folder this profile may not write (a `~/.claude`
  // kept in git) keeps its exclude file as it is.
  if (!mayWrite(file)) return
  const existing = readText(file) ?? ''
  const lines = new Set(existing.split(/\r?\n/))
  const missing = excludePatterns(repo.prefix).filter((pattern) => !lines.has(pattern))
  if (missing.length === 0) return
  const block = [...(lines.has(EXCLUDE_HEADER) ? [] : [EXCLUDE_HEADER]), ...missing].join('\n')
  const lead = existing === '' || existing.endsWith('\n') ? '' : '\n'
  fs.mkdirSync(repo.infoDir, { recursive: true })
  fs.appendFileSync(file, `${lead}${block}\n`)
}

/* === setup ============================================================== */

/** What a workspace folder has of the workbench, without changing anything. */
export function workbenchState(rootDir: string): WorkbenchSetupState {
  const hostRoot = toHost(rootDir)
  const state: WorkbenchSetupState = {
    rules: rulesStateOf(readText(path.join(hostRoot, WORKBENCH_RULES_FILE))),
    page: isFile(path.join(hostRoot, WORKBENCH_FILE)),
    excluded: excludedState(hostRoot)
  }
  return profile().test ? { ...state, rulesLocked: true } : state
}

export interface SetupOptions {
  /** Overwrite a rule file that was edited by hand. Off unless the user chose it. */
  replaceModifiedRules?: boolean
}

/**
 * Whether setup writes the rule file. A test profile only creates a missing
 * one, and never where it may not write (a workspace that is the home folder
 * would put it under `~/.claude` in an isolated one): it never updates or
 * replaces one, even with "Use my real setup" on, because two builds with
 * different rules would rewrite each other's on every open.
 */
function shouldWriteRules(
  rulesFile: string,
  rules: WorkbenchRulesState,
  options: SetupOptions
): boolean {
  if (profile().test) return rules === 'missing' && nothingAt(rulesFile) && mayWrite(rulesFile)
  return rules !== 'current' && (rules !== 'modified' || options.replaceModifiedRules === true)
}

/**
 * Give a workspace a workbench: the rule, the page (when there is none), the
 * captures folder, and the exclude lines. Safe to run again — it only fills
 * in what is missing or out of date, and never touches an existing page.
 */
export function setupWorkbench(rootDir: string, options: SetupOptions = {}): WorkbenchSetupResult {
  const hostRoot = toHost(rootDir)
  try {
    if (!fs.statSync(hostRoot).isDirectory()) return { ok: false, error: 'Not a folder.' }
  } catch {
    return { ok: false, error: 'The folder no longer exists.' }
  }
  try {
    // Excluded first, so not even a moment of `git status` shows the new files.
    ensureExcluded(hostRoot)

    const rulesFile = path.join(hostRoot, WORKBENCH_RULES_FILE)
    const rules = rulesStateOf(readText(rulesFile))
    if (shouldWriteRules(rulesFile, rules, options)) {
      fs.mkdirSync(path.dirname(rulesFile), { recursive: true })
      fs.writeFileSync(rulesFile, rulesFileText())
    }

    // An isolated test profile leaves a workspace inside a folder it may not
    // write (one under `~/.claude`) without a page or captures folder;
    // `mayWrite` is always true otherwise.
    const page = path.join(hostRoot, WORKBENCH_FILE)
    if (mayWrite(page)) {
      // 'wx' fails when the file exists: an agent's page is never replaced.
      try {
        fs.writeFileSync(page, WORKBENCH_EMPTY_PAGE, { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }

    const captures = path.join(hostRoot, WORKBENCH_CAPTURES_DIR)
    if (mayWrite(captures)) fs.mkdirSync(captures, { recursive: true })
    return { ok: true, state: workbenchState(rootDir) }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/* === reading and watching the page ======================================= */

/** More agent pages than this in one folder is somebody's mistake; the first ones win. */
const MAX_AGENT_PAGES = 64

interface PageFile {
  /** Relative to the workspace root, '/'-separated. */
  page: string
  paneId: string | null
  file: string
  size: number
  mtimeMs: number
}

/** Every page a workspace has: the root one, then each agent's, by name. */
function pageFiles(rootDir: string): PageFile[] {
  const hostRoot = toHost(rootDir)
  const found: PageFile[] = []
  const add = (page: string, paneId: string | null, file: string): void => {
    try {
      const stat = fs.statSync(file)
      if (stat.isFile()) found.push({ page, paneId, file, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      /* gone between the listing and the stat */
    }
  }
  add(WORKBENCH_FILE, null, path.join(hostRoot, WORKBENCH_FILE))
  let names: string[] = []
  try {
    names = fs.readdirSync(path.join(hostRoot, WORKBENCH_CAPTURES_DIR)).sort()
  } catch {
    /* no pages folder yet */
  }
  let agents = 0
  for (const name of names) {
    const paneId = paneOfPageFile(name)
    if (!paneId) continue
    if (++agents > MAX_AGENT_PAGES) break
    add(`${WORKBENCH_CAPTURES_DIR}/${name}`, paneId, path.join(hostRoot, WORKBENCH_CAPTURES_DIR, name))
  }
  return found
}

/** The pages as they are on disk now. A missing or oversized page has no tasks. */
export function readWorkbench(rootDir: string): WorkbenchSnapshot {
  const files = pageFiles(rootDir)
  const sections: WorkbenchTask[] = []
  for (const entry of files) {
    if (entry.size > WORKBENCH_MAX_BYTES) continue
    const html = readText(entry.file)
    if (!html) continue
    for (const section of parseWorkbench(html)) {
      sections.push({ ...section, page: entry.page, paneId: entry.paneId, updatedAt: Math.round(entry.mtimeMs) })
    }
  }
  return { rootDir, exists: files.length > 0, sections, readAt: Date.now() }
}

/** A burst of writes (an agent's write, then its edit) is one read. */
const DEBOUNCE_MS = 150

/**
 * How often the pages' sizes and mtimes are checked as well. `fs.watch` is the
 * fast path, but it is not a promise: macOS can drop an event that lands just
 * as the watch starts, and WSL's network share delivers none at all. A few
 * stats per open workspace every couple of seconds catch whatever it missed.
 */
const POLL_MS = 2000

export interface WorkbenchWatcherOptions {
  debounceMs?: number
  pollMs?: number
  /** Tests switch the fs.watch fast path off to prove the poll alone suffices. */
  useFsWatch?: boolean
}

/** Every page's name, size and mtime, or '' when there is no page. */
function fingerprint(rootDir: string): string {
  return pageFiles(rootDir)
    .map((entry) => `${entry.page}:${entry.size}:${entry.mtimeMs}`)
    .join('|')
}

interface RootWatch {
  watcher: fs.FSWatcher | null
  /** The watch on the agents' pages folder, armed once that folder exists. */
  pagesWatcher: fs.FSWatcher | null
  poll: ReturnType<typeof setInterval> | null
  /** The pages' sizes and mtimes when last looked at, for the poll. */
  seen: string
  subscribers: Set<string>
  timer: ReturnType<typeof setTimeout> | null
  /** What was last pushed, so an unchanged rewrite (a touch) pushes nothing. */
  last: string | null
  lastSnapshot: WorkbenchSnapshot | null
}

/**
 * Watches each workspace root for its pages, refcounted per root so any number
 * of subscribers cost one pair of `fs.watch`es. The watches are on the two
 * folders (the root and `.workbench/`), not the files: agents write by
 * replacing a file, and a watch on a replaced file goes deaf. Only those
 * folders' own entries are seen — never the whole tree.
 */
export class WorkbenchWatcher {
  private roots = new Map<string, RootWatch>()
  private debounceMs: number
  private pollMs: number
  private useFsWatch: boolean

  constructor(
    private onChange: (snapshot: WorkbenchSnapshot) => void,
    options: WorkbenchWatcherOptions = {}
  ) {
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS
    this.pollMs = options.pollMs ?? POLL_MS
    this.useFsWatch = options.useFsWatch ?? true
  }

  /**
   * Subscribe. The first subscriber arms the watch; every subscriber is sent
   * the page as it stands, because a renderer that reloaded subscribes again
   * under the same id with an empty picture and nothing else would fill it.
   */
  watch(id: string, rootDir: string): void {
    const existing = this.roots.get(rootDir)
    if (existing) {
      existing.subscribers.add(id)
      if (existing.lastSnapshot) this.onChange(existing.lastSnapshot)
      return
    }
    const entry: RootWatch = {
      watcher: null,
      pagesWatcher: null,
      poll: null,
      seen: fingerprint(rootDir),
      subscribers: new Set([id]),
      timer: null,
      last: null,
      lastSnapshot: null
    }
    this.roots.set(rootDir, entry)
    entry.poll = setInterval(() => {
      // The pages folder often appears after the watch started (the first agent
      // to write creates it), so its watch is armed here once it exists.
      if (this.useFsWatch && !entry.pagesWatcher) this.armPagesWatch(rootDir, entry)
      if (fingerprint(rootDir) !== entry.seen) this.schedule(rootDir)
    }, this.pollMs)
    entry.poll.unref?.()
    if (this.useFsWatch) {
      this.armFsWatch(rootDir, entry)
      this.armPagesWatch(rootDir, entry)
    }
    this.push(rootDir)
  }

  private armFsWatch(rootDir: string, entry: RootWatch): void {
    try {
      entry.watcher = fs.watch(toHost(rootDir), (_event, filename) => {
        // Some platforms report no name; then any change could be ours.
        if (!filename || filename.toString() === WORKBENCH_FILE) this.schedule(rootDir)
      })
      entry.watcher.on('error', () => {
        entry.watcher?.close()
        entry.watcher = null
      })
    } catch {
      /* the folder is gone; the poll notices if it comes back */
    }
  }

  private armPagesWatch(rootDir: string, entry: RootWatch): void {
    try {
      entry.pagesWatcher = fs.watch(path.join(toHost(rootDir), WORKBENCH_CAPTURES_DIR), (_event, filename) => {
        // Captures land here too; only a page changing is news.
        if (!filename || paneOfPageFile(filename.toString())) this.schedule(rootDir)
      })
      entry.pagesWatcher.on('error', () => {
        entry.pagesWatcher?.close()
        entry.pagesWatcher = null
      })
    } catch {
      /* no pages folder yet; the poll arms this once there is */
    }
  }

  unwatch(id: string, rootDir: string): void {
    const entry = this.roots.get(rootDir)
    if (!entry) return
    entry.subscribers.delete(id)
    if (entry.subscribers.size > 0) return
    this.stop(entry)
    this.roots.delete(rootDir)
  }

  private stop(entry: RootWatch): void {
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.poll) clearInterval(entry.poll)
    entry.watcher?.close()
    entry.pagesWatcher?.close()
  }

  /** Re-read a root now, e.g. right after setup wrote its page. */
  refresh(rootDir: string): void {
    if (this.roots.has(rootDir)) this.push(rootDir)
  }

  dispose(): void {
    for (const entry of this.roots.values()) this.stop(entry)
    this.roots.clear()
  }

  /** How many roots hold a live subscription. Leak instrumentation for the tests. */
  get rootCount(): number {
    return this.roots.size
  }

  private schedule(rootDir: string): void {
    const entry = this.roots.get(rootDir)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = null
      this.push(rootDir)
    }, this.debounceMs)
  }

  private push(rootDir: string): void {
    const entry = this.roots.get(rootDir)
    if (!entry) return
    entry.seen = fingerprint(rootDir)
    const snapshot = readWorkbench(rootDir)
    // Not the mtimes: a touch that changes no task is not news.
    const key = JSON.stringify([
      snapshot.exists,
      snapshot.sections.map((section) => ({ ...section, updatedAt: 0 }))
    ])
    if (key === entry.last) return
    entry.last = key
    entry.lastSnapshot = snapshot
    this.onChange(snapshot)
  }
}
