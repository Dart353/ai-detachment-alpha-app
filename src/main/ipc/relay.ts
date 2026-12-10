import { app, ipcMain, safeStorage } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CH } from '../../shared/ipc'
import { ATTACH_MAX_BYTES, ATTACH_MIME_RE, type Attach, type Feed } from '../../shared/relayProtocol'
import { shellQuote } from '../../shared/shellQuote'
import type { HostSnapshot, RelayScreenReply, RelaySettings, RelayStatus, RelayViewer } from '../../shared/types'
import { probeModels } from '../cliPath'
import { log } from '../log'
import { paneTap } from '../paneTap'
import { isWsl, toHost } from '../platform'
import { labelledName, profile } from '../profile'
import { RelayLink, isKey, mintKey, normalizeRelayUrl } from '../relay'
import { INSTALLED_RELAY_ERROR, readInstalledRelays, relayVerdict } from '../relayGuard'
import { loadRelayKeyCiphertext, loadSettings, saveRelayKeyCiphertext } from '../store'
import type { IpcCtx } from './index'

/**
 * Remote's IPC area: the relay link's lifecycle, the pairing key, and the
 * snapshot the renderer keeps the link fed with.
 *
 * The key lives encrypted on disk (`safeStorage`, like account secrets) and is
 * decrypted once per launch. Where there is no keychain to encrypt with (a WSL
 * or headless Linux box, typically) it is minted per launch and kept in memory
 * only — the phone pairs again after a relaunch, which beats writing it in the
 * clear. It does cross to the renderer — Settings has to show it so the user
 * can type it into the phone — but only on an explicit `relayKey` ask, never
 * as part of settings or status.
 */

let link: RelayLink | null = null
/** paneId → stop streaming it; one entry per pane a phone is watching. */
const watched = new Map<string, () => void>()
let snapshot: HostSnapshot = { workspaces: [], recents: [], updatedAt: 0 }
let status: RelayStatus = { state: 'off', hostId: null, viewers: 0, phones: [], keyPersisted: true }
/** The key when it cannot be persisted; null while it can. */
let sessionKey: string | null = null
/** What `--model` takes here, probed once the link is first opened. */
let models: string[] = []
/** Screen requests out to the renderer, by id, waiting for their reply. */
const screenWaits = new Map<string, (reply: RelayScreenReply | null) => void>()
let screenSeq = 0
/** How long the renderer gets to serialise a screen before the raw tail goes instead. */
const SCREEN_WAIT_MS = 1500
/** Bumped by every `applyRelaySettings`, so an installed-relay check that outlived its call does nothing. */
let applySeq = 0
/** What the installed-relay check had to say for the link now open; folded into every status. */
let relayNote: string | undefined

/**
 * What the desktop's terminal shows for a pane, from the renderer, or null
 * when it does not answer in time (a window that is closed, or busy).
 */
function askRendererForScreen(ctx: IpcCtx, paneId: string): Promise<RelayScreenReply | null> {
  return new Promise((resolve) => {
    const requestId = `s${++screenSeq}`
    const timer = setTimeout(() => {
      screenWaits.delete(requestId)
      resolve(null)
    }, SCREEN_WAIT_MS)
    screenWaits.set(requestId, (reply) => {
      clearTimeout(timer)
      screenWaits.delete(requestId)
      resolve(reply)
    })
    ctx.send(CH.relayScreenRequest, { requestId, paneId })
  })
}

/** Attachments older than this are swept at launch. */
const ATTACH_KEEP_MS = 7 * 24 * 3600_000
const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp'
}

/**
 * Where a phone's pictures land. Panes in WSL mode run inside the distro, so
 * the file goes into the distro's /tmp (written through the share path) and
 * the pane is handed the Linux path; elsewhere it is the OS temp folder. A test
 * profile keeps a folder of its own, so its sweep never touches the installed
 * ADA's pictures.
 */
function attachDir(): { stored: string; host: string } {
  const folder = profile().test ? `ada-attachments-${profile().name}` : 'ada-attachments'
  const stored = isWsl() ? `/tmp/${folder}` : path.join(app.getPath('temp'), folder)
  return { stored, host: toHost(stored) }
}

/**
 * Save a phone's picture and type its path into the pane, followed by a space,
 * exactly as dropping the file on the pane would — the agent reads it as a
 * local file. The name is reduced to a safe stem; the extension comes from the
 * mime type, never from the phone.
 */
function receiveAttachment(attach: Attach): void {
  const ext = ATTACH_MIME_RE.test(attach.mime) ? MIME_EXT[attach.mime] : undefined
  const bytes = attach.data instanceof ArrayBuffer ? Buffer.from(attach.data) : Buffer.from(attach.data as Uint8Array)
  if (!ext || bytes.length === 0 || bytes.length > ATTACH_MAX_BYTES) {
    log.warn(`relay: attachment for ${attach.paneId} refused (${attach.mime}, ${bytes.length} bytes)`)
    return
  }
  if (!paneTap.has(attach.paneId)) {
    log.warn(`relay: attachment for unknown pane ${attach.paneId} dropped`)
    return
  }
  const stem =
    path
      .basename(attach.name)
      .replace(/\.[^.]*$/, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 48) || 'image'
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const file = `${stamp}-${stem}${ext}`
  const dir = attachDir()
  try {
    fs.mkdirSync(dir.host, { recursive: true })
    fs.writeFileSync(path.join(dir.host, file), bytes)
  } catch (err) {
    log.warn(`relay: could not save attachment: ${String(err)}`)
    return
  }
  const stored = isWsl() ? `${dir.stored}/${file}` : path.join(dir.stored, file)
  paneTap.write(attach.paneId, shellQuote(stored) + ' ')
  log.info(`relay: attached ${file} to ${attach.paneId}`)
}

/** Drop pictures nobody will look at again. */
function sweepAttachments(): void {
  const dir = attachDir().host
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  const cutoff = Date.now() - ATTACH_KEEP_MS
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file)
    } catch {
      /* gone already */
    }
  }
}

function keyPersisted(): boolean {
  return safeStorage.isEncryptionAvailable()
}

function readKey(): string {
  if (!keyPersisted()) {
    sessionKey ??= mintKey()
    return sessionKey
  }
  const ciphertext = loadRelayKeyCiphertext()
  if (ciphertext) {
    try {
      const key = safeStorage.decryptString(Buffer.from(ciphertext, 'base64'))
      if (isKey(key)) return key
      log.warn('relay key on disk is malformed, minting a new one')
    } catch (err) {
      log.warn(`relay key unreadable, minting a new one: ${String(err)}`)
    }
  }
  return writeKey(mintKey())
}

function writeKey(key: string): string {
  if (keyPersisted()) {
    saveRelayKeyCiphertext(safeStorage.encryptString(key).toString('base64'))
  } else {
    sessionKey = key
  }
  return key
}

/** The name this machine shows on the phone; a test profile's carries its profile name. */
function machineName(settings: RelaySettings): string {
  return settings.name.trim() || labelledName(os.hostname(), profile().name)
}

function feed(settings: RelaySettings): () => Feed {
  const name = machineName(settings)
  return () => ({ ...snapshot, host: { name, version: app.getVersion(), models } })
}

function setStatus(ctx: IpcCtx, next: Omit<RelayStatus, 'keyPersisted' | 'phones'> & { phones?: RelayViewer[] }): void {
  // The phone list only changes when the relay says so; a link state change
  // keeps it, and a link going away empties it.
  const phones = next.phones ?? (next.state === 'connected' ? status.phones : [])
  status = { ...next, ...(relayNote ? { note: relayNote } : {}), phones, keyPersisted: keyPersisted() }
  ctx.send(CH.relayChanged, status)
}

/**
 * Bring the link in line with the settings: drop it, and open it again if
 * Remote is on. A bad url lands in `status.error` for Settings to show. An
 * isolated test profile first checks the url against the installed ADA's
 * relay and refuses to connect to it.
 */
export function applyRelaySettings(ctx: IpcCtx, settings: RelaySettings): void {
  const seq = ++applySeq
  relayNote = undefined
  link?.close()
  link = null
  for (const off of watched.values()) off()
  watched.clear()
  if (!settings.enabled) {
    setStatus(ctx, { state: 'off', hostId: null, viewers: 0, phones: [] })
    return
  }
  const url = normalizeRelayUrl(settings.url)
  if (!url) {
    setStatus(ctx, {
      state: 'error',
      hostId: null,
      viewers: 0,
      error: 'Enter the relay address, e.g. https://ada.example.com'
    })
    return
  }
  if (!profile().isolated) {
    openLink(ctx, settings, url)
    return
  }
  setStatus(ctx, { state: 'connecting', hostId: null, viewers: 0 })
  void readInstalledRelays()
    .then((installed) => {
      if (seq !== applySeq) return
      const verdict = relayVerdict(url, installed)
      if (verdict.refuse) {
        log.warn(`relay: ${url} is the installed ADA's relay, not connecting from a test profile`)
        setStatus(ctx, { state: 'error', hostId: null, viewers: 0, error: INSTALLED_RELAY_ERROR })
        return
      }
      relayNote = verdict.note
      openLink(ctx, settings, url)
    })
    .catch((err: unknown) => {
      // e.g. the key could not be saved: say so rather than sit at `connecting`.
      log.warn(`relay: could not open the link: ${String(err)}`)
      if (seq !== applySeq) return
      setStatus(ctx, { state: 'error', hostId: null, viewers: 0, error: err instanceof Error ? err.message : String(err) })
    })
}

/** Open the host link to `url`, a normalised relay address this profile may use. */
function openLink(ctx: IpcCtx, settings: RelaySettings, url: string): void {
  const key = readKey()
  log.info(`relay: connecting to ${url}`)
  // The phone's New agent sheet lists this machine's model aliases; they are
  // read once and go out with the next feed after the probe answers.
  if (models.length === 0) {
    void probeModels().then((list) => {
      models = list
      link?.publish()
    })
  }
  link = new RelayLink({
    url,
    key,
    name: machineName(settings),
    version: app.getVersion(),
    feed: feed(settings),
    onChange: (event) => {
      if (event.state === 'connected') log.info(`relay: registered as ${event.hostId.slice(0, 12)}…`)
      else if (event.state === 'error') log.warn(`relay: refused — ${event.error}`)
      setStatus(ctx, {
        state: event.state,
        hostId: event.hostId,
        viewers: event.viewers,
        ...(event.error ? { error: event.error } : {})
      })
    },
    // A phone opened a pane: replay what is on screen, then stream what
    // follows. Every watch gets a screen (a second phone needs its own), but
    // the stream is wired once per pane.
    onWatch: (paneId) => {
      if (!paneTap.has(paneId)) return // not a live pane on this machine
      // The renderer's terminal is the picture the operator sees; its
      // serialisation is a complete frame. The tap's raw tail is the fallback
      // when the renderer cannot answer.
      void askRendererForScreen(ctx, paneId).then((reply) => {
        if (reply && reply.data !== null && reply.cols > 0) {
          link?.sendScreen({ paneId, data: reply.data, cols: reply.cols, rows: reply.rows })
        } else {
          const screen = paneTap.screen(paneId)
          if (screen) link?.sendScreen({ paneId, ...screen })
        }
        if (!watched.has(paneId)) {
          watched.set(paneId, paneTap.listen(paneId, (id, data) => link?.sendOutput(id, data)))
        }
      })
    },
    onUnwatch: (paneId) => {
      watched.get(paneId)?.()
      watched.delete(paneId)
    },
    onInput: ({ paneId, data }) => {
      if (!paneTap.write(paneId, data)) log.warn(`relay: input for unknown pane ${paneId} dropped`)
    },
    onAttach: receiveAttachment,
    // The renderer owns the workspace tree: main only carries the ask across.
    onAddPane: (request) => ctx.send(CH.relayCommand, { type: 'addPane', ...request }),
    onClosePane: ({ paneId }) => ctx.send(CH.relayCommand, { type: 'closePane', paneId }),
    onOpenWorkspace: ({ rootDir }) => ctx.send(CH.relayCommand, { type: 'openWorkspace', rootDir }),
    onViewers: (list) => setStatus(ctx, { ...status, viewers: list.length, phones: list })
  })
}

export function registerRelayIpc(ctx: IpcCtx): void {
  ipcMain.handle(CH.relayStatus, () => status)
  ipcMain.handle(CH.relayKey, () => readKey())

  // A new key means the running link is registered under the old id; reopen
  // it so the two can never disagree.
  ipcMain.handle(CH.relayRotateKey, () => {
    const key = writeKey(mintKey())
    applyRelaySettings(ctx, loadSettings().relay)
    return key
  })

  ipcMain.on(CH.relayScreenReply, (_event, reply: RelayScreenReply) => {
    if (!reply || typeof reply.requestId !== 'string') return
    screenWaits.get(reply.requestId)?.(reply)
  })

  ipcMain.on(CH.relayDisconnectViewer, (_event, viewerId: string) => {
    if (typeof viewerId === 'string' && viewerId) link?.disconnectViewer(viewerId)
  })

  ipcMain.on(CH.relayPublish, (_event, next: HostSnapshot) => {
    if (!next || !Array.isArray(next.workspaces)) return
    snapshot = next
    link?.publish()
  })

  applyRelaySettings(ctx, loadSettings().relay)
  sweepAttachments()
  app.on('will-quit', () => {
    link?.close()
    link = null
  })
}
