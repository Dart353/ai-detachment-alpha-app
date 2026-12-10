import type {
  ArtifactRecord,
  AddAccountInput,
  AppNotification,
  ArchiveEntry,
  ClaudeAccount,
  CliProbe,
  FileOpResult,
  FileReadResult,
  FileTreeEntry,
  GitStatus,
  HookEvent,
  HostSnapshot,
  LoginItemStatus,
  PaneReg,
  PendingMint,
  PersistedState,
  ProfileInfo,
  PtyDataEvent,
  PtyExitEvent,
  RecentWorkspace,
  RelayCommand,
  RelayScreenReply,
  RelayScreenRequest,
  RelayStatus,
  RemoteAddPane,
  RemoteNotice,
  RemoteOutput,
  RemoteScreen,
  RemoteStatus,
  SavedLayout,
  SessionInfo,
  Settings,
  SkillInfo,
  SpawnOpts,
  TodoBoardState,
  TodoCommand,
  TodoItem,
  TodoSendRequest,
  TodoTargets,
  UpdateStatus,
  UsageSnapshot,
  WorkbenchSetupResult,
  WorkbenchSetupState,
  WorkbenchSnapshot
} from './types'

/**
 * The single source of truth for the main↔renderer contract.
 *
 * `CH` names every channel once so no string is ever typed twice, and `Api`
 * declares the surface the preload exposes on `window.api`. The preload
 * implements `Api` and nothing else; main registers a handler for every channel
 * in `CH`. Anything missing on either side is a type error or a test failure
 * (see ipc.test.ts), never a silent no-op at runtime.
 */
export const CH = {
  // window controls
  winMinimize: 'win:minimize',
  winToggleMaximize: 'win:toggleMaximize',
  winClose: 'win:close',
  winCloseRequested: 'win:closeRequested',
  winCloseReady: 'win:closeReady',
  winCloseHold: 'win:closeHold',
  winCloseProceed: 'win:closeProceed',
  winCloseCancel: 'win:closeCancel',
  winMaximized: 'win:maximized',

  // persistence + settings
  stateLoad: 'state:load',
  stateSave: 'state:save',
  archiveLoad: 'archive:load',
  archiveSave: 'archive:save',
  recentsLoad: 'recents:load',
  recentsSave: 'recents:save',
  layoutsLoad: 'layouts:load',
  layoutsSave: 'layouts:save',
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  settingsChanged: 'settings:changed',

  // pseudo-terminals
  ptySpawn: 'pty:spawn',
  ptyWrite: 'pty:write',
  ptyResize: 'pty:resize',
  ptyKill: 'pty:kill',
  ptyPause: 'pty:pause',
  ptyResume: 'pty:resume',
  ptyCwd: 'pty:cwd',
  ptyData: 'pty:data',
  ptyExit: 'pty:exit',

  // Claude session transcripts
  sessionRegister: 'session:register',
  sessionUnregister: 'session:unregister',
  sessionTranscriptExists: 'session:transcriptExists',
  sessionUpdate: 'session:update',

  // Claude Code hooks
  hooksInstalled: 'hooks:installed',
  hooksInstall: 'hooks:install',
  hookEvent: 'hooks:event',

  // workbench (the live page agents keep in a workspace)
  workbenchState: 'workbench:state',
  workbenchSetup: 'workbench:setup',
  workbenchWatch: 'workbench:watch',
  workbenchUnwatch: 'workbench:unwatch',
  workbenchChanged: 'workbench:changed',

  // filesystem + explorer
  fsPickDir: 'fs:pickDir',
  fsHomeDir: 'fs:homeDir',
  fsReadDir: 'fs:readDir',
  fsReadFile: 'fs:readFile',
  fsWatchDir: 'fs:watchDir',
  fsUnwatchDir: 'fs:unwatchDir',
  fsRename: 'fs:rename',
  fsCreateFile: 'fs:createFile',
  fsCreateDir: 'fs:createDir',
  fsMove: 'fs:move',
  fsTrash: 'fs:trash',
  fsChanged: 'fs:changed',

  // ssh + git
  sshHosts: 'ssh:hosts',
  gitStatus: 'git:status',

  // usage meters
  usageGet: 'usage:get',
  artifactsList: 'artifacts:list',
  usageUpdate: 'usage:update',

  // Claude accounts
  accountsList: 'accounts:list',
  accountsAdd: 'accounts:add',
  accountsRemove: 'accounts:remove',
  accountsBeginMint: 'accounts:beginMint',
  accountsCompleteMint: 'accounts:completeMint',
  accountsCancelMint: 'accounts:cancelMint',
  accountsChanged: 'accounts:changed',
  accountsMintDone: 'accounts:mintDone',

  // remote (the relay a phone watches this machine through)
  relayStatus: 'relay:status',
  relayKey: 'relay:key',
  relayRotateKey: 'relay:rotateKey',
  relayPublish: 'relay:publish',
  relayChanged: 'relay:changed',
  relayCommand: 'relay:command',
  relayDisconnectViewer: 'relay:disconnectViewer',
  relayScreenRequest: 'relay:screenRequest',
  relayScreenReply: 'relay:screenReply',

  // remote mode (this desktop as a viewer of another, via the relay)
  remoteStatus: 'remote:status',
  remoteAddMachine: 'remote:addMachine',
  remoteForgetMachine: 'remote:forgetMachine',
  remoteWatch: 'remote:watch',
  remoteUnwatch: 'remote:unwatch',
  remoteInput: 'remote:input',
  remoteAddPane: 'remote:addPane',
  remoteOpenWorkspace: 'remote:openWorkspace',
  remoteAttach: 'remote:attach',
  remoteChanged: 'remote:changed',
  remoteScreen: 'remote:screen',
  remoteOutput: 'remote:output',
  remoteNotice: 'remote:notice',

  // skills (Claude Code's SKILL.md directories)
  skillsList: 'skills:list',

  // updates (GitHub releases, via electron-updater)
  updateGet: 'update:get',
  updateCheck: 'update:check',
  updateInstall: 'update:install',
  updateChanged: 'update:changed',

  // todo board (the list lives in main; both windows render it)
  todosLoad: 'todos:load',
  todosSave: 'todos:save',
  todosChanged: 'todos:changed',
  todoTargetsGet: 'todo:targetsGet',
  todoTargetsPublish: 'todo:targetsPublish',
  todoTargetsChanged: 'todo:targetsChanged',
  todoSend: 'todo:send',
  todoOpenPane: 'todo:openPane',
  todoCommand: 'todo:command',
  todoBoardGet: 'todo:boardGet',
  todoBoardSet: 'todo:boardSet',
  todoBoardChanged: 'todo:boardChanged',

  // profile (which copy of ADA this launch is)
  profileGet: 'profile:get',
  profileSetRealSetup: 'profile:setRealSetup',

  // misc host services
  copyText: 'misc:copyText',
  revealPath: 'misc:revealPath',
  openExternal: 'misc:openExternal',
  wslDistros: 'misc:wslDistros',
  cliProbe: 'misc:cliProbe',
  notificationShow: 'notification:show',
  notificationClick: 'notification:click',
  revealLogs: 'misc:revealLogs',
  appVersion: 'misc:appVersion',
  loginItemGet: 'misc:loginItemGet',
  loginItemSet: 'misc:loginItemSet'
} as const

/** Drop an event subscription. Every `on*` returns one. */
export type Unsubscribe = () => void

export interface Api {
  /** Baked in at preload time; the renderer branches its chrome on it. */
  platform: NodeJS.Platform

  /* === window === */
  winMinimize(): void
  winToggleMaximize(): void
  winClose(): void
  /**
   * Closing the window (or quitting) waits on the renderer: main asks through
   * this, the renderer saves and then calls `proceedClose` — or `cancelClose`
   * when the user keeps the app open. Subscribing tells main someone is listening.
   */
  onCloseRequested(cb: () => void): Unsubscribe
  /** The user is being asked; main must not time the close out meanwhile. */
  holdClose(): void
  proceedClose(): void
  cancelClose(): void
  onWinMaximized(cb: (maximized: boolean) => void): Unsubscribe

  /* === persistence + settings === */
  loadState(): Promise<PersistedState | null>
  saveState(state: PersistedState): Promise<void>
  loadArchive(): Promise<ArchiveEntry[]>
  saveArchive(archive: ArchiveEntry[]): Promise<void>
  loadRecents(): Promise<RecentWorkspace[]>
  saveRecents(recents: RecentWorkspace[]): Promise<void>
  loadLayouts(): Promise<SavedLayout[]>
  saveLayouts(layouts: SavedLayout[]): Promise<void>
  getSettings(): Promise<Settings>
  /** Merges `partial` into the stored settings and resolves the merged result. */
  saveSettings(partial: Partial<Settings>): Promise<Settings>
  onSettingsChanged(cb: (settings: Settings) => void): Unsubscribe

  /* === pty === */
  spawnPty(opts: SpawnOpts): Promise<boolean>
  writePty(id: string, data: string): void
  resizePty(id: string, cols: number, rows: number): void
  killPty(id: string): void
  /** Stop forwarding output (the pane is hidden); the process keeps running. */
  pausePty(id: string): void
  resumePty(id: string): void
  ptyCwd(id: string): Promise<string | null>
  onPtyData(cb: (event: PtyDataEvent) => void): Unsubscribe
  onPtyExit(cb: (event: PtyExitEvent) => void): Unsubscribe

  /* === Claude session transcripts === */
  registerSession(reg: PaneReg): void
  unregisterSession(id: string): void
  transcriptExists(cwd: string, sessionId: string, accountId?: string): Promise<boolean>
  onSessionUpdate(cb: (updates: SessionInfo[]) => void): Unsubscribe

  /* === Claude Code hooks === */
  hooksInstalled(): Promise<boolean>
  installHooks(): Promise<{ ok: true; alreadyInstalled: boolean } | { ok: false; error: string }>
  onHookEvent(cb: (event: HookEvent) => void): Unsubscribe

  /* === workbench === */
  /** What a workspace folder has of the workbench, without changing anything. */
  workbenchState(rootDir: string): Promise<WorkbenchSetupState>
  /** Install the rule, the page (if none), the captures folder and the git excludes. */
  setupWorkbench(rootDir: string, replaceModifiedRules?: boolean): Promise<WorkbenchSetupResult>
  /** Watch a root's page; every subscriber is sent the page as it stands. Refcounted in main. */
  watchWorkbench(id: string, rootDir: string): void
  unwatchWorkbench(id: string, rootDir: string): void
  onWorkbench(cb: (snapshot: WorkbenchSnapshot) => void): Unsubscribe

  /* === filesystem + explorer === */
  pickDir(): Promise<string | null>
  homeDir(): Promise<string>
  readDir(dir: string): Promise<FileTreeEntry[]>
  readFile(path: string): Promise<FileReadResult>
  /** Watch `dir` for this subscriber id; watchers are refcounted in main. */
  watchDir(id: string, dir: string): void
  unwatchDir(id: string, dir: string): void
  renamePath(oldPath: string, newName: string): Promise<FileOpResult>
  createFile(parentDir: string, name: string): Promise<FileOpResult>
  createDir(parentDir: string, name: string): Promise<FileOpResult>
  movePath(srcPath: string, destDir: string): Promise<FileOpResult>
  trashPath(path: string): Promise<FileOpResult>
  onFsChanged(cb: (dir: string) => void): Unsubscribe
  /**
   * A dropped File carries no path in a sandboxed renderer, so the renderer
   * asks the preload (webUtils) to translate the handle for it.
   */
  getDroppedFilePath(file: File): string

  /* === ssh + git === */
  sshHosts(): Promise<string[]>
  gitStatus(cwd: string): Promise<GitStatus>

  /* === usage meters === */
  getUsage(force?: boolean): Promise<UsageSnapshot>
  /** Every claude.ai artifact this machine's Claude Code sessions published, newest first. */
  listArtifacts(): Promise<ArtifactRecord[]>
  onUsage(cb: (usage: UsageSnapshot) => void): Unsubscribe

  /* === Claude accounts === */
  listAccounts(): Promise<ClaudeAccount[]>
  addAccount(
    input: AddAccountInput
  ): Promise<{ ok: true; account: ClaudeAccount } | { ok: false; error: string }>
  removeAccount(id: string): Promise<boolean>
  /** Start a `claude setup-token` PTY; `replaceAccountId` re-mints an account. */
  beginMint(label: string, replaceAccountId?: string): Promise<PendingMint | { error: string }>
  completeMint(
    ptyId: string,
    token: string
  ): Promise<{ ok: true; account: ClaudeAccount } | { ok: false; error: string }>
  cancelMint(ptyId: string): Promise<void>
  onAccountsChanged(cb: (accounts: ClaudeAccount[]) => void): Unsubscribe
  onMintDone(
    cb: (event: { ptyId: string; ok: boolean; account?: ClaudeAccount; error?: string }) => void
  ): Unsubscribe

  /* === remote === */
  relayStatus(): Promise<RelayStatus>
  /** The pairing key the phone needs. Shown in Settings, nowhere else. */
  relayKey(): Promise<string>
  /** Mint a new key; every paired phone has to pair again. */
  rotateRelayKey(): Promise<string>
  /** The renderer's latest view of every pane, for main to push to the relay. */
  publishRelaySnapshot(snapshot: HostSnapshot): void
  onRelayChanged(cb: (status: RelayStatus) => void): Unsubscribe
  /** A phone asked for a pane or a workspace; the renderer carries it out. */
  onRelayCommand(cb: (command: RelayCommand) => void): Unsubscribe
  /** Drop one phone; it forgets this machine's key. Rotate the key to revoke a phone you cannot reach. */
  disconnectRelayViewer(viewerId: string): void
  /**
   * A phone opened a pane: main asks for what the desktop's terminal shows,
   * serialised, since the raw output tail only carries partial frames of a
   * fullscreen UI. Answer with `replyRelayScreen`, `null` for a pane not here.
   */
  onRelayScreenRequest(cb: (request: RelayScreenRequest) => void): Unsubscribe
  replyRelayScreen(reply: RelayScreenReply): void

  /* === remote mode (this desktop as a viewer) === */
  remoteStatus(): Promise<RemoteStatus>
  /** Pair another desktop by its pairing key; the key stays in main. */
  addRemoteMachine(
    key: string,
    label: string
  ): Promise<{ ok: true; hostId: string } | { ok: false; error: string }>
  forgetRemoteMachine(hostId: string): void
  watchRemotePane(hostId: string, paneId: string): void
  unwatchRemotePane(hostId: string, paneId: string): void
  writeRemotePane(hostId: string, paneId: string, data: string): void
  addRemotePane(request: RemoteAddPane): void
  openRemoteWorkspace(hostId: string, rootDir: string): void
  /** Main shows the image picker itself and sends the bytes; resolves once the relay answers or fails. */
  attachToRemotePane(hostId: string, paneId: string): Promise<{ ok: boolean; error?: string }>
  onRemoteChanged(cb: (status: RemoteStatus) => void): Unsubscribe
  onRemoteScreen(cb: (screen: RemoteScreen) => void): Unsubscribe
  onRemoteOutput(cb: (output: RemoteOutput) => void): Unsubscribe
  onRemoteNotice(cb: (notice: RemoteNotice) => void): Unsubscribe

  /* === skills === */
  /** Every skill on this machine; `workspaceRoots` adds each one's project skills. */
  listSkills(workspaceRoots: string[]): Promise<SkillInfo[]>

  /* === updates === */
  /** The status main already holds; no network call. */
  getUpdateStatus(): Promise<UpdateStatus>
  /** Ask GitHub now. Resolves with the status the check produced. */
  checkForUpdate(): Promise<UpdateStatus>
  /** Quit and install a downloaded update. Only meaningful when `ready`. */
  installUpdate(): void
  onUpdateStatus(cb: (status: UpdateStatus) => void): Unsubscribe

  /* === todo board === */
  loadTodos(): Promise<TodoItem[]>
  /** Replace the whole list; main writes it and tells the other window. */
  saveTodos(items: TodoItem[]): void
  onTodosChanged(cb: (items: TodoItem[]) => void): Unsubscribe
  getTodoTargets(): Promise<TodoTargets>
  /** The main window's picture of its Claude panes, for the popped-out board. */
  publishTodoTargets(targets: TodoTargets): void
  onTodoTargets(cb: (targets: TodoTargets) => void): Unsubscribe
  /** Hand a todo to a Claude pane; the main window carries it out. */
  sendTodo(request: TodoSendRequest): void
  /** Bring the main window forward with this pane focused. */
  openTodoPane(paneId: string): void
  /** Main window only: what the board asked for. */
  onTodoCommand(cb: (command: TodoCommand) => void): Unsubscribe
  getTodoBoard(): Promise<TodoBoardState>
  setTodoBoard(partial: Partial<TodoBoardState>): void
  onTodoBoard(cb: (state: TodoBoardState) => void): Unsubscribe

  /* === profile === */
  /** Which copy of ADA this is and where it writes, for Settings to show. */
  getProfile(): Promise<ProfileInfo>
  /**
   * Save "Use my real setup" for the next launch; the default profile ignores it.
   * A failed save comes back as `ok: false` with the reason, so Settings can say so.
   */
  setUseRealSetup(on: boolean): Promise<{ ok: true; profile: ProfileInfo } | { ok: false; error: string }>

  /* === misc host services === */
  copyText(text: string): void
  revealPath(path: string): Promise<void>
  openExternal(url: string): void
  wslDistros(): Promise<string[]>
  cliProbe(candidate?: string): Promise<CliProbe>
  showNotification(notification: AppNotification): void
  onNotificationClick(cb: (paneId: string | undefined) => void): Unsubscribe
  revealLogs(): Promise<void>
  appVersion(): Promise<string>
  /** "Open at login", read from the OS rather than settings.json. */
  getLoginItem(): Promise<LoginItemStatus>
  /** Register or unregister; resolves with what the OS now has. */
  setLoginItem(enabled: boolean): Promise<LoginItemStatus>
}

/**
 * Every key of `Api`, spelled out. Written as a `Record<keyof Api, true>` so
 * TypeScript itself enforces completeness: adding a member to `Api` without
 * listing it here fails the typecheck.
 */
const API_KEY_RECORD: Record<keyof Api, true> = {
  platform: true,
  winMinimize: true,
  winToggleMaximize: true,
  winClose: true,
  onCloseRequested: true,
  holdClose: true,
  proceedClose: true,
  cancelClose: true,
  onWinMaximized: true,
  loadState: true,
  saveState: true,
  loadArchive: true,
  saveArchive: true,
  loadRecents: true,
  saveRecents: true,
  loadLayouts: true,
  saveLayouts: true,
  getSettings: true,
  saveSettings: true,
  onSettingsChanged: true,
  spawnPty: true,
  writePty: true,
  resizePty: true,
  killPty: true,
  pausePty: true,
  resumePty: true,
  ptyCwd: true,
  onPtyData: true,
  onPtyExit: true,
  registerSession: true,
  unregisterSession: true,
  transcriptExists: true,
  onSessionUpdate: true,
  hooksInstalled: true,
  installHooks: true,
  onHookEvent: true,
  workbenchState: true,
  setupWorkbench: true,
  watchWorkbench: true,
  unwatchWorkbench: true,
  onWorkbench: true,
  pickDir: true,
  homeDir: true,
  readDir: true,
  readFile: true,
  watchDir: true,
  unwatchDir: true,
  renamePath: true,
  createFile: true,
  createDir: true,
  movePath: true,
  trashPath: true,
  onFsChanged: true,
  getDroppedFilePath: true,
  sshHosts: true,
  gitStatus: true,
  getUsage: true,
  listArtifacts: true,
  onUsage: true,
  listAccounts: true,
  addAccount: true,
  removeAccount: true,
  beginMint: true,
  completeMint: true,
  cancelMint: true,
  onAccountsChanged: true,
  onMintDone: true,
  relayStatus: true,
  relayKey: true,
  rotateRelayKey: true,
  publishRelaySnapshot: true,
  onRelayChanged: true,
  onRelayCommand: true,
  disconnectRelayViewer: true,
  onRelayScreenRequest: true,
  replyRelayScreen: true,
  remoteStatus: true,
  addRemoteMachine: true,
  forgetRemoteMachine: true,
  watchRemotePane: true,
  unwatchRemotePane: true,
  writeRemotePane: true,
  addRemotePane: true,
  openRemoteWorkspace: true,
  attachToRemotePane: true,
  onRemoteChanged: true,
  onRemoteScreen: true,
  onRemoteOutput: true,
  onRemoteNotice: true,
  listSkills: true,
  getUpdateStatus: true,
  checkForUpdate: true,
  installUpdate: true,
  onUpdateStatus: true,
  loadTodos: true,
  saveTodos: true,
  onTodosChanged: true,
  getTodoTargets: true,
  publishTodoTargets: true,
  onTodoTargets: true,
  sendTodo: true,
  openTodoPane: true,
  onTodoCommand: true,
  getTodoBoard: true,
  setTodoBoard: true,
  onTodoBoard: true,
  getProfile: true,
  setUseRealSetup: true,
  copyText: true,
  revealPath: true,
  openExternal: true,
  wslDistros: true,
  cliProbe: true,
  showNotification: true,
  onNotificationClick: true,
  revealLogs: true,
  appVersion: true,
  getLoginItem: true,
  setLoginItem: true
}

export const API_KEYS: readonly (keyof Api)[] = Object.keys(API_KEY_RECORD) as (keyof Api)[]
