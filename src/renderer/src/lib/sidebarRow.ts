/**
 * What a sidebar agent row says beside its name.
 *
 * Working and needs-you rows are two lines: the name, then what the agent is
 * doing. Every other row is one line, with a short meta word or age on the right.
 *
 * Pure — `nowMs` is always passed in, never read from the clock — so every
 * boundary is testable.
 */
import type { PaneKind, PaneStatus } from '../../../shared/types'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "just now" under a minute (or in the future), then "4 min ago", "2 h ago", "3 d ago". */
export function shortAgo(thenMs: number, nowMs: number): string {
  const elapsed = nowMs - thenMs
  if (elapsed < MINUTE) return 'just now'
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`
  return `${Math.floor(elapsed / DAY)} d ago`
}

export interface RowText {
  /** second line; only working and needs-you rows have one */
  sub: string | null
  /** right-aligned meta of a one-line row */
  meta: string | null
}

export interface RowTextInput {
  kind: PaneKind
  status: PaneStatus
  /** Today's subline text. */
  subtitle: string
  lastActivityMs: number
  nowMs: number
}

/** The right-aligned word or age of a one-line row. */
function oneLineMeta(input: RowTextInput): string {
  if (input.kind === 'viewer') return 'File'
  switch (input.status) {
    case 'done':
      return input.lastActivityMs > 0 ? shortAgo(input.lastActivityMs, input.nowMs) : 'Done'
    case 'exited':
      return 'Exited'
    default:
      return 'Idle'
  }
}

/** What a sidebar agent row says beside its name. `subtitle` is today's subline text. */
export function rowText(input: RowTextInput): RowText {
  if (input.status === 'working' || input.status === 'attention') {
    return { sub: input.subtitle, meta: null }
  }
  return { sub: null, meta: oneLineMeta(input) }
}
