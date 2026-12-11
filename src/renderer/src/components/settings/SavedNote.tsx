import { useEffect, useState, type JSX } from 'react'
import { Check } from 'lucide-react'
import { useApp } from '../../store/app'
import { sameValue } from '../../lib/sameValue'
import './settings.css'

/** How long "Saved" stays up after the last change. */
const SAVED_NOTE_MS = 2000

/** The mounted notes, told when a setting outside `settings` has saved. */
const savedListeners = new Set<() => void>()

/**
 * Shows "Saved" for a setting kept outside `settings` (the OS login item, the
 * test profile's real-setup switch), once its save has gone through. Fields of
 * `settings` need no call: the note watches those itself.
 */
export function noteSaved(): void {
  for (const listener of savedListeners) listener()
}

/**
 * The quiet confirmation in the settings column's top-right corner. Settings
 * save the moment they change, so this only says so: a done-green check and
 * "Saved" for two seconds after each real change, the timer restarting on the
 * next one. Opening settings changes nothing, so nothing shows on mount.
 */
export default function SavedNote(): JSX.Element {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let hideTimer: ReturnType<typeof setTimeout> | undefined
    const show = (): void => {
      setVisible(true)
      clearTimeout(hideTimer)
      hideTimer = setTimeout(() => setVisible(false), SAVED_NOTE_MS)
    }
    const unsubscribe = useApp.subscribe((state, previous) => {
      if (!sameValue(state.settings, previous.settings)) show()
    })
    savedListeners.add(show)
    return () => {
      unsubscribe()
      savedListeners.delete(show)
      clearTimeout(hideTimer)
    }
  }, [])

  return (
    <div className="ada-set-saved" aria-live="polite">
      {visible && (
        <span className="ada-set-saved-note">
          <Check size={14} className="ada-set-saved-check" />
          Saved
        </span>
      )}
    </div>
  )
}
