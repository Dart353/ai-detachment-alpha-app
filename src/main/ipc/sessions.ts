import { app, ipcMain } from 'electron'
import { CH } from '../../shared/ipc'
import type { PaneReg } from '../../shared/types'
import { SessionWatcher } from '../sessionWatcher'
import { transcriptReadyForResume } from '../sessionCarry'
import type { IpcCtx } from './index'

/**
 * One watcher for the whole app: it polls every registered pane's transcript and
 * pushes a batch of SessionInfo to the renderer, which blends it with PTY activity.
 */
export function registerSessionsIpc(ctx: IpcCtx): void {
  const watcher = new SessionWatcher((updates) => {
    ctx.send(CH.sessionUpdate, updates)
  })

  ipcMain.on(CH.sessionRegister, (_event, reg: PaneReg) => {
    watcher.register(reg)
  })
  ipcMain.on(CH.sessionUnregister, (_event, { id }: { id: string }) => {
    watcher.unregister(id)
  })
  // does a resumable transcript still exist for this cwd + session id? This query can
  // copy files: in WSL mode an extra account's older session is copied from the default
  // projects folder into the account's own first. The renderer asks before a resume and
  // from its status engine, so the copy itself is async and does not block the main process
  ipcMain.handle(
    CH.sessionTranscriptExists,
    (
      _event,
      { cwd, sessionId, accountId }: { cwd: string; sessionId: string; accountId?: string }
    ) => transcriptReadyForResume(cwd, sessionId, accountId)
  )

  app.on('will-quit', () => watcher.dispose())
}
