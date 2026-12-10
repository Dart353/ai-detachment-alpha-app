import fs from 'node:fs'
import path from 'node:path'
import { ipcMain } from 'electron'
import { CH } from '../../shared/ipc'
import type { ProfileInfo } from '../../shared/types'
import { log } from '../log'
import { claudeDir, isWsl } from '../platform'
import {
  adaHome,
  profile,
  profilePaths,
  profileSettingsFile,
  readRealSetup,
  signalFile,
  toWslPath,
  writeRealSetup
} from '../profile'
import type { IpcCtx } from './index'

// The saved choice lives in the profile's own userData; the default profile has none.
function realSetupNext(): boolean {
  const paths = profilePaths()
  if (!profile().test || paths === null) return false
  return readRealSetup(paths.userDataDir)
}

// An isolated profile's hooks go to its own settings file, everyone else's to the real one.
function hooksFile(): string | null {
  if (profile().isolated) return profileSettingsFile()
  return path.join(claudeDir(), 'settings.json')
}

// Only once the file exists, and in the form the pane's shell reads: Linux in WSL mode.
function claudeSettingsArg(): string | null {
  if (!profile().isolated) return null
  const file = profileSettingsFile()
  if (file === null || !fs.existsSync(file)) return null
  return isWsl() ? toWslPath(file) : file
}

function info(): ProfileInfo {
  const { name, test, isolated, realSetup } = profile()
  return {
    name,
    test,
    isolated,
    realSetup,
    realSetupNext: realSetupNext(),
    adaHome: adaHome(),
    signalFile: signalFile(),
    hooksFile: hooksFile(),
    claudeSettingsArg: claudeSettingsArg()
  }
}

/**
 * The profile as Settings shows it, and the "Use my real setup" switch. The
 * switch is saved for the next launch rather than applied now: hooks, the
 * signal file and every pane's settings were chosen at startup. The default
 * profile always owns the real setup, so it never writes the file.
 */
export function registerProfileIpc(_ctx: IpcCtx): void {
  ipcMain.handle(CH.profileGet, () => info())
  ipcMain.handle(CH.profileSetRealSetup, (_event, on: unknown) => {
    const paths = profilePaths()
    if (typeof on === 'boolean' && profile().test && paths !== null) {
      writeRealSetup(paths.userDataDir, on)
      log.info(`profile: "Use my real setup" ${on ? 'on' : 'off'} from the next launch`)
    }
    return info()
  })
}
