import { describe, expect, it } from 'vitest'
import type { SessionInfo, Workspace } from '../../../shared/types'
import { buildHostSnapshot } from './hostSnapshot'

const layout = { v: 2 as const, snap: { cols: 12, rows: 8 }, zones: [], assign: {} }
const explorer = { open: false, width: 240, expanded: [] }

const workspace: Workspace = {
  id: 'ws1',
  name: 'api',
  rootDir: '/home/me/dev/api',
  layout,
  explorer,
  panes: [
    {
      id: 'p1',
      name: 'agent',
      kind: 'claude',
      cwd: '/home/me/dev/api',
      createdAt: 1,
      sessionId: 'sess-secret',
      accountId: 'work',
      color: '#8be'
    },
    { id: 'p2', name: 'shell', kind: 'terminal', cwd: '/home/me/dev/api', createdAt: 2 }
  ]
}

const session: SessionInfo = {
  paneId: 'p1',
  sessionId: 'sess-secret',
  title: 'Fix the login bug',
  lastPrompt: 'why does login 500',
  model: 'opus',
  permissionMode: null,
  gitBranch: 'main',
  jsonlStatus: 'turn-idle',
  turnState: 'ended',
  lastWriteMs: 50
}

describe('buildHostSnapshot', () => {
  it('carries the status, transcript facts and colour per pane', () => {
    const snapshot = buildHostSnapshot({
      workspaces: [workspace],
      recents: [{ name: 'api', rootDir: '/home/me/dev/api', lastOpenedAt: 5 }],
      status: { p1: 'attention', p2: 'idle' },
      sessions: { p1: session },
      lastActivity: { p1: 90 },
      now: 100
    })
    expect(snapshot.updatedAt).toBe(100)
    expect(snapshot.recents).toEqual([{ name: 'api', rootDir: '/home/me/dev/api' }])
    expect(snapshot.workspaces).toHaveLength(1)
    expect(snapshot.workspaces[0]).toMatchObject({ id: 'ws1', name: 'api', rootDir: '/home/me/dev/api' })
    expect(snapshot.workspaces[0].panes[0]).toEqual({
      id: 'p1',
      name: 'agent',
      kind: 'claude',
      status: 'attention',
      color: '#8be',
      title: 'Fix the login bug',
      lastPrompt: 'why does login 500',
      model: 'opus',
      summary: 'Needs your answer',
      lastActivity: 90
    })
  })

  it('summarises a working agent by its title, falling back to the last prompt', () => {
    const build = (status: 'working' | 'done', over: Partial<SessionInfo>): string | null =>
      buildHostSnapshot({
        workspaces: [workspace],
        recents: [],
        status: { p1: status },
        sessions: { p1: { ...session, ...over } },
        lastActivity: {},
        now: 100
      }).workspaces[0].panes[0].summary
    expect(build('working', {})).toBe('Fix the login bug')
    expect(build('done', { title: null })).toBe('why does login 500')
    expect(build('working', { title: null, lastPrompt: null })).toBeNull()
  })

  it('reads a fresh agent with no transcript as starting, briefly', () => {
    const fresh: Workspace = {
      ...workspace,
      panes: [{ id: 'p3', name: 'new', kind: 'claude', cwd: '/x', createdAt: 1000, model: 'sonnet' }]
    }
    const at = (now: number, status: 'idle' | 'working' | 'attention'): { status: string; summary: string | null; model: string | null } => {
      const pane = buildHostSnapshot({
        workspaces: [fresh],
        recents: [],
        status: { p3: status },
        sessions: {},
        lastActivity: {},
        now
      }).workspaces[0].panes[0]
      return { status: pane.status, summary: pane.summary, model: pane.model }
    }
    expect(at(2000, 'idle')).toEqual({ status: 'starting', summary: 'Starting up', model: 'sonnet' })
    expect(at(2000, 'working').status).toBe('starting')
    expect(at(2000, 'attention').status).toBe('attention')
    expect(at(1000 + 60_000, 'idle').status).toBe('idle')
  })

  it('defaults an unresolved pane to idle and never drops it', () => {
    const snapshot = buildHostSnapshot({
      workspaces: [workspace],
      recents: [],
      status: {},
      sessions: {},
      lastActivity: {},
      now: 1
    })
    // p1 is a claude pane made a moment ago with no transcript yet: starting.
    expect(snapshot.workspaces[0].panes.map((pane) => pane.status)).toEqual(['starting', 'idle'])
    expect(snapshot.workspaces[0].panes[1]).toEqual({
      id: 'p2',
      name: 'shell',
      kind: 'terminal',
      status: 'idle',
      title: null,
      lastPrompt: null,
      model: null,
      summary: null,
      lastActivity: 0
    })
  })

  it('publishes the canvas: each tile and the pane in it, nothing stale', () => {
    const laidOut: Workspace = {
      ...workspace,
      focusedPaneId: 'p2',
      maximizedPaneId: 'gone',
      layout: {
        v: 2,
        snap: { cols: 12, rows: 8 },
        zones: [
          { id: 'z1', x: 0, y: 0, w: 50, h: 100 },
          { id: 'z2', x: 50, y: 0, w: 50, h: 100 }
        ],
        assign: { p1: 'z1', p2: 'z2', ghost: 'z1', p1b: 'nowhere' }
      }
    }
    const snapshot = buildHostSnapshot({
      workspaces: [laidOut],
      recents: [],
      status: {},
      sessions: {},
      lastActivity: {},
      now: 1
    })
    expect(snapshot.workspaces[0].layout).toEqual({
      zones: [
        { id: 'z1', x: 0, y: 0, w: 50, h: 100 },
        { id: 'z2', x: 50, y: 0, w: 50, h: 100 }
      ],
      assign: { p1: 'z1', p2: 'z2' },
      focusedPaneId: 'p2'
    })
  })

  it('leaks no session, account or cwd', () => {
    const text = JSON.stringify(
      buildHostSnapshot({
        workspaces: [workspace],
        recents: [],
        status: {},
        sessions: { p1: session },
        lastActivity: {},
        now: 1
      })
    )
    expect(text).not.toContain('sess-secret')
    expect(text).not.toContain('"work"')
    expect(text).not.toContain('cwd')
  })

  it('publishes the tag a remote client added a pane with, and nothing for others', () => {
    const tagged: Workspace = {
      ...workspace,
      panes: [{ ...workspace.panes[0], tag: 'claudeometer:review:acme/api#12' }, workspace.panes[1]]
    }
    const [first, second] = buildHostSnapshot({
      workspaces: [tagged],
      recents: [],
      status: {},
      sessions: {},
      lastActivity: {},
      now: 1
    }).workspaces[0].panes
    expect(first.tag).toBe('claudeometer:review:acme/api#12')
    expect('tag' in second).toBe(false)
  })
})

describe('the workbench in the feed', () => {
  const workspace = {
    id: 'w1',
    name: 'api',
    rootDir: '/home/me/dev/api',
    layout: { v: 2 as const, snap: { cols: 12, rows: 12 }, zones: [], assign: {} },
    panes: [],
    explorer: { open: false, width: 240, expanded: [] }
  }
  const inputs = { workspaces: [workspace], recents: [], status: {}, sessions: {}, lastActivity: {}, now: 1 }

  it('sends the tasks as text rows, with progress as done of total', () => {
    const snapshot = buildHostSnapshot({
      ...inputs,
      workbench: {
        '/home/me/dev/api': {
          rootDir: '/home/me/dev/api',
          exists: true,
          readAt: 0,
          sections: [
            {
              agent: 'claude: login',
              title: 'Fix login',
              status: 'needs-input',
              now: 'Waiting',
              counts: { done: 2, working: 1, queued: 1 },
              question: 'Which page?',
              captures: 2,
              steps: [],
              media: [],
              artifacts: [],
              page: 'workbench.html',
              paneId: null,
              updatedAt: 0
            },
            {
              agent: 'claude: gone',
              title: 'From a closed pane',
              status: 'needs-input',
              now: null,
              counts: null,
              question: null,
              captures: 0,
              steps: [],
              media: [],
              artifacts: [],
              page: '.workbench/p_closed.html',
              paneId: 'p_closed',
              updatedAt: 0
            }
          ]
        }
      }
    })
    expect(snapshot.workspaces[0].workbench).toEqual([
      {
        agent: 'claude: login',
        title: 'Fix login',
        status: 'needs-input',
        now: 'Waiting',
        question: 'Which page?',
        progress: { done: 2, total: 4 },
        captures: 2
      }
    ])
  })

  it('leaves the field out for a folder with no workbench', () => {
    expect('workbench' in buildHostSnapshot(inputs).workspaces[0]).toBe(false)
    const missing = { rootDir: workspace.rootDir, exists: false, sections: [], readAt: 0 }
    expect(
      'workbench' in buildHostSnapshot({ ...inputs, workbench: { [workspace.rootDir]: missing } }).workspaces[0]
    ).toBe(false)
  })
})
