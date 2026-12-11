import type { JSX } from 'react'
import { useRuntime } from '../store/runtime'
import { useApp } from '../store/app'
import { liveTasks, wantingSections } from '../lib/workbench'
import './WorkbenchBadge.css'

export interface WorkbenchBadgeProps {
  rootDir: string
  /** Just the number, for the tight title-bar tabs. */
  compact?: boolean
}

/**
 * How many of a workspace's workbench tasks are waiting on the user. Nothing
 * at all when none are: a quiet workspace shows no mark.
 */
export function WorkbenchBadge({ rootDir, compact }: WorkbenchBadgeProps): JSX.Element | null {
  // A number, so a page rewrite that leaves the count alone re-renders nothing.
  // A string, so the selector is stable while the set of panes is.
  const paneIds = useApp((state) =>
    state.workspaces
      .filter((workspace) => workspace.rootDir === rootDir)
      .flatMap((workspace) => workspace.panes.map((pane) => pane.id))
      .join(',')
  )
  const count = useRuntime(
    (state) => wantingSections(liveTasks(state.workbench[rootDir], new Set(paneIds.split(',')))).length
  )
  return <NeedsYouChip count={count} compact={compact} />
}

/**
 * The mark itself, for a count from anywhere — a local page or a remote feed.
 * The words sit in their own span so a tight row can drop them and keep the
 * count.
 */
export function NeedsYouChip({ count, compact }: { count: number; compact?: boolean }): JSX.Element | null {
  if (count === 0) return null
  const label = `${count} ${count === 1 ? 'task needs' : 'tasks need'} you on the workbench`
  return (
    <span className="ada-wb-badge" title={label} aria-label={label}>
      <span className="ada-wb-badge-count">{count}</span>
      {!compact && <span className="ada-wb-badge-words">{' needs you'}</span>}
    </span>
  )
}

export default WorkbenchBadge
