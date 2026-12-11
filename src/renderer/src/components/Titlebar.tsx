import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent
} from 'react'
import {
  Copy,
  FolderTree,
  LayoutGrid,
  ListTodo,
  Minus,
  PanelLeft,
  Settings,
  Shapes,
  Square,
  X
} from 'lucide-react'
import Logo from './Logo'
import { useProfile } from '../hooks/useProfile'
import WorkspaceTabs from './WorkspaceTabs'
import UsagePill from './UsagePill'
import LayoutPicker from './LayoutPicker'
import { ModeSwitch } from './ModeSwitch'
import { Button } from './ui'
import { selectActiveWorkspace, useApp } from '../store/app'
import { useRemote } from '../store/remote'
import { toggleTodoBoard, useTodos } from '../store/todos'
import { boardBadge } from '../lib/todos'
import './Titlebar.css'

/**
 * Which chrome the bar carries.
 *   full    : the working screen: toggles, workspace tabs, usage, layout, settings
 *   minimal : first run and the zone editor: the mark and the window controls
 *   settings : the mark, a centred "Settings" label, the window controls
 *   addWorkspace: the same shell, captioned "Add workspace"
 */
export type TitlebarVariant = 'full' | 'minimal' | 'settings' | 'artifacts' | 'addWorkspace'

export interface TitlebarProps {
  variant: TitlebarVariant
}

/** Icon size for the app's own glyph buttons in the bar (muted grey). */
const ICON = 16

/** Icon size for the window's minimize, maximize and close controls. */
const WINDOW_ICON = 14

/**
 * The frameless window's own title bar. The whole strip is a drag region and
 * every control inside it opts back out, which is the only way a custom bar can
 * both move the window and still be clickable.
 *
 * On macOS the native traffic lights own the left corner, so the custom controls
 * disappear and the bar reserves room for them instead.
 */
export default function Titlebar({ variant }: TitlebarProps): JSX.Element {
  const platform = typeof window !== 'undefined' ? window.api?.platform : undefined
  const isMac = platform === 'darwin'

  const sidebarCollapsed = useApp((state) => state.sidebarCollapsed)
  const showTabs = useApp((state) => state.settings.showWorkspaceTabs)
  const toggleSidebar = useApp((state) => state.toggleSidebar)
  const setExplorer = useApp((state) => state.setExplorer)
  const setView = useApp((state) => state.setView)
  const setZoneEditorOpen = useApp((state) => state.setZoneEditorOpen)
  const workspace = useApp(selectActiveWorkspace)
  const remoteMode = useRemote((state) => state.mode) === 'remote'
  const todoItems = useTodos((state) => state.items)
  const todoTargets = useTodos((state) => state.targets)
  const todoBoardShown = useTodos((state) => state.board.docked || state.board.poppedOut)
  const todoBadge = useMemo(() => boardBadge(todoItems, todoTargets), [todoItems, todoTargets])
  const profile = useProfile()

  const [maximized, setMaximized] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerAnchor = useRef<HTMLButtonElement>(null)

  useEffect(() => window.api?.onWinMaximized(setMaximized), [])

  /** A double-click on the bar itself — never on a control — zooms the window. */
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (isMac) return
    if ((event.target as HTMLElement).closest('.ada-nodrag')) return
    window.api?.winToggleMaximize()
  }

  const classes = ['ada-titlebar']
  if (isMac) classes.push('ada-titlebar--mac')

  const explorerOpen = workspace?.explorer.open === true

  return (
    <div className={classes.join(' ')} onDoubleClick={onDoubleClick}>
      <Logo width={24} height={16} />
      {profile?.test && (
        <span className="ada-titlebar-profile" title={`Test profile: ${profile.name}`}>
          {profile.name}
        </span>
      )}

      {variant === 'full' && (
        <>
          <Button
            className="ada-nodrag ada-titlebar-toggle"
            variant="icon"
            active={!sidebarCollapsed}
            aria-label="Toggle sidebar"
            title="Toggle sidebar"
            onClick={toggleSidebar}
          >
            <PanelLeft size={ICON} />
          </Button>
          <Button
            className="ada-nodrag ada-titlebar-toggle"
            variant="icon"
            active={explorerOpen}
            disabled={!workspace}
            aria-label="Toggle file explorer"
            title={workspace ? 'Toggle file explorer' : 'Open a workspace first'}
            onClick={() => {
              if (!workspace) return
              setExplorer(workspace.id, { open: !workspace.explorer.open })
            }}
          >
            <FolderTree size={ICON} />
          </Button>
          <ModeSwitch />
          {/* Hidden by the setting (or in Remote mode, where remote machines have
              no tab strip), the tabs' flex:1 goes with them — the spacer keeps
              everything to their right where it was. */}
          {showTabs && !remoteMode ? <WorkspaceTabs /> : <div className="ada-titlebar-spacer" />}
          <UsagePill />
          <Button
            className="ada-nodrag ada-titlebar-wide ada-titlebar-todo"
            variant="icon"
            active={todoBoardShown}
            aria-label={todoBadge ? `Todo board, ${todoBadge.count} ${todoBadge.tone === 'neutral' ? 'open' : todoBadge.tone === 'attention' ? 'waiting on you' : 'finished'}` : 'Todo board'}
            title="Todo board (Ctrl+Shift+T)"
            onClick={toggleTodoBoard}
          >
            <ListTodo size={ICON} />
            {todoBadge && (
              <span className={`ada-titlebar-badge ada-titlebar-badge--${todoBadge.tone}`} aria-hidden="true">
                {todoBadge.count > 99 ? '99+' : todoBadge.count}
              </span>
            )}
          </Button>
          <Button
            ref={pickerAnchor}
            className="ada-nodrag ada-titlebar-wide"
            variant="icon"
            active={pickerOpen}
            aria-label="Layouts"
            title="Layouts"
            onClick={() => setPickerOpen((open) => !open)}
          >
            <LayoutGrid size={ICON} />
          </Button>
          <LayoutPicker
            open={pickerOpen}
            anchorRef={pickerAnchor}
            onClose={() => setPickerOpen(false)}
            onEditZones={() => {
              setPickerOpen(false)
              setZoneEditorOpen(true)
            }}
          />
          <Button
            className="ada-nodrag ada-titlebar-wide"
            variant="icon"
            aria-label="Artifacts"
            title="Artifacts — pages Claude published"
            onClick={() => setView('artifacts')}
          >
            <Shapes size={ICON} />
          </Button>
          <Button
            className="ada-nodrag ada-titlebar-wide"
            variant="icon"
            aria-label="Settings"
            title="Settings"
            onClick={() => setView('settings')}
          >
            <Settings size={ICON} />
          </Button>
        </>
      )}

      {variant === 'settings' && <div className="ada-titlebar-label">Settings</div>}
      {variant === 'artifacts' && <div className="ada-titlebar-label">Artifacts</div>}
      {variant === 'addWorkspace' && <div className="ada-titlebar-label">Add workspace</div>}

      {variant === 'minimal' && <div className="ada-titlebar-spacer" />}

      {!isMac && (
        <>
          <div className="ada-titlebar-gap" />
          <div className="ada-titlebar-controls">
            <Button
              className="ada-nodrag ada-titlebar-winbtn"
              variant="icon"
              aria-label="Minimize"
              onClick={() => window.api?.winMinimize()}
            >
              <Minus size={WINDOW_ICON} />
            </Button>
            <Button
              className="ada-nodrag ada-titlebar-winbtn"
              variant="icon"
              aria-label={maximized ? 'Restore' : 'Maximize'}
              onClick={() => window.api?.winToggleMaximize()}
            >
              {maximized ? <Copy size={WINDOW_ICON} /> : <Square size={WINDOW_ICON} />}
            </Button>
            <Button
              className="ada-nodrag ada-titlebar-winbtn ada-titlebar-close"
              variant="icon"
              aria-label="Close"
              onClick={() => window.api?.winClose()}
            >
              <X size={WINDOW_ICON} />
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
