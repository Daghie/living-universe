# The LU Monitor panel

Layout and rendering work on the panel itself. What each tab shows is
[docs/LU-MONITOR.md](../LU-MONITOR.md); this is why the page is arranged the way it is.

## The Territory tab grew a map, 2026-09-08

A sixth view on the Territory tab, drawing the claim the *Territories* table could only count. What
it shows is [LU-MONITOR.md § The Map view](../LU-MONITOR.md#where-it-has-been-worth-going-is-conflicts-hunts-and-hottest-systems);
this page is the two decisions behind how it is built.

### Canvas, not SVG — and one map rather than two

The design this was built from rendered SVG, and SVG was defensible: the view is region-scoped in
the mockup, and the territory blobs came free from a `feGaussianBlur` plus an alpha-threshold
`feColorMatrix`, with `feMorphology erode` and `feComposite out` for the outline ring. Nothing in
canvas does that in one declaration.

It was still the wrong answer. `app/map.js` already carries a map — pan, zoom, hover, pin, search,
the visible-rectangle rejection, and the colour-bucket discipline that makes 5,485 stars cost six
`fillStyle` changes a frame instead of 5,485. A second map implementation is precisely the drift
that file's own header comment warns about, and it would have had to be kept
in step with the first one forever.

So the blob was rebuilt rather than the map. `app/blob.js` observes that a blurred-and-thresholded
union of discs *is* a contour of a scalar field, and computes the contour directly: Gaussian kernels
over the member systems, cut at a level, walked out by marching squares into closed rings. Two
consequences matter more than the tidiness. It runs **once per selection, in grid coordinates**, so
pan and zoom are `toScreen()` on a few hundred vertices rather than per-pixel work on every frame of
a drag — where the honest per-frame canvas route (a low-res coverage buffer, thresholded and
upscaled) would have redone the whole thing sixty times a second. And **one path gives both the fill
and the outline ring**, which the SVG needed a second filter for.

The tuning is a claim about this SDE, and it is asserted rather than assumed: stars sit on a
near-regular lattice about 56 grid units apart, so the kernel is set to merge two systems joined by
a gate and to leave two systems a jump apart as two bubbles. `panelBlob.test.js` holds both, plus
the annulus case — a claim surrounding a system it cannot reach comes back as two rings and gets a
real hole, because filling it would say a corporation may work a system it may not.

`createMapView` grew four hooks to pay for this: `paletteOf`, `paintUnder`, `paintOver` and
`tipMarkup`, plus a `labels` flag. Two paint hooks rather than one, because the z-order is the
argument — the claim sits *under* the stars so the set stays countable, and the base glyphs and ship
pips sit *over* them so a 3-pixel star cannot hide a headquarters.

### The stage is markup, and the column is docked

The map's stage lives in `panel.html` rather than in anything `renderView()` returns.
`createMapView` binds its pointer handlers once at import, and `terrbody` is replaced whole on every
poll — a canvas painted into it would have its listeners thrown away five seconds later. The view
toggles `#terrmap`'s `hidden` instead, which is what the Map and Fitting tabs already do.

The side column is **docked beside the stage** rather than floated over it, which is the one place
this view departs from the Map tab's layout. There the pinned card covers stars nobody was looking
at; here the stage is the argument, and a card sitting on top of the claim hides the answer. Under
1100 px it drops below the stage rather than squeezing the map into a strip.

The totals row follows the view rather than the tab. Five tiles about hunts above a picture of
claims describes a different page, so on the map they become bases, territory, overlap, ships out of
station and hunting grounds. That row is painted by `territory.js`, and the map changes what it
says — so `onTerritoryMapChange` hands the tab's own render back to the map rather than growing a
second writer of the same five tiles.

## The crews tab opened on two screens of tools, 2026-08-31

A layout pass over three of the panel's tabs. No route, no reader query and no theme variable
changes: the palette, the type scale, the badges and the card shell all stay.
[LU-MONITOR.md](../LU-MONITOR.md) is what the panel shows and does; this page is only what moved
where, and why.

### What was actually crowded

The Crews tab opened on **hiring**, then on **spawn rats on my grid** — a section that had quietly
grown to hold the rat spawner, two rat clears, two wreck clears and the whole fleet-battle order of
battle, about thirty-four controls — and put the crew cards, the reason the tab exists, below both.
Roughly 2,400 px of scroll before the first card, and everything above it was a control surface.

Two smaller versions of the same problem. The **Universe** tab emitted four bare `.totals` strips
with no headings between them: twenty-five identical tiles in four unmarked bands, with the Settings
panel wedged among the readouts and a paragraph of standing explanation per setting printed under
the row of dropdowns. And the **pilot chooser was drawn twice** — once in the hiring section head,
once in the rat section head — so the answer to "who am I acting as" was invisible from the four
tabs that neither section was on.

### What changed

**A context bar under the tabs, on every tab.** Pilot, docked or in space, system, contracts used,
and whether the bridge is reachable. It replaces `renderPilotChooser` in both section heads, and it
gives the panel one answer to who it is acting as rather than two copies of the same control on one
tab and none on the rest.

**Crews first.** The Crews tab is now totals, a `.shead` rule-and-label, the cards, and hiring last.

**Hiring is a drawer.** Collapsed it is one line carrying what you would have opened it to learn:
contract slots used, and how many tiers this security band will sign — or the refusal itself, when
none of them will. The six tiers inside are rows rather than six 320 px cards in an auto-fill grid,
so the numeral, the name, the composition and the price read down a column. A blocked row trades its
price for the reason, and keeps its security band, which is what most refusals are about.

**A seventh tab for the god-tools.** `#rats` became `#tab-sandbox`, split into three panes across
two columns: the spawner, the four clears, and the order of battle. Its tab sits behind a divider
and is drawn in the warning colour, because pressing something on it changes the world and reading
one of the other six does not. Amount, arrival and grade became segmented controls rather than three
loose rows of chips; the seven factions became a two-column list of rows rather than seven 300 px
cards carrying one verb each; and each clear is a row with its own scope written on it.

**Three named bands on Universe**, each with its own live/snapshot pill — every renderer already
knew its own provenance, so the pill is a value it had in hand. The two route tables sit side by
side. Settings fold like hiring does. The server process strip drops to half type and goes last,
because it is diagnostics and it was reading as loudly as the population count.

**Standing prose became info dots.** The rule: text that *gates a click* stays on screen — the
refusals, the arming warnings, the block reasons; text that *explains a design decision* becomes a
`title`. Nothing was deleted. The per-setting notes on Universe move onto their own controls
verbatim, and the *shadowed* and *changed* markers stay visible, because both change what Apply
will do.

**Dismissal is still two clicks**, but disarmed it is an icon at the end of the order row rather
than its own bordered zone below it — the zone was three lines of chrome around one button, on
every card. Arming it is what unfolds the wording, because that sentence is what gates the second
press.

The Local space tab was left alone.

### The bug the screenshots found

`.hull` was declared twice: once in the crew card (`color: var(--text)`, on the ship name in a
roster row) and once for the fitting ring's 512 px hull render, unqualified and later in the file.
The ring's rule won. Every crew roster on the Crews tab was drawing each of its ship names as a
620 px absolutely-positioned circle across the middle of the page, and had been since the ring
shipped. Scoping the rule to `.ring .hull` is the whole fix.

### Files and coverage

One file: `tools/lu-monitor/panel.html` — markup, CSS and the render functions that emit it.
(It is thirteen files now: the page is markup only and the CSS and every tab's script live under
`tools/lu-monitor/app/`. Nothing about the layout below changed with the split.)
`npm --prefix server run test:all` is unchanged and green (1,052 + 278), and covers none of this:
nothing under `server/` or `tools/lu-monitor/*.test.js` reaches the page's markup. The layout was
verified by serving the real page against a stub bridge in headless Chrome and asserting the
structure on every tab, including that the console stays clean — 46 checks, all passing. That
harness lives in `packaging/tmp/`, which is generated and ignored; it is a one-off, not a lane.

### What was not changed

No bridge route, no reader query, no API shape. `renderRats` split into calls that already existed
as separate functions. The sandbox reads nothing of its own — every catalog, cap and refusal on it
comes from the same `/api/hiring` context the context bar is drawn from, which is polled on its own
interval regardless of tab.

## The panel kept taking the caret out of your input boxes, 2026-08-26

Two fixes on one day, because the first one could not work on the field that mattered.
[LU-MONITOR.md](../LU-MONITOR.md) is what the panel shows and does; this page is only the repaint
defect, which is browser behaviour rather than panel behaviour.

### What was wrong

The polls repaint the hire, rat and system-bar sections whole every five seconds, and `innerHTML`
replaces the node holding focus. So clicking into **Ships per side**, **Sides apart** or the system
search lost the cursor on the next tick, and the search box lost its typed text as well.

### The first fix, which was not enough

All three sections repaint through one `paint()`: markup that did not change is not rewritten at all,
and a repaint that did change carries the focused field across — same id, value and caret. The search
box's own put-the-caret-back hack was deleted, because `paint()` does that job.

That works on a text field and **cannot work on a number box**. `<input type="number">` refuses
`selectionStart`, so the caret could only ever be put back at the *end*. Typing a two-digit count meant
the poll landed between the digits and threw the caret to the end of the box every five seconds.

### The fix that holds

**A repaint that would destroy a focused input or textarea no longer happens at all.** The section is
held off and **re-rendered when the caret leaves** — never replayed, because the typing that refused the
repaint is what made its markup stale.

The system search box also stopped being repainted for its own results: the hit list is its own node
now, dropped in under a box that is never replaced.

`tools/lu-monitor/panel.html`.

### How it was checked

Headless Chrome (puppeteer-core plus a stub bridge) against the running panel: five consecutive polls
with the bar's snapshot-age line changing every time, same DOM node, same focus, same value, same caret.
A half-typed count survives a poll and the section catches up on blur. Focus and typed text survive four
poll cycles on both tabs, and chip clicks still repaint. Panel suite (104) and bridge service checks (65)
pass.

### Open: this has no regression test in the suite

The bug is browser behaviour, so pinning it needs a real DOM. The panel suite is deliberately
zero-dependency — no `node_modules`, no browser driver — and a `node:test` stand-in would only test a
mock. The check that exists is the headless-Chrome harness above, and it lived outside the tree in a
session temp directory that is gone with the session.

Closing this means either a self-skipping browser test in `tools/lu-monitor/` that runs only where Chrome
is present, or driving the DevTools protocol straight from Node's built-in WebSocket client, which needs
no install step.

