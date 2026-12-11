import { type JSX } from 'react'

export interface ClaudeMarkProps {
  /** Width and height in pixels. */
  size?: number
  className?: string
}

/**
 * The Claude mark: eight rays through one centre. Drawn as an SVG rather than
 * a text glyph so it renders the same on every font; the colour comes from
 * the caller's `color` through `currentColor`.
 */
export function ClaudeMark({ size = 14, className }: ClaudeMarkProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={'ada-claude-mark' + (className ? ` ${className}` : '')}
    >
      <path d="M12 3v18" />
      <path d="M3 12h18" />
      <path d="M5.6 5.6l12.8 12.8" />
      <path d="M18.4 5.6L5.6 18.4" />
    </svg>
  )
}
