import { useEffect, useState, type JSX } from 'react'
import { Check } from 'lucide-react'
import { useApp } from '../../store/app'
import './settings.css'

/** How long "Saved" stays up after the last change. */
const SAVED_NOTE_MS = 2000

/**
 * The quiet confirmation in the settings column's top-right corner. Settings
 * save the moment they change, so this only says so: a done-green check and
 * "Saved" for two seconds after each change, the timer restarting on the next
 * one. Opening settings changes nothing, so nothing shows on mount.
 */
export default function SavedNote(): JSX.Element {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let hideTimer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = useApp.subscribe((state, previous) => {
      if (state.settings === previous.settings) return
      setVisible(true)
      clearTimeout(hideTimer)
      hideTimer = setTimeout(() => setVisible(false), SAVED_NOTE_MS)
    })
    return () => {
      unsubscribe()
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
