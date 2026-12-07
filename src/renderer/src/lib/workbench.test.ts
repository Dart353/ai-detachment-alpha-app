import { describe, expect, it } from 'vitest'
import type { WorkbenchSnapshot, WorkbenchTask } from '../../../shared/types'
import {
  agentPagePathOf,
  bellText,
  defaultTask,
  feedbackBlocker,
  feedbackMessage,
  filterTasks,
  groupTasks,
  isWorkbenchPane,
  liveTasks,
  mediaUrl,
  newlyWanting,
  pageStatus,
  resolvePageLink,
  shortAge,
  taskSummary,
  tasksInScope,
  updatedText,
  wantingSections,
  workbenchBellTarget,
  workbenchOfBellTarget,
  workbenchPathOf,
  workbenchScopeOf
} from './workbench'

function task(
  agent: string,
  status: WorkbenchTask['status'],
  question: string | null = null,
  paneId: string | null = null
): WorkbenchTask {
  return {
    agent,
    title: agent.toUpperCase(),
    status,
    now: null,
    counts: null,
    question,
    captures: 0,
    steps: [],
    media: [],
    artifacts: [],
    page: paneId ? `.workbench/${paneId}.html` : 'workbench.html',
    paneId,
    updatedAt: 0
  }
}

function page(...sections: WorkbenchTask[]): WorkbenchSnapshot {
  return { rootDir: '/p', exists: true, sections, readAt: 0 }
}

describe('where the pages are', () => {
  it('joins with the root’s own separator', () => {
    expect(workbenchPathOf('/Users/me/app')).toBe('/Users/me/app/workbench.html')
    expect(workbenchPathOf('/Users/me/app/')).toBe('/Users/me/app/workbench.html')
    expect(workbenchPathOf('C:\\dev\\app')).toBe('C:\\dev\\app\\workbench.html')
    expect(agentPagePathOf('/p', 'p_1')).toBe('/p/.workbench/p_1.html')
    expect(agentPagePathOf('C:\\dev\\app', 'p_1')).toBe('C:\\dev\\app\\.workbench\\p_1.html')
  })

  it('tells a workspace’s workbench pane from an agent’s, and from any other file', () => {
    expect(workbenchScopeOf({ kind: 'viewer', filePath: '/p/workbench.html' }, '/p')).toEqual({ kind: 'workspace' })
    expect(workbenchScopeOf({ kind: 'viewer', filePath: '/p/.workbench/p_1.html' }, '/p')).toEqual({
      kind: 'agent',
      paneId: 'p_1'
    })
    expect(workbenchScopeOf({ kind: 'viewer', filePath: '/p/.workbench/deep/p_1.html' }, '/p')).toBeNull()
    expect(isWorkbenchPane({ kind: 'viewer', filePath: '/p/other.html' }, '/p')).toBe(false)
    expect(isWorkbenchPane({ kind: 'terminal' }, '/p')).toBe(false)
  })
})

describe('whose tasks a pane shows', () => {
  const snapshot = page(
    task('shared', 'working'),
    task('a', 'needs-input', null, 'p_a'),
    task('gone', 'needs-input', null, 'p_closed')
  )

  it('shows an agent pane only that agent’s tasks', () => {
    expect(tasksInScope(snapshot, { kind: 'agent', paneId: 'p_a' }, new Set(['p_a'])).map((t) => t.agent)).toEqual(['a'])
  })

  it('shows the workspace everything that still has a pane behind it', () => {
    expect(tasksInScope(snapshot, { kind: 'workspace' }, new Set(['p_a'])).map((t) => t.agent)).toEqual(['shared', 'a'])
    expect(liveTasks(undefined, new Set())).toEqual([])
  })
})

describe('newlyWanting', () => {
  it('rings for nothing on the first look at a page', () => {
    expect(newlyWanting(undefined, page(task('a', 'needs-input')))).toEqual([])
  })

  it('rings when a task starts waiting', () => {
    const rung = newlyWanting(page(task('a', 'working')), page(task('a', 'needs-input', 'Which one?')))
    expect(rung.map((s) => s.agent)).toEqual(['a'])
  })

  it('rings when a task becomes blocked', () => {
    expect(newlyWanting(page(task('a', 'working')), page(task('a', 'blocked')))).toHaveLength(1)
  })

  it('does not ring again for the same wait on a re-read', () => {
    const waiting = page(task('a', 'needs-input', 'Which one?'))
    expect(newlyWanting(waiting, page(task('a', 'needs-input', 'Which one?')))).toEqual([])
  })

  it('rings again when the waiting task asks something new', () => {
    const before = page(task('a', 'needs-input', 'Which one?'))
    expect(newlyWanting(before, page(task('a', 'needs-input', 'And the colour?')))).toHaveLength(1)
  })

  it('keeps two agents with the same slug apart', () => {
    const before = page(task('fix', 'needs-input', 'Q', 'p_a'))
    const after = page(task('fix', 'needs-input', 'Q', 'p_a'), task('fix', 'needs-input', 'Q', 'p_b'))
    expect(newlyWanting(before, after).map((t) => t.paneId)).toEqual(['p_b'])
  })

  it('never rings for a task finishing', () => {
    expect(newlyWanting(page(task('a', 'working')), page(task('a', 'done')))).toEqual([])
  })
})

describe('the rail', () => {
  const tasks = [task('c', 'done'), task('b', 'working'), task('a', 'needs-input'), task('d', 'blocked')]

  it('counts the waiting tasks', () => {
    expect(wantingSections(tasks).map((s) => s.agent)).toEqual(['a', 'd'])
  })

  it('reports the worst status', () => {
    expect(pageStatus([])).toBeNull()
    expect(pageStatus([task('a', 'done'), task('b', 'working')])).toBe('working')
    expect(pageStatus([task('a', 'blocked'), task('b', 'needs-input')])).toBe('needs-input')
    expect(pageStatus([task('a', 'done')])).toBe('done')
  })

  it('groups by who has to move, and opens on a task that needs the user', () => {
    const groups = groupTasks(tasks)
    expect(groups.needsYou.map((t) => t.agent)).toEqual(['a', 'd'])
    expect(groups.working.map((t) => t.agent)).toEqual(['b'])
    expect(groups.done.map((t) => t.agent)).toEqual(['c'])
    expect(defaultTask(tasks)?.agent).toBe('a')
    expect(defaultTask([task('c', 'done'), task('b', 'working')])?.agent).toBe('b')
    expect(defaultTask([])).toBeNull()
  })

  it('filters on the title, the agent and the current step', () => {
    expect(filterTasks(tasks, ' B ').map((t) => t.agent)).toEqual(['b'])
    expect(filterTasks(tasks, '')).toHaveLength(4)
  })

  it('summarises a task in a line', () => {
    expect(taskSummary(task('a', 'needs-input'))).toBe('Your turn')
    expect(taskSummary(task('a', 'blocked'))).toBe('Blocked')
    expect(taskSummary({ ...task('a', 'working'), steps: [{ text: 'Writing tests', state: 'working' }] })).toBe(
      'Writing tests'
    )
    expect(taskSummary({ ...task('a', 'working'), counts: { done: 2, working: 0, queued: 2 } })).toBe('2 of 4 done')
    expect(taskSummary({ ...task('a', 'done'), counts: { done: 3, working: 0, queued: 0 } })).toBe('Done · 3 of 3')
  })

  it('says how long ago in as little room as it has', () => {
    const minute = 60_000
    expect(shortAge(1000, 1000 + 20_000)).toBe('now')
    expect(shortAge(0, 8 * minute)).toBe('8m')
    expect(shortAge(0, 130 * minute)).toBe('2h')
    expect(shortAge(0, 50 * 60 * minute)).toBe('2d')
    expect(updatedText(0, 0)).toBe('Updated just now')
    expect(updatedText(0, 8 * minute)).toBe('Updated 8 min ago')
    expect(updatedText(0, 26 * 60 * minute)).toBe('Updated 1 day ago')
  })
})

describe('links out of a page', () => {
  it('resolves against the page’s own folder', () => {
    expect(resolvePageLink('/p', '.workbench/p_1.html', 'after.png')).toBe('/p/.workbench/after.png')
    expect(resolvePageLink('/p', '.workbench/p_1.html', '../src/a%20b.ts')).toBe('/p/src/a b.ts')
    expect(resolvePageLink('/p', 'workbench.html', '.workbench/after.png?v=2')).toBe('/p/.workbench/after.png')
    expect(resolvePageLink('C:\\dev\\app', '.workbench/p_1.html', 'after.png')).toBe('C:\\dev\\app\\.workbench\\after.png')
  })

  it('refuses anything that leaves the folder or the disk', () => {
    expect(resolvePageLink('/p', '.workbench/p_1.html', '../../etc/passwd')).toBeNull()
    expect(resolvePageLink('/p', 'workbench.html', 'https://example.com/x.png')).toBeNull()
    expect(resolvePageLink('/p', 'workbench.html', 'data:image/png;base64,AAAA')).toBeNull()
    expect(resolvePageLink('/p', 'workbench.html', '//host/x.png')).toBeNull()
  })

  it('shows a capture through the file scheme, re-read when the page changes', () => {
    const shot = { ...task('a', 'working', null, 'p_1'), updatedAt: 42 }
    expect(mediaUrl('/p', shot, 'after shot.png')).toBe('ada-file://local/p/.workbench/after%20shot.png?v=42')
    expect(mediaUrl('/p', shot, 'http://x/y.png')).toBeNull()
  })
})

describe('comments', () => {
  const settings = { title: 'Build the settings page' }

  it('tells the agent which task and which part the words are about', () => {
    expect(feedbackMessage(settings, { kind: 'step', text: 'Tests' }, 'Cover the reset\nbutton too')).toBe(
      '[Workbench feedback] On "Build the settings page", about step "Tests": Cover the reset button too'
    )
    expect(feedbackMessage(settings, { kind: 'task' }, 'Looks good')).toBe(
      '[Workbench feedback] On "Build the settings page": Looks good'
    )
    expect(
      feedbackMessage(settings, { kind: 'capture', src: 'mac.png', caption: 'Settings on the Mac' }, 'Too wide')
    ).toContain('about capture "Settings on the Mac" (mac.png): Too wide')
  })

  it('says why a comment cannot be delivered', () => {
    const claude = { kind: 'claude' as const, name: 'Agent 2' }
    const reachable = { task: { paneId: 'p_1' }, pane: claude, exited: false, promptOnScreen: false }
    expect(feedbackBlocker(reachable)).toBeNull()
    expect(feedbackBlocker({ ...reachable, task: { paneId: null } })).toMatch(/outside/)
    expect(feedbackBlocker({ ...reachable, pane: undefined })).toMatch(/closed/)
    expect(feedbackBlocker({ ...reachable, exited: true })).toBe('Agent 2 has exited.')
    expect(feedbackBlocker({ ...reachable, promptOnScreen: true })).toMatch(/Answer it in its pane/)
  })
})

describe('bells', () => {
  it('says who, which task and what it asks', () => {
    expect(bellText('my-app', task('a', 'needs-input', 'English or Spanish?'))).toEqual({
      title: 'my-app needs you',
      body: 'A\nEnglish or Spanish?'
    })
    expect(bellText('my-app', task('a', 'blocked'), 'Agent 2')).toEqual({ title: 'Agent 2 needs you', body: 'A\nBlocked' })
  })

  it('round-trips a click target and leaves real pane ids alone', () => {
    expect(workbenchOfBellTarget(workbenchBellTarget('w_1'))).toEqual({ workspaceId: 'w_1', paneId: null })
    expect(workbenchOfBellTarget(workbenchBellTarget('w_1', 'p_9'))).toEqual({ workspaceId: 'w_1', paneId: 'p_9' })
    expect(workbenchOfBellTarget('p123')).toBeNull()
  })
})
