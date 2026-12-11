import { useEffect, useState, type JSX } from 'react'
import {
  ArrowLeft,
  Bot,
  Folder,
  Info,
  KeyRound,
  Palette,
  Smartphone,
  Sparkles,
  SquareTerminal,
  UserRound,
  type LucideIcon
} from 'lucide-react'
import { Kbd } from './ui'
import { useApp } from '../store/app'
import Appearance from './settings/Appearance'
import Terminal from './settings/Terminal'
import Agents from './settings/Agents'
import CustomAgents from './settings/CustomAgents'
import Accounts from './settings/Accounts'
import Skills from './settings/Skills'
import Workspaces from './settings/Workspaces'
import Remote from './settings/Remote'
import About from './settings/About'
import SavedNote from './settings/SavedNote'
import './SettingsView.css'

/** The sections, in nav order. */
type SectionId =
  | 'appearance'
  | 'terminal'
  | 'agents'
  | 'customAgents'
  | 'skills'
  | 'accounts'
  | 'workspaces'
  | 'remote'
  | 'about'

const SECTIONS: { id: SectionId; label: string; icon: LucideIcon; render: () => JSX.Element }[] = [
  { id: 'appearance', label: 'Appearance', icon: Palette, render: () => <Appearance /> },
  { id: 'terminal', label: 'Terminal', icon: SquareTerminal, render: () => <Terminal /> },
  { id: 'agents', label: 'Agents', icon: Bot, render: () => <Agents /> },
  {
    id: 'customAgents',
    label: 'Custom agents',
    icon: UserRound,
    render: () => <CustomAgents />
  },
  { id: 'skills', label: 'Skills', icon: Sparkles, render: () => <Skills /> },
  { id: 'accounts', label: 'Accounts', icon: KeyRound, render: () => <Accounts /> },
  { id: 'workspaces', label: 'Workspaces', icon: Folder, render: () => <Workspaces /> },
  { id: 'remote', label: 'Remote', icon: Smartphone, render: () => <Remote /> },
  { id: 'about', label: 'About', icon: Info, render: () => <About /> }
]

/**
 * Settings (Layered sheets, "Settings pages"): a nav on the base plane led by
 * Back to agents, joined to a content sheet that shows one section at a time.
 * Every control writes through `updateSettings` the moment it is touched — there
 * is no Save button and nothing to lose by leaving; a quiet "Saved" note confirms.
 *
 * The open section is component state on purpose: which page of settings you last
 * read is not worth persisting, and the screen should open somewhere neutral.
 */
export default function SettingsView(): JSX.Element {
  const setView = useApp((state) => state.setView)
  const [section, setSection] = useState<SectionId>('appearance')

  // Escape leaves settings, the same as Back to agents — unless a dialog is up,
  // in which case the Escape belongs to it and closing the screen underneath
  // would tear the dialog off mid-task.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"]')) return
      setView('grid')
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [setView])

  const active = SECTIONS.find((candidate) => candidate.id === section) ?? SECTIONS[0]

  return (
    <div className="ada-settings">
      <nav className="ada-settings-nav" aria-label="Settings sections">
        <button type="button" className="ada-settings-back" onClick={() => setView('grid')}>
          <ArrowLeft size={14} className="ada-settings-icon" />
          <span className="ada-settings-back-label">Back to agents</span>
          <Kbd>Esc</Kbd>
        </button>
        {SECTIONS.map((candidate) => {
          const Icon = candidate.icon
          const selected = candidate.id === section
          return (
            <button
              key={candidate.id}
              type="button"
              className={`ada-settings-nav-item${
                selected ? ' ada-settings-nav-item--active ada-row-tab' : ''
              }`}
              aria-current={selected}
              onClick={() => setSection(candidate.id)}
            >
              <Icon size={14} className="ada-settings-icon" />
              {candidate.label}
            </button>
          )
        })}
      </nav>
      <div className="ada-settings-content ada-sheet">
        <div className="ada-settings-col">
          <SavedNote />
          {active.render()}
        </div>
      </div>
    </div>
  )
}
