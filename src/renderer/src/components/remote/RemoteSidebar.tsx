/**
 * The Remote view's navigation tree: every paired machine as a collapsible row,
 * its open workspaces nested beneath it, and their panes beneath those. Clicking
 * a pane selects it for the terminal on the right; the machine and workspace
 * rows carry the menus that act on the far desktop (open a folder, add a pane,
 * forget the machine), and the top row pairs a new one.
 *
 * Reuses the local sidebar's row classes so both trees read as the same thing.
 */
import { useEffect, useState, type JSX, type MouseEvent as ReactMouseEvent } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, Monitor, Plus } from 'lucide-react'
import { Button, ContextMenu, Modal, type MenuItem } from '../ui'
import { useRemote, waitingCount } from '../../store/remote'
import { useNow } from '../../hooks/useUsage'
import { rowText, shortAgo } from '../../lib/sidebarRow'
import type { RemoteMachine } from '../../../../shared/types'
import type { FeedPane, FeedWorkspace } from '../../../../shared/relayProtocol'
import { NeedsYouChip } from '../WorkbenchBadge'
import { dotStatus, kindLabel, machineName } from './remoteHelpers'
import { RemoteNewAgent } from './RemoteNewAgent'
import { RemoteOpenWorkspace } from './RemoteOpenWorkspace'
import { RemoteAddMachine } from './RemoteAddMachine'
import '../Sidebar.css'
import './remote.css'

/** Icon size for every glyph in the tree (design: 12–14px, muted grey). */
const ICON = 13

/** The machine heading's monitor glyph and its fold chevron (design: 14 and 12, dim). */
const MACHINE_ICON = 14
const MACHINE_CHEVRON = 12

/** The top "Add machine" row's plus (design: 14, dim, as the New agent row's). */
const ADD_ICON = 14

/** How often the tree's ages ("seen 2 h ago", "4 min ago") are re-read. */
const AGO_TICK_MS = 30_000

type MenuAnchor =
  | { kind: 'machine'; hostId: string; x: number; y: number }
  | { kind: 'workspace'; hostId: string; workspaceId: string; x: number; y: number }

interface WorkspaceTarget {
  hostId: string
  workspaceId: string
}

function machinePanes(machine: RemoteMachine): FeedPane[] {
  return (machine.feed?.workspaces ?? []).flatMap((workspace) => workspace.panes)
}

function findMachine(machines: RemoteMachine[], hostId: string): RemoteMachine | null {
  return machines.find((machine) => machine.hostId === hostId) ?? null
}

function findWorkspace(machine: RemoteMachine, workspaceId: string): FeedWorkspace | null {
  return machine.feed?.workspaces.find((workspace) => workspace.id === workspaceId) ?? null
}

export function RemoteSidebar(): JSX.Element {
  const machines = useRemote((state) => state.status.machines)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const [openWorkspaceHostId, setOpenWorkspaceHostId] = useState<string | null>(null)
  const [newAgentTarget, setNewAgentTarget] = useState<WorkspaceTarget | null>(null)
  const [forgetHostId, setForgetHostId] = useState<string | null>(null)
  const [addingMachine, setAddingMachine] = useState(false)

  function menuItems(anchor: MenuAnchor): MenuItem[] {
    if (anchor.kind === 'machine') {
      return [
        { label: 'Open workspace…', onClick: () => setOpenWorkspaceHostId(anchor.hostId) },
        {
          label: 'Forget this machine',
          divider: true,
          danger: true,
          onClick: () => setForgetHostId(anchor.hostId)
        }
      ]
    }
    const target = { hostId: anchor.hostId, workspaceId: anchor.workspaceId }
    return [
      { label: 'New agent…', onClick: () => setNewAgentTarget(target) },
      {
        label: 'New terminal',
        onClick: () => window.api.addRemotePane({ ...target, kind: 'terminal' })
      }
    ]
  }

  const openWorkspaceMachine = openWorkspaceHostId ? findMachine(machines, openWorkspaceHostId) : null
  const newAgentMachine = newAgentTarget ? findMachine(machines, newAgentTarget.hostId) : null
  const newAgentWorkspace =
    newAgentMachine && newAgentTarget ? findWorkspace(newAgentMachine, newAgentTarget.workspaceId) : null
  const forgetMachine = forgetHostId ? findMachine(machines, forgetHostId) : null

  return (
    <aside className="ada-sidebar">
      {/* No eyebrow: the machine headings say what the tree is. Adding a machine
          is the top row, shaped like the local tree's New agent row. */}
      <button type="button" className="ada-sb-newagent" onClick={() => setAddingMachine(true)}>
        <Plus size={ADD_ICON} className="ada-sb-newagent-plus" aria-hidden="true" />
        <span className="ada-sb-newagent-label">Add machine</span>
      </button>

      <div className="ada-sidebar-tree">
        {machines.length === 0 && (
          <div className="ada-sb-empty">
            <span className="ada-sb-empty-text">No machines paired yet</span>
            <Button variant="outline" size="sm" onClick={() => setAddingMachine(true)}>
              Add machine…
            </Button>
          </div>
        )}

        {machines.map((machine) => (
          <MachineNode
            key={machine.hostId}
            machine={machine}
            onMachineMenu={(event) =>
              setMenu({ kind: 'machine', hostId: machine.hostId, x: event.clientX, y: event.clientY })
            }
            onWorkspaceMenu={(workspaceId, event) =>
              setMenu({
                kind: 'workspace',
                hostId: machine.hostId,
                workspaceId,
                x: event.clientX,
                y: event.clientY
              })
            }
          />
        ))}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu)} onClose={() => setMenu(null)} />}

      {openWorkspaceMachine && (
        <RemoteOpenWorkspace
          open
          machine={openWorkspaceMachine}
          onClose={() => setOpenWorkspaceHostId(null)}
        />
      )}

      {newAgentMachine && newAgentWorkspace && (
        <RemoteNewAgent
          open
          machine={newAgentMachine}
          workspace={newAgentWorkspace}
          onClose={() => setNewAgentTarget(null)}
        />
      )}

      <RemoteAddMachine open={addingMachine} onClose={() => setAddingMachine(false)} />

      {forgetMachine && (
        <ForgetMachineDialog machine={forgetMachine} onClose={() => setForgetHostId(null)} />
      )}
    </aside>
  )
}

/* === machine ================================================================ */

interface MachineNodeProps {
  machine: RemoteMachine
  onMachineMenu: (event: ReactMouseEvent) => void
  onWorkspaceMenu: (workspaceId: string, event: ReactMouseEvent) => void
}

/** "Online", or "Offline · seen 2 h ago" (just "Offline" when it was never seen). */
function machineNote(machine: RemoteMachine, nowMs: number): string {
  if (machine.online) return 'Online'
  if (machine.lastSeen > 0) return `Offline · seen ${shortAgo(machine.lastSeen, nowMs)}`
  return 'Offline'
}

function MachineNode({ machine, onMachineMenu, onWorkspaceMenu }: MachineNodeProps): JSX.Element {
  const storedFolded = useRemote((state) => state.folded[machine.hostId] === true)
  const toggleFold = useRemote((state) => state.toggleFold)
  // An offline machine's tree is its last picture, so it shows collapsed until
  // opened here. That is this view's default, not a fold the store keeps, and it
  // applies again each time the machine goes offline.
  const [openedOffline, setOpenedOffline] = useState(false)
  useEffect(() => {
    if (machine.online) setOpenedOffline(false)
  }, [machine.online])
  const folded = storedFolded || (!machine.online && !openedOffline)
  const nowMs = useNow(AGO_TICK_MS)
  const allPanes = machinePanes(machine)
  const waiting = waitingCount(allPanes)
  const rowClasses = ['ada-sb-row', 'ada-sb-ws', 'ada-remote-machine']
  if (!machine.online) rowClasses.push('ada-remote-machine--offline')

  const onToggleFold = (): void => {
    if (machine.online) {
      toggleFold(machine.hostId)
      return
    }
    // Opening an offline machine clears a stored fold too, or it stays shut.
    if (storedFolded) toggleFold(machine.hostId)
    setOpenedOffline(folded)
  }

  return (
    <div className="ada-sb-node">
      <div className={rowClasses.join(' ')}>
        <FoldChevron
          folded={folded}
          noun="machine"
          size={MACHINE_CHEVRON}
          onToggle={onToggleFold}
        />
        <Monitor size={MACHINE_ICON} className="ada-remote-machine-icon" aria-hidden="true" />
        <span className="ada-remote-machine-name">{machineName(machine)}</span>
        <span className="ada-remote-machine-note">{machineNote(machine, nowMs)}</span>
        {waiting > 0 ? (
          <span className="ada-sb-count" title="waiting for you">
            {waiting}
          </span>
        ) : (
          <span className="ada-sb-count">{allPanes.length}</span>
        )}
        <Button
          variant="icon"
          size="sm"
          icon={<Ellipsis size={ICON} />}
          aria-label="Machine menu"
          title="Machine menu"
          onClick={(event) => {
            event.stopPropagation()
            onMachineMenu(event)
          }}
        />
      </div>

      {!folded && (
        <div className="ada-sb-children">
          {(machine.feed?.workspaces ?? []).map((workspace) => (
            <WorkspaceNode
              key={workspace.id}
              hostId={machine.hostId}
              workspace={workspace}
              nowMs={nowMs}
              onMenu={(event) => onWorkspaceMenu(workspace.id, event)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/* === workspace ============================================================== */

interface WorkspaceNodeProps {
  hostId: string
  workspace: FeedWorkspace
  /** For the one-line rows' ages. */
  nowMs: number
  onMenu: (event: ReactMouseEvent) => void
}

function WorkspaceNode({ hostId, workspace, nowMs, onMenu }: WorkspaceNodeProps): JSX.Element {
  const foldKey = `${hostId}/${workspace.id}`
  const folded = useRemote((state) => state.folded[foldKey] === true)
  const toggleFold = useRemote((state) => state.toggleFold)
  const selected = useRemote((state) => state.selected)
  const select = useRemote((state) => state.select)
  const selectWorkspace = useRemote((state) => state.selectWorkspace)
  const waiting = waitingCount(workspace.panes)
  // The workbench's waiting tasks, when that machine publishes one.
  const tasksWaiting = (workspace.workbench ?? []).filter(
    (task) => task.status === 'needs-input' || task.status === 'blocked'
  )
  const showWaiting = folded && waiting > 0
  const active = selected?.hostId === hostId && selected.workspaceId === workspace.id

  // Picking a workspace shows its canvas and unfolds its panes, as it does locally.
  const open = (): void => {
    selectWorkspace(hostId, workspace.id)
    if (folded) toggleFold(foldKey)
  }

  return (
    <div className="ada-sb-node">
      <div
        className={`ada-sb-row ada-sb-ws${active ? ' ada-sb-ws--active' : ''}`}
        title={workspace.rootDir}
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            open()
          }
        }}
      >
        <FoldChevron folded={folded} noun="workspace" onToggle={() => toggleFold(foldKey)} />
        <span className="ada-sb-ws-name">{workspace.name}</span>
        {/* Number only: this tree is indented a level deeper than the local one. */}
        <NeedsYouChip count={tasksWaiting.length} compact />
        {showWaiting ? (
          <span className="ada-sb-count" title="waiting for you">
            {waiting}
          </span>
        ) : (
          <span className="ada-sb-count">{workspace.panes.length}</span>
        )}
        <Button
          variant="icon"
          size="sm"
          icon={<Plus size={ICON} />}
          aria-label="New agent or terminal"
          title="New agent or terminal"
          onClick={(event) => {
            event.stopPropagation()
            onMenu(event)
          }}
        />
      </div>

      {!folded && (
        <div className="ada-sb-children">
          {workspace.panes.map((pane) => (
            <PaneRow
              key={pane.id}
              pane={pane}
              nowMs={nowMs}
              active={selected?.hostId === hostId && selected.paneId === pane.id}
              onSelect={() => select({ hostId, workspaceId: workspace.id, paneId: pane.id })}
            />
          ))}
          {tasksWaiting.map((task) => (
            <div key={task.agent} className="ada-rm-wb-task" title={task.question ?? task.title}>
              <span className="ada-rm-wb-dot" aria-hidden />
              <span className="ada-rm-wb-text">
                <span className="ada-rm-wb-title">{task.title}</span>
                <span className="ada-rm-wb-ask">
                  {task.question ?? (task.status === 'blocked' ? 'Blocked' : 'Waiting on you')}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/* === pane =================================================================== */

interface PaneRowProps {
  pane: FeedPane
  nowMs: number
  active: boolean
  onSelect: () => void
}

/** Today's subline: "Claude Code · working", "Terminal · waiting". */
function paneSubline(pane: FeedPane): string {
  return `${kindLabel(pane.kind)} · ${pane.status === 'attention' ? 'waiting' : pane.status}`
}

function PaneRow({ pane, nowMs, active, onSelect }: PaneRowProps): JSX.Element {
  // A file viewer has no terminal to stream; it is listed, but not openable.
  const selectable = pane.kind !== 'viewer'
  const status = dotStatus(pane.status)
  // The same words as a local row: an age for done, "File" for a viewer.
  const text = rowText({
    kind: pane.kind,
    status,
    subtitle: paneSubline(pane),
    lastActivityMs: pane.lastActivity,
    nowMs
  })
  const classes = ['ada-sb-row', 'ada-sb-pane', text.sub ? 'ada-sb-pane--two' : 'ada-sb-pane--one']
  if (active) classes.push('ada-sb-pane--active', 'ada-row-sel')
  if (!selectable) classes.push('ada-remote-pane--inert')

  return (
    <div
      className={classes.join(' ')}
      title={pane.name}
      role={selectable ? 'button' : undefined}
      tabIndex={selectable ? 0 : undefined}
      aria-disabled={selectable ? undefined : true}
      onClick={selectable ? onSelect : undefined}
      onKeyDown={(event) => {
        if (!selectable) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect()
        }
      }}
    >
      <span
        className={`ada-dot ada-dot--${status} ada-sb-dot ada-sb-dot--${status}`}
        aria-hidden="true"
      />
      <span className="ada-sb-label">
        <span className="ada-sb-pane-name">{pane.name}</span>
        {text.sub && (
          <span className={`ada-sb-sub${status === 'attention' ? ' ada-sb-sub--warn' : ''}`}>
            {text.sub}
          </span>
        )}
      </span>
      {text.meta && <span className="ada-sb-meta">{text.meta}</span>}
    </div>
  )
}

/* === shared bits ============================================================ */

interface FoldChevronProps {
  folded: boolean
  noun: string
  size?: number
  onToggle: () => void
}

function FoldChevron({ folded, noun, size = ICON, onToggle }: FoldChevronProps): JSX.Element {
  return (
    <button
      type="button"
      className="ada-sb-chevron"
      aria-label={folded ? `Expand ${noun}` : `Collapse ${noun}`}
      aria-expanded={!folded}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
    >
      {folded ? <ChevronRight size={size} /> : <ChevronDown size={size} />}
    </button>
  )
}

interface ForgetMachineDialogProps {
  machine: RemoteMachine
  onClose: () => void
}

function ForgetMachineDialog({ machine, onClose }: ForgetMachineDialogProps): JSX.Element {
  const name = machineName(machine)
  return (
    <Modal
      open
      title="Forget machine"
      width={400}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            danger
            onClick={() => {
              window.api.forgetRemoteMachine(machine.hostId)
              onClose()
            }}
          >
            Forget
          </Button>
        </>
      }
    >
      <p className="ada-remote-dialog-text">
        Forget {name}? Its panes disappear from this desktop; the machine keeps running. Pair again
        any time.
      </p>
    </Modal>
  )
}
