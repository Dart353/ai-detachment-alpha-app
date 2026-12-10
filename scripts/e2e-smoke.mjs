/**
 * End-to-end smoke test: launches the built app under a throwaway userData
 * profile and drives it over the Chrome DevTools Protocol.
 *
 * It talks to the app the way the UI does — through the zustand stores, which
 * `main.tsx` exposes as `window.__ada` when main loads the renderer with
 * `?e2e=1` (it only does that when ADA_USER_DATA is set) — rather than by
 * synthesizing clicks at coordinates any layout change would invalidate. The
 * assertions are about the DOM and the PTYs, which is where the regressions
 * this guards against actually show up: a pane respawned by a layout change, a
 * terminal blanked by a reparent, scrollback lost on a workspace switch.
 *
 * Node >= 22, no dependencies: global fetch and global WebSocket only.
 *
 * Run it with `pnpm test:e2e` (which builds first).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptsDir, '..')

// Said plainly, and before anything else runs: the harness drives the app over
// a WebSocket, which Node only has as a global from 22 on. Under an older one
// the first failure is `WebSocket is not defined` at launch, which reads as a
// broken harness rather than the wrong Node.
const NODE_MAJOR = Number(process.versions.node.split('.')[0])
if (NODE_MAJOR < 22) {
  console.error(
    `This harness needs Node >= 22 (global WebSocket); this is ${process.version}.\n` +
      `The repo pins 24 in .nvmrc — \`nvm use\` in the repo root, then run it again.`
  )
  process.exit(1)
}

const DEBUG_PORT = 9234
/** How long a "the app should have done this by now" wait gets. */
const WAIT_MS = 10_000
/** PTY output is the slowest thing here: a shell has to start and echo. */
const PTY_WAIT_MS = 10_000

/** Vars that must NOT reach the child (see the README's ELECTRON_RUN_AS_NODE note). */
const STRIPPED_ENV = [
  'ELECTRON_RUN_AS_NODE',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT'
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A failed assertion, carrying whatever the page said at the time. */
class StepError extends Error {
  constructor(message, state) {
    super(message)
    this.state = state
  }
}

/* === the app under test ===================================================== */

function launchApp(userDataDir) {
  const electron = require('electron')
  const env = { ...process.env, ADA_USER_DATA: userDataDir }
  for (const key of STRIPPED_ENV) delete env[key]
  // --no-sandbox: Electron's sandbox needs privileges a plain WSL/Linux shell
  // does not have. It is a property of THIS harness, never of the app.
  const child = spawn(
    electron,
    ['out/main/index.js', '--no-sandbox', `--remote-debugging-port=${DEBUG_PORT}`],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const output = []
  child.stdout.on('data', (chunk) => output.push(String(chunk)))
  child.stderr.on('data', (chunk) => output.push(String(chunk)))
  child.on('exit', (code) => {
    child.exitedWith = code
  })
  return { child, output }
}

async function waitForPageTarget(child) {
  const deadline = Date.now() + 30_000
  for (;;) {
    if (child.exitedWith !== undefined) {
      throw new Error(`the app exited with code ${child.exitedWith} before opening a window`)
    }
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)
      const targets = await response.json()
      const page = targets.find(
        // The popped-out todo board is a page too; the app is the other one.
        (target) =>
          target.type === 'page' && target.webSocketDebuggerUrl && !target.url.includes('view=todo')
      )
      if (page) return page.webSocketDebuggerUrl
    } catch {
      /* the debugger port is not listening yet */
    }
    if (Date.now() > deadline) throw new Error('no CDP page target appeared within 30s')
    await sleep(200)
  }
}

/* === the CDP client ========================================================= */

async function connect(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP socket failed to open')), {
      once: true
    })
  })

  let nextId = 1
  const pending = new Map()
  /** Everything the page complained about, for the whole run. */
  const consoleErrors = []

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.id) {
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(`${message.error.message} (${waiter.method})`))
      else waiter.resolve(message.result)
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      consoleErrors.push(
        `uncaught: ${details.exception?.description ?? details.text ?? 'unknown exception'}`
      )
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      const text = message.params.args
        .map((arg) => arg.description ?? JSON.stringify(arg.value))
        .join(' ')
      consoleErrors.push(`console.error: ${text}`)
    }
  })

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      socket.send(JSON.stringify({ id, method, params }))
    })

  await send('Runtime.enable')
  await send('Page.enable')

  /** Run an async function body in the page and bring its return value back. */
  const evaluate = async (body) => {
    const result = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`,
      awaitPromise: true,
      returnByValue: true
    })
    if (result.exceptionDetails) {
      const { exception, text } = result.exceptionDetails
      throw new Error(`evaluate threw: ${exception?.description ?? text}`)
    }
    return result.result.value
  }

  return { send, evaluate, consoleErrors, close: () => socket.close() }
}

/* === assertions ============================================================= */

/**
 * Poll an expression that returns `{ ok, ... }` until it is ok. The whole object
 * is what gets printed on failure, so put the diagnosis in it.
 */
async function waitFor(cdp, what, body, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    last = await cdp.evaluate(body)
    if (last && last.ok) return last
    if (Date.now() > deadline) throw new StepError(`timed out waiting for ${what}`, last)
    await sleep(120)
  }
}

/* === the steps ============================================================== */

/**
 * Every step is `[label, fn]`; `fn` gets the shared scratch object so a later
 * step can use ids an earlier one found.
 */
function buildSteps(cdp, dirs) {
  const json = JSON.stringify
  const store = 'window.__ada.useApp.getState()'

  return [
    [
      'first run is showing',
      async () => {
        await waitFor(
          cdp,
          'the renderer to hydrate',
          `const ada = window.__ada
           if (!ada) return { ok: false, why: 'window.__ada is missing — was ?e2e=1 applied?' }
           const state = ada.useApp.getState()
           return { ok: state.hydrated && state.view === 'firstRun', view: state.view, hydrated: state.hydrated }`,
          20_000
        )
      }
    ],
    [
      'openWorkspace shows the grid',
      async (scratch) => {
        const result = await cdp.evaluate(
          `${store}.openWorkspace(${json(dirs.projectA)})
           const state = window.__ada.useApp.getState()
           return { ok: state.view === 'grid' && state.workspaces.length === 1,
                    view: state.view,
                    count: state.workspaces.length,
                    wsId: state.workspaces[0]?.id ?? null }`
        )
        if (!result.ok) throw new StepError('opening a folder did not produce one grid', result)
        scratch.wsA = result.wsId
      }
    ],
    [
      'a terminal pane spawns and prints a prompt',
      async (scratch) => {
        scratch.paneOne = await cdp.evaluate(
          `return ${store}.addPane(${json(scratch.wsA)}, { kind: 'terminal', name: 'smoke' })`
        )
        await waitFor(
          cdp,
          'the xterm element',
          `const pane = document.querySelector('[data-pane-id="' + ${json(scratch.paneOne)} + '"]')
           return { ok: !!pane?.querySelector('.xterm'), pane: !!pane }`
        )
        await waitFor(
          cdp,
          'the shell prompt',
          `const rows = document.querySelector('[data-pane-id="' + ${json(
            scratch.paneOne
          )} + '"] .xterm-rows')
           const text = (rows?.innerText ?? '').trim()
           return { ok: text.length > 0, text }`,
          PTY_WAIT_MS
        )
      }
    ],
    [
      'the PTY runs what is typed into it',
      async (scratch) => {
        await cdp.evaluate(
          `window.api.writePty(${json(scratch.paneOne)}, 'echo ada-ok-$((6*7))\\r')
           return true`
        )
        await waitFor(
          cdp,
          'the command output',
          `const rows = document.querySelector('[data-pane-id="' + ${json(
            scratch.paneOne
          )} + '"] .xterm-rows')
           const text = rows?.innerText ?? ''
           return { ok: text.includes('ada-ok-42'), tail: text.slice(-400) }`,
          PTY_WAIT_MS
        )
      }
    ],
    [
      'layout presets never respawn or reparent a pane',
      async (scratch) => {
        scratch.paneTwo = await cdp.evaluate(
          `return ${store}.addPane(${json(scratch.wsA)}, { kind: 'terminal', name: 'second' })`
        )
        await waitFor(
          cdp,
          'the second pane to mount',
          `return { ok: !!document.querySelector('[data-pane-id="' + ${json(
            scratch.paneTwo
          )} + '"] .xterm') }`
        )
        const marked = await cdp.evaluate(
          `const ids = ${json([scratch.paneOne, scratch.paneTwo])}
           const marked = ids.map((id) => {
             const el = document.querySelector('[data-pane-id="' + id + '"]')
             if (el) el.__mark = 1
             return !!el
           })
           return { ok: marked.every(Boolean), marked }`
        )
        if (!marked.ok) throw new StepError('could not mark both pane elements', marked)

        for (const preset of ['cols-2', 'rows-2']) {
          await cdp.evaluate(
            `${store}.applyPreset(${json(scratch.wsA)}, ${json(preset)})
             return true`
          )
          await sleep(250)
          const after = await cdp.evaluate(
            `const ids = ${json([scratch.paneOne, scratch.paneTwo])}
             const els = ids.map((id) => document.querySelector('[data-pane-id="' + id + '"]'))
             const rows = document.querySelector('[data-pane-id="' + ids[0] + '"] .xterm-rows')
             return {
               ok: els.every((el) => el && el.__mark === 1) && (rows?.innerText ?? '').includes('ada-ok-42'),
               present: els.map((el) => !!el),
               marks: els.map((el) => el?.__mark ?? null),
               keptText: (rows?.innerText ?? '').includes('ada-ok-42')
             }`
          )
          if (!after.ok) throw new StepError(`preset ${preset} disturbed the panes`, after)
        }
      }
    ],
    [
      'reordering panes in the sidebar never moves a terminal',
      async (scratch) => {
        const ids = [scratch.paneOne, scratch.paneTwo]
        await cdp.evaluate(`${store}.reorderPanes(${json(scratch.wsA)}, 1, 0)
                            return true`)
        await sleep(250)
        // A keyed React reorder MOVES nodes (the __mark would survive that), so
        // the proof is the slots' document order, which must not follow the store.
        const after = await cdp.evaluate(
          `const ids = ${json(ids)}
           const order = window.__ada.useApp.getState().workspaces
             .find((ws) => ws.id === ${json(scratch.wsA)}).panes.map((pane) => pane.id)
           const els = ids.map((id) => document.querySelector('[data-pane-id="' + id + '"]'))
           const slotOrder = els[0] && els[1]
             ? !!(els[0].compareDocumentPosition(els[1]) & Node.DOCUMENT_POSITION_FOLLOWING)
             : false
           const rows = els[0]?.querySelector('.xterm-rows')
           const keptText = (rows?.innerText ?? '').includes('ada-ok-42')
           return {
             ok: order[0] === ids[1] && slotOrder && els.every((el) => el?.__mark === 1) && keptText,
             order, slotOrder, keptText, marks: els.map((el) => el?.__mark ?? null)
           }`
        )
        if (!after.ok) throw new StepError('a pane reorder disturbed the grid', after)
        await cdp.evaluate(`${store}.reorderPanes(${json(scratch.wsA)}, 1, 0)
                            return true`)
      }
    ],
    [
      'every terminal row and column fits inside its pane body',
      async (scratch) => {
        // The fit must size the grid to the body's CONTENT box: a grid sized to
        // the padded box hangs its last row (and its last columns) off the edge,
        // where overflow:hidden clips them — the shell prompt goes missing.
        await sleep(250)
        const fits = await cdp.evaluate(
          `const ids = ${json([scratch.paneOne, scratch.paneTwo])}
           const panes = ids.map((id) => {
             const body = document.querySelector('[data-pane-id="' + id + '"] .ada-pane-body')
             const screen = body?.querySelector('.xterm-screen')
             if (!body || !screen) return { id, missing: true }
             const box = body.getBoundingClientRect()
             const style = getComputedStyle(body)
             const contentBottom = box.bottom - parseFloat(style.paddingBottom)
             const contentRight = box.right - parseFloat(style.paddingRight)
             const grid = screen.getBoundingClientRect()
             return {
               id,
               overflowBottom: Math.round(grid.bottom - contentBottom),
               overflowRight: Math.round(grid.right - contentRight)
             }
           })
           return {
             ok: panes.every((p) => !p.missing && p.overflowBottom <= 0 && p.overflowRight <= 0),
             panes
           }`
        )
        if (!fits.ok) throw new StepError('a terminal grid overflows its pane body', fits)
      }
    ],
    [
      'maximize covers the canvas without unmounting the others',
      async (scratch) => {
        await cdp.evaluate(`${store}.toggleMaximize(${json(scratch.paneOne)})
                            return true`)
        const maximized = await waitFor(
          cdp,
          'the maximized geometry',
          `const first = document.querySelector('[data-pane-id="' + ${json(scratch.paneOne)} + '"]')
           const second = document.querySelector('[data-pane-id="' + ${json(scratch.paneTwo)} + '"]')
           if (!first || !second) return { ok: false, first: !!first, second: !!second }
           const grid = first.closest('.ada-grid')
           const gridBox = grid.getBoundingClientRect()
           const firstBox = first.getBoundingClientRect()
           const fills =
             Math.abs(firstBox.width - gridBox.width) < 16 && Math.abs(firstBox.height - gridBox.height) < 16
           const hidden = getComputedStyle(second).visibility === 'hidden'
           return { ok: fills && hidden && second.isConnected, fills, hidden, stillMounted: second.isConnected }`
        )
        if (!maximized.ok) throw new StepError('maximize did not behave', maximized)
        await cdp.evaluate(`${store}.toggleMaximize(${json(scratch.paneOne)})
                            return true`)
        await waitFor(
          cdp,
          'the restored geometry',
          `const second = document.querySelector('[data-pane-id="' + ${json(scratch.paneTwo)} + '"]')
           return { ok: !!second && getComputedStyle(second).visibility !== 'hidden' }`
        )
      }
    ],
    [
      'the sidebar tracks a pane rename',
      async (scratch) => {
        const before = await cdp.evaluate(
          `const names = [...document.querySelectorAll('.ada-sb-pane-name')].map((el) => el.textContent)
           return { ok: names.includes('smoke'), names }`
        )
        if (!before.ok) throw new StepError('the sidebar is not listing the pane', before)
        await cdp.evaluate(
          `${store}.renamePane(${json(scratch.paneOne)}, 'renamed')
           return true`
        )
        await waitFor(
          cdp,
          'the rename to reach sidebar and header',
          `const names = [...document.querySelectorAll('.ada-sb-pane-name')].map((el) => el.textContent)
           const header = document.querySelector('[data-pane-id="' + ${json(
             scratch.paneOne
           )} + '"] .ada-pane-name')
           return { ok: names.includes('renamed') && header?.textContent === 'renamed',
                    names, header: header?.textContent ?? null }`
        )
      }
    ],
    [
      'scrollback survives a workspace switch',
      async (scratch) => {
        const opened = await cdp.evaluate(
          `${store}.openWorkspace(${json(dirs.projectB)})
           const state = window.__ada.useApp.getState()
           return { ok: state.workspaces.length === 2, count: state.workspaces.length,
                    active: state.activeWorkspaceId }`
        )
        if (!opened.ok) throw new StepError('the second workspace did not open', opened)
        scratch.wsB = opened.active
        await sleep(300)
        await cdp.evaluate(`${store}.selectWorkspace(${json(scratch.wsA)})
                            return true`)
        await waitFor(
          cdp,
          'the first pane to still hold its output',
          `const rows = document.querySelector('[data-pane-id="' + ${json(
            scratch.paneOne
          )} + '"] .xterm-rows')
           const text = rows?.innerText ?? ''
           return { ok: text.includes('ada-ok-42'), tail: text.slice(-200) }`
        )
      }
    ],
    [
      'state survives a reload',
      async (scratch) => {
        // Longer than the persistence debounce, so the last rename is on disk.
        await sleep(1000)
        const before = await cdp.evaluate(
          `const state = window.__ada.useApp.getState()
           return JSON.stringify(state.workspaces.map((ws) => ({
             id: ws.id, rootDir: ws.rootDir, layout: ws.layout,
             panes: ws.panes.map((pane) => ({ id: pane.id, name: pane.name, kind: pane.kind }))
           })))`
        )
        await cdp.send('Page.reload')
        await waitFor(
          cdp,
          'the reloaded renderer to hydrate',
          `const ada = window.__ada
           if (!ada) return { ok: false, why: 'window.__ada is missing after reload' }
           const state = ada.useApp.getState()
           return { ok: state.hydrated && state.view === 'grid', hydrated: state.hydrated, view: state.view }`,
          20_000
        )
        const after = await cdp.evaluate(
          `const state = window.__ada.useApp.getState()
           const names = state.workspaces.flatMap((ws) => ws.panes.map((pane) => pane.name))
           return {
             count: state.workspaces.length,
             names,
             shape: JSON.stringify(state.workspaces.map((ws) => ({
               id: ws.id, rootDir: ws.rootDir, layout: ws.layout,
               panes: ws.panes.map((pane) => ({ id: pane.id, name: pane.name, kind: pane.kind }))
             })))
           }`
        )
        if (after.count !== 2) throw new StepError('the reload lost a workspace', after)
        if (!after.names.includes('renamed')) throw new StepError('the reload lost the rename', after)
        if (after.shape !== before) {
          throw new StepError('the layout changed across the reload', { before, after: after.shape })
        }
      }
    ],
    [
      'closing a workspace archives it, reopening offers a restore',
      async (scratch) => {
        await cdp.evaluate(`${store}.closeWorkspace(${json(scratch.wsA)})
                            return true`)
        await sleep(300)
        await cdp.evaluate(`${store}.openWorkspace(${json(dirs.projectA)})
                            return true`)
        await waitFor(
          cdp,
          'the restore dialog',
          `const state = window.__ada.useApp.getState()
           const dialog = document.querySelector('.ada-restore')
           return { ok: !!state.pendingRestore && !!dialog && dialog.innerText.includes('Restore'),
                    pending: !!state.pendingRestore, dialog: !!dialog }`
        )
        await cdp.evaluate(`${store}.confirmRestore('restore')
                            return true`)
        const restored = await waitFor(
          cdp,
          'the restored workspace',
          `const state = window.__ada.useApp.getState()
           const ws = state.workspaces.find((candidate) => candidate.rootDir === ${json(
             dirs.projectA
           )})
           const names = ws ? ws.panes.map((pane) => pane.name) : []
           return { ok: !!ws && names.includes('renamed'), names, wsId: ws?.id ?? null }`
        )
        scratch.wsA = restored.wsId
        // The restored panes are new DOM nodes; everything after this addresses
        // them by the ids the restore produced.
        const ids = await waitFor(
          cdp,
          'the restored panes to mount',
          `const state = window.__ada.useApp.getState()
           const ws = state.workspaces.find((candidate) => candidate.id === ${json(
             restored.wsId
           )})
           const renamed = ws?.panes.find((pane) => pane.name === 'renamed')
           const mounted = renamed
             ? !!document.querySelector('[data-pane-id="' + renamed.id + '"] .xterm')
             : false
           return { ok: mounted, paneId: renamed?.id ?? null }`
        )
        scratch.paneOne = ids.paneId
      }
    ],
    [
      'the explorer lists the workspace folder',
      async (scratch) => {
        await cdp.evaluate(
          `${store}.setExplorer(${json(scratch.wsA)}, { open: true })
           return true`
        )
        await waitFor(
          cdp,
          'the explorer to list the seeded file',
          `const panel = document.querySelector('.ada-explorer')
           const text = panel?.innerText ?? ''
           return { ok: text.includes('smoke-file.txt'), text: text.slice(0, 400) }`
        )
      }
    ],
    [
      'the explorer renames a file, and a viewer reloads when it changes on disk',
      async (scratch) => {
        const from = path.join(dirs.projectA, 'rename-me.txt')
        const to = path.join(dirs.projectA, 'renamed.txt')
        await writeFile(from, 'before\n')
        const renamed = await cdp.evaluate(
          `return await window.api.renamePath(${json(from)}, 'renamed.txt')`
        )
        if (!renamed?.ok) throw new StepError('renamePath did not rename the file', renamed)
        const onDisk = await readFile(to, 'utf8').catch(() => null)
        if (onDisk !== 'before\n') throw new StepError('the renamed file is not on disk', { onDisk })

        scratch.viewerPane = await cdp.evaluate(
          `return ${store}.addPane(${json(scratch.wsA)}, { kind: 'viewer', filePath: ${json(to)} })`
        )
        const body = `document.querySelector('[data-pane-id="' + ${json(scratch.viewerPane)} + '"]')?.innerText ?? ''`
        await waitFor(cdp, 'the viewer to show the file', `const text = ${body}
           return { ok: text.includes('before'), text: text.slice(0, 200) }`)
        // Let the watcher arm before the edit it has to notice.
        await sleep(300)
        await writeFile(to, 'after an agent edit\n')
        await waitFor(cdp, 'the viewer to reload the edit', `const text = ${body}
           return { ok: text.includes('after an agent edit'), text: text.slice(0, 200) }`)
        await cdp.evaluate(`${store}.closePane(${json(scratch.viewerPane)})
                            return true`)
      }
    ],
    [
      'an HTML file renders sandboxed, shows its relative images, and has no network',
      async (scratch) => {
        await mkdir(path.join(dirs.projectA, '.workbench'), { recursive: true })
        await writeFile(path.join(dirs.projectA, '.workbench', 'dot.png'), PNG_1X1)
        // The page reports back what it could do: the image's width (0 if the
        // relative path did not resolve) and whether the CSP stopped a fetch.
        const page = (marker) => `<!doctype html><html><head><title>p</title></head><body>
          <h1>${marker}</h1><img id="i" src=".workbench/dot.png">
          <script>
            var blocked = false
            document.addEventListener('securitypolicyviolation', function () { blocked = true })
            addEventListener('load', function () {
              fetch('https://example.invalid/x').catch(function () {}).finally(function () {
                setTimeout(function () {
                  parent.postMessage({ smoke: ${json(marker)}, img: document.getElementById('i').naturalWidth, blocked: blocked }, '*')
                }, 50)
              })
            })
          </script></body></html>`
        const file = path.join(dirs.projectA, 'page.html')
        await writeFile(file, page('first'))
        await cdp.evaluate(`window.__smokeFrames = []
           window.addEventListener('message', (e) => { if (e.data && e.data.smoke) window.__smokeFrames.push(e.data) })
           return true`)
        scratch.pagePane = await cdp.evaluate(
          `return ${store}.addPane(${json(scratch.wsA)}, { kind: 'viewer', filePath: ${json(file)} })`
        )
        const report = (marker) => `const hit = window.__smokeFrames.find((m) => m.smoke === ${json(marker)})
           const frame = document.querySelector('[data-pane-id="' + ${json(scratch.pagePane)} + '"] iframe')
           let reachable = null
           try { reachable = frame ? frame.contentDocument !== null : null } catch { reachable = false }
           return { ok: !!hit && hit.img === 1 && hit.blocked === true && reachable === false,
                    hit: hit ?? null, sandbox: frame?.getAttribute('sandbox') ?? null, reachable,
                    frames: window.__smokeFrames }`
        await waitFor(cdp, 'the page to render and report', report('first'))

        // An agent rewrites the page: the frame swaps documents in place.
        await sleep(300)
        await writeFile(file, page('second'))
        await waitFor(cdp, 'the rewritten page to render', report('second'))
        await cdp.evaluate(`${store}.closePane(${json(scratch.pagePane)})
                            return true`)
      }
    ],
    [
      'setting up a workbench writes it, opens it, and a waiting task lights the workspace',
      async (scratch) => {
        const root = dirs.projectA
        const run = spawnSync('git', ['init', '-q'], { cwd: root })
        if (run.status !== 0) throw new StepError('git init failed', { stderr: String(run.stderr) })

        const before = await cdp.evaluate(`return await window.api.workbenchState(${json(root)})`)
        if (before.rules !== 'missing' || before.page || before.excluded !== false) {
          throw new StepError('a fresh folder already looked set up', before)
        }

        // The dialog, clicked the way a person would.
        await cdp.evaluate(`${store}.askWorkbenchSetup(${json(scratch.wsA)})
                            return true`)
        await waitFor(
          cdp,
          'the setup dialog to be ready',
          `const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Set up workbench')
           return { ok: !!button && !button.disabled, found: !!button }`
        )
        await cdp.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Set up workbench').click()
                            return true`)

        const workbench = path.join(root, 'workbench.html')
        const pane = await waitFor(
          cdp,
          'the workbench pane to open on the page',
          `const ws = ${store}.workspaces.find((w) => w.id === ${json(scratch.wsA)})
           const pane = ws.panes.find((p) => p.filePath === ${json(workbench)})
           const page = window.__ada.useRuntime.getState().workbench[${json(root)}]
           return { ok: !!pane && !!page?.exists && page.sections.length === 0,
                    paneId: pane?.id ?? null, page: page ?? null }`
        )
        scratch.workbenchPane = pane.paneId

        const exclude = await readFile(path.join(root, '.git', 'info', 'exclude'), 'utf8')
        for (const pattern of ['/workbench.html', '/.workbench/', '/.claude/rules/ada-workbench.md']) {
          if (!exclude.split('\n').includes(pattern)) throw new StepError(`exclude lacks ${pattern}`, { exclude })
        }
        const rule = await readFile(path.join(root, '.claude', 'rules', 'ada-workbench.md'), 'utf8')
        if (!rule.startsWith('<!-- ada:workbench v')) throw new StepError('the rule has no marker', rule.slice(0, 80))
        const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout
        if (/workbench|ada-workbench/.test(status)) throw new StepError('git still sees the workbench', { status })

        // An agent asks a question on the page.
        const section = (state, question) =>
          `<section data-agent="claude: smoke" data-status="${state}"><h2>Smoke task</h2>` +
          `<p class="question">${question}</p></section>`
        await writeFile(workbench, `<!doctype html><html><head></head><body>${section('needs-input', 'Left or right?')}</body></html>`)
        await waitFor(
          cdp,
          'the waiting task to light the workspace',
          `const page = window.__ada.useRuntime.getState().workbench[${json(root)}]
           const badge = document.querySelector('.ada-sb-ws .ada-wb-badge')?.textContent ?? null
           const pill = window.__ada.useRuntime.getState().status[${json(scratch.workbenchPane)}] ?? null
           return { ok: page?.sections[0]?.question === 'Left or right?' && badge === '1 needs you' && pill === 'attention',
                    question: page?.sections[0]?.question ?? null, badge, pill }`
        )

        // It finishes: the badge goes, and the pane settles.
        await writeFile(workbench, `<!doctype html><html><head></head><body>${section('done', 'None.')}</body></html>`)
        await waitFor(
          cdp,
          'the finished task to clear the badge',
          `const badge = document.querySelector('.ada-sb-ws .ada-wb-badge')
           const pill = window.__ada.useRuntime.getState().status[${json(scratch.workbenchPane)}] ?? null
           return { ok: !badge && pill === 'idle', badge: !!badge, pill }`
        )
        await cdp.evaluate(`${store}.closePane(${json(scratch.workbenchPane)})
                            return true`)
      }
    ],
    [
      'each agent has its own workbench: its page is drawn as the plan, the captures and a comment box',
      async (scratch) => {
        const root = dirs.projectA
        // Any pane's id will do for whose page this is; a terminal stands in for the agent.
        const owner = await cdp.evaluate(`return ${store}.addPane(${json(scratch.wsA)}, { kind: 'terminal', name: 'Agent A' })`)
        await mkdir(path.join(root, '.workbench'), { recursive: true })
        await writeFile(path.join(root, '.workbench', 'dot.png'), PNG_1X1)
        await writeFile(
          path.join(root, '.workbench', `${owner}.html`),
          `<!doctype html><html><head></head><body>
           <section data-agent="claude: settings" data-status="working"><h2>Build the settings page</h2>
           <div class="now"><strong>Right now</strong><br>Writing tests.</div>
           <ul class="progress"><li data-state="done">Layout</li><li data-state="working">Tests</li><li data-state="queued">Keyboard pass</li></ul>
           <img src="dot.png" alt="Settings so far">
           <p class="question">None.</p></section></body></html>`
        )
        const pane = await cdp.evaluate(`return ${store}.openAgentWorkbench(${json(owner)})`)
        await waitFor(
          cdp,
          'the agent workbench to draw its task',
          `const view = document.querySelector(${json(`[data-pane-id="${pane}"] .ada-wb`)})
           const img = view?.querySelector('.ada-wb-shot img')
           const steps = [...(view?.querySelectorAll('.ada-wb-step') ?? [])].map((el) => el.textContent)
           return { ok: view?.querySelector('.ada-wb-title')?.textContent === 'Build the settings page'
                        && steps.length === 3 && !!img && img.naturalWidth === 1,
                    title: view?.querySelector('.ada-wb-title')?.textContent ?? null, steps,
                    img: img ? img.naturalWidth : null }`
        )
        // Clicking a step aims the comment box at it.
        await cdp.evaluate(`document.querySelector(${json(`[data-pane-id="${pane}"] .ada-wb-step.is-working`)}).click()
                            return true`)
        await waitFor(
          cdp,
          'the comment box to name the clicked step',
          `const chip = document.querySelector(${json(`[data-pane-id="${pane}"] .ada-wb-target`)})?.textContent ?? null
           return { ok: !!chip && chip.includes('step "Tests"'), chip }`
        )
        // The workspace's own workbench lists it too, under whose pane it is.
        const all = await cdp.evaluate(`return ${store}.openWorkbench(${json(scratch.wsA)})`)
        await waitFor(
          cdp,
          'the workspace workbench to list the agent task',
          `const rows = [...document.querySelectorAll(${json(`[data-pane-id="${all}"] .ada-wb-row`)})].map((el) => el.textContent)
           return { ok: rows.some((row) => row.includes('Build the settings page') && row.includes('Agent A')), rows }`
        )
        // Its pane closed, the task is nobody's: it leaves the list.
        await cdp.evaluate(`${store}.closePane(${json(owner)})
                            return true`)
        await waitFor(
          cdp,
          'the closed agent task to leave the workspace workbench',
          `const view = document.querySelector(${json(`[data-pane-id="${all}"] .ada-wb`)})
           return { ok: !!view && !view.textContent.includes('Build the settings page'), text: view?.textContent.slice(0, 200) ?? null }`
        )
        await cdp.evaluate(`${store}.closePane(${json(pane)})
                            ${store}.closePane(${json(all)})
                            return true`)
      }
    ],
    [
      'an empty zone can be closed from its own menu',
      async () => {
        // The workspace ON SCREEN, which an earlier step closed and reopened —
        // a reopened workspace is a new one, so the id from before is stale and
        // its grid is hidden behind the live one.
        const active = `window.__ada.useApp.getState().activeWorkspaceId`
        // Four zones, two panes: the two empty ones are what the menu is for.
        await cdp.evaluate(`${store}.applyPreset(${active}, 'grid-2x2')
           return true`)
        await sleep(300)
        const before = await cdp.evaluate(
          `const state = window.__ada.useApp.getState()
           const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId)
           return { zones: ws.layout.zones.length, panes: ws.panes.length,
                    empties: document.querySelectorAll('.ada-app-grid:not(.ada-app-grid--hidden) .ada-empty-zone').length }`
        )
        if (before.zones !== 4 || before.empties < 1) {
          throw new StepError('the preset did not leave an empty zone to close', before)
        }

        const closed = await cdp.evaluate(
          `const tile = document.querySelector('.ada-app-grid:not(.ada-app-grid--hidden) .ada-empty-zone')
           if (!tile) return { ok: false, items: [], why: 'no empty zone on the visible grid' }
           tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))
           await new Promise((resolve) => setTimeout(resolve, 150))
           const entries = [...document.querySelectorAll('.ada-menu-item')]
           const row = entries.find((el) => el.textContent.trim() === 'Close zone')
           if (!row) return { ok: false, items: entries.map((el) => el.textContent.trim()) }
           row.click()
           await new Promise((resolve) => setTimeout(resolve, 250))
           const state = window.__ada.useApp.getState()
           const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId)
           return { ok: true, zones: ws.layout.zones.length, panes: ws.panes.length }`
        )
        if (!closed.ok) throw new StepError('the empty zone menu offered no Close zone', closed)
        // One zone fewer, and not one pane disturbed: closing a zone is a
        // layout edit, never a kill.
        if (closed.zones !== before.zones - 1 || closed.panes !== before.panes) {
          throw new StepError('closing the zone changed the wrong thing', { before, closed })
        }

        // Put the canvas back for the steps that follow.
        await cdp.evaluate(`${store}.applyPreset(${active}, 'cols-2')
           return true`)
        await sleep(250)
      }
    ],
    [
      'the skills list finds a workspace skill and reads its description',
      async (scratch) => {
        const skills = await cdp.evaluate(
          `return window.api.listSkills([${json(dirs.projectA)}])`
        )
        const mine = Array.isArray(skills)
          ? skills.find((skill) => skill.name === 'smoke-skill')
          : null
        if (!mine) {
          throw new StepError('the workspace skill was not listed', {
            count: Array.isArray(skills) ? skills.length : null,
            names: Array.isArray(skills) ? skills.slice(0, 8).map((s) => s.name) : null
          })
        }
        // The folded `description: >` must come back as one line, which is the
        // whole reason the list is readable.
        if (mine.source !== 'project' || mine.description !== 'Folded over two lines.') {
          throw new StepError('the workspace skill was listed wrongly', mine)
        }
      }
    ],
    [
      'hiding the workspace tabs leaves the rest of the title bar in place',
      async () => {
        const rightOf = `const bar = document.querySelector('.ada-titlebar')
           const controls = bar?.querySelector('.ada-usage-pill, .ada-titlebar-wide')
           return {
             tabs: !!bar?.querySelector('.ada-ws-tabs'),
             barWidth: Math.round(bar?.getBoundingClientRect().width ?? 0),
             controlsRight: Math.round(controls?.getBoundingClientRect().right ?? 0)
           }`
        const shown = await cdp.evaluate(rightOf)
        if (!shown.tabs) throw new StepError('the tabs are missing before the setting is touched', shown)

        await cdp.evaluate(`${store}.updateSettings({ showWorkspaceTabs: false })
           return true`)
        await sleep(200)
        const hidden = await cdp.evaluate(rightOf)
        // The strip carried flex:1, so without a stand-in everything to its
        // right would slide left and land on the logo.
        const held = Math.abs(hidden.controlsRight - shown.controlsRight) <= 2
        if (hidden.tabs || !held) {
          throw new StepError('hiding the tabs did not leave the bar intact', { shown, hidden })
        }

        await cdp.evaluate(`${store}.updateSettings({ showWorkspaceTabs: true })
           return true`)
        await sleep(200)
        const restored = await cdp.evaluate(rightOf)
        if (!restored.tabs) throw new StepError('the tabs did not come back', restored)
      }
    ],
    [
      'the updater answers, and says an unpacked build cannot update itself',
      async () => {
        // The whole update path in one call: preload → CH.updateGet → main's
        // updater. The smoke app runs unpacked, which is exactly the case that
        // must report `unsupported` instead of trying to reach GitHub.
        const status = await cdp.evaluate(`return window.api.getUpdateStatus()`)
        const ok =
          status &&
          status.stage === 'unsupported' &&
          typeof status.error === 'string' &&
          status.percent === 0
        if (!ok) throw new StepError('the update status is not the unpacked one', status)

        // Checking again must stay `unsupported` rather than throwing across IPC.
        const rechecked = await cdp.evaluate(`return window.api.checkForUpdate()`)
        if (!rechecked || rechecked.stage !== 'unsupported') {
          throw new StepError('checking on an unpacked build did not stay unsupported', rechecked)
        }
      }
    ],
    [
      'settings and back leave the terminal untouched',
      async (scratch) => {
        await cdp.evaluate(
          `const el = document.querySelector('[data-pane-id="' + ${json(scratch.paneOne)} + '"]')
           if (el) el.__mark = 2
           ${store}.setView('settings')
           return true`
        )
        await waitFor(
          cdp,
          'the settings view',
          `const state = window.__ada.useApp.getState()
           return { ok: state.view === 'settings' && document.body.innerText.includes('Accounts'),
                    view: state.view }`
        )
        await cdp.evaluate(`${store}.setView('grid')
                            return true`)
        const back = await waitFor(
          cdp,
          'the grid to come back',
          `const el = document.querySelector('[data-pane-id="' + ${json(scratch.paneOne)} + '"]')
           return { ok: !!el && el.__mark === 2, present: !!el, mark: el?.__mark ?? null }`
        )
        if (!back.ok) throw new StepError('the terminal was remounted by the detour', back)
      }
    ],
    [
      'the todo board docks, takes todos and checklists, and keeps them across a reload',
      async (scratch) => {
        const todos = 'window.__ada.todos.getState()'
        await waitFor(
          cdp,
          'the todo store to hydrate',
          `return { ok: !!window.__ada.todos?.getState().hydrated }`
        )
        await cdp.evaluate(`${todos}.setBoard({ docked: true })`)
        await waitFor(
          cdp,
          'the docked board',
          `return { ok: !!document.querySelector('.ada-todo--docked') }`
        )
        const added = await cdp.evaluate(
          `const store = window.__ada.todos
           store.getState().add('Review the relay PR @ada-smoke')
           const listId = store.getState().add('Ship the board', true)
           store.getState().addSub(listId, 'Design')
           store.getState().addSub(listId, 'Build')
           const list = store.getState().items.find((item) => item.id === listId)
           store.getState().toggleSub(listId, list.items[0].id)
           return { listId, items: store.getState().items }`
        )
        scratch.todoList = added.listId
        await waitFor(
          cdp,
          'both todos on the board, the tag as a chip',
          `const rows = document.querySelectorAll('.ada-todo--docked .ada-todo-row')
           const chip = document.querySelector('.ada-todo--docked .ada-todo-chip--ws')?.textContent
           const progress = document.querySelector('.ada-todo--docked .ada-todo-progress')?.textContent
           return { ok: rows.length === 2 && chip === 'ada-smoke' && progress?.startsWith('1/2'), rows: rows.length, chip, progress }`
        )
        const shape = (items) =>
          JSON.stringify(items.map(({ id, title, done, workspace, items: lines }) => ({ id, title, done, workspace, lines })))
        await cdp.send('Page.reload')
        await waitFor(
          cdp,
          'the todos after the reload',
          `const store = window.__ada?.todos?.getState()
           return { ok: !!store?.hydrated && store.items.length === 2, count: store?.items.length }`,
          20_000
        )
        const after = await cdp.evaluate(`return ${todos}.items`)
        if (shape(after) !== shape(added.items)) {
          throw new StepError('the todos changed across the reload', { before: added.items, after })
        }
        await waitFor(
          cdp,
          'the app grid after the reload',
          `const state = window.__ada.useApp.getState()
           return { ok: state.hydrated && state.view === 'grid', view: state.view }`,
          20_000
        )
      }
    ],
    [
      'the todo board pops out into its own window, and both windows stay in step',
      async (scratch) => {
        const findBoardTarget = async () => {
          const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)
          const targets = await response.json()
          return targets.find((target) => target.type === 'page' && target.url.includes('view=todo'))
        }
        await cdp.evaluate(`window.__ada.todos.getState().setBoard({ poppedOut: true })`)
        let target = null
        const deadline = Date.now() + WAIT_MS
        while (!target) {
          target = await findBoardTarget()
          if (target) break
          if (Date.now() > deadline) throw new StepError('no popped-out board window appeared', null)
          await sleep(150)
        }
        const board = await connect(target.webSocketDebuggerUrl)
        try {
          await waitFor(
            board,
            'the popped-out board to load the list',
            `const store = window.__ada?.todos?.getState()
             return { ok: !!store?.hydrated && store.items.length === 2 && !!document.querySelector('.ada-todo--window'),
                      count: store?.items.length }`,
            20_000
          )
          await waitFor(
            cdp,
            'the docked board to give way to the window',
            `return { ok: !document.querySelector('.ada-todo--docked'), docked: window.__ada.todos.getState().board }`
          )
          // An edit in either window shows up in the other.
          await board.evaluate(`window.__ada.todos.getState().add('Written in the popped-out window')`)
          await waitFor(
            cdp,
            'the main window to hear about the new todo',
            `const titles = window.__ada.todos.getState().items.map((item) => item.title)
             return { ok: titles.includes('Written in the popped-out window'), titles }`
          )
          await cdp.evaluate(`window.__ada.todos.getState().toggle(${json(scratch.todoList)})`)
          await waitFor(
            board,
            'the popped-out board to see the checklist checked off',
            `const list = window.__ada.todos.getState().items.find((item) => item.id === ${json(scratch.todoList)})
             return { ok: list?.done === true && list.items.every((sub) => sub.done), list }`
          )
          // The pane picture the main window publishes reaches the window.
          await waitFor(
            board,
            'the open workspaces in the popped-out board',
            `const targets = window.__ada.todos.getState().targets
             return { ok: targets.ready && targets.workspaces.length > 0, targets }`
          )
          if (board.consoleErrors.length > 0) {
            throw new StepError('the popped-out board logged errors', board.consoleErrors)
          }
        } finally {
          board.close()
        }
        await cdp.evaluate(`window.__ada.todos.getState().setBoard({ poppedOut: false, docked: true })`)
        await waitFor(
          cdp,
          'the board back in the main window',
          `return { ok: !!document.querySelector('.ada-todo--docked') }`
        )
        const gone = Date.now() + WAIT_MS
        while (await findBoardTarget()) {
          if (Date.now() > gone) throw new StepError('the popped-out window did not close on dock', null)
          await sleep(150)
        }
        await cdp.evaluate(`window.__ada.todos.getState().setBoard({ docked: false })`)
      }
    ],
    [
      'remote registers with a relay and publishes the pane list',
      async (scratch) => {
        // A stand-in relay in this process: the real one lives in its own repo
        // and has its own tests. This one speaks just enough of the handshake
        // to register a host and collect what it publishes.
        const relay = await startFakeRelay()
        try {
          await cdp.evaluate(
            `${store}.updateSettings({ relay: { enabled: true, url: ${json(relay.url)}, name: 'smoke' } })
             return true`
          )
          await waitFor(
            cdp,
            'the relay link to report itself connected',
            `const status = await window.api.relayStatus()
             return { ok: status.state === 'connected' && !!status.hostId, ...status }`
          )
          const key = await cdp.evaluate(`return window.api.relayKey()`)
          if (!/^[0-9a-f]{64}$/.test(key ?? '')) {
            throw new StepError('the pairing key is not 64 hex chars', { key })
          }
          if (relay.auth.key !== key) {
            throw new StepError('the app registered with a different key than it shows', {
              shown: key,
              sent: relay.auth.key
            })
          }

          // The publisher debounces, so the first feed after enabling may be empty.
          const deadline = Date.now() + WAIT_MS
          let feed = null
          while (Date.now() < deadline) {
            feed = relay.feeds.at(-1) ?? null
            if (feed?.workspaces.some((ws) => ws.panes.some((pane) => pane.id === scratch.paneOne))) break
            await sleep(250)
          }
          const pane = feed?.workspaces.flatMap((ws) => ws.panes).find((p) => p.id === scratch.paneOne)
          if (!pane || !pane.status || feed.host?.name !== 'smoke') {
            throw new StepError('the relay never received the terminal pane', feed)
          }
          // The workbench set up earlier goes out as text rows, never as the page.
          const tasks = feed.workspaces.find((ws) => ws.rootDir === dirs.projectA)?.workbench
          const task = tasks?.find((t) => t.agent === 'claude: smoke')
          if (!task || task.status !== 'done' || JSON.stringify(tasks).includes('<')) {
            throw new StepError('the feed did not carry the workbench as text', { tasks: tasks ?? null })
          }

          // Watch the pane as a phone would. The restored shell may still be
          // starting: wait for its prompt on the desktop first, so the screen
          // replay has something to carry — a phone that opens a pane earlier
          // correctly gets an empty screen and then the prompt as live output.
          await waitFor(
            cdp,
            'the restored shell prompt',
            `const rows = document.querySelector('[data-pane-id="' + ${json(scratch.paneOne)} + '"] .xterm-rows')
             const text = (rows?.innerText ?? '').trim()
             return { ok: text.length > 0, text }`,
            PTY_WAIT_MS
          )
          const screen = await relay.watch(scratch.paneOne)
          if (typeof screen.data !== 'string' || screen.data.length === 0 || !(screen.cols > 0)) {
            throw new StepError('the screen replay was empty', screen)
          }
          relay.input(scratch.paneOne, 'echo smoke-$((40+2))\r')
          const echoed = await relay.outputUntil((text) => text.includes('smoke-42'), PTY_WAIT_MS)
          if (!echoed) throw new StepError('typed input never produced output', relay.outputs.slice(-5))

          // A phone can add a pane: the workspace gains one and the next feed says so.
          const before = await cdp.evaluate(
            `return ${store}.workspaces.find((ws) => ws.id === ${json(scratch.wsA)}).panes.length`
          )
          relay.addPane(scratch.wsA, 'terminal')
          const grew = await waitFor(
            cdp,
            'the workspace to gain the pane the relay asked for',
            `const ws = ${store}.workspaces.find((ws) => ws.id === ${json(scratch.wsA)})
             return { ok: ws.panes.length === ${before} + 1, panes: ws.panes.length }`
          )
          const announced = Date.now() + WAIT_MS
          let listed = false
          while (Date.now() < announced && !listed) {
            const latest = relay.feeds.at(-1)
            listed = latest?.workspaces.find((ws) => ws.id === scratch.wsA)?.panes.length === grew.panes
            if (!listed) await sleep(250)
          }
          if (!listed) throw new StepError('the feed never listed the added pane', relay.feeds.at(-1))

          // A phone can send a picture: it lands in a temp folder and its quoted
          // path is typed into the pane, where the shell echoes it back.
          const marker = relay.outputs.length
          relay.attach(scratch.paneOne, 'smoke dot.png', 'image/png', PNG_1X1)
          const typed = await relay.outputUntil(
            (text) => /ada-attachments/.test(text.slice(relay.outputs.slice(0, marker).join('').length)),
            PTY_WAIT_MS
          )
          if (!typed) throw new StepError('the attached picture was never typed into the pane', relay.outputs.slice(-5))
          // The echo wraps at the pane's width, so the file is found where main
          // saves it rather than read back off the screen. A test profile keeps
          // its pictures in a folder named after itself.
          const { name: profileName } = await cdp.evaluate('return window.api.getProfile()')
          const attachDir = path.join(tmpdir(), `ada-attachments-${profileName}`)
          const savedName = (await readdir(attachDir)).filter((name) => name.endsWith('-smoke-dot.png')).sort().at(-1)
          const saved = savedName ? await readFile(path.join(attachDir, savedName)).catch(() => null) : null
          if (!saved || !saved.equals(PNG_1X1)) {
            throw new StepError('the attachment on disk is not the picture the phone sent', { attachDir, savedName })
          }
          relay.input(scratch.paneOne, '\x15') // clear the line the path was typed on

          await cdp.evaluate(
            `${store}.updateSettings({ relay: { enabled: false, url: ${json(relay.url)}, name: 'smoke' } })
             return true`
          )
          await waitFor(
            cdp,
            'the relay link to close',
            `const status = await window.api.relayStatus()
             return { ok: status.state === 'off', ...status }`
          )
        } finally {
          await relay.close()
        }
      }
    ],
    [
      'remote mode watches a machine through the relay',
      async () => {
        // Remote mode is this desktop as a viewer of another one. The viewer link
        // needs only the relay's address — publishing this machine stays off.
        const relay = await startFakeRelay()
        const remote = 'window.__ada.remote.getState()'
        const remoteRows = `document.querySelector('[data-remote-pane-id="pR"] .xterm-rows')`
        try {
          const settings = await cdp.evaluate(
            `${store}.updateSettings({ relay: { enabled: false, url: ${json(relay.url)}, name: 'smoke' } })
             const relay = window.__ada.useApp.getState().settings.relay
             return { ok: relay.url === ${json(relay.url)} && relay.enabled === false, relay }`
          )
          if (!settings.ok) throw new StepError('the relay address did not take', settings)

          // Pairing hands main the key; the host id it answers with is the key's
          // sha256, which is what the relay addresses that machine by.
          const FAKE_KEY = 'f'.repeat(64)
          const hostId = sha256(FAKE_KEY)
          const paired = await cdp.evaluate(`return window.api.addRemoteMachine(${json(FAKE_KEY)}, 'fake')`)
          if (!paired?.ok || paired.hostId !== hostId) {
            throw new StepError('pairing did not answer with the key\'s host id', { paired, expected: hostId })
          }

          // The link came up with that key, and the relay's hostState reached the
          // renderer-facing status with the machine's feed in it.
          await waitFor(
            cdp,
            'the paired machine to show up online with its feed',
            `const status = await window.api.remoteStatus()
             const machine = status.machines.find((candidate) => candidate.hostId === ${json(hostId)})
             return {
               ok: status.state === 'connected' && machine?.online === true &&
                 machine.feed?.workspaces[0]?.panes[0]?.id === 'pR',
               state: status.state, error: status.error ?? null, machine: machine ?? null
             }`
          )
          const userAgent = relay.viewer.userAgent ?? ''
          if (!userAgent.startsWith('ai-detachment-alpha/') || !userAgent.includes('(viewer)')) {
            throw new StepError('the viewer link did not identify itself', { userAgent })
          }

          // Opening the pane mounts the remote view, sends a watch, and paints the
          // screen the relay answers with — all three, or the prompt is not there.
          await cdp.evaluate(
            `${remote}.setMode('remote')
             ${remote}.select({ hostId: ${json(hostId)}, paneId: 'pR' })
             return true`
          )
          // That machine's workbench has a task waiting: the workspace says so,
          // and the task is listed with its question.
          await waitFor(
            cdp,
            'the remote workbench task to show',
            `const badge = document.querySelector('.ada-remote-sidebar .ada-wb-badge, .ada-sb-ws .ada-wb-badge')?.textContent ?? null
             const task = document.querySelector('.ada-rm-wb-task')?.innerText ?? null
             return { ok: badge === '1' && !!task && task.includes('Remote task') && task.includes('Ship it?'),
                      badge, task }`
          )
          await waitFor(
            cdp,
            'the remote pane to paint its screen',
            `const text = ${remoteRows}?.innerText ?? ''
             return { ok: text.includes('fake $'), text: text.slice(0, 400) }`
          )
          // The whole workspace is on the canvas, laid out as its own desktop has
          // it: three tiles where the feed's zones say, each one's terminal scaled
          // so the machine's grid fills the tile instead of sitting small in it.
          const canvas = await waitFor(
            cdp,
            'every remote pane to fill its tile',
            `const grid = document.querySelector('.ada-remote .ada-grid')
             const box = grid?.getBoundingClientRect()
             const tiles = [...document.querySelectorAll('.ada-remote [data-remote-pane-id]')].map((el) => {
               const slot = el.closest('.ada-grid-slot').getBoundingClientRect()
               const body = el.querySelector('.ada-remote-term')?.getBoundingClientRect()
               const screen = el.querySelector('.xterm-screen')?.getBoundingClientRect()
               return {
                 id: el.getAttribute('data-remote-pane-id'),
                 x: Math.round(((slot.left - box.left) / box.width) * 100),
                 y: Math.round(((slot.top - box.top) / box.height) * 100),
                 w: Math.round((slot.width / box.width) * 100),
                 h: Math.round((slot.height / box.height) * 100),
                 fillW: body && screen ? +(screen.width / body.width).toFixed(2) : 0,
                 fillH: body && screen ? +(screen.height / body.height).toFixed(2) : 0,
                 text: (el.querySelector('.xterm-rows')?.innerText ?? '').trim().length
               }
             })
             const filled = tiles.every((t) => t.text > 0 && Math.max(t.fillW, t.fillH) >= 0.8 && t.fillW <= 1 && t.fillH <= 1)
             return { ok: tiles.length === 3 && filled, tiles }`
          )
          const near = (value, target) => Math.abs(value - target) <= 3
          for (const [id, zone] of Object.entries(FAKE_REMOTE_ZONES)) {
            const tile = canvas.tiles.find((candidate) => candidate.id === id)
            if (!tile || !near(tile.x, zone.x) || !near(tile.y, zone.y) || !near(tile.w, zone.w) || !near(tile.h, zone.h)) {
              throw new StepError('a remote pane is not where its desktop has it', { id, zone, tile })
            }
          }
          if (process.env.ADA_SMOKE_SHOTS) {
            const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
            await writeFile(path.join(process.env.ADA_SMOKE_SHOTS, 'remote-canvas.png'), Buffer.from(shot.data, 'base64'))
          }

          // The local grids are hidden behind the remote view, never unmounted.
          const grids = await cdp.evaluate(`return document.querySelectorAll('.ada-app-grid').length`)
          if (!(grids > 0)) throw new StepError('remote mode unmounted the local grids', { grids })
          if (!relay.viewer.watches.some((watch) => watch.hostId === hostId && watch.paneId === 'pR')) {
            throw new StepError('the relay never got a watch for the pane', relay.viewer.watches)
          }

          // Typing goes out addressed to the machine and pane.
          await cdp.evaluate(
            `window.api.writeRemotePane(${json(hostId)}, 'pR', 'echo remote-1\\r')
             return true`
          )
          const typedDeadline = Date.now() + WAIT_MS
          while (Date.now() < typedDeadline && !relay.viewer.inputs.some((input) => input.data === 'echo remote-1\r')) {
            await sleep(100)
          }
          const typed = relay.viewer.inputs.find((input) => input.data === 'echo remote-1\r')
          if (!typed || typed.hostId !== hostId || typed.paneId !== 'pR') {
            throw new StepError('the typed input never reached the relay', relay.viewer.inputs)
          }

          // Live output from the machine lands in the open terminal.
          relay.viewer.output(hostId, 'pR', 'remote-42')
          await waitFor(
            cdp,
            'the live output to reach the remote terminal',
            `const text = ${remoteRows}?.innerText ?? ''
             return { ok: text.includes('remote-42'), text: text.slice(0, 400) }`
          )

          // A selection in a remote pane must be copyable. The chord here is
          // Ctrl/Cmd+Shift+C (plain Ctrl+C stays the remote's interrupt), so the
          // right-click menu is how most people get a selection to the clipboard.
          // The drag goes through CDP: xterm's selection follows real input
          // events, and a synthesized MouseEvent leaves it with nothing selected.
          const where = await cdp.evaluate(
            `const rows = ${remoteRows}
             const row = rows && [...rows.children].find((el) => el.innerText.includes('remote-42'))
             if (!row) return { ok: false, why: 'no row holding the output' }
             const box = row.getBoundingClientRect()
             return { ok: true, y: box.top + box.height / 2, left: box.left + 2, right: box.right - 2 }`
          )
          if (!where.ok) throw new StepError('could not find the output row to select', where)

          const mouse = (type, x, extra = {}) =>
            cdp.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(where.y), button: 'left', clickCount: 1, ...extra })
          await mouse('mousePressed', where.left, { buttons: 1 })
          await mouse('mouseMoved', (where.left + where.right) / 2, { buttons: 1 })
          await mouse('mouseMoved', where.right, { buttons: 1 })
          await mouse('mouseReleased', where.right, { buttons: 0 })
          await sleep(200)

          const copied = await cdp.evaluate(
            `const pane = document.querySelector('[data-remote-pane-id="pR"]')
             pane.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))
             await new Promise((resolve) => setTimeout(resolve, 150))
             const entries = [...document.querySelectorAll('.ada-menu-item')]
             const items = entries.map((el) => el.textContent.trim())
             const copy = entries.find((el) => el.textContent.trim() === 'Copy')
             if (!copy) return { ok: false, items, why: 'the menu offered no Copy' }
             copy.click()
             await new Promise((resolve) => setTimeout(resolve, 200))
             let clipboard = null
             try { clipboard = await navigator.clipboard.readText() } catch (err) { clipboard = 'ERR:' + err.message }
             return { ok: true, items, clipboard }`
          )
          if (!copied.ok) throw new StepError('the remote pane could not copy its selection', copied)
          if (typeof copied.clipboard === 'string' && !copied.clipboard.startsWith('ERR:')) {
            if (!copied.clipboard.includes('remote-42')) {
              throw new StepError('Copy did not put the selection on the clipboard', copied)
            }
          }

          // Closing the pane stops the stream at the relay.
          await cdp.evaluate(`${remote}.select(null)
                              return true`)
          const unwatchDeadline = Date.now() + WAIT_MS
          const unwatched = () =>
            relay.viewer.unwatches.some((unwatch) => unwatch.hostId === hostId && unwatch.paneId === 'pR')
          while (Date.now() < unwatchDeadline && !unwatched()) await sleep(100)
          if (!unwatched()) throw new StepError('closing the pane sent no unwatch', relay.viewer.unwatches)

          // Back to local: the remote view goes and the local body shows again.
          await cdp.evaluate(`${remote}.setMode('local')
                              return true`)
          await waitFor(
            cdp,
            'the local body to come back',
            `const body = document.querySelector('.ada-app-body')
             const remoteView = !!document.querySelector('.ada-remote')
             const hidden = body?.classList.contains('ada-app-body--hidden') ?? null
             return { ok: !remoteView && hidden === false, remoteView, hidden }`
          )

          // Forgetting the only machine leaves nothing to watch: the link closes.
          await cdp.evaluate(`window.api.forgetRemoteMachine(${json(hostId)})
                              return true`)
          await waitFor(
            cdp,
            'the link to close once the machine is forgotten',
            `const status = await window.api.remoteStatus()
             return { ok: status.machines.length === 0 && status.state === 'off',
                      state: status.state, machines: status.machines.length }`
          )
        } finally {
          await relay.close()
        }
      }
    ],
    [
      'the smoke profile is isolated and leaves ~/.claude alone',
      async () => {
        const userData = path.resolve(dirs.userDataDir)
        const inUserData = (file) =>
          typeof file === 'string' && path.resolve(file).startsWith(userData + path.sep)

        const info = await cdp.evaluate('return window.api.getProfile()')
        if (info.test !== true || info.isolated !== true || info.realSetup !== false) {
          throw new StepError('the smoke profile is not an isolated test profile', info)
        }
        if (!inUserData(info.signalFile) || !inUserData(info.adaHome)) {
          throw new StepError('the smoke profile keeps its ADA home outside its userData', info)
        }

        // Install hooks writes the profile's own settings file, never ~/.claude's.
        const installed = await cdp.evaluate('return window.api.installHooks()')
        if (installed?.ok !== true) throw new StepError('Install hooks failed', installed)
        const present = await cdp.evaluate('return window.api.hooksInstalled()')
        if (present !== true) throw new StepError('the hooks do not read as installed', { present })
        const { hooksFile } = await cdp.evaluate('return window.api.getProfile()')
        if (!inUserData(hooksFile)) throw new StepError('the hooks went outside the userData', { hooksFile })
        const hookSettings = await readFile(hooksFile, 'utf8').then(JSON.parse, () => null)
        const missing = ['Stop', 'Notification', 'SubagentStop'].filter(
          (event) => !JSON.stringify(hookSettings?.hooks?.[event] ?? null).includes('ada-hooks.jsonl')
        )
        if (missing.length > 0) {
          throw new StepError('the profile\'s hooks file lacks events', { hooksFile, missing, hookSettings })
        }

        // Only reads: the real ~/.claude is compared with what it was before launch.
        const before = dirs.realClaude
        const after = await snapshotRealClaude()
        if (before.settingsHash === null) {
          if (after.settingsHash !== null) {
            throw new StepError('the run created ~/.claude/settings.json', null)
          }
          console.log('  skipped: no ~/.claude/settings.json')
        } else if (after.settingsHash !== before.settingsHash) {
          throw new StepError('the run changed ~/.claude/settings.json', { before, after })
        }
        if (!before.signalFileExists && after.signalFileExists) {
          throw new StepError('the run created ~/.claude/ada-hooks.jsonl', { before, after })
        }
      }
    ],
    // LAST: it closes the app.
    [
      'closing the window saves the last change before it goes',
      async () => {
        // Rename and close inside the persistence debounce: only the close
        // handshake can get this rename onto disk before the app exits.
        const paneId = await cdp.evaluate(
          `const ws = ${store}.workspaces.find((w) => w.panes.length > 0)
           ${store}.renamePane(ws.panes[0].id, 'saved-on-close')
           window.api.winClose()
           return ws.panes[0].id`
        )
        const deadline = Date.now() + WAIT_MS
        while (dirs.app.exitedWith === undefined) {
          if (Date.now() > deadline) throw new StepError('the app did not exit after its window closed', null)
          await sleep(100)
        }
        const saved = JSON.parse(await readFile(path.join(dirs.userDataDir, 'ada-state.json'), 'utf8'))
        const pane = saved.workspaces.flatMap((ws) => ws.panes).find((p) => p.id === paneId)
        if (pane?.name !== 'saved-on-close') {
          throw new StepError('the last change before closing was not saved', { pane })
        }
      }
    ]
  ]
}

/**
 * The relay's host-side handshake, minus everything the phone side needs:
 * accept a host with a well-formed key, say `registered`, keep its feeds.
 */
/** The smallest PNG there is: one transparent pixel. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

async function startFakeRelay() {
  const { createServer } = await import('node:http')
  const { Server } = require('socket.io')
  const server = createServer()
  const io = new Server(server)
  const state = { auth: null, feeds: [], outputs: [], socket: null }
  const viewer = {
    socket: null,
    userAgent: null,
    watches: [],
    unwatches: [],
    inputs: [],
    addPanes: [],
    openWorkspaces: []
  }
  io.on('connection', (socket) => {
    const auth = socket.handshake.auth
    if (auth.role === 'viewer' && isViewerKeys(auth.keys)) {
      acceptViewer(socket, auth.keys)
      return
    }
    if (auth.role !== 'host' || !/^[0-9a-f]{64}$/.test(auth.key ?? '')) {
      socket.emit('authError', { code: 'bad-key', message: 'bad key', protocolVersion: 5 })
      setImmediate(() => socket.disconnect(true))
      return
    }
    state.auth = auth
    state.socket = socket
    socket.on('feed', (feed) => state.feeds.push(feed))
    socket.on('output', (output) => state.outputs.push(output.data))
    socket.emit('registered', { hostId: 'smoke', viewers: 0 })
  })

  /**
   * The viewer half: a desktop in Remote mode subscribes with the pairing keys
   * it holds, is told about one made-up machine per key, and has everything it
   * asks of those machines recorded instead of forwarded.
   */
  function acceptViewer(socket, keys) {
    viewer.socket = socket
    viewer.userAgent = socket.handshake.headers['user-agent'] ?? null
    socket.on('watch', (request) => {
      viewer.watches.push(request)
      const size = FAKE_REMOTE_SIZES[request.paneId] ?? { cols: 60, rows: 20 }
      socket.emit('screen', { hostId: request.hostId, paneId: request.paneId, data: fakeScreen(size), ...size })
    })
    socket.on('unwatch', (request) => viewer.unwatches.push(request))
    socket.on('input', (request) => viewer.inputs.push(request))
    socket.on('addPane', (request) => viewer.addPanes.push(request))
    socket.on('openWorkspace', (request) => viewer.openWorkspaces.push(request))
    for (const key of keys) {
      socket.emit('hostState', { hostId: sha256(key), online: true, name: 'fake-desktop', feed: fakeRemoteFeed() })
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get auth() {
      return state.auth
    },
    feeds: state.feeds,
    outputs: state.outputs,
    /** Ask the host to stream a pane; resolves with its screen replay. */
    watch: (paneId) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new StepError('no screen for the watched pane', null)), WAIT_MS)
        state.socket.once('screen', (screen) => {
          clearTimeout(timer)
          resolve(screen)
        })
        state.socket.emit('watch', { paneId })
      }),
    input: (paneId, data) => state.socket.emit('input', { paneId, data }),
    attach: (paneId, name, mime, data) => state.socket.emit('attach', { paneId, name, mime, data }),
    addPane: (workspaceId, kind) => state.socket.emit('addPane', { workspaceId, kind }),
    /** Wait until the streamed output, joined, satisfies `test`. */
    outputUntil: async (test, timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (test(state.outputs.join(''))) return true
        await sleep(100)
      }
      return false
    },
    viewer: {
      watches: viewer.watches,
      unwatches: viewer.unwatches,
      inputs: viewer.inputs,
      addPanes: viewer.addPanes,
      openWorkspaces: viewer.openWorkspaces,
      get userAgent() {
        return viewer.userAgent
      },
      get connected() {
        return viewer.socket?.connected ?? false
      },
      /** Live output from a fake machine's pane, as the relay would forward it. */
      output: (hostId, paneId, data) => viewer.socket?.emit('output', { hostId, paneId, data })
    },
    close: () => new Promise((resolve) => io.close(() => resolve()))
  }
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const ignoreMissing = (error) => {
  if (error.code === 'ENOENT') return null
  throw error
}

/**
 * What the real ~/.claude holds that a test profile must leave alone: the hash
 * of settings.json (null when there is none) and whether a hook signal file
 * exists. Read-only, so the smoke run can check it without touching it.
 */
async function snapshotRealClaude() {
  const claudeDir = path.join(homedir(), '.claude')
  const settings = await readFile(path.join(claudeDir, 'settings.json')).catch(ignoreMissing)
  const signal = await access(path.join(claudeDir, 'ada-hooks.jsonl')).then(() => true, ignoreMissing)
  return { settingsHash: settings === null ? null : sha256(settings), signalFileExists: signal === true }
}

function isViewerKeys(keys) {
  return Array.isArray(keys) && keys.length > 0 && keys.every((key) => /^[0-9a-f]{64}$/.test(key))
}

/** What a paired machine publishes: one workspace holding one idle Claude pane. */
/** The fake machine's canvas: two tiles over one wide one, as percentages. */
const FAKE_REMOTE_ZONES = {
  pR: { x: 0, y: 0, w: 60, h: 55 },
  pS: { x: 60, y: 0, w: 40, h: 55 },
  pT: { x: 0, y: 55, w: 100, h: 45 }
}
/** The grid each pane has over there; none of them is this window's shape. */
const FAKE_REMOTE_SIZES = {
  pR: { cols: 100, rows: 30 },
  pS: { cols: 60, rows: 30 },
  pT: { cols: 160, rows: 24 }
}

/** A full screen of numbered lines ending at a prompt, so a tile has something to show. */
function fakeScreen({ cols, rows }) {
  const lines = []
  for (let row = 1; row < rows; row++) {
    lines.push(`${String(row).padStart(3, ' ')} ${'·'.repeat(Math.max(0, cols - 5))}`)
  }
  return `${lines.join('\r\n')}\r\nfake $ `
}

function fakeRemotePane(id, name, kind) {
  return { id, name, kind, status: 'idle', title: null, lastPrompt: null, model: kind === 'claude' ? 'opus' : null, summary: null, lastActivity: 0 }
}

function fakeRemoteFeed() {
  return {
    updatedAt: Date.now(),
    recents: [{ name: 'proj', rootDir: '/tmp/proj' }],
    host: { name: 'fake-desktop', version: '0.0.0', models: ['opus'] },
    workspaces: [
      {
        id: 'wsR',
        name: 'remote-ws',
        rootDir: '/tmp/remote-ws',
        panes: [
          fakeRemotePane('pR', 'Remote Agent', 'claude'),
          fakeRemotePane('pS', 'Terminal 1', 'terminal'),
          fakeRemotePane('pT', 'Relay', 'claude')
        ],
        workbench: [
          {
            agent: 'claude: ship',
            title: 'Remote task',
            status: 'needs-input',
            now: 'Waiting',
            question: 'Ship it?',
            progress: { done: 1, total: 2 },
            captures: 0
          },
          { agent: 'claude: old', title: 'Old task', status: 'done', now: 'Done', question: null, progress: null, captures: 0 }
        ],
        layout: {
          zones: Object.entries(FAKE_REMOTE_ZONES).map(([id, zone]) => ({ id: `z-${id}`, ...zone })),
          assign: { pR: 'z-pR', pS: 'z-pS', pT: 'z-pT' },
          focusedPaneId: 'pR'
        }
      }
    ]
  }
}

/* === the run ================================================================ */

async function main() {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'ada-smoke-data-'))
  const projectA = await mkdtemp(path.join(tmpdir(), 'ada-smoke-a-'))
  const projectB = await mkdtemp(path.join(tmpdir(), 'ada-smoke-b-'))
  await writeFile(path.join(projectA, 'smoke-file.txt'), 'ada smoke\n')
  // A project skill for the Skills step: a real SKILL.md, in the place Claude
  // Code reads them from, so the listing is exercised against disk.
  await mkdir(path.join(projectA, '.claude', 'skills', 'smoke-skill'), { recursive: true })
  await writeFile(
    path.join(projectA, '.claude', 'skills', 'smoke-skill', 'SKILL.md'),
    '---\nname: smoke-skill\ndescription: >\n  Folded over\n  two lines.\n---\n\nbody\n'
  )

  // Before launch, so the isolation step compares against what was there untouched.
  const realClaude = await snapshotRealClaude()
  const { child, output } = launchApp(userDataDir)
  let cdp = null
  let currentStep = 'launch'
  let failed = false

  try {
    const target = await waitForPageTarget(child)
    cdp = await connect(target)

    const scratch = {}
    const steps = buildSteps(cdp, { projectA, projectB, userDataDir, app: child, realClaude })
    for (const [index, [label, run]] of steps.entries()) {
      currentStep = `${index + 1}. ${label}`
      await run(scratch)
      console.log(`✓ ${currentStep}`)
    }

    currentStep = 'the renderer logged nothing'
    if (cdp.consoleErrors.length > 0) {
      throw new StepError('the renderer logged errors during the run', null)
    }
    console.log('\nall smoke steps passed')
  } catch (error) {
    failed = true
    console.error(`\n✗ step ${currentStep}: ${error.message}`)
    if (error instanceof StepError && error.state !== null && error.state !== undefined) {
      console.error('  page state:', JSON.stringify(error.state, null, 2))
    }
    if (cdp?.consoleErrors.length) {
      console.error('  renderer errors:')
      for (const line of cdp.consoleErrors) console.error(`    ${line}`)
    }
    const tail = output.join('').trim()
    if (tail) console.error(`  app output:\n${tail.split('\n').slice(-20).join('\n')}`)
    if (cdp) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
        const file = path.join(scriptsDir, '.smoke-failure.png')
        await writeFile(file, Buffer.from(shot.data, 'base64'))
        console.error(`  screenshot: ${file}`)
      } catch (shotError) {
        console.error(`  screenshot failed: ${shotError.message}`)
      }
    }
  } finally {
    cdp?.close()
    // BY PID, never by pattern: a sibling checkout may be running the same
    // command shape and would be reaped with it.
    await killApp(child)
    await Promise.all(
      [userDataDir, projectA, projectB].map((dir) =>
        rm(dir, { recursive: true, force: true }).catch(() => {})
      )
    )
  }

  process.exit(failed ? 1 : 0)
}

async function killApp(child) {
  if (child.exitedWith !== undefined) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    process.kill(child.pid, 'SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    try {
      process.kill(child.pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }, 5000)
  await exited
  clearTimeout(timer)
}

await main()
