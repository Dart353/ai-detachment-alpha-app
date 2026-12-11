import { type JSX, type ReactNode } from 'react'

export interface KbdProps {
  children: ReactNode
}

/** A keyboard key, pressed into the surface (the `.ada-kbd` recipe). */
export function Kbd({ children }: KbdProps): JSX.Element {
  return <kbd className="ada-kbd">{children}</kbd>
}
