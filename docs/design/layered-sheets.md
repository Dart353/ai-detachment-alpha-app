# ADA style spec: Layered sheets

Tokens: `src/renderer/src/styles/tokens.css`. Recipes:
`src/renderer/src/styles/recipes.css`.

## 1. The idea
Depth comes from tone, never from lines. There are five planes:

| Plane | What it is |
|---|---|
| Base | Titlebar and sidebar, one plane |
| Sheet | Conversation, settings content, the focused pane |
| Tile | Things you act on, resting on the sheet |
| Well | The machine's record, pressed into the sheet |
| Deep | Terminal and live output |

- Raised planes carry 3% accent ("closer to the light"). Recessed planes stay cool. That temperature step is the only source of warmth.
- Accent is light for what is live and for the one primary action.
- **The one bold move:** the selected agent's sidebar row is a tab of the conversation sheet, joined to it by 12px concave fillets.

## 2. Tokens (add to tokens.css; existing colours only)
```css
:root {
  /* Planes */
  --ada-plane-base:  var(--ada-bg-app);                                               /* #111114 titlebar + sidebar */
  --ada-plane-sheet: color-mix(in srgb, var(--ada-bg-window) 97%, var(--ada-accent));   /* ~rgb(34,30,31) */
  --ada-plane-tile:  color-mix(in srgb, var(--ada-bg-popover) 97%, var(--ada-accent));  /* ~rgb(38,34,37) */
  --ada-plane-well:  var(--ada-bg-pane-header);                                       /* #141417 */
  --ada-plane-deep:  var(--ada-bg-term);                                              /* #0b0b0d */
  --ada-plane-rest:  var(--ada-bg-window);                                            /* #1c1c1f unfocused grid panes */

  /* Washes */
  --ada-wash:       rgba(255, 255, 255, 0.045);
  --ada-wash-hover: rgba(255, 255, 255, 0.07);
  --ada-wash-press: rgba(255, 255, 255, 0.09);
  --ada-scrim:      rgba(0, 0, 0, 0.5);

  /* Light and elevation */
  --ada-light-top:   inset 0 1px 0 rgba(255, 255, 255, 0.05);
  --ada-lift-sheet:  inset 0 1px 0 rgba(255,255,255,.05), 0 2px 6px rgba(0,0,0,.22), 0 34px 70px -30px rgba(0,0,0,.75);
  --ada-lift-tile:   inset 0 1px 0 rgba(255,255,255,.045), 0 1px 2px rgba(0,0,0,.32), 0 10px 22px -14px rgba(0,0,0,.65);
  --ada-press-well:  inset 0 1px 3px rgba(0,0,0,.42), inset 0 0 0 1px rgba(0,0,0,.2);
  --ada-shadow-float: inset 0 1px 0 rgba(var(--ada-accent-rgb), 0) , inset 0 1px 0 rgba(248,205,187,.12), 0 0 0 1px rgba(0,0,0,.3), 0 6px 16px rgba(0,0,0,.32), 0 22px 56px -6px rgba(0,0,0,.72);
  --ada-shadow-popover: var(--ada-shadow-float);          /* changed */
  --ada-focus-ring: rgba(248, 205, 187, 0.6);             /* outline: 2px solid; outline-offset: 2px */

  /* Ink and fills */
  --ada-ink-on-accent: #1a1a1a;                           /* existing rule */
  --ada-accent-hover:  color-mix(in srgb, var(--ada-accent) 88%, var(--ada-accent-text));
  --ada-accent-press:  color-mix(in srgb, var(--ada-accent) 88%, var(--ada-bg-app));
  --ada-on-fill:       var(--ada-text-secondary);         /* checked / switched-on fill, ink = --ada-bg-app */

  /* Shape (changed and new) */
  --ada-radius-sheet: 20px;   /* phone 24px */
  --ada-radius-dialog: 20px;
  --ada-radius-pane: 14px;    /* was 8 */
  --ada-radius-card: 14px;    /* was 10: blocks, wells, tiles, composer */
  --ada-radius-popover: 14px; /* was 10 */
  --ada-radius-row: 9px;      /* was 7 */
  --ada-radius-button: 9px;   /* was 7 */
  --ada-radius-track: 10px;   /* segmented track */
  --ada-radius-seg: 7px;      /* segment inside track */
  --ada-radius-inline: 5px;   /* inline code, kbd, checkbox */
  --ada-radius-chip: 999px;   /* was 5: chips, Send, meter */

  /* Chrome sizes */
  --ada-size-sidebar: 264px;      /* was 244 */
  --ada-size-chat-header: 68px;
  --ada-size-column: 768px;
  --ada-size-row: 32px;           /* log steps, single-line sidebar rows, menu items 30 */
  --ada-size-row-2: 46px;         /* two-line agent rows */
  --ada-sheet-inset: 8px;         /* sheet gap to window edge (right, bottom) */

  /* Type */
  --ada-type-page:  600 18px/1.3 var(--ada-font-ui);
  --ada-type-title: 600 16px/1.3 var(--ada-font-ui);    /* letter-spacing: -0.1px */
  --ada-type-body:  400 14px/1.65 var(--ada-font-ui);
  --ada-type-ui:    400 13px/1.45 var(--ada-font-ui);
  --ada-type-small: 400 12.5px/1.45 var(--ada-font-ui);
  --ada-type-meta:  400 11.5px/1.4 var(--ada-font-ui);
  --ada-type-code:  400 12px/1.6 var(--ada-font-mono);
  --ada-type-code-inline: 400 12.5px/1.4 var(--ada-font-mono);
}
```
(The first `inset` in `--ada-shadow-float` is a harmless placeholder. Builders may drop it. The warm rim is the `rgba(248,205,187,.12)` layer.)

**Retire these:**
- `--ada-accent-row-bg` and `--ada-accent-row-border`. Selection is the tab, or a tile row.
- `--ada-accent-pane-border`. Focus is the warm sheet plus the long shadow.
- `--ada-accent-tab-bg` and `--ada-accent-tab-border`. Active tabs are lifted segments.

**Keep, with limits:**
- `--ada-bg-sidebar` stays for legacy use only; the sidebar now sits on base.
- `--ada-line-*` are allowed only in tables, diff views and terminal splits.

## 3. Type
Segoe UI uses weights 400 and 600 only; no 300, 350 or 700. Italic 400 is used only for thinking steps. JetBrains Mono is only for paths, commands, branches, code and terminal output. Never use mono for labels, model names or counts.

| Role | Desktop | Phone |
|---|---|---|
| Page title (settings, first run) | 18/600/1.3 strong | 18/600 |
| Agent or dialog title | 16/600/1.3, -0.1px, strong | 16/600 |
| Conversation prose, user message | 14/1.65 primary (user message 14/1.6 strong) | 15/1.55 |
| UI: rows, steps, buttons, names | 13/1.45 | 14 |
| Secondary: context, chips, workspace lines | 12.5 (chips 12) | 13 |
| Meta: times, hints, counts | 11.5, the floor | 12, the floor |
| Mono | 12/1.6 in logs and blocks; 12.5 inline; 11.5 branch and file lists | 12.5 |

- Every label is in sentence case. There are no uppercase eyebrows. Section headings are 13–14/600.
- Use `font-variant-numeric: tabular-nums` for timers, counts and diff numbers.

## 4. Colour rules
**Accent budget per screen:**
- the live step ✻
- working dots
- the logo
- one primary action (Send once there is text, or a dialog's primary button)

The focus ring uses accent-text at 60%. Never use the accent on selection, borders, chips, meters or "on" states.

**Status colours:**
- **Warn** means only "needs you": the needs-you dot, its question subline, the approval heading, and warnings that require action. Diff deletions are muted grey. There is no red anywhere, including window-close hover.
- **Done green** is for done dots, diff additions, passed tests and the "synced" check.

**Contrast floors:**
- **Body text:** primary, secondary or tertiary only (at least 6.29:1 on every plane).
- **Muted #8b8b93:** at least 4.66:1, fine for placeholders and secondary text.
- **Dim #75757d:** only for meta of 11.5px and up, never for interactive labels (3.45:1 on tiles).
- **Faint and disabled:** never text, except disabled controls.
- **Small accent text:** use accent-text #f8cdbb; #f05219 on tiles is 4.45:1.

**Test on Windows:** if the 3% mix reads pink, drop it to 2%.

## 5. Radii, spacing, elevation
**Radii** are concentric:

| Element | Radius |
|---|---|
| Sheet | 20 (phone 24) |
| Dialog | 20 |
| Blocks: tiles, wells, composer, menus | 14 |
| Rows and buttons | 9 |
| Toggle track / segment | 10 / 7 |
| Live output and inline code | 5–6 |
| Chips, Send, meter, dots | round |

**Spacing** is on a 4px grid with steps of 4, 8, 12, 16, 20, 24, 32.
- The sheet is inset 8px from the window's right and bottom edges and sits under the 40px titlebar.
- The content column is 768px, centred in the sheet.
- Turns sit 24–30px apart. User message to reply: 14px. Reply to log: 18px. Log to changes: 12px.

**Elevation:**
- The sheet, or the focused grid pane, gets `--ada-lift-sheet`. That is the only long shadow on a screen.
- `--ada-lift-tile` goes only on things lifted for action: the live step, composer, approval card and selected segment.
- The user message and changes tile get tone plus `--ada-light-top` only.
- Wells get `--ada-press-well` only.
- Floats get `--ada-shadow-float`.
- Nesting never goes deeper than sheet > well > lifted tile > deep.

**Motion:**
- Only the needs-you dot pulses: opacity 1 to 0.4 to 1 over 1.8s, ease-in-out. Animate opacity only.
- Under `prefers-reduced-motion` the dot is static.
- Hover transitions: 120ms, background only.
- Floats open in 160ms: opacity plus a 4px rise.

## 6. Components

### Titlebar (40px, base plane, no border)
- **Left:** logo, sidebar toggle (icon button), then the Chat / Grid segmented control, with its track on deep.
- **Right:** search and settings icon buttons (32x28), then the window controls ─ ▢ ✕ (46x40, icon 14 muted). Hover is wash-hover; close hover is wash-press, never red.
- The workspace strip is dropped.

### Sidebar (264px, base plane, no panel colour, no divider)
**Top:** a "New agent" row. 32px, radius 9, plus icon 14 dim, 13 secondary text, with a `Ctrl N` kbd on the right. Hover is wash.

**Machine heading:** 32px.
- Lucide monitor or laptop icon, 14, dim.
- Name 13/600 strong, then a note in 12 muted: "This PC", "Online", or "Offline · seen 2 h ago".
- Offline machines are collapsed, with the name at 400 tertiary and a chevron-right 12 dim.
- 18px between machines. No per-machine "+".

**Workspace line:** 28px, folder icon 14 dim, name 12.5 tertiary, count 11.5 dim on the right (plain number, no capsule).

**Agent row:**
- Indented 12px. Grid: a 7px dot, an 11px gap, then the text. Name 13 primary, truncated.
- **Two-line rows (46px)** only when there is something to say:
  - Working: subline 12 muted with the current step and time ("Running tests · 1m 12s").
  - Needs you: subline 12 in warn with the question ("Approve: pnpm add tweetnacl?").
- **One-line rows (32px)** for done, idle and exited, with right-aligned 11.5 dim meta ("4 min ago", "Idle").
- Hover: wash, radius 10.

**Selected row in Chat view:**
- The row is a tab of the sheet: `--ada-plane-sheet` background, radius 10 0 0 10, `margin-right: -8px` so it touches the sheet, plus `--ada-light-top`.
- Two 12px concave fillets come from `::before` and `::after` radial-gradients; see `.ada-row-tab` in `src/renderer/src/styles/recipes.css`.
- Name is 600 strong. Keep the subline.
- **Fallback:** in Grid view, an overlay sidebar, or when the row is clipped by scroll, use a tile-tone row (radius 10, no fillets, no shadow).

**Keyboard focus on rows:** outline 2px focus ring with `outline-offset: -2px`.

**Footer:**
- "Synced · 3 machines": 12 muted, with a check icon 14 in done green. If sync fails, use a warn icon and warn text ("Can't reach the relay").
- Plan usage: "Plan usage" in 12 muted on the left and "38% of 5-hour limit" in 12 secondary on the right.
- Meter: 5px, round. Track is deep with press-well; fill is dim. At 90% and above, the fill and the reset text turn warn.

### Chat header (68px, on the sheet, no bottom rule)
- Padding 0 18 0 30.
- **Title row:** 7px status dot, 9px gap, name in 16/600 strong.
- **Context row:** indented 16px so it aligns with the title text. 12.5 muted "ai-detachment-alpha / app", a dim " · ", git-branch icon 12 dim, then the branch in mono 11.5 tertiary.
- **Right side**, 12px apart:
  - the model as 12.5 tertiary text ("Opus 5.5 · high"), which opens a menu;
  - the Chat | Terminal toggle;
  - a ⋯ icon button (28).
- When content scrolls under the header, add `0 1px 0 rgba(0,0,0,.28), 0 8px 12px -10px rgba(0,0,0,.5)`.

### Segmented toggles (Chat | Terminal, Chat / Grid, form choices)
- **Track:** well (deep in the titlebar), press-well, radius 10, padding 3, gap 2.
- **Segments:** 24px tall (32 on phone), radius 7, padding 0 11. Text 12.5 muted with an icon 14.
- **Selected segment:** lifted out of the track. Background is tile on the sheet (sheet in the titlebar), plus lift-tile and strong text. The weight stays 400 so labels don't shift.

### User message
- Right-aligned, max 560px.
- Tile tone, radius 14, padding 11 16 12, with `--ada-light-top` only (no drop shadow).
- Text 14/1.6 strong.
- Time below it, right-aligned, 11.5 dim, 6px gap.

### Assistant message
- Straight on the sheet with no container. Text 14/1.65 primary; paragraphs 10px apart.
- **Lists:** 5px dim dot bullets, 18px indent, 3px between items. Ordered-list numbers in muted, tabular.
- **Inline code:** mono 12.5 secondary on well, radius 6, padding 1 6 2.
- **Code blocks:** well with press-well, radius 14, padding 12 14, mono 12/1.6 primary. Language label 11.5 muted top-right and a copy icon button.
- **Headings:** 15/600 strong, h3 14/600.
- **Links:** accent-text with an underline at 40% alpha.
- **Tables:** the one place hairlines are allowed (line-06).

### Work log, folded (finished turns)
- A boxless row, 32px, radius 9, hover wash.
- Chevron-right 14 dim, then "Worked for 2m 14s" in 12.5 secondary and "· 9 steps · 3 files changed" in muted.
- Expanding it opens the well described next, without a live tile.
- Turns fold automatically when the next message is sent.

### Work log, live
**Container:** a well (plane-well, press-well, radius 14, padding 6).

**Header (34px):** "Working for 1m 08s" in 12.5 secondary, "· 4 steps" in muted, and a collapse chevron icon button (24, dim) on the right.

**Steps:** 32px rows, padding 0 12, grid `16px auto minmax(0,1fr) auto`, columns:
- **Icon:** lucide 14, dim. Lightbulb = think, eye = read, pencil = edit, terminal = command, search = grep.
- **Verb:** 13 secondary.
- **Target:** mono 12 tertiary, ellipsis, full path in a tooltip.
- **Meta:** 12 muted, tabular. For example "212 lines", or "+64" in done and "−3" in muted.

**Thinking steps:** "Thought for 6s" in italic 13 tertiary.

**Live step:** rises out of the well.
- Sheet-tone tile, radius 9, lift-tile, margin-top 4. Row height 36.
- Inline SVG ✻ in accent (14), "Running" in 13 strong, the command in mono 12 primary, and a 12 secondary timer that counts up.
- **Output tail** inside the live tile:
  - margin 0 6 6, deep with press-well, radius 6, padding 9 12 10;
  - mono 12/1.6 tertiary, last 2–4 lines;
  - a fixed 12px glyph column: check SVG in done green when passed, dim dot when pending;
  - a static block cursor, 7x13, secondary at 70%.

**Long logs:** above 8 steps, show "Show N earlier steps" (a quiet row, 12.5 muted, chevron), then the last 6 steps and the live step.

**Sub-agent groups:** indented 14px, no lines.

### Changes summary
- Tile, radius 14, light-top only. 52px tall, padding 0 10 0 16, 12px below the log.
- Contents, left to right:
  - file-diff icon 16 tertiary;
  - "3 files changed" 13/600 strong;
  - "+142" in done and "−18" in muted, 12.5 tabular;
  - file names in mono 11.5 muted, joined with dim " · " and truncated;
  - a secondary "Review changes" button on the right.
- **Phone:** drop the file list; the button reads "Review".

### Cards
**Approval (needs you).** It takes the live step's place while the turn pauses. It is the only lifted card in the column.
- Tile with lift-tile, radius 14, padding 14 16 12.
- **Heading:** pulsing warn dot, "Needs you" in 13/600 warn, then "· Claude wants to run a command" in 13 secondary.
- **Command:** deep with press-well, radius 9, padding 10 12. A dim "$" plus mono 12 primary. Below it, the working directory in mono 11.5 muted with a folder icon.
- **Options:** 34px rows (48 on phone), radius 9, gap 2. Each has a kbd number and a 13 primary label. The first option ("Yes") is highlighted with wash-hover and strong text; the "No, and tell Claude…" option is tertiary.
- **Footer:** 11.5 dim, "From Claude's prompt · 1 min".
- The composer is disabled, with the placeholder "Answer the approval above first".

**Confirm** (stop, delete, move). Always a dialog, never inline.
- The title names the action ("Stop chat-view renderer?") and the body is one sentence of consequence.
- Buttons: quiet "Cancel" and a destructive primary.
- The destructive primary is a warn fill with #1a1a1a ink (today's `.ada-btn-danger` primary). Its label is the verb ("Stop agent").

**Notices** (inline, for example "Resumed from Work Laptop" or "Relay reconnecting"):
- A well with press-well, radius 14, padding 10 14. Icon 16 tertiary, text 13 secondary, an optional quiet action on the right.
- If you must act: the same well, a warn icon, and the first clause in warn.

**Toasts:**
- Float recipe, radius 14, max 360px wide, 16px in from the sheet's bottom-right.
- Text 13 secondary, with a quiet action and a close icon.
- Auto-dismiss after 5s unless they need you.

### Dialogs, menus, sheets
**Dialogs:**
- The scrim covers the whole window.
- Panel: tile tone, `--ada-shadow-float` (warm rim), radius 20. Width 440 for simple dialogs, 560 for forms. Padding 22 24 20.
- Title 16/600 strong, description 13/1.55 secondary 6px below, then the body 16px below that.
- Footer buttons are right-aligned with an 8px gap, primary rightmost, separated by 20px of space and no line. A close icon button (28) sits top-right.
- Enter triggers the primary; Esc cancels.

**Menus, selects, popovers:**
- Tile tone, float shadow, radius 14, padding 6.
- Items 30px, radius 9: 13 primary text, icon 14 dim, kbd hint 11.5 dim on the right. Active item uses wash-hover.
- Group titles 11.5/600 muted, sentence case. Groups are separated by 6px of space, not lines.

**Phone bottom sheets:**
- Tile tone, float shadow, radius 24 24 0 0.
- Grabber: 36x4, `rgba(240,240,243,.22)`, 8px from the top.
- Padding 12 16 plus the safe area. Option rows 48px.

### Form fields
- **Label:** 12.5/600 secondary, 6px above the field.
- **Input:**
  - 34px tall (40 on phone), well with press-well, radius 9, padding 0 12. Text 13 primary, placeholder muted.
  - Use mono 12.5 for paths and commands.
  - Hover adds `inset 0 0 0 1px rgba(255,255,255,.06)`.
  - Focus: a 2px outline in the focus-ring colour, offset 2. No glow and no accent border.
- **Help text:** 11.5 muted, 6px below.
- **Error:** the help text turns warn with an alert-circle icon 12. There is no red border.
- **Disabled:** opacity 0.5.
- **Select:** same as an input plus a chevron 14 dim; it opens a menu.
- **Checkbox:** 16px, radius 5, well with press-well. When checked, fill with `--ada-on-fill` (#c6c6cc) and draw the check in #111114 at stroke 2.5. Label 13 primary with a 10px gap; description 12 muted.
- **Radio:** the same, as a circle with a 6px #111114 dot.
- **Switch:** track 30x18, round, well with press-well; knob 14px in muted. When on, the track is `--ada-on-fill` and the knob #111114. No accent for "on".

### Buttons
All buttons: 32px tall (40 on phone), radius 9, padding 0 14, 12.5/600, icon 14, gap 7, sentence case. Never put "→" in a label.

- **Primary:** accent fill, #1a1a1a ink. Hover `--ada-accent-hover`, pressed `--ada-accent-press`. Disabled: wash fill with disabled text. One per view.
- **Secondary:** wash fill (0.06 on tiles), strong text, `inset 0 1px 0 rgba(255,255,255,.04)`, tertiary icon. Hover is wash-hover.
- **Quiet:** no fill, tertiary text. Hover is wash with secondary text.
- **Destructive:** secondary or quiet style with warn text. Filled warn only inside a confirm dialog.
- **Icon button:** 28 square, radius 9, icon 16 muted. Hover is wash with secondary.
- **Send:**
  - 34px circle (40 on phone).
  - Empty field: wash fill with an accent-text arrow.
  - With text: accent fill with a #1a1a1a arrow, stroke 2.4.
  - During a live turn, a Stop button (34 circle, wash, square icon) sits to its left.

### Chips and kbd
- **Chips** (model, effort, attachments, filters): 28px, round, wash fill, 12 secondary text. Optional icon 14 dim on the left; chevron 12 dim on pickers. Hover is wash-hover. Never use chips for status; status is a dot plus text.
- **kbd:** well with press-well, radius 5, Segoe UI 11px/18px (not mono), tertiary, padding 0 6.

### Composer
- Tile with lift-tile, radius 14, padding 14 10 10 18. It is anchored in the column at the bottom of the sheet, not floating.
- Input 14/24 with a muted placeholder: "Ask for changes, or type / for commands".
- Bottom row: attach icon button, chips "Opus 5.5" and "High effort", a spacer, then Stop and Send.
- Hint line, 9px below, 11.5 dim:
  - left: `Esc` stops the agent;
  - right: "Enter sends · Shift+Enter adds a line", or "Enter queues after this turn" while a turn is live.

### Status dots
- 7px (8 on phone), aligned to the first line of text.

| State | Dot |
|---|---|
| Working | accent |
| Needs you | warn, with the only pulse |
| Idle | #59595f |
| Done | #7ec27a |
| Exited | hollow 1.5px ring in dim |

- No halos or glows. The same dot appears in the sidebar, the header and grid panes.

### Terminal view
- When Terminal is selected, the sheet body becomes a deep well: margin 0 8 8 under the header, press-well, radius 14, padding 12 16.
- xterm uses JetBrains Mono 12.5/1.45 and keeps today's ANSI theme.
- The composer is hidden, because the terminal takes input.
- Scrollbar thumb: 8px, `rgba(255,255,255,.12)`, round, no track.
- *ADA note:* the font size stays the Settings choice and rows stay at `ROW_RATIO` 1.6 (`src/renderer/src/lib/termLineHeight.ts`), not 1.45, so a pane fits the same rows and tells its PTY the same size as before. The caret and the selection are neutral greys, never the accent.

### Grid view
- Panes are sheets (radius 14) on the base plane with 8px gutters.
- **Focused pane:** plane-sheet with lift-sheet. **Other panes:** plane-rest with light-top only. No accent pane border.
- **Pane header** (40px, inside the sheet): dot, name in 13/600 strong, context in 12 muted, a small Chat | Terminal toggle (22px segments), and ⋯.
- *ADA note:* the header also carries a 12 status word after the name, muted (warn when the pane needs you). When a pane is narrow the name wins: context gives way first, then the status word, each truncating and then dropping out, and the name always keeps a few characters.

### Settings pages
- The settings nav sits on the base plane. Items are 32px, radius 9, with an icon 14 and a 13 label. The selected item uses the same tab-and-fillets join as the sidebar.
- **Content sheet:** a 680px column with 32px top padding. Page title 18/600, description 13 muted.
- **Sections:** 32px apart. Heading 14/600 strong (sentence case); description 12.5 muted.
- **Groups:** a container with a sheet background and `gap: 1px`, holding tile rows. The first and last rows get radius 14. The 1px seam is a tone, not a line.
- **Rows:** at least 52px, padding 12 16. Label 13 primary and description 12 muted on the left, the control on the right.
- **Machine and device rows:** icon 16 dim, name 13/600, details in mono 11.5 muted, then a dot and status text.
- **Saving:** changes save on change. Show "Saved" with a done-green check (11.5 muted) for 2s.
- **Danger zone:** the last group, with destructive buttons.

### Phone layout (390x844, relay web page)
- **Status bar:** about 54px, base plane.
- **Top bar (64px):**
  - back chevron with a 44x44 tap target;
  - 8px dot and the title in 16/600 strong, truncated;
  - sub-line "Desktop · ai-detachment-alpha" in 12.5 muted;
  - Chat | Terminal toggle on the right (track deep, radius 11, segments 32 tall).
- **Sheet:** plane-sheet, radius 24 on the top corners, lift-sheet. It runs under the home indicator. Padding 16, content anchored to the bottom.
- **Conversation:** prose 15/1.55, the user tile 15/1.5, the folded earlier turn as a boxless row.
- **Work log:** collapsed to the latest step. It is a well with the header "Working for 1m 08s · 4 steps" and a quiet "All steps" chevron, with the live tile inside. There is no output tail; tapping it opens Terminal.
- **Changes tile:** with a "Review" button.
- **Composer:**
  - tile with lift-tile, radius 20, 8px side margins, sitting 8px above the home indicator (use the safe-area inset);
  - 16px input so iOS doesn't zoom;
  - attach button (44 target), chips 36 tall, Stop (36) and Send (40);
  - no kbd hints.
- **Approval:** an inline card with 48px option rows.
- **Touch:** targets of at least 44px and no hover-only affordances.

## 7. Do / don't
**Do**
- Separate things by tone and space, using the five planes.
- Lift only what you act on.
- Give one thing per screen the long shadow.
- Keep the accent for live work and the one primary action.
- Use sentence case everywhere.
- Use tabular figures.
- Draw icons as inline lucide SVG (stroke 2, round caps and joins, 12–16px), including ✻ and the check.

**Don't**
- Hairline borders on panes, headers, rows or cards.
- Uppercase tracked labels, count capsules, accent washes or borders for selection or focus.
- Glows, halos, radial blooms or gradient washes.
- The same shadow on every tile, or boxes nested deeper than sheet > well > tile > deep.
- Warn for anything but "needs you", or red anywhere.
- Dim, faint or disabled grey for body text.
- Weights 300, 350 or 700.
- Italics other than thinking steps.
- Mono for labels.
- "→" in buttons.
- New hues, cream, serif or terracotta.

## 8. Changes from the reference render that builders must apply
1. The folded earlier turn becomes a boxless row; it was a closed well.
2. Add the "New agent · Ctrl N" row and remove the "+" from every machine heading.
3. Done and idle rows become single-line with a right-aligned time.
4. Send stays unlit while the field is empty. During a live turn, the hint reads "Enter queues after this turn".
5. "Thought for 6s" is set in italic.
6. Floats use `--ada-shadow-float`.
7. Replace the ✻ and ✓ font glyphs with inline SVG.

**Code that changes:**
- `tokens.css`
- `Sidebar.css`: base plane, tab fillets, row sizes
- `Titlebar.css`
- `ModeSwitch.css`: segmented well
- `PaneHeader.css`: chat header and grid pane header
- `SidebarUsage.css`: neutral meter
- `TerminalPane.css`: deep well
- `SettingsView.css`
- The app shell: sheet inset

No layout rewrite is needed beyond the sheet inset and the sidebar's background removal.

## 9. ADA notes: choices made when building it

The spec above is the design. These are the choices made while applying it to today's app, where it left a choice open or the app needed a rule it did not state.

- **Focus and selection.** The focus-ring colour is for keyboard focus only. Selection is tone: selected choice tiles (layout presets, Add workspace) are wash-press with lift-tile and a strong label, like a selected segment. Short-lived drag and drop feedback (reorder bars, zone editor previews and guides) may use the warm tone. Row-like controls draw their ring inside the edge (offset -2). The pane-colour swatch's "on" ring is a box-shadow, so focus rules cannot clear it.
- **Keyboard.** App chords use the platform modifier only, Cmd on a Mac and Ctrl elsewhere, never with Alt. One reader, `lib/appShortcut.ts`, feeds the global handler and each terminal's own check, so Ctrl+N on a Mac and Ctrl+Alt+N anywhere reach the shell. Holding Ctrl+N adds one agent. In Remote mode the remote terminal does not claim Ctrl+N, so it reaches the remote shell.
- **Sidebar.** Two-line agent rows are 46px, one-line rows 32px. The footer's git line is a git-branch icon 12 dim, the branch in mono 11.5 tertiary, then "· dirty" or "· clean" in 12 muted: neutral either way. The workbench "needs you" mark on workspace lines and tabs is a static 7px warn dot with warn 11.5 text, no capsule; the workspace name keeps priority and the words drop out first.
- **Remote.** No "Machines" eyebrow: adding a machine is a full-width "Add machine" top row in the New agent row's shape. Offline machines show collapsed by default (a view default, not a stored fold); expanded, their stale subtree is drawn at 55% and its needs-you dot does not pulse. Remote rows use the same row text as local ones. A remote terminal body is the same deep well as a local one.
- **Settings.** The selected nav tab stacks above its sheet, so the sheet's shadow never lands on the tab or its fillets. The content sheet keeps a stable scrollbar gutter, so the column does not shift between pages. "Saved" shows only after a real value change, compared by value; destructive list actions report their own result. A machine's online mark is a neutral filled dot and offline a hollow ring: online is not an agent status.
- **Surfaces.** Toasts sit under the dialog scrim, so a dialog dims the whole window. Text inputs have spellcheck off by default (names, paths and commands); prose fields opt in. The frameless window's edge is the one hairline kept outside tables, diffs and terminal splits; the grid divider counts as a terminal split.
- **Code in rendered markdown.** Highlighting uses the greys (comments muted, strings secondary, numbers and meta tertiary, titles strong), with accent-text kept for keywords and links. Warn and done green are never syntax colours.
