/**
 * The app's keyboard chords, as ONE window listener in the CAPTURE phase.
 *
 * Capture is load-bearing: a focused terminal owns every keystroke that reaches
 * it, so a bubble-phase listener would only ever hear the chords no pane was
 * focused for. The chords are read by `appChord` (lib/appShortcut), the same
 * test the terminals decline them with (see `isAppShortcut` in TerminalPane),
 * and this handler stops the ones it acts on from travelling any further.
 *
 * Text fields are the one exception: a rename box must be able to contain a `b`.
 * The terminal's own hidden textarea is NOT such a field — it is how xterm reads
 * the keyboard — so it is explicitly let through.
 */
import { useEffect } from 'react'
import { useApp } from '../store/app'
import { zonePaneIds } from '../lib/zones'
import { appChord } from '../lib/appShortcut'
import { toggleTodoBoard } from '../store/todos'
import { useRemote } from '../store/remote'

/** True for a real text field — but never for xterm's hidden input. */
function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.classList.contains('xterm-helper-textarea')) return false
  if (target.isContentEditable) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA'
}

/**
 * Where a new agent goes: the active workspace, while the local grid is showing
 * (a pane added behind Settings or a remote machine would be invisible). Null
 * when there is nowhere to add one.
 */
function newAgentWorkspaceId(): string | null {
  const state = useApp.getState()
  if (state.view !== 'grid' || useRemote.getState().mode === 'remote') return null
  return state.activeWorkspaceId
}

/**
 * The sidebar's "New agent" row and Ctrl+N: one more pane of the default kind
 * in the active workspace. False when there is nowhere to add it.
 */
export function addAgentToActiveWorkspace(): boolean {
  const workspaceId = newAgentWorkspaceId()
  if (!workspaceId) return false
  const state = useApp.getState()
  state.addPane(workspaceId, { kind: state.settings.defaultPaneKind })
  return true
}

export function useGlobalShortcuts(): void {
  useEffect(() => {
    const platform = window.api?.platform

    const onKeyDown = (event: KeyboardEvent): void => {
      const chord = appChord(event, platform)
      if (!chord) return
      if (isTextEntry(event.target)) return

      const state = useApp.getState()
      const workspace = state.workspaces.find(
        (candidate) => candidate.id === state.activeWorkspaceId
      )
      let handled = false

      if (chord.kind === 'focusPane') {
        // Panes are numbered in reading order, which is the order the zones are
        // laid out in — not the order the panes were spawned.
        const paneId = workspace ? zonePaneIds(workspace.layout)[chord.index] : undefined
        if (paneId) {
          state.focusPane(paneId)
          handled = true
        }
      } else if (chord.kind === 'toggleSidebar') {
        state.toggleSidebar()
        handled = true
      } else if (chord.kind === 'newAgent') {
        // A held key repeats: one agent per press, but the repeats are still the
        // app's, so they never reach the shell either.
        handled = event.repeat ? newAgentWorkspaceId() !== null : addAgentToActiveWorkspace()
      } else if (chord.kind === 'toggleMaximize') {
        if (workspace?.focusedPaneId) {
          state.toggleMaximize(workspace.focusedPaneId)
          handled = true
        }
      } else if (chord.kind === 'toggleTodoBoard') {
        toggleTodoBoard()
        handled = true
      } else if (chord.kind === 'openZoneEditor') {
        state.setZoneEditorOpen(true)
        handled = true
      } else if (chord.kind === 'cycleWorkspace') {
        const index = state.workspaces.findIndex(
          (candidate) => candidate.id === state.activeWorkspaceId
        )
        if (index >= 0 && state.workspaces.length > 1) {
          const count = state.workspaces.length
          const next = (index + (chord.back ? -1 : 1) + count) % count
          state.selectWorkspace(state.workspaces[next].id)
          handled = true
        }
      }

      if (!handled) return
      event.preventDefault()
      event.stopPropagation()
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}

export default useGlobalShortcuts
