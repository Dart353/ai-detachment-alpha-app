/**
 * The renderer's side of the workbench, as pure rules: where each page is,
 * whose tasks a workbench pane shows, which of them want the user, which of
 * those are news, and what a comment left on one says to its agent.
 *
 * A workbench pane is a `viewer` pane pointed at a page. Pointed at a Claude
 * pane's own page (`.workbench/<pane id>.html`) it shows that agent's tasks;
 * pointed at the root `workbench.html` it shows the whole workspace.
 *
 * A bell rings for a task when it starts wanting the user — it moved into
 * `needs-input` or `blocked`, or it asked a different question while still
 * waiting. A task finishing never rings: the Stop hook already rings when a
 * Claude turn ends, and a second bell for the same moment is noise.
 */
import {
  WORKBENCH_CAPTURES_DIR,
  WORKBENCH_FEEDBACK_PREFIX,
  WORKBENCH_FILE,
  agentPageOf,
  paneOfPageFile,
  wantsUser
} from '../../../shared/workbench'
import type { Pane, WorkbenchSnapshot, WorkbenchTask } from '../../../shared/types'
import { fileUrl } from './pageFrame'

function sepOf(rootDir: string): string {
  return rootDir.includes('\\') && !rootDir.includes('/') ? '\\' : '/'
}

function trimRoot(rootDir: string): string {
  const sep = sepOf(rootDir)
  return rootDir.endsWith(sep) && rootDir.length > 1 ? rootDir.slice(0, -1) : rootDir
}

/** The shared page's stored-form path for a workspace root, in the root's own separator. */
export function workbenchPathOf(rootDir: string): string {
  return `${trimRoot(rootDir)}${sepOf(rootDir)}${WORKBENCH_FILE}`
}

/** A Claude pane's own page, in stored form. */
export function agentPagePathOf(rootDir: string, paneId: string): string {
  const sep = sepOf(rootDir)
  return `${trimRoot(rootDir)}${sep}${agentPageOf(paneId).split('/').join(sep)}`
}

/** Whose tasks a workbench pane shows. */
export type WorkbenchScope = { kind: 'workspace' } | { kind: 'agent'; paneId: string }

/** What a pane shows of the workbench; null when it is not a workbench pane. */
export function workbenchScopeOf(
  pane: Pick<Pane, 'kind' | 'filePath'>,
  rootDir: string
): WorkbenchScope | null {
  if (pane.kind !== 'viewer' || !pane.filePath) return null
  if (pane.filePath === workbenchPathOf(rootDir)) return { kind: 'workspace' }
  const sep = sepOf(rootDir)
  const folder = `${trimRoot(rootDir)}${sep}${WORKBENCH_CAPTURES_DIR}${sep}`
  if (!pane.filePath.startsWith(folder)) return null
  const name = pane.filePath.slice(folder.length)
  const paneId = name.includes(sep) ? null : paneOfPageFile(name)
  return paneId ? { kind: 'agent', paneId } : null
}

/** True for a viewer pane showing a workbench, the workspace's or one agent's. */
export function isWorkbenchPane(pane: Pick<Pane, 'kind' | 'filePath'>, rootDir: string): boolean {
  return workbenchScopeOf(pane, rootDir) !== null
}

/**
 * The tasks that still have someone behind them: everything on the shared
 * page, and each agent page whose pane is still open. A closed pane leaves its
 * page on disk, and a task nobody can answer must not keep a badge lit.
 */
export function liveTasks(
  snapshot: WorkbenchSnapshot | undefined,
  paneIds: ReadonlySet<string>
): WorkbenchTask[] {
  if (!snapshot) return []
  return snapshot.sections.filter((task) => task.paneId === null || paneIds.has(task.paneId))
}

/** The tasks a workbench pane shows. */
export function tasksInScope(
  snapshot: WorkbenchSnapshot | undefined,
  scope: WorkbenchScope,
  paneIds: ReadonlySet<string>
): WorkbenchTask[] {
  if (!snapshot) return []
  if (scope.kind === 'agent') return snapshot.sections.filter((task) => task.paneId === scope.paneId)
  return liveTasks(snapshot, paneIds)
}

/** Identifies a task across rewrites: which page, and which section of it. */
export function taskKey(task: Pick<WorkbenchTask, 'page' | 'agent'>): string {
  return `${task.page}\u0000${task.agent}`
}

/** The tasks waiting on the user, in page order. */
export function wantingSections(tasks: readonly WorkbenchTask[]): WorkbenchTask[] {
  return tasks.filter(wantsUser)
}

/** What makes a waiting task the same wait: who, how, and what it asked. */
function waitKey(task: WorkbenchTask): string {
  return `${taskKey(task)}\u0000${task.status}\u0000${task.question ?? ''}`
}

/**
 * The tasks in `next` that are newly waiting on the user since `prev`. With no
 * `prev` — the first look at a workspace, at launch or on opening it —
 * nothing is news: those waits were there before anyone was watching.
 */
export function newlyWanting(
  prev: WorkbenchSnapshot | undefined,
  next: WorkbenchSnapshot
): WorkbenchTask[] {
  if (!prev) return []
  const before = new Set(wantingSections(prev.sections).map(waitKey))
  return wantingSections(next.sections).filter((task) => !before.has(waitKey(task)))
}

/** The worst status among some tasks, for a pane header's chip; null for none. */
export function pageStatus(
  tasks: readonly WorkbenchTask[]
): 'needs-input' | 'blocked' | 'working' | 'done' | null {
  if (tasks.length === 0) return null
  for (const status of ['needs-input', 'blocked', 'working'] as const) {
    if (tasks.some((task) => task.status === status)) return status
  }
  return 'done'
}

/** The rail's three groups, each in page order. */
export interface TaskGroups {
  needsYou: WorkbenchTask[]
  working: WorkbenchTask[]
  done: WorkbenchTask[]
}

export function groupTasks(tasks: readonly WorkbenchTask[]): TaskGroups {
  return {
    needsYou: tasks.filter(wantsUser),
    working: tasks.filter((task) => task.status === 'working'),
    done: tasks.filter((task) => task.status === 'done')
  }
}

/** The task a view opens on: one waiting on the user, else one in flight, else the first. */
export function defaultTask(tasks: readonly WorkbenchTask[]): WorkbenchTask | null {
  const groups = groupTasks(tasks)
  return groups.needsYou[0] ?? groups.working[0] ?? tasks[0] ?? null
}

/** Tasks whose title, agent or current step mentions the filter text. */
export function filterTasks(tasks: readonly WorkbenchTask[], query: string): WorkbenchTask[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...tasks]
  return tasks.filter((task) =>
    [task.title, task.agent, task.now ?? ''].some((text) => text.toLowerCase().includes(needle))
  )
}

/** One line under a task's title: what it is waiting for, or how far along it is. */
export function taskSummary(task: WorkbenchTask): string {
  if (task.status === 'needs-input') return 'Your turn'
  if (task.status === 'blocked') return 'Blocked'
  const total = task.counts ? task.counts.done + task.counts.working + task.counts.queued : 0
  if (task.status === 'done') return total ? `Done · ${total} of ${total}` : 'Done'
  const current = task.steps.find((step) => step.state === 'working')?.text
  if (current) return current
  return total && task.counts ? `${task.counts.done} of ${total} done` : 'Working'
}

/** "now", "4m", "2h", "3d" — how long ago, as short as the rail has room for. */
export function shortAge(then: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/** "Updated just now", "Updated 4 min ago". */
export function updatedText(then: number, now: number): string {
  const age = shortAge(then, now)
  if (age === 'now') return 'Updated just now'
  const unit = age.endsWith('m') ? 'min' : age.endsWith('h') ? 'hr' : age === '1d' ? 'day' : 'days'
  return `Updated ${age.slice(0, -1)} ${unit} ago`
}

/* === links out of a page ================================================== */

function slashed(path: string): string {
  return path.split('\\').join('/')
}

/**
 * A page's relative link → the stored-form path it names, when that stays
 * inside the workspace. Anything else — a remote URL, a data URI, a path that
 * climbs out of the folder — is null: an agent's page only points at the project.
 */
export function resolvePageLink(rootDir: string, page: string, href: string): string | null {
  if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return null
  const root = slashed(trimRoot(rootDir))
  const base = `${root}/${page}`
  const parts = (href.startsWith('/') ? root : base.slice(0, base.lastIndexOf('/'))).split('/')
  for (const raw of href.replace(/[?#].*$/, '').split('/')) {
    let segment = raw
    try {
      segment = decodeURIComponent(raw)
    } catch {
      /* a stray % is just a character in a name */
    }
    if (segment === '' || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  const resolved = parts.join('/')
  if (resolved !== root && !resolved.startsWith(`${root}/`)) return null
  return sepOf(rootDir) === '\\' ? resolved.split('/').join('\\') : resolved
}

/** The URL a capture on a page is shown from, re-read when the page changes. */
export function mediaUrl(rootDir: string, task: WorkbenchTask, src: string): string | null {
  const path = resolvePageLink(rootDir, task.page, src)
  return path === null ? null : `${fileUrl(slashed(path))}?v=${task.updatedAt}`
}

/* === comments ============================================================= */

/** The part of a task a comment is about. */
export type FeedbackTarget =
  | { kind: 'task' }
  | { kind: 'now' }
  | { kind: 'question' }
  | { kind: 'step'; text: string }
  | { kind: 'capture'; src: string; caption: string }
  | { kind: 'artifact'; href: string; label: string }

/** How a target reads, to the user in the composer and to the agent in the message. */
export function targetLabel(target: FeedbackTarget): string {
  switch (target.kind) {
    case 'task':
      return 'the task'
    case 'now':
      return 'what you are doing right now'
    case 'question':
      return 'your question'
    case 'step':
      return `step "${target.text}"`
    case 'capture':
      return target.caption ? `capture "${target.caption}" (${target.src})` : `capture ${target.src}`
    case 'artifact':
      return `artifact ${target.href}`
  }
}

/**
 * A comment as the agent receives it: one line, naming the task and the part
 * of it the user clicked, so the agent knows what the words are about.
 */
export function feedbackMessage(task: Pick<WorkbenchTask, 'title'>, target: FeedbackTarget, comment: string): string {
  const text = comment.replace(/\s+/g, ' ').trim()
  const about = target.kind === 'task' ? '' : `, about ${targetLabel(target)}`
  return `${WORKBENCH_FEEDBACK_PREFIX} On "${task.title}"${about}: ${text}`
}

/** Why a comment cannot be sent to a task's agent right now; null when it can. */
export function feedbackBlocker(input: {
  task: Pick<WorkbenchTask, 'paneId'>
  pane: Pick<Pane, 'kind' | 'name'> | undefined
  exited: boolean
  promptOnScreen: boolean
}): string | null {
  if (input.task.paneId === null) {
    return 'This task was started outside AI Detachment Alpha, so comments cannot reach its agent.'
  }
  if (!input.pane || input.pane.kind !== 'claude') return 'The pane this agent ran in is closed.'
  if (input.exited) return `${input.pane.name} has exited.`
  if (input.promptOnScreen) return `${input.pane.name} is showing a prompt. Answer it in its pane first.`
  return null
}

/* === bells ================================================================ */

/** What a bell says about one waiting task. */
export function bellText(
  workspaceName: string,
  task: Pick<WorkbenchTask, 'title' | 'status' | 'question'>,
  agentName?: string
): { title: string; body: string } {
  const title = agentName ? `${agentName} needs you` : `${workspaceName} needs you`
  const ask = task.question ?? (task.status === 'blocked' ? 'Blocked' : 'Waiting on you')
  return { title, body: `${task.title}\n${ask}` }
}

/**
 * A notification's click target for a workbench. Bells carry a pane id to
 * focus; a workbench may not have a pane open yet, so it gets a name of its
 * own that the click handler opens the right workbench for.
 */
const BELL_PREFIX = 'workbench:'

export function workbenchBellTarget(workspaceId: string, paneId?: string | null): string {
  return paneId ? `${BELL_PREFIX}${workspaceId}:${paneId}` : `${BELL_PREFIX}${workspaceId}`
}

export function workbenchOfBellTarget(
  target: string
): { workspaceId: string; paneId: string | null } | null {
  if (!target.startsWith(BELL_PREFIX)) return null
  const [workspaceId, paneId] = target.slice(BELL_PREFIX.length).split(':')
  return workspaceId ? { workspaceId, paneId: paneId || null } : null
}
