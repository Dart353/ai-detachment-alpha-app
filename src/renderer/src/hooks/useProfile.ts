import { useEffect, useState } from 'react'
import type { ProfileInfo } from '../../../shared/types'

type ProfileListener = (info: ProfileInfo | null) => void

/** The one read per app run every user shares; replaced only by `refreshProfile`. */
let profileRead: Promise<ProfileInfo | null> | null = null
/** The last answer, so a component mounting later starts from it instead of null. */
let latestProfile: ProfileInfo | null = null
const listeners = new Set<ProfileListener>()

/**
 * Asks main which profile this launch is. A renderer without the bridge, or a
 * main that cannot answer, reads as "not loaded": every caller then behaves as
 * the default profile, which is the safe reading for copy and controls alike.
 */
function readProfile(): Promise<ProfileInfo | null> {
  const pending = window.api?.getProfile()
  if (!pending) return Promise.resolve(null)
  return pending.then(
    (info) => {
      latestProfile = info
      return info
    },
    () => null
  )
}

function sharedProfile(): Promise<ProfileInfo | null> {
  if (!profileRead) profileRead = readProfile()
  return profileRead
}

/**
 * Re-reads the profile and hands the answer to every mounted user, because
 * Install hooks and the "Use my real setup" switch change what main reports
 * while the Settings screens that show it stay open.
 */
export async function refreshProfile(): Promise<ProfileInfo | null> {
  profileRead = readProfile()
  const info = await profileRead
  for (const listener of listeners) listener(info)
  return info
}

/**
 * Which profile this launch runs as, or null until main has answered. The
 * profile never changes within a run except through `refreshProfile`, so one
 * IPC call serves every component that asks.
 */
export function useProfile(): ProfileInfo | null {
  const [info, setInfo] = useState<ProfileInfo | null>(latestProfile)

  useEffect(() => {
    let live = true
    void sharedProfile().then((value) => {
      if (live) setInfo(value)
    })
    const listener: ProfileListener = (value) => {
      if (live) setInfo(value)
    }
    listeners.add(listener)
    return () => {
      live = false
      listeners.delete(listener)
    }
  }, [])

  return info
}
