/**
 * The workbench, drawn by the app: a rail of tasks (needs you, working, done)
 * beside the selected task — what its agent is doing right now, the captures
 * of the UI as it stands, the plan with where it has got to, the files it
 * produced and what it is asking.
 *
 * The agents' pages are data here, never markup: everything shown was parsed
 * out of them in main, so a page can neither restyle the view nor run in it.
 *
 * Every part of a task can be commented on. Clicking a step, a capture, the
 * "right now" line or the question aims the comment box at it, and sending
 * types the comment into that agent's own pane — the same way a prompt typed
 * there would arrive, so it lands mid-task and Claude Code queues it.
 */
import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Circle, CircleDot, MessageSquare, Search, Send, X } from 'lucide-react'
import { wantsUser } from '../../../shared/workbench'
import type { WorkbenchTask } from '../../../shared/types'
import { useApp } from '../store/app'
import { useRuntime } from '../store/runtime'
import { bracketedPaste } from '../lib/draftGate'
import {
  defaultTask,
  feedbackBlocker,
  feedbackMessage,
  filterTasks,
  groupTasks,
  mediaUrl,
  resolvePageLink,
  shortAge,
  targetLabel,
  taskKey,
  taskSummary,
  tasksInScope,
  updatedText,
  type FeedbackTarget,
  type WorkbenchScope
} from '../lib/workbench'
import './WorkbenchView.css'

/** The pause between a paste and the Enter that sends it, as a typed prompt gets. */
const SUBMIT_AFTER_PASTE_MS = 150
/** How often "updated 3 min ago" is recomputed. */
const CLOCK_MS = 30_000

const NO_TASKS: WorkbenchTask[] = []

export interface WorkbenchViewProps {
  workspaceId: string
  scope: WorkbenchScope
}

function sameTarget(a: FeedbackTarget, b: FeedbackTarget): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function statusClass(task: WorkbenchTask): string {
  if (wantsUser(task)) return 'is-wanting'
  return task.status === 'done' ? 'is-done' : 'is-working'
}

/** Who a task belongs to: its pane's name, else the name it gave itself. */
function ownerOf(task: WorkbenchTask, paneNames: ReadonlyMap<string, string>): string {
  const pane = task.paneId ? paneNames.get(task.paneId) : undefined
  if (pane) return pane
  const self = task.agent.split(':')[0]?.trim()
  return self ? self.charAt(0).toUpperCase() + self.slice(1) : 'Agent'
}

export function WorkbenchView({ workspaceId, scope }: WorkbenchViewProps): JSX.Element {
  const workspace = useApp((state) => state.workspaces.find((candidate) => candidate.id === workspaceId))
  const addPane = useApp((state) => state.addPane)
  const focusPane = useApp((state) => state.focusPane)
  const rootDir = workspace?.rootDir ?? ''
  const snapshot = useRuntime((state) => state.workbench[rootDir])
  const allNotes = useRuntime((state) => state.workbenchNotes)

  const panes = workspace?.panes
  const paneNames = useMemo(() => new Map((panes ?? []).map((pane) => [pane.id, pane.name])), [panes])
  const scopeKey = scope.kind === 'agent' ? scope.paneId : ''
  const tasks = useMemo(
    () => (snapshot ? tasksInScope(snapshot, scope, new Set(paneNames.keys())) : NO_TASKS),
    // `scope` is rebuilt every render; its identity is its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, scopeKey, scope.kind, paneNames]
  )

  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [doneOpen, setDoneOpen] = useState(false)
  const [target, setTarget] = useState<FeedbackTarget>({ kind: 'task' })
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [zoomed, setZoomed] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => window.clearInterval(timer)
  }, [])
  // A rewrite is "now": the ages must not wait for the next tick to say so.
  useEffect(() => setNow(Date.now()), [snapshot])

  const task = tasks.find((candidate) => taskKey(candidate) === selectedKey) ?? defaultTask(tasks)
  const currentKey = task ? taskKey(task) : null

  // A comment is aimed at one task's part; another task starts from nothing.
  useEffect(() => {
    setTarget({ kind: 'task' })
    setProblem(null)
    setZoomed(null)
  }, [currentKey])

  const aim = (next: FeedbackTarget): void => {
    setTarget((current) => (sameTarget(current, next) ? { kind: 'task' } : next))
    setProblem(null)
    inputRef.current?.focus()
  }

  const pane = task?.paneId ? panes?.find((candidate) => candidate.id === task.paneId) : undefined

  const send = (): void => {
    const text = draft.trim()
    if (!task || !text) return
    const runtime = useRuntime.getState()
    const blocker = feedbackBlocker({
      task,
      pane,
      exited: !!(task.paneId && runtime.exited[task.paneId]),
      promptOnScreen: !!(task.paneId && runtime.promptOnScreen[task.paneId])
    })
    if (blocker || !task.paneId) {
      setProblem(blocker)
      return
    }
    const paneId = task.paneId
    window.api.writePty(paneId, bracketedPaste(feedbackMessage(task, target, text)))
    window.setTimeout(() => window.api.writePty(paneId, '\r'), SUBMIT_AFTER_PASTE_MS)
    runtime.noteWorkbenchFeedback(taskKey(task), { about: targetLabel(target), text, at: Date.now() })
    setDraft('')
    setTarget({ kind: 'task' })
    setProblem(null)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
  }

  if (!task) {
    const agent = scope.kind === 'agent' ? paneNames.get(scope.paneId) : undefined
    return (
      <div className="ada-wb">
        <div className="ada-wb-frame ada-wb-empty">
        <p className="ada-wb-empty-title">No tasks yet</p>
        <p>
          {scope.kind === 'agent'
            ? `${agent ?? 'This agent'} adds one here when it starts a task with more than one step. A pane started before the workbench was set up needs a restart to learn where its page is.`
            : 'Agents in this folder add their tasks here as they start them.'}
        </p>
        </div>
      </div>
    )
  }

  const shown = filterTasks(tasks, query)
  const groups = groupTasks(shown)
  const showRail = tasks.length > 1
  const owner = ownerOf(task, paneNames)
  const steps = task.steps
  const doneSteps = steps.filter((step) => step.state === 'done').length
  const notes = allNotes[taskKey(task)] ?? []
  const cannotReach =
    task.paneId === null || !pane
      ? feedbackBlocker({ task, pane, exited: false, promptOnScreen: false })
      : null
  const isTarget = (candidate: FeedbackTarget): boolean => sameTarget(target, candidate)

  const railRow = (entry: WorkbenchTask): JSX.Element => {
    const key = taskKey(entry)
    return (
      <button
        key={key}
        type="button"
        className={`ada-wb-row ${statusClass(entry)}${key === currentKey ? ' is-selected' : ''}`}
        onClick={() => setSelectedKey(key)}
      >
        <span className="ada-wb-dot" aria-hidden />
        <span className="ada-wb-row-text">
          <span className="ada-wb-row-title">{entry.title}</span>
          <span className="ada-wb-row-sub">
            {scope.kind === 'workspace' ? `${ownerOf(entry, paneNames)} · ` : ''}
            {taskSummary(entry)}
          </span>
        </span>
        <span className="ada-wb-row-age">{shortAge(entry.updatedAt, now)}</span>
      </button>
    )
  }

  const railGroup = (label: string, entries: WorkbenchTask[], tone?: string): JSX.Element | null =>
    entries.length === 0 ? null : (
      <div className="ada-wb-group">
        <div className={`ada-wb-group-head${tone ? ` ${tone}` : ''}`}>
          <span>{label}</span>
          <span>{entries.length}</span>
        </div>
        {entries.map(railRow)}
      </div>
    )

  const zoomedMedia = zoomed ? task.media.find((item) => item.src === zoomed) : undefined
  const zoomedUrl = zoomedMedia ? mediaUrl(rootDir, task, zoomedMedia.src) : null

  return (
    <div className="ada-wb">
      <div className="ada-wb-frame">
      {showRail && (
        <nav className="ada-wb-rail" aria-label="Tasks">
          <div className="ada-wb-rail-head">
            <span className="ada-wb-rail-title">Workbench</span>
            <span className="ada-wb-rail-count">
              {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
            </span>
          </div>
          <label className="ada-wb-filter">
            <Search size={12} strokeWidth={1.5} aria-hidden />
            <input
              value={query}
              placeholder="Filter tasks"
              aria-label="Filter tasks"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="ada-wb-rail-list">
            {railGroup('Needs you', groups.needsYou, 'is-wanting')}
            {railGroup('Working', groups.working)}
            {groups.done.length > 0 && (
              <div className="ada-wb-group">
                <button
                  type="button"
                  className="ada-wb-group-head is-toggle"
                  aria-expanded={doneOpen}
                  onClick={() => setDoneOpen((open) => !open)}
                >
                  <span>Done</span>
                  <span>
                    {groups.done.length}{' '}
                    {doneOpen ? <ChevronDown size={11} aria-hidden /> : <ChevronRight size={11} aria-hidden />}
                  </span>
                </button>
                {(doneOpen || task.status === 'done' || query.trim() !== '') && groups.done.map(railRow)}
              </div>
            )}
            {shown.length === 0 && <p className="ada-wb-quiet">No task matches.</p>}
          </div>
        </nav>
      )}

      <div className="ada-wb-main">
        <div className="ada-wb-detail">
          <h1 className="ada-wb-title">{task.title}</h1>
          <p className={`ada-wb-meta ${statusClass(task)}`}>
            <span className="ada-wb-dot" aria-hidden />
            <strong>{taskSummary(task)}</strong>
            {pane ? (
              <button type="button" className="ada-wb-owner" title="Go to this agent's pane" onClick={() => focusPane(pane.id)}>
                {owner}
              </button>
            ) : (
              <span>{owner}</span>
            )}
            <span>· {updatedText(task.updatedAt, now)}</span>
          </p>

          {wantsUser(task) && (
            <button
              type="button"
              className={`ada-wb-ask${isTarget({ kind: 'question' }) ? ' is-target' : ''}`}
              onClick={() => aim({ kind: 'question' })}
            >
              <span className="ada-wb-ask-head">
                {owner} is {task.status === 'blocked' ? 'blocked' : 'waiting on you'}
              </span>
              <span className="ada-wb-ask-text">
                {task.question ?? (task.status === 'blocked' ? 'It cannot continue.' : 'It asked for your input.')}
              </span>
              <span className="ada-wb-ask-hint">Click to answer</span>
            </button>
          )}

          {task.now && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h is-live">
                <span className="ada-wb-dot" aria-hidden />
                {task.status === 'done' ? 'Result' : 'Right now'}
              </h2>
              <button
                type="button"
                className={`ada-wb-pick ada-wb-now${isTarget({ kind: 'now' }) ? ' is-target' : ''}`}
                onClick={() => aim({ kind: 'now' })}
              >
                {task.now}
                <MessageSquare className="ada-wb-pick-icon" size={12} strokeWidth={1.5} aria-hidden />
              </button>
            </section>
          )}

          {task.media.length > 0 && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h">
                Captures <span className="ada-wb-h-count">{task.media.length}</span>
              </h2>
              {zoomedMedia && zoomedUrl && (
                <figure className="ada-wb-zoom">
                  {zoomedMedia.kind === 'image' ? (
                    <img src={zoomedUrl} alt={zoomedMedia.caption} />
                  ) : (
                    <video src={zoomedUrl} controls />
                  )}
                  <button type="button" className="ada-wb-zoom-close" aria-label="Close the capture" onClick={() => setZoomed(null)}>
                    <X size={13} strokeWidth={1.5} />
                  </button>
                </figure>
              )}
              <div className="ada-wb-shots">
                {task.media.map((item) => {
                  const url = mediaUrl(rootDir, task, item.src)
                  const candidate: FeedbackTarget = { kind: 'capture', src: item.src, caption: item.caption }
                  return (
                    <button
                      key={item.src}
                      type="button"
                      className={`ada-wb-shot${isTarget(candidate) ? ' is-target' : ''}`}
                      title="Enlarge and comment"
                      onClick={() => {
                        setZoomed(item.src)
                        if (!isTarget(candidate)) aim(candidate)
                      }}
                    >
                      {url === null ? (
                        <span className="ada-wb-shot-missing">Not in this folder</span>
                      ) : item.kind === 'image' ? (
                        <img src={url} alt={item.caption} loading="lazy" />
                      ) : (
                        <video src={url} muted preload="metadata" />
                      )}
                      <span className="ada-wb-shot-caption">{item.caption || item.src}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {steps.length > 0 && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h">
                Progress
                <span className="ada-wb-h-right">
                  {doneSteps} of {steps.length} done
                </span>
              </h2>
              <div className="ada-wb-bar" aria-hidden>
                {steps.map((step, index) => (
                  <span key={index} className={`is-${step.state}`} />
                ))}
              </div>
              <ul className="ada-wb-steps">
                {steps.map((step, index) => {
                  const candidate: FeedbackTarget = { kind: 'step', text: step.text }
                  return (
                    <li key={`${index}:${step.text}`}>
                      <button
                        type="button"
                        className={`ada-wb-pick ada-wb-step is-${step.state}${isTarget(candidate) ? ' is-target' : ''}`}
                        onClick={() => aim(candidate)}
                      >
                        {step.state === 'done' ? (
                          <Check size={13} strokeWidth={2} aria-label="Done" />
                        ) : step.state === 'working' ? (
                          <CircleDot size={13} strokeWidth={2} aria-label="In progress" />
                        ) : (
                          <Circle size={13} strokeWidth={1.5} aria-label="Queued" />
                        )}
                        <span>{step.text}</span>
                        <MessageSquare className="ada-wb-pick-icon" size={12} strokeWidth={1.5} aria-hidden />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {task.artifacts.length > 0 && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h">Artifacts</h2>
              <ul className="ada-wb-artifacts">
                {task.artifacts.map((artifact) => {
                  const path = resolvePageLink(rootDir, task.page, artifact.href)
                  const candidate: FeedbackTarget = { kind: 'artifact', href: artifact.href, label: artifact.label }
                  return (
                    <li key={artifact.href} className={isTarget(candidate) ? 'is-target' : ''}>
                      <button
                        type="button"
                        className="ada-wb-link"
                        disabled={path === null}
                        title={path ?? 'Not a file in this folder'}
                        onClick={() => path && addPane(workspaceId, { kind: 'viewer', filePath: path })}
                      >
                        {artifact.label}
                      </button>
                      <button
                        type="button"
                        className="ada-wb-comment"
                        aria-label={`Comment on ${artifact.label}`}
                        title="Comment on this"
                        onClick={() => aim(candidate)}
                      >
                        <MessageSquare size={12} strokeWidth={1.5} />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {!wantsUser(task) && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h">Open questions</h2>
              <p className="ada-wb-quiet">{task.question ?? 'None. No input needed.'}</p>
            </section>
          )}

          {notes.length > 0 && (
            <section className="ada-wb-part">
              <h2 className="ada-wb-h">Your comments</h2>
              <ul className="ada-wb-notes">
                {notes.map((note) => (
                  <li key={note.at}>
                    <span className="ada-wb-note-about">
                      {note.about} · {shortAge(note.at, now)}
                    </span>
                    {note.text}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <div className="ada-wb-composer">
          {cannotReach ? (
            <p className="ada-wb-quiet">{cannotReach}</p>
          ) : (
            <>
              {target.kind !== 'task' && (
                <span className="ada-wb-target">
                  About {targetLabel(target)}
                  <button type="button" aria-label="Comment on the whole task instead" onClick={() => setTarget({ kind: 'task' })}>
                    <X size={11} strokeWidth={1.5} />
                  </button>
                </span>
              )}
              <div className="ada-wb-composer-row">
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={draft}
                  placeholder={`Tell ${owner} what to change`}
                  title="Click a step, a capture or any other part above to point the comment at it"
                  aria-label={`Comment for ${owner}`}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={onKeyDown}
                />
                <button
                  type="button"
                  className="ada-wb-send"
                  disabled={!draft.trim()}
                  aria-label={`Send to ${owner}`}
                  title={`Send to ${owner} (Enter)`}
                  onClick={send}
                >
                  <Send size={13} strokeWidth={1.5} />
                </button>
              </div>
              {problem && (
                <p className="ada-wb-problem" role="alert">
                  {problem}
                </p>
              )}
            </>
          )}
        </div>
      </div>
      </div>
    </div>
  )
}

export default WorkbenchView
