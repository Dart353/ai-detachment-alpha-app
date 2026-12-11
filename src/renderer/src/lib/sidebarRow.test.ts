import { describe, expect, it } from 'vitest'
import { rowText, shortAgo } from './sidebarRow'
import type { PaneKind, PaneStatus } from '../../../shared/types'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const NOW = new Date(2025, 2, 20, 12, 0, 0).getTime()

/** `NOW` minus an elapsed span, the way every case here is stated. */
function agoBy(elapsed: number): number {
  return NOW - elapsed
}

/** A row input with the defaults every case shares. */
function row(
  status: PaneStatus,
  overrides: { kind?: PaneKind; lastActivityMs?: number } = {}
): Parameters<typeof rowText>[0] {
  return {
    kind: overrides.kind ?? 'claude',
    status,
    subtitle: 'Editing src/app.ts',
    lastActivityMs: overrides.lastActivityMs ?? agoBy(4 * MINUTE),
    nowMs: NOW
  }
}

describe('shortAgo', () => {
  it('reads as "just now" under a minute, at both ends', () => {
    expect(shortAgo(NOW, NOW)).toBe('just now')
    expect(shortAgo(agoBy(MINUTE - 1), NOW)).toBe('just now')
  })

  it('treats a stamp from the future as "just now"', () => {
    expect(shortAgo(NOW + HOUR, NOW)).toBe('just now')
  })

  it('counts minutes from one minute up to the hour', () => {
    expect(shortAgo(agoBy(MINUTE), NOW)).toBe('1 min ago')
    expect(shortAgo(agoBy(4 * MINUTE), NOW)).toBe('4 min ago')
    expect(shortAgo(agoBy(HOUR - 1), NOW)).toBe('59 min ago')
  })

  it('counts hours from one hour up to the day', () => {
    expect(shortAgo(agoBy(HOUR), NOW)).toBe('1 h ago')
    expect(shortAgo(agoBy(2 * HOUR), NOW)).toBe('2 h ago')
    expect(shortAgo(agoBy(DAY - 1), NOW)).toBe('23 h ago')
  })

  it('counts days from one day on', () => {
    expect(shortAgo(agoBy(DAY), NOW)).toBe('1 d ago')
    expect(shortAgo(agoBy(3 * DAY), NOW)).toBe('3 d ago')
    expect(shortAgo(agoBy(40 * DAY), NOW)).toBe('40 d ago')
  })
})

describe('rowText', () => {
  it('gives a working row the subtitle as its second line and no meta', () => {
    expect(rowText(row('working'))).toEqual({ sub: 'Editing src/app.ts', meta: null })
  })

  it('gives a needs-you row the subtitle as its second line and no meta', () => {
    expect(rowText(row('attention'))).toEqual({ sub: 'Editing src/app.ts', meta: null })
  })

  it('keeps the second line for a working viewer', () => {
    expect(rowText(row('working', { kind: 'viewer' }))).toEqual({
      sub: 'Editing src/app.ts',
      meta: null
    })
  })

  it('says how long ago a done row last moved', () => {
    expect(rowText(row('done'))).toEqual({ sub: null, meta: '4 min ago' })
  })

  it('says "Done" for a done row with no recorded activity', () => {
    expect(rowText(row('done', { lastActivityMs: 0 }))).toEqual({ sub: null, meta: 'Done' })
  })

  it('says "Idle" for an idle row', () => {
    expect(rowText(row('idle'))).toEqual({ sub: null, meta: 'Idle' })
  })

  it('says "Exited" for an exited row', () => {
    expect(rowText(row('exited'))).toEqual({ sub: null, meta: 'Exited' })
  })

  it('says "File" for a one-line file viewer, whatever its status', () => {
    for (const status of ['idle', 'done', 'exited'] as const) {
      expect(rowText(row(status, { kind: 'viewer' }))).toEqual({ sub: null, meta: 'File' })
    }
  })
})
