/**
 * The app's keyboard chords, read in one place so the window listener
 * (useGlobalShortcuts) and the terminals that pass chords up to it
 * (`isAppShortcut` in TerminalPane and RemoteTerminal) cannot drift apart.
 *
 * The modifier is the platform's own: Cmd on a Mac, Ctrl elsewhere. A chord
 * with Alt is never the app's. So Ctrl+N on a Mac and Ctrl+Alt+N anywhere still
 * reach the shell.
 *
 * Pure — the platform is passed in — so every chord is testable.
 */

export type AppChord =
  | { kind: 'focusPane'; index: number }
  | { kind: 'toggleSidebar' }
  | { kind: 'newAgent' }
  | { kind: 'toggleMaximize' }
  | { kind: 'toggleTodoBoard' }
  | { kind: 'openZoneEditor' }
  | { kind: 'cycleWorkspace'; back: boolean }

/** The parts of a keyboard event a chord is read from. */
export type ChordKeys = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>

/** The chord without Shift: a pane number, the sidebar, a new agent. */
function plainChord(key: string): AppChord | null {
  if (/^[1-9]$/.test(key)) return { kind: 'focusPane', index: Number(key) - 1 }
  if (key === 'b') return { kind: 'toggleSidebar' }
  if (key === 'n') return { kind: 'newAgent' }
  return null
}

function shiftChord(key: string): AppChord | null {
  if (key === 'm') return { kind: 'toggleMaximize' }
  if (key === 't') return { kind: 'toggleTodoBoard' }
  if (key === 'l') return { kind: 'openZoneEditor' }
  // Shift+[ and Shift+] arrive as { and } on most layouts, so both spellings count.
  if (key === '[' || key === '{') return { kind: 'cycleWorkspace', back: true }
  if (key === ']' || key === '}') return { kind: 'cycleWorkspace', back: false }
  return null
}

/** Which app chord `event` is on `platform` (`process.platform`), or null. */
export function appChord(event: ChordKeys, platform: string | undefined): AppChord | null {
  const withModifier = platform === 'darwin' ? event.metaKey : event.ctrlKey
  if (!withModifier || event.altKey) return null
  const key = event.key.toLowerCase()
  return event.shiftKey ? shiftChord(key) : plainChord(key)
}
