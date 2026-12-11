import { describe, expect, it } from 'vitest'
import { appChord, type ChordKeys } from './appShortcut'

/** A key press with no modifiers unless the case says so. */
function press(key: string, modifiers: Partial<Omit<ChordKeys, 'key'>> = {}): ChordKeys {
  return { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers }
}

describe('appChord on Windows and Linux (Ctrl)', () => {
  for (const platform of ['win32', 'linux']) {
    it(`reads Ctrl+B, Ctrl+N and Ctrl+digit on ${platform}`, () => {
      expect(appChord(press('b', { ctrlKey: true }), platform)).toEqual({ kind: 'toggleSidebar' })
      expect(appChord(press('n', { ctrlKey: true }), platform)).toEqual({ kind: 'newAgent' })
      expect(appChord(press('3', { ctrlKey: true }), platform)).toEqual({ kind: 'focusPane', index: 2 })
    })

    it(`leaves Cmd (Super) chords to the shell on ${platform}`, () => {
      expect(appChord(press('n', { metaKey: true }), platform)).toBeNull()
      expect(appChord(press('b', { metaKey: true }), platform)).toBeNull()
      expect(appChord(press('1', { metaKey: true }), platform)).toBeNull()
    })
  }

  it('reads an upper-case key, as Caps Lock sends it, as the same chord', () => {
    expect(appChord(press('N', { ctrlKey: true }), 'win32')).toEqual({ kind: 'newAgent' })
  })
})

describe('appChord on a Mac (Cmd)', () => {
  it('reads Cmd+B, Cmd+N and Cmd+digit', () => {
    expect(appChord(press('b', { metaKey: true }), 'darwin')).toEqual({ kind: 'toggleSidebar' })
    expect(appChord(press('n', { metaKey: true }), 'darwin')).toEqual({ kind: 'newAgent' })
    expect(appChord(press('9', { metaKey: true }), 'darwin')).toEqual({ kind: 'focusPane', index: 8 })
  })

  it('leaves Ctrl+N, Ctrl+B and Ctrl+digit to the shell', () => {
    expect(appChord(press('n', { ctrlKey: true }), 'darwin')).toBeNull()
    expect(appChord(press('b', { ctrlKey: true }), 'darwin')).toBeNull()
    expect(appChord(press('1', { ctrlKey: true }), 'darwin')).toBeNull()
  })
})

describe('appChord with Alt', () => {
  it('is never an app chord, on any platform', () => {
    expect(appChord(press('n', { ctrlKey: true, altKey: true }), 'linux')).toBeNull()
    expect(appChord(press('b', { ctrlKey: true, altKey: true }), 'win32')).toBeNull()
    expect(appChord(press('2', { ctrlKey: true, altKey: true }), 'linux')).toBeNull()
    expect(appChord(press('n', { metaKey: true, altKey: true }), 'darwin')).toBeNull()
    expect(appChord(press('m', { ctrlKey: true, altKey: true, shiftKey: true }), 'linux')).toBeNull()
  })
})

describe('appChord keys', () => {
  it('has no chord without the modifier', () => {
    expect(appChord(press('n'), 'linux')).toBeNull()
    expect(appChord(press('n', { shiftKey: true }), 'linux')).toBeNull()
  })

  it('leaves other Ctrl keys, and Ctrl+0, to the shell', () => {
    for (const key of ['c', 'd', 'r', 'z', '0']) {
      expect(appChord(press(key, { ctrlKey: true }), 'linux')).toBeNull()
    }
  })

  it('reads the Shift chords', () => {
    const shifted = (key: string): ChordKeys => press(key, { ctrlKey: true, shiftKey: true })
    expect(appChord(shifted('M'), 'linux')).toEqual({ kind: 'toggleMaximize' })
    expect(appChord(shifted('T'), 'linux')).toEqual({ kind: 'toggleTodoBoard' })
    expect(appChord(shifted('L'), 'linux')).toEqual({ kind: 'openZoneEditor' })
  })

  it('reads Shift+[ and Shift+] in either spelling', () => {
    const shifted = (key: string): ChordKeys => press(key, { ctrlKey: true, shiftKey: true })
    expect(appChord(shifted('['), 'linux')).toEqual({ kind: 'cycleWorkspace', back: true })
    expect(appChord(shifted('{'), 'linux')).toEqual({ kind: 'cycleWorkspace', back: true })
    expect(appChord(shifted(']'), 'linux')).toEqual({ kind: 'cycleWorkspace', back: false })
    expect(appChord(shifted('}'), 'linux')).toEqual({ kind: 'cycleWorkspace', back: false })
  })

  it('keeps Shift off the plain chords, and the plain keys off the Shift ones', () => {
    expect(appChord(press('N', { ctrlKey: true, shiftKey: true }), 'linux')).toBeNull()
    expect(appChord(press('B', { ctrlKey: true, shiftKey: true }), 'linux')).toBeNull()
    expect(appChord(press('m', { ctrlKey: true }), 'linux')).toBeNull()
    expect(appChord(press('t', { ctrlKey: true }), 'linux')).toBeNull()
  })

  it('reads Ctrl+Shift+C and Ctrl+Shift+V as no chord, so copy and paste stay with the terminal', () => {
    expect(appChord(press('C', { ctrlKey: true, shiftKey: true }), 'linux')).toBeNull()
    expect(appChord(press('V', { ctrlKey: true, shiftKey: true }), 'linux')).toBeNull()
  })
})
