/**
 * The workbench: a live HTML page each agent keeps up to date as it works, so
 * the user can follow the work — the plan, where it is in it, what the UI
 * looks like right now — without reading a terminal.
 *
 * One page per agent. A workspace often runs several Claude panes on unrelated
 * tasks, and one shared page made them take turns rewriting each other's file.
 * ADA hands every Claude pane the path of its own page in `ADA_WORKBENCH`
 * (`.workbench/<pane id>.html`); a session started outside ADA has no such
 * variable and falls back to the shared `workbench.html` at the root.
 *
 * The pages belong to the agents. ADA writes an empty root page once, at
 * setup, and never edits any page again. ADA's side is reading: `parseWorkbench`
 * pulls each task out as plain data, and the workbench view draws it — the
 * agent's markup is data, not what is shown.
 *
 * Claude learns the contract from `WORKBENCH_INSTRUCTIONS`, installed as a
 * project rule (`.claude/rules/ada-workbench.md`), which Claude Code loads
 * into every session started in the folder — ADA's panes, a resumed session,
 * or `claude` typed by hand.
 *
 * Pure and dependency-free: main parses with it, the tests run it, and
 * nothing here may touch the DOM, because main has none.
 */

/** The shared page at the workspace root, for sessions ADA did not start. */
export const WORKBENCH_FILE = 'workbench.html'

/** Where the instructions are installed, relative to the workspace root. */
export const WORKBENCH_RULES_FILE = '.claude/rules/ada-workbench.md'

/**
 * Where each agent's own page lives, and where agents keep the screenshots
 * and recordings their pages show. Kept out of git with the root page, so
 * neither ever ends up in a commit.
 */
export const WORKBENCH_CAPTURES_DIR = '.workbench'

/** The variable a Claude pane finds the path of its own page in. */
export const WORKBENCH_ENV = 'ADA_WORKBENCH'

/** How a comment the user leaves on the workbench starts when it reaches the agent. */
export const WORKBENCH_FEEDBACK_PREFIX = '[Workbench feedback]'

/**
 * Bumped whenever the instructions change in a way an installed copy should
 * be offered the update for. The installed file carries it in its marker.
 */
export const WORKBENCH_INSTRUCTIONS_VERSION = 2

/** A pane's page, relative to the workspace root, '/'-separated. */
export function agentPageOf(paneId: string): string {
  return `${WORKBENCH_CAPTURES_DIR}/${paneId}.html`
}

const AGENT_PAGE_RE = /^([A-Za-z0-9_-]+)\.html?$/

/** The pane a file in the pages folder belongs to; null when it is not a page. */
export function paneOfPageFile(fileName: string): string | null {
  return AGENT_PAGE_RE.exec(fileName)?.[1] ?? null
}

/** What an agent declares about its own task. */
export type WorkbenchStatus = 'working' | 'needs-input' | 'blocked' | 'done'

export const WORKBENCH_STATUSES: readonly WorkbenchStatus[] = [
  'working',
  'needs-input',
  'blocked',
  'done'
]

/**
 * The page's colours. A standalone page cannot read the app's CSS variables,
 * so these repeat `styles/tokens.css` — the test holds them to it, so the
 * palette (and its no-red rule) cannot drift here.
 */
export const WORKBENCH_TOKENS = {
  '--ada-accent': '#f05219',
  '--ada-warn': '#e0784a',
  '--ada-done': '#7ec27a',
  '--ada-bg-window': '#1c1c1f',
  '--ada-bg-pane-header': '#141417',
  '--ada-text-strong': '#f0f0f3',
  '--ada-text-primary': '#e7e7ea',
  '--ada-text-tertiary': '#a3a3aa',
  '--ada-text-muted': '#8b8b93',
  '--ada-line-10': 'rgba(255, 255, 255, 0.1)'
} as const

const TOKEN_CSS = Object.entries(WORKBENCH_TOKENS)
  .map(([name, value]) => `${name}:${value}`)
  .join(';')

/**
 * The shared style block, for a page opened as a plain file. Agents are told
 * to keep it as it is, so every page — whoever wrote it — looks the same.
 */
export const WORKBENCH_STYLE_TAG = `<style id="ada-workbench-style">
:root{${TOKEN_CSS};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:16px;background:var(--ada-bg-window);color:var(--ada-text-primary);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{margin-bottom:14px}
h1{margin:0;font-size:16px;color:var(--ada-text-strong)}
h2{margin:0 0 6px;font-size:14px;color:var(--ada-text-strong)}
h3{margin:12px 0 4px;font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--ada-text-muted)}
section{margin:0 0 12px;padding:12px 14px;border:1px solid var(--ada-line-10);border-left:3px solid var(--ada-accent);border-radius:8px;background:var(--ada-bg-pane-header)}
section[data-status="needs-input"],section[data-status="blocked"]{border-left-color:var(--ada-warn)}
section[data-status="done"]{border-left-color:var(--ada-done)}
.status{display:inline-block;margin-bottom:6px;font-size:11px;color:var(--ada-text-tertiary)}
.now{margin:4px 0}
.counts,.muted{color:var(--ada-text-muted)}
ul{margin:4px 0;padding-left:18px}
li[data-state="done"]{color:var(--ada-text-muted);text-decoration:line-through}
li[data-state="working"]{color:var(--ada-text-strong)}
li[data-state="queued"]{color:var(--ada-text-tertiary)}
a{color:var(--ada-accent)}
img,video{display:block;max-width:100%;margin:6px 0;border:1px solid var(--ada-line-10);border-radius:6px}
</style>`

/** The slug the skeleton's example task wears; a section still wearing it is not a task. */
const PLACEHOLDER_SLUG = 'your-task-slug'

function pageOf(body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Workbench</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
${WORKBENCH_STYLE_TAG}
</head><body>
<header><h1>Workbench</h1><p class="muted">What this agent is doing, and what it needs from you.</p></header>
${body}</body></html>`
}

/** What an agent starts its page from: one example task, so the shape is obvious. */
export const WORKBENCH_SKELETON = pageOf(`<section data-agent="claude: ${PLACEHOLDER_SLUG}" data-status="working">
<h2>Task</h2><span class="status">Working</span>
<div class="now"><strong>Right now</strong><br>Describe the step you are on.</div>
<h3>Progress</h3><p class="counts">0 done · 1 in progress · 1 queued</p>
<ul class="progress"><li data-state="working">Current step</li><li data-state="queued">Next step</li></ul>
<h3>Captures</h3><p class="muted">No screenshots yet.</p>
<h3>Artifacts</h3><p class="muted">No outputs yet.</p>
<h3>Open questions</h3><p class="question">None.</p>
</section>
`)

/** What setup leaves at the root: a page with no tasks on it yet. */
export const WORKBENCH_EMPTY_PAGE = pageOf('')

/**
 * The project rule Claude reads. Kept short enough that it costs little in
 * every session's context, and ending with the skeleton so an agent that finds
 * no page can create one without guessing.
 */
export const WORKBENCH_INSTRUCTIONS = `# Workbench

You keep a workbench: one HTML page, shown live in AI Detachment Alpha, so the
user can follow your work without reading the terminal and step in early when
something is heading the wrong way.

- **Your page** is the file named by the \`${WORKBENCH_ENV}\` environment variable
  (run \`echo $${WORKBENCH_ENV}\` once). It is yours alone; no other agent writes
  it. If the variable is empty, use \`${WORKBENCH_FILE}\` at the project root
  instead: that page is shared, so there rewrite only your own section and
  leave every other section exactly as it is. If the file is missing, create
  it from the skeleton below.
- Create or update it before your first file change on any task with more than
  one step, then again after every step: a step finished, a file produced, a
  screenshot taken, a blocker hit, a question for the user. Skip it for
  one-step tasks and plain questions.
- One \`<section data-agent="claude: <task-slug>" data-status="working">\` per
  task, with an \`<h2>\` naming it. Pick the slug when you start and keep it. A
  new task is a new section above the old ones; keep finished sections.
- Keep \`data-status\` honest — the app reads it and alerts the user:
  \`working\`, \`needs-input\` (you asked the user something and are waiting),
  \`blocked\` (you cannot continue), \`done\`.
- Every section has: \`<div class="now">\` with what you are doing right now; a
  \`<p class="counts">\` reading "N done · N in progress · N queued" over a
  \`<ul class="progress">\` whose items carry \`data-state\` done, working or
  queued; artifacts as relative links to files in the project; and
  \`<p class="question">\` with your open question for the user, or "None.".
- The progress list is your plan. Write all of it up front, one item per step,
  and move items through queued, working, done as you go. If you hand steps to
  subagents, each one's work is an item here: mark it working when you start
  the subagent and done when it reports back, and tell each subagent to save
  its screenshots under \`${WORKBENCH_CAPTURES_DIR}/\` and return the paths.
  Subagents do not write the page; you do.
- Show UI work as you go, not only at the end. Whenever what you are building
  can be seen and you have a way to capture it (a browser tool such as
  Playwright, \`screencapture\` on macOS, the project's own tooling), save a
  screenshot of the current state under \`${WORKBENCH_CAPTURES_DIR}/\` after each
  visible change — or a short recording for an interaction — and show it in
  your section with \`<img src="…" alt="what it shows">\` or
  \`<video src="…" title="what it shows" controls>\`, the path relative to your
  page. Newest first; keep earlier ones so the change can be compared. No way
  to capture? Skip it; never fake one.
- The user comments on the page while you work. A message starting with
  \`${WORKBENCH_FEEDBACK_PREFIX}\` names the task and the step, screenshot or part
  it is about. Treat it as a direction from the user: act on it now, and let the
  page show what you changed.
- When you finish, set \`data-status="done"\` and replace "Right now" with a
  one-line result.
- Write the whole file in one write or edit, ending with \`</html>\`. No temporary
  files, no renames.
- Self-contained: no external URLs, scripts, fonts or images — the page has no
  network. Link project files by relative path; never inline them as data URIs.
  Keep the file under 200 KB.
- Keep the \`<style id="ada-workbench-style">\` block as it is and use its classes.
  Lists, not layouts: the app reads the parts named above and draws them itself.
- The pages, \`${WORKBENCH_CAPTURES_DIR}/\` and this rule are kept out of git, so
  search tools may skip them; open your page by its path.
- Do not edit this file. AI Detachment Alpha manages it.

Skeleton:

\`\`\`html
${WORKBENCH_SKELETON}
\`\`\`
`

/* === Reading the page === */

export interface WorkbenchCounts {
  done: number
  working: number
  queued: number
}

/** One task on the page, as much of it as the app acts on. */
export interface WorkbenchSection {
  /** `data-agent`, e.g. `claude: fix-login`. Identifies the task across rewrites. */
  agent: string
  title: string
  status: WorkbenchStatus
  /** The "Right now" line, or the result once done. */
  now: string | null
  counts: WorkbenchCounts | null
  /** The agent's open question for the user; null when it has none. */
  question: string | null
  /** How many screenshots and recordings the section shows. */
  captures: number
  /** The plan, item by item, in page order. */
  steps: WorkbenchStep[]
  /** The screenshots and recordings themselves, in page order. */
  media: WorkbenchMedia[]
  /** The files the task links to. */
  artifacts: WorkbenchArtifact[]
}

export type WorkbenchStepState = 'done' | 'working' | 'queued'

export interface WorkbenchStep {
  text: string
  state: WorkbenchStepState
}

export interface WorkbenchMedia {
  kind: 'image' | 'video'
  /** As the agent wrote it: a path relative to the page. */
  src: string
  /** `alt` or `title`; empty when the agent gave none. */
  caption: string
}

export interface WorkbenchArtifact {
  /** As the agent wrote it: a path relative to the page. */
  href: string
  label: string
}

/** Pages over this are refused rather than parsed; the rules cap them at 200 KB. */
export const WORKBENCH_MAX_BYTES = 512 * 1024
/** A page with more tasks than this is somebody's mistake; the first ones win. */
const MAX_SECTIONS = 50
/** Every string the parser hands on is cut to this. */
const MAX_TEXT = 300
/** Caps on the lists a section carries, so one runaway page cannot flood IPC. */
const MAX_STEPS = 80
const MAX_MEDIA = 24
const MAX_ARTIFACTS = 40

const SECTION_RE = /<section\b([^>]*)>([\s\S]*?)<\/section\s*>/gi
const H2_RE = /<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/i
const CAPTURE_RE = /<(img|video)\b/gi
const MEDIA_RE = /<(img|video)\b([^>]*)>/gi
const STEP_RE = /<li\b([^>]*)>([\s\S]*?)<\/li\s*>/gi
const LINK_RE = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi
const STEP_STATES: readonly string[] = ['done', 'working', 'queued']
const COUNTS_RE = /(\d+)\s*done\D+?(\d+)\s*in progress\D+?(\d+)\s*queued/i
/** "None", "None.", "None. No input needed." — the ways an agent says it has no question. */
const NO_QUESTION_RE = /^(none|n\/a|no(thing)?)\b/i

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–'
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[name.toLowerCase()] ?? whole
  })
}

/** Markup → one line of readable text, capped. */
function textOf(html: string): string {
  const text = decodeEntities(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text
}

/** One attribute's value from a tag's attribute text, quoted either way or bare. */
function attr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')
  const match = re.exec(attrs)
  if (!match) return null
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '').trim()
}

/** The inner HTML of the first element carrying `className`, when there is one. */
function byClass(html: string, className: string): string | null {
  const open = new RegExp(
    `<(\\w+)\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`,
    'i'
  ).exec(html)
  if (!open) return null
  const start = open.index + open[0].length
  const close = new RegExp(`</${open[1]}\\s*>`, 'i').exec(html.slice(start))
  return close ? html.slice(start, start + close.index) : html.slice(start)
}

function parseStatus(raw: string | null): WorkbenchStatus {
  const value = (raw ?? '').toLowerCase()
  return (WORKBENCH_STATUSES as readonly string[]).includes(value)
    ? (value as WorkbenchStatus)
    : 'working'
}

/** Every list item that declares a state: the plan, whatever list it sits in. */
function parseSteps(body: string): WorkbenchStep[] {
  const steps: WorkbenchStep[] = []
  for (const match of body.matchAll(STEP_RE)) {
    if (steps.length >= MAX_STEPS) break
    const state = (attr(match[1], 'data-state') ?? '').toLowerCase()
    if (!STEP_STATES.includes(state)) continue
    const text = textOf(match[2])
    if (text) steps.push({ text, state: state as WorkbenchStepState })
  }
  return steps
}

function parseMedia(body: string): WorkbenchMedia[] {
  const media: WorkbenchMedia[] = []
  for (const match of body.matchAll(MEDIA_RE)) {
    if (media.length >= MAX_MEDIA) break
    const src = attr(match[2], 'src')
    if (!src) continue
    media.push({
      kind: match[1].toLowerCase() === 'img' ? 'image' : 'video',
      src: src.slice(0, MAX_TEXT),
      caption: (attr(match[2], 'alt') ?? attr(match[2], 'title') ?? '').slice(0, MAX_TEXT)
    })
  }
  return media
}

function parseArtifacts(body: string): WorkbenchArtifact[] {
  const artifacts: WorkbenchArtifact[] = []
  const seen = new Set<string>()
  for (const match of body.matchAll(LINK_RE)) {
    if (artifacts.length >= MAX_ARTIFACTS) break
    const href = attr(match[1], 'href')
    // In-page anchors are navigation, not outputs.
    if (!href || href.startsWith('#') || seen.has(href)) continue
    seen.add(href)
    artifacts.push({ href: href.slice(0, MAX_TEXT), label: textOf(match[2]) || href.slice(0, MAX_TEXT) })
  }
  return artifacts
}

/** The counts line when the agent wrote one, else the plan counted. */
function parseCounts(body: string, steps: WorkbenchStep[]): WorkbenchCounts | null {
  const inner = byClass(body, 'counts')
  const match = inner === null ? null : COUNTS_RE.exec(textOf(inner))
  if (match) return { done: Number(match[1]), working: Number(match[2]), queued: Number(match[3]) }
  if (steps.length === 0) return null
  const count = (state: WorkbenchStepState): number => steps.filter((step) => step.state === state).length
  return { done: count('done'), working: count('working'), queued: count('queued') }
}

function parseNow(body: string): string | null {
  const inner = byClass(body, 'now')
  if (inner === null) return null
  // The label is the skeleton's furniture, not what the agent is doing.
  const text = textOf(inner).replace(/^(right now|result)\s*:?\s*/i, '')
  return text || null
}

function parseQuestion(body: string): string | null {
  const inner = byClass(body, 'question')
  if (inner === null) return null
  const text = textOf(inner)
  return text && !NO_QUESTION_RE.test(text) ? text : null
}

/**
 * Every task section on a workbench page. Tolerant by design — agents write
 * this file by hand — so a section missing its parts still counts, an unknown
 * status reads as `working`, and only a section without `data-agent` (the
 * page's own furniture, or not a task at all) or still wearing the skeleton's
 * example slug is skipped.
 */
export function parseWorkbench(html: string): WorkbenchSection[] {
  if (html.length > WORKBENCH_MAX_BYTES) return []
  const page = html.replace(/<!--[\s\S]*?-->/g, '')
  const sections: WorkbenchSection[] = []
  for (const match of page.matchAll(SECTION_RE)) {
    if (sections.length >= MAX_SECTIONS) break
    const [, attrs, body] = match
    const agent = attr(attrs, 'data-agent')
    if (!agent || agent.endsWith(PLACEHOLDER_SLUG)) continue
    const h2 = H2_RE.exec(body)
    const steps = parseSteps(body)
    sections.push({
      agent: agent.length > MAX_TEXT ? agent.slice(0, MAX_TEXT) : agent,
      title: (h2 && textOf(h2[1])) || agent,
      status: parseStatus(attr(attrs, 'data-status')),
      now: parseNow(body),
      counts: parseCounts(body, steps),
      question: parseQuestion(body),
      captures: body.match(CAPTURE_RE)?.length ?? 0,
      steps,
      media: parseMedia(body),
      artifacts: parseArtifacts(body)
    })
  }
  return sections
}

/** The section statuses that mean the user is wanted. */
export function wantsUser(section: Pick<WorkbenchSection, 'status'>): boolean {
  return section.status === 'needs-input' || section.status === 'blocked'
}
