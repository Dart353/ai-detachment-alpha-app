# AI Detachment Alpha

A minimal Electron terminal multiplexer for Claude Code. A **workspace** is a
folder; inside it you tile **panes**, each one a real PTY, and each pane's status
is read from Claude Code's own transcript rather than guessed at.

## What it does

- **Tiled panes** — xterm.js over node-pty, arranged by a FancyZones-style zone
  layout: presets, a zone editor, draggable dividers, drag a pane onto another to
  swap or split, maximize one over the canvas.
- **Pane kinds** — `claude` (with plan mode and `--resume`), `terminal`, `ssh`
  (hosts read from `~/.ssh/config`), and a file `viewer` with markdown preview.
- **Workspaces** — bound to a folder, persisted, reorderable, renameable, shown
  both as titlebar tabs and as a sidebar tree. Every workspace stays mounted, so
  switching never costs a terminal its scrollback.
- **Named panes in the sidebar**, nested under their workspace; clicking one
  focuses that pane.
- **Close → archive, reopen → preview + opt-in restore.** Claude panes come back
  with their session ids and resume the conversation they were having.
- **Full restore on relaunch**, including layouts, names, colours and sessions.
- **Status per pane** — `working · attention · idle · done · exited` — from the
  transcript, from a blocking-prompt probe on the visible buffer, and from Claude
  Code hooks once you install them.
- **Usage and limit meters** — session and week windows, each pane's share of the
  current window, OS notifications when a pane finishes or needs input.
- **Multiple Claude accounts**, each with its own config directory.
- **Todo board** — a quick checklist docked under the titlebar (Ctrl+Shift+T) or
  popped out into its own always-on-top window. Tag a todo `@workspace`, make it a
  checklist with Shift+Enter, and send it to a Claude pane: the todo shows that
  pane's status and asks whether to check it off when the turn ends.
- **Workbench** — every Claude pane keeps its own live workbench: its plan and
  where it is in it (subagents' steps included), what it is doing right now,
  screenshots of the UI as it stands, links to what it made and any question
  for you. Open one from a Claude pane's menu ("Open workbench"), or all of a
  workspace's from the workspace menu. Click a step, a capture or any other
  part and type: the comment goes straight into that agent's pane while it
  works. A task waiting on you badges the workspace and rings, and the phone
  gets the task list as text. Setup writes `.claude/rules/ada-workbench.md`,
  `workbench.html` (for sessions started outside the app) and `.workbench/`
  (each pane's page, named by `ADA_WORKBENCH`, and its captures), all kept out
  of git via `.git/info/exclude`. A pane that was already running when the
  workbench was set up needs a restart to learn where its page is.
- **Explorer panel**, clickable links, file drop → shell-quoted path, and a pane
  context menu for everything above.
  HTML files open rendered in a sandboxed frame with no network.
- **Windows (with WSL mode), macOS and Linux**, all packaged.

## Development

```sh
pnpm install     # also rebuilds node-pty against Electron's ABI
pnpm dev
```

| Command | What it does |
| --- | --- |
| `pnpm dev` | electron-vite dev server |
| `pnpm build` | build main, preload and renderer into `out/` |
| `pnpm start` | preview a build |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | vitest over the pure logic in `src/main`, `src/shared` and `src/renderer/src/lib` |
| `pnpm test:e2e` | build, then drive the real app over CDP (see below) |
| `pnpm package:dir` | fast unpacked Linux build into `release/linux/version_<x_y_z>/linux-unpacked` |
| `pnpm package:linux` / `:win` / `:mac` | full electron-builder packaging into `release/<platform>/version_<x_y_z>/` |
| `pnpm make:icon` | regenerate `build/icon.png` (already committed) |

### Packaging for Windows

Build on a Windows machine (node-pty is a native module compiled against the
host, and electron-builder does not cross-compile it):

```powershell
# prerequisites, once: Node 22+, pnpm, and the Visual Studio 2022 Build Tools
# with the "Desktop development with C++" workload (node-gyp needs it)
pnpm install
pnpm package:win
```

The NSIS installer lands in `release\win\version_0_1_0\AI Detachment Alpha Setup 0.1.0.exe`
(per-user, custom install dir). It is unsigned, so SmartScreen will warn on
first launch; code signing is a later step. `pnpm package:mac` works the same
way on a Mac; see Signing for macOS below for what it signs with.

### Installing on a Mac

Every release carries two DMGs: `-arm64` for Apple Silicon and `-x64` for Intel.
Releases are signed with a Developer ID certificate and notarized, so they open
normally and update themselves from Settings → About.

Releases up to v2.3.0 were ad-hoc signed instead. Two consequences:

- macOS blocks their first open ("could not verify" the app). Clear it once via
  **System Settings → Privacy & Security → Open Anyway**, or in Terminal after
  dragging the app to Applications:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/AI Detachment Alpha.app"
  ```

- they cannot auto-update, not even to a signed release: Squirrel.Mac checks
  the update against the running app's signature, and an ad-hoc signature only
  matches itself ("code failed to satisfy specified code requirement(s)").
  Install the first signed release from its DMG by hand; every release after
  that updates in place.

If macOS says the app "is damaged", the build was not signed at all — that was
the case for v1.7.0's DMG; use a later release.

### Signing for macOS

`pnpm package:mac` signs with whatever Developer ID Application identity is in
the login keychain (electron-builder finds it on its own) and notarizes when the
Apple credentials are in the environment:

```sh
export APPLE_ID="you@example.com"                 # the Apple ID on the team
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"  # appleid.apple.com → App-Specific Passwords
export APPLE_TEAM_ID="SL69NU235S"
pnpm package:mac
```

Check the result with `spctl -a -vv` on the built `.app`: it should say
`accepted` and `source=Notarized Developer ID`. With no identity in the
keychain the build is ad-hoc signed by `scripts/adhoc-sign.cjs` — it runs, but
with the limits described above.

The release workflow signs the same way from repository secrets: `CSC_LINK`
(the certificate and key exported from Keychain Access as a `.p12`, then
`base64 -i cert.p12`), `CSC_KEY_PASSWORD`, `APPLE_ID` and
`APPLE_APP_SPECIFIC_PASSWORD`. The Team ID is written into
`.github/workflows/release.yml`. Changing teams changes the Team ID every
installed copy checks updates against, so it is a one-time choice.

### The end-to-end smoke test

`pnpm test:e2e` launches the built app under a throwaway userData profile and
drives it over the Chrome DevTools Protocol: it opens a folder, spawns a
terminal, runs a command in the PTY, applies layout presets, maximizes, renames,
switches workspaces, reloads, archives and restores, opens the explorer and
visits Settings — asserting throughout that no pane is ever respawned or
reparented and that the renderer logs no errors. A failing step prints the page
state it saw and writes `scripts/.smoke-failure.png`.

It needs a display (or `xvfb-run`) and passes `--no-sandbox` itself; the app
never sets that flag.

### Why the scripts unset `ELECTRON_RUN_AS_NODE`

VS Code's integrated terminal exports `ELECTRON_RUN_AS_NODE=1`. Inheriting it
makes Electron boot as plain Node — no window, no renderer, no error that says
why. Every script that starts Electron therefore goes through
`scripts/electron-vite.mjs`, a tiny cross-platform launcher that deletes the
variable before spawning electron-vite (POSIX `env -u` does not exist in
PowerShell or cmd), and the PTY manager strips it (along with the
`CLAUDE_CODE_*` session vars, which would otherwise make a child `claude` adopt
this app's session) from every process it spawns.


## Where the data lives

Everything is in Electron's userData directory:

| Platform | Path |
| --- | --- |
| Linux | `~/.config/AI Detachment Alpha` |
| macOS | `~/Library/Application Support/AI Detachment Alpha` |
| Windows | `%APPDATA%\AI Detachment Alpha` |

`ada-state.json` (workspaces, panes, layouts), `ada-settings.json`,
`ada-archive.json`, `ada-recents.json`, `ada-layouts.json`, `ada-accounts.json`,
`ada-todos.json` and `ada-todo-window.json` (the todo board and where its window sits),
`ada-profile.json` (a test profile's "Use my real setup" choice), per-account Claude config under `claude-accounts/<id>/`, and `logs/ada.log`
alongside `logs/crashes/` — Settings → About reveals the folder.

Two environment variables move it:

- `ADA_PROFILE=<name>` → the sibling folder `AI Detachment Alpha (<name>)`. A run
  from source defaults to `ADA_PROFILE=dev`, so developing never touches the
  installed app's workspaces.
- `ADA_USER_DATA=<absolute path>` → exactly that folder (what the smoke test
  uses, and what also switches the renderer into its test mode).

Account tokens are the exception: they are encrypted with the OS keychain
through Electron's `safeStorage` and never leave the main process. The relay
pairing key (`ada-relay.json`) is stored the same way.

### Test profiles

A run from source, `ADA_PROFILE` or `ADA_USER_DATA` is a **test profile**. It
is kept away from your real setup, so trying a change never touches the copy
you work in:

- Its ADA home is `~/.ada-<profile>` (inside the WSL Linux home in WSL mode;
  `<userData>/ada-home` for `ADA_USER_DATA`). That folder holds its hook signal
  file `ada-hooks.jsonl` and its Claude settings `claude-settings.json`.
- It never writes `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents` or
  `~/.ada` — in the Linux or macOS home, `%USERPROFILE%`, or the WSL Linux home.
  On Linux inside WSL that also covers the Windows homes under `/mnt/c/Users`
  (this assumes WSL's default `/mnt` mount and drive C). If its own data
  folder would be inside one of those, it refuses to start: it prints one line
  and exits with code 1.
- Install hooks writes its own settings file, and its Claude panes are started
  with `--settings` pointing at it. That is proven for SessionStart in a trusted
  folder only so far; Stop and Notification are checked in roadmap step 1.
- When an account's `settings.json` has diverged, it keeps it in the account
  folder instead of writing it back.
- It creates a missing workbench rule but never updates one, even with
  **Use my real setup** on. For a workspace inside a folder it may not write,
  it skips the workbench page, the `.workbench/` folder and the git exclude
  lines. On a Windows build a workspace directly at `/home/<name>` in a WSL
  distro looks like a user home to the guard, so it skips the workbench rule
  there.
- It refuses the installed ADA's relay, so it never shows up on your phone
  beside the real desktop. On Linux inside WSL the check also reads the
  Windows install's settings under `/mnt/c/Users`.
- It cannot open at login or update itself.
- Pictures sent from a phone go to `ada-attachments-<profile>` in the temp folder.
- **Use my real setup** in Settings → Agents turns the isolation off from the
  next launch.

This guards what ADA writes. Claude itself, running in a pane, still uses the
real `~/.claude`.

Profile names keep `[A-Za-z0-9._-]`; anything else becomes `-`. A name that
had to change, or that already ends in `-` plus six hex characters, gets
`-<6 hex>` added, so two different names never share one home.

## Remote: watching your panes from a phone

Settings → Remote connects the app to a **relay**
([ai-detachment-alpha-relay](https://github.com/Dart353/ai-detachment-alpha-relay))
you run on a server of your own. The app keeps one outbound socket.io
connection to it and pushes what its panes are doing: every workspace and pane,
the same `working · attention · idle · done · exited` pill the sidebar shows,
the transcript's title or last prompt, and how long ago the pane last spoke.
Nothing on this machine is exposed — no port, no tunnel — and it works from
whichever network the machine is on. Tap a pane on the phone and it opens: the
recent output replays into a terminal at the desktop's size, output streams
live, and a prompt box plus a key bar (Esc, arrows, Enter, Ctrl+C) type into
that pane's PTY. The phone can also add a Claude Code or terminal pane to an
open workspace, and open a recent folder (an archived one is restored with its
panes, without the desktop's prompt). The desktop keeps ownership of the
terminal's size.

Pairing: each machine has a **pairing key** (256 random bits, shown under
Settings → Remote). The relay knows the machine only by the key's SHA-256; the
phone opens the relay's page, adds the key once, and sees that machine — and
every other machine it holds a key for — on one screen. Another desktop pairs
it the same way, from the **+** beside MACHINES in its Remote view. **Rotate** revokes
every phone. Holding a key grants everything on that machine — seeing its panes
and typing into them — so treat it like a password. Settings → Remote lists the
phones connected right now (device, address, how long, what they are watching)
and can disconnect one, which makes that phone forget the key; a phone you no
longer control is shut out by rotating the key. Run this on each machine you
work from.

## WSL mode

On Windows, Settings → Terminal can put panes inside a WSL distro. Every path
that crosses the boundary — spawn cwd, transcripts, `~/.claude`, the file tree,
dropped files — is translated in `src/main/platform.ts`; nothing else in the app
needs to know which side it is on.

## Packaging

`pnpm package:dir` is the quick check, and it is the one verified here: it
produces `release/linux/version_0_1_0/linux-unpacked/ai-detachment-alpha` with node-pty's native
binary under `app.asar.unpacked` (it cannot be loaded from inside an asar).
`pnpm package:linux` additionally builds an AppImage.

**macOS and Windows are configured but unverified**: dmg + zip with a hardened
runtime and `build/entitlements.mac.plist`, and an NSIS x64 installer that lets
the user choose the directory. Both have to be built on their own OS — node-pty
is compiled per platform — so neither has been run.

## Releases

Versions are derived from commit subjects, in the conventional-commits style,
by `.github/workflows/release.yml`:

| Commit subject | Bump |
| --- | --- |
| `fix: usage toast repeated every poll` | patch |
| `feat: add workspace screen` | minor |
| `feat!: …` or a `BREAKING CHANGE:` footer | major |
| `chore:` `docs:` `refactor:` `test:` `build:` `ci:` | none on their own |

On every push to `main`, release-please keeps one pull request open
("chore(main): release x.y.z") that bumps `package.json` and writes
`CHANGELOG.md`, grouped into Features and Bug Fixes. Merging that pull request
is the release: it is tagged `vx.y.z`, a GitHub Release is published with the
changelog as its notes, and the Windows installer and Linux AppImage are built
on GitHub's runners and attached. Nothing is released until that PR is merged,
so several changes can land on `main` and ship together.

Never bump `version` by hand; the release PR owns it. macOS is not built there
until there is a signing identity to add as a repository secret.

## Design

`docs/design/layered-sheets.md` is the authoritative spec for the look:
colours, type, shape and the reusable recipes come from there, and the tokens
are mirrored in `src/renderer/src/styles/tokens.css`.
`docs/design/README.md` and `docs/design/mockups.html` still describe the
screens, interactions and copy.
