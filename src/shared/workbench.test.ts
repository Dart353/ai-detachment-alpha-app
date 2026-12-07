import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  WORKBENCH_CAPTURES_DIR,
  WORKBENCH_EMPTY_PAGE,
  WORKBENCH_ENV,
  WORKBENCH_FEEDBACK_PREFIX,
  WORKBENCH_FILE,
  WORKBENCH_INSTRUCTIONS,
  WORKBENCH_MAX_BYTES,
  WORKBENCH_SKELETON,
  WORKBENCH_TOKENS,
  agentPageOf,
  paneOfPageFile,
  parseWorkbench,
  wantsUser
} from './workbench'

const tokensCss = readFileSync(
  fileURLToPath(new URL('../renderer/src/styles/tokens.css', import.meta.url)),
  'utf8'
)

/** A section the way an agent following the rules writes one. */
function section(attrs: string, body: string): string {
  return `<section ${attrs}>${body}</section>`
}

function page(...sections: string[]): string {
  return WORKBENCH_SKELETON.replace(/<section[\s\S]*<\/section>/, sections.join('\n'))
}

describe('the workbench contract', () => {
  it('ships a skeleton whose example is not mistaken for a task', () => {
    expect(parseWorkbench(WORKBENCH_SKELETON)).toEqual([])
    expect(parseWorkbench(WORKBENCH_EMPTY_PAGE)).toEqual([])
  })

  it('ships a skeleton that reads as one working task once an agent names it', () => {
    expect(parseWorkbench(WORKBENCH_SKELETON.replace('your-task-slug', 'fix-login'))).toMatchObject([
      {
        agent: 'claude: fix-login',
        title: 'Task',
        status: 'working',
        now: 'Describe the step you are on.',
        counts: { done: 0, working: 1, queued: 1 },
        question: null,
        steps: [
          { text: 'Current step', state: 'working' },
          { text: 'Next step', state: 'queued' }
        ]
      }
    ])
  })

  it('tells agents where their own page is, and how the user’s comments arrive', () => {
    expect(WORKBENCH_INSTRUCTIONS).toContain(WORKBENCH_ENV)
    expect(WORKBENCH_INSTRUCTIONS).toContain(WORKBENCH_FEEDBACK_PREFIX)
  })

  it('names a pane’s page and reads the pane back out of the name', () => {
    expect(agentPageOf('p_1f3c')).toBe('.workbench/p_1f3c.html')
    expect(paneOfPageFile('p_1f3c.html')).toBe('p_1f3c')
    expect(paneOfPageFile('after.png')).toBeNull()
    expect(paneOfPageFile('../x.html')).toBeNull()
  })

  it('ends the instructions with the skeleton, so an agent can create the page', () => {
    expect(WORKBENCH_INSTRUCTIONS).toContain(WORKBENCH_SKELETON)
    expect(WORKBENCH_INSTRUCTIONS).toContain(WORKBENCH_FILE)
  })

  it('tells agents where captures go', () => {
    expect(WORKBENCH_INSTRUCTIONS).toContain(`${WORKBENCH_CAPTURES_DIR}/`)
  })

  it('keeps the rule small enough to load into every session', () => {
    expect(Buffer.byteLength(WORKBENCH_INSTRUCTIONS)).toBeLessThan(8 * 1024)
  })

  it('gives the page no network: no remote URL anywhere in the skeleton', () => {
    expect(WORKBENCH_SKELETON).not.toMatch(/https?:\/\//)
  })

  it('repeats the app tokens exactly, so the page cannot drift from the palette', () => {
    for (const [name, value] of Object.entries(WORKBENCH_TOKENS)) {
      const declared = new RegExp(`${name}:\\s*([^;]+);`).exec(tokensCss)
      expect(declared?.[1].trim(), name).toBe(value)
    }
  })
})

describe('parseWorkbench', () => {
  it('reads every part of a full section', () => {
    const html = page(
      section(
        'data-agent="claude: fix-login" data-status="needs-input"',
        `<h2>Fix the login redirect</h2>
         <div class="now"><strong>Right now</strong><br>Waiting on which page to return to.</div>
         <p class="counts">2 done · 0 in progress · 1 queued</p>
         <p class="question">Should sign-in return to <em>the last page</em> or the dashboard?</p>`
      )
    )
    expect(parseWorkbench(html)).toEqual([
      {
        agent: 'claude: fix-login',
        title: 'Fix the login redirect',
        status: 'needs-input',
        now: 'Waiting on which page to return to.',
        counts: { done: 2, working: 0, queued: 1 },
        question: 'Should sign-in return to the last page or the dashboard?',
        captures: 0,
        steps: [],
        media: [],
        artifacts: []
      }
    ])
  })

  it('keeps several agents apart, in page order', () => {
    const html = page(
      section('data-agent="claude: a" data-status="done"', '<h2>A</h2>'),
      section('data-agent="claude: b" data-status="blocked"', '<h2>B</h2>')
    )
    expect(parseWorkbench(html).map((s) => [s.agent, s.status])).toEqual([
      ['claude: a', 'done'],
      ['claude: b', 'blocked']
    ])
  })

  it('takes attributes in any order and quoted either way', () => {
    const html = `<section class="x" data-status='done' data-agent=claude:solo><h2>Solo</h2></section>`
    expect(parseWorkbench(html)[0]).toMatchObject({ agent: 'claude:solo', status: 'done' })
  })

  it('reads an unknown or missing status as working', () => {
    const html = page(
      section('data-agent="claude: a" data-status="thinking"', '<h2>A</h2>'),
      section('data-agent="claude: b"', '<h2>B</h2>')
    )
    expect(parseWorkbench(html).map((s) => s.status)).toEqual(['working', 'working'])
  })

  it('falls back to the agent for a section with no heading, and nulls for missing parts', () => {
    expect(parseWorkbench(section('data-agent="claude: bare"', '<p>hi</p>'))).toEqual([
      { agent: 'claude: bare', title: 'claude: bare', status: 'working', now: null, counts: null, question: null, captures: 0, steps: [], media: [], artifacts: [] }
    ])
  })

  it('reads the plan, the captures and the artifacts', () => {
    const [task] = parseWorkbench(
      section(
        'data-agent="claude: ui" data-status="working"',
        `<ul class="progress">
           <li data-state="done">Layout</li>
           <li data-state="working">Theme &amp; <b>reset</b></li>
           <li data-state="queued">Tests</li>
           <li>not a step</li>
         </ul>
         <img src="settings.png" alt="Settings on the Mac">
         <video src='flow.mp4' title="Reset flow" controls></video>
         <img alt="no source">
         <a href="../src/Settings.tsx">Settings.tsx</a> <a href="#top">top</a>
         <a href="../src/Settings.tsx">again</a>`
      )
    )
    expect(task.steps).toEqual([
      { text: 'Layout', state: 'done' },
      { text: 'Theme & reset', state: 'working' },
      { text: 'Tests', state: 'queued' }
    ])
    // No counts line: the plan is counted instead.
    expect(task.counts).toEqual({ done: 1, working: 1, queued: 1 })
    expect(task.media).toEqual([
      { kind: 'image', src: 'settings.png', caption: 'Settings on the Mac' },
      { kind: 'video', src: 'flow.mp4', caption: 'Reset flow' }
    ])
    expect(task.artifacts).toEqual([{ href: '../src/Settings.tsx', label: 'Settings.tsx' }])
  })

  it('skips sections that are not tasks, and commented-out ones', () => {
    const html = `<section><h2>About</h2></section>
      <!-- <section data-agent="claude: old" data-status="blocked"><h2>Old</h2></section> -->
      <section data-agent="claude: live"><h2>Live</h2></section>`
    expect(parseWorkbench(html).map((s) => s.agent)).toEqual(['claude: live'])
  })

  it('treats "None." and friends as no question', () => {
    for (const none of ['None.', 'None. No input needed.', 'none', 'N/A', 'Nothing yet']) {
      const html = section('data-agent="claude: a"', `<p class="question">${none}</p>`)
      expect(parseWorkbench(html)[0].question, none).toBeNull()
    }
  })

  it('decodes entities and flattens markup to one line', () => {
    const html = section(
      'data-agent="claude: a"',
      '<h2>Fish &amp; chips &#8212; &lt;now&gt;</h2><div class="now">one<br/>two\n\nthree</div>'
    )
    expect(parseWorkbench(html)[0]).toMatchObject({ title: 'Fish & chips — <now>', now: 'one two three' })
  })

  it('counts the screenshots and recordings a section shows', () => {
    const html = section(
      'data-agent="claude: a"',
      '<h2>T</h2><img src=".workbench/before.png"><IMG src=".workbench/after.png"><video src=".workbench/flow.mp4" controls></video>'
    )
    expect(parseWorkbench(html)[0].captures).toBe(3)
  })

  it('ignores script and style text', () => {
    const html = section(
      'data-agent="claude: a"',
      '<h2>T</h2><div class="now"><script>alert(1)</script>Building<style>p{}</style></div>'
    )
    expect(parseWorkbench(html)[0].now).toBe('Building')
  })

  it('caps long text', () => {
    const html = section('data-agent="claude: a"', `<h2>${'x'.repeat(5000)}</h2>`)
    expect(parseWorkbench(html)[0].title.length).toBeLessThanOrEqual(300)
  })

  it('caps the number of sections', () => {
    const many = Array.from({ length: 80 }, (_, i) => section(`data-agent="claude: t${i}"`, `<h2>${i}</h2>`))
    expect(parseWorkbench(many.join(''))).toHaveLength(50)
  })

  it('refuses an oversized page instead of parsing it', () => {
    const huge = section('data-agent="claude: a"', 'x'.repeat(WORKBENCH_MAX_BYTES))
    expect(parseWorkbench(huge)).toEqual([])
  })

  it('survives an unclosed section without hanging', () => {
    expect(parseWorkbench('<section data-agent="claude: a"><h2>Half')).toEqual([])
  })
})

describe('wantsUser', () => {
  it('is true only for needs-input and blocked', () => {
    expect(wantsUser({ status: 'needs-input' })).toBe(true)
    expect(wantsUser({ status: 'blocked' })).toBe(true)
    expect(wantsUser({ status: 'working' })).toBe(false)
    expect(wantsUser({ status: 'done' })).toBe(false)
  })
})
