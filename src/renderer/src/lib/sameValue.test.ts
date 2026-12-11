import { describe, expect, it } from 'vitest'
import { sameValue } from './sameValue'

describe('sameValue', () => {
  it('treats a fresh object with the same data as unchanged', () => {
    expect(sameValue({ a: 1, b: { c: 'x' } }, { a: 1, b: { c: 'x' } })).toBe(true)
  })

  it('ignores key order', () => {
    expect(sameValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
  })

  it('counts a field set to undefined as absent', () => {
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true)
  })

  it('sees a changed, added or removed field', () => {
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false)
    expect(sameValue({ a: 1 }, { a: 1, b: 0 })).toBe(false)
    expect(sameValue({ a: 1, b: 0 }, { a: 1 })).toBe(false)
  })

  it('compares arrays by item and length', () => {
    expect(sameValue([1, { a: 2 }], [1, { a: 2 }])).toBe(true)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
    expect(sameValue([1], [1, 1])).toBe(false)
    expect(sameValue([], {})).toBe(false)
  })

  it('compares primitives as Object.is does', () => {
    expect(sameValue('x', 'x')).toBe(true)
    expect(sameValue(0, '0')).toBe(false)
    expect(sameValue(null, {})).toBe(false)
    expect(sameValue(Number.NaN, Number.NaN)).toBe(true)
  })
})
