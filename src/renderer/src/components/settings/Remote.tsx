import { useEffect, useState, type JSX } from 'react'
import { Monitor, Smartphone } from 'lucide-react'
import { Button, TextInput, Toggle } from '../ui'
import { useApp } from '../../store/app'
import { useRemote } from '../../store/remote'
import { SettingRow } from './SettingRow'
import { useProfile } from '../../hooks/useProfile'
import type { RelayStatus } from '../../../../shared/types'
import './settings.css'

/** "iPhone · Safari" from a User-Agent, or the raw string's start when it is nothing known. */
function describeAgent(ua: string): string {
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : null
  const browser = /CriOS|Chrome/.test(ua)
    ? 'Chrome'
    : /FxiOS|Firefox/.test(ua)
      ? 'Firefox'
      : /Safari/.test(ua)
        ? 'Safari'
        : null
  if (!device && !browser) return ua.slice(0, 40) || 'unknown device'
  return [device, browser].filter(Boolean).join(' · ')
}

/** `"3m"` — how long a phone has been connected. */
function since(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`
}

const STATE_LABEL: Record<RelayStatus['state'], string> = {
  off: 'Off',
  connecting: 'Connecting…',
  connected: 'Connected',
  error: 'Not connected'
}

/**
 * Settings, then Remote: the relay link a phone watches this machine through. The
 * pairing key is fetched only when the user asks to see it and is never kept
 * in a store, so it is on screen exactly as long as the section is.
 */
export default function Remote(): JSX.Element {
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const pushToast = useApp((state) => state.pushToast)

  const [status, setStatus] = useState<RelayStatus>({
    state: 'off',
    hostId: null,
    viewers: 0,
    phones: [],
    keyPersisted: true
  })
  const [key, setKey] = useState<string | null>(null)
  const [url, setUrl] = useState(settings.relay.url)
  const [name, setName] = useState(settings.relay.name)
  const remoteStatus = useRemote((state) => state.status)
  const profile = useProfile()
  // Only a test profile shows the link's refusal here, and only once it has
  // failed, as RemoteView does: the default profile's card stays as it was, and
  // a passing reconnect error never hides the "could not check" note.
  const machinesRefusal = profile?.test && remoteStatus.state === 'error' ? remoteStatus.error : undefined

  useEffect(() => {
    let live = true
    void window.api?.relayStatus().then((value) => {
      if (live) setStatus(value)
    })
    const off = window.api?.onRelayChanged(setStatus)
    return () => {
      live = false
      off?.()
    }
  }, [])

  useEffect(() => setUrl(settings.relay.url), [settings.relay.url])
  useEffect(() => setName(settings.relay.name), [settings.relay.name])

  const relay = settings.relay
  const commitUrl = (value: string): void => {
    const next = value.trim()
    if (next !== relay.url) updateSettings({ relay: { ...relay, url: next } })
  }
  const commitName = (value: string): void => {
    const next = value.trim()
    if (next !== relay.name) updateSettings({ relay: { ...relay, name: next } })
  }

  const reveal = async (): Promise<void> => {
    const value = await window.api?.relayKey()
    if (value) setKey(value)
  }
  const rotate = async (): Promise<void> => {
    const value = await window.api?.rotateRelayKey()
    if (!value) return
    setKey(value)
    pushToast('New pairing key — add this machine on your phone again.')
  }
  const copy = (text: string): void => {
    window.api?.copyText(text)
    pushToast('Copied.')
  }

  const on = status.state === 'connected'

  return (
    <>
      <div className="ada-set-title">Remote</div>
      <div className="ada-set-sub">
        Watch this machine&apos;s panes from your phone. The app connects out to your relay;
        the phone opens the relay&apos;s page and adds this machine with its pairing key.
      </div>

      <div className="ada-set-cards">
        <div className="ada-set-card">
          <div className="ada-set-card-head">
            <span className={`ada-set-dot${on ? ' ada-set-dot--on' : ''}`} />
            <span className="ada-set-card-title">Relay</span>
            <span className="ada-set-item-name" data-testid="relay-state">
              {STATE_LABEL[status.state]}
              {on && status.viewers > 0
                ? ` · ${status.viewers} ${status.viewers === 1 ? 'phone' : 'phones'} watching`
                : ''}
            </span>
            <span className="ada-set-card-spacer" />
            <Toggle
              checked={relay.enabled}
              ariaLabel="Connect to the relay"
              onChange={(checked) => updateSettings({ relay: { ...relay, enabled: checked } })}
            />
          </div>
          {status.error && (
            <div className="ada-set-probe ada-set-warn" data-testid="relay-error">
              {status.error}
            </div>
          )}
          {!status.error && status.note && <div className="ada-set-card-hint">{status.note}</div>}
          <div className="ada-set-rows">
            <SettingRow label="Relay address" description="Where the relay is served, e.g. https://ada.example.com">
              <TextInput
                value={url}
                mono
                size="sm"
                placeholder="https://"
                aria-label="Relay address"
                style={{ width: 260 }}
                onChange={setUrl}
                onEnter={commitUrl}
                onBlur={(event) => commitUrl(event.currentTarget.value)}
              />
            </SettingRow>
            <SettingRow
              label="This machine's name"
              description={
                profile?.test
                  ? 'How the phone labels it. Empty means the hostname with the profile name.'
                  : 'How the phone labels it. Empty means the hostname.'
              }
            >
              <TextInput
                value={name}
                size="sm"
                placeholder="hostname"
                aria-label="Machine name"
                style={{ width: 180 }}
                onChange={setName}
                onEnter={commitName}
                onBlur={(event) => commitName(event.currentTarget.value)}
              />
            </SettingRow>
          </div>
        </div>

        <div className="ada-set-card">
          <div className="ada-set-card-head">
            <span className="ada-set-card-title">Connected phones</span>
            <span className="ada-set-item-name">
              {status.state !== 'connected'
                ? 'Not connected to the relay'
                : status.phones.length === 0
                  ? 'None right now'
                  : `${status.phones.length} connected`}
            </span>
          </div>
          {status.phones.length > 0 && (
            <div className="ada-set-list">
              {status.phones.map((phone) => (
                <div key={phone.id} className="ada-set-item ada-set-item--active">
                  <Smartphone size={16} color="var(--ada-text-dim)" style={{ flex: 'none' }} aria-hidden />
                  <div>
                    <div className="ada-set-item-name">{describeAgent(phone.userAgent)}</div>
                    <div className="ada-set-mono">
                      {phone.address} · connected {since(phone.connectedAt, Date.now())} ago
                      {phone.watching.length > 0
                        ? ` · watching ${phone.watching.length} ${phone.watching.length === 1 ? 'pane' : 'panes'}`
                        : ''}
                    </div>
                  </div>
                  <span className="ada-set-card-spacer" />
                  <Button
                    size="sm"
                    variant="ghost"
                    danger
                    onClick={() => {
                      window.api?.disconnectRelayViewer(phone.id)
                      pushToast('Phone disconnected — it has forgotten this machine.')
                    }}
                  >
                    Disconnect
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="ada-set-card-hint">
            Disconnect drops a phone and makes it forget this machine&apos;s key; anyone who still
            has the key can pair again. To shut out a phone you no longer control, rotate the
            key below.
          </div>
        </div>

        <div className="ada-set-card">
          <div className="ada-set-card-head">
            <span className="ada-set-card-title">Remote machines</span>
            <span className="ada-set-item-name">
              {remoteStatus.machines.length > 0 ? `${remoteStatus.machines.length} paired` : 'None yet'}
            </span>
          </div>
          {machinesRefusal && <div className="ada-set-probe ada-set-warn">{machinesRefusal}</div>}
          {!machinesRefusal && profile?.test && remoteStatus.note && (
            <div className="ada-set-card-hint">{remoteStatus.note}</div>
          )}
          {remoteStatus.machines.length > 0 && (
            <div className="ada-set-list">
              {remoteStatus.machines.map((machine) => (
                <div key={machine.hostId} className="ada-set-item ada-set-item--active">
                  <Monitor size={16} color="var(--ada-text-dim)" style={{ flex: 'none' }} aria-hidden />
                  <div>
                    <div className="ada-set-item-name">{machine.label || machine.name || 'machine'}</div>
                    <div className="ada-set-mono">
                      {machine.hostId.slice(0, 16)}…
                      {machine.name && machine.label && machine.label !== machine.name ? ` (${machine.name})` : ''}
                    </div>
                  </div>
                  {/* Online is not a status: a neutral filled dot, never the working accent. */}
                  <span className={`ada-dot ada-dot--${machine.online ? 'idle' : 'exited'}`} />
                  <span className="ada-set-item-meta">{machine.online ? 'Online' : 'Offline'}</span>
                  <span className="ada-set-card-spacer" />
                  <Button
                    size="sm"
                    variant="ghost"
                    danger
                    onClick={() => window.api?.forgetRemoteMachine(machine.hostId)}
                  >
                    Forget
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="ada-set-card-hint">
            Add a machine with the Add machine row at the top of the Remote view's sidebar. Holding a machine&apos;s key lets this desktop see and type into its panes. Keys are
            stored encrypted here; rotate a key on that machine to shut this desktop out.
            {remoteStatus.keysPersisted === false
              ? ' No OS keychain here, so a pairing is kept in memory: it lasts until relaunch.'
              : ''}
          </div>
        </div>

        <div className="ada-set-card">
          <div className="ada-set-rows">
            <SettingRow
              label="Pairing key"
              description={
                status.keyPersisted
                  ? 'Typed once on the phone; it remembers it. Rotate if a device should lose access.'
                  : 'No OS keychain here, so the key is kept in memory: add this machine on the phone again after each relaunch.'
              }
            >
              {key ? (
                <>
                  <span className="ada-set-mono ada-set-key">{key}</span>
                  <Button size="sm" onClick={() => copy(key)}>
                    Copy
                  </Button>
                </>
              ) : (
                <Button size="sm" onClick={() => void reveal()}>
                  Show
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => void rotate()}>
                Rotate
              </Button>
            </SettingRow>
          </div>
          {status.hostId && (
            <div className="ada-set-card-hint">
              The relay knows this machine as <span className="ada-set-mono">{status.hostId.slice(0, 16)}…</span>,
              a hash of the key. The key itself is never stored on the relay.
            </div>
          )}
        </div>
      </div>
    </>
  )
}
