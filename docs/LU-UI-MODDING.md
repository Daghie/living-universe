# Changing the LU Corp window with files (modder guide)

The LU Corp window (the in-game Corp page of LU Command) is drawn from JSON files. A modder, a
contributor or an agent can reorder, hide, reword and re-colour what the window shows by editing
those files, with no Python and no client. This guide says which files, what a block is, how to
check a file before it goes anywhere, how to look at the result without starting the EVE client,
and what still needs a reviewer. Every layout example below is run by a test
(`server/tests/luUiLayoutSchema.test.js`): each is checked and drawn in the headless preview, so
the examples cannot rot.

## The files

All under `server/src/_secondary/luCommand/client/`:

| File | What it is |
| --- | --- |
| `layouts/<page>.<tab>.json` | One page (or one tab of a page): the ordered list of blocks the page draws. 35 ship today. Corp window: centers.main, finance.main, ladders.main, market.main, miners.main, operations.main, overview.main, production.blockers/goals/jobs/offices/stock/work, programs.main, queue.copying/orders, recruitment.main, settings.divisions/industry/ships/wallet, members.fits/history/list/skills/summary/work. LU Command HUD: command.banner/card/drawer/feed/overview/readout/roster/topbar. |
| `theme.json` | Colours, fonts, spacing and icons for the whole window. |
| `lu_ui.py`, `lu_ui_pages.py`, `corpWindow.py` | The Python that draws each block type (the "widget kit" and the page components). Not a modder file: see "Needs a reviewer". |

The server reads the layouts folder and `theme.json` each time a client fetches the Corp page code, which happens on the first Corp open after a login, so a saved edit shows after the player logs in again and opens the Corp window. The `command.*` HUD layouts ride in the login module and show at the next login. A layout the client
cannot read or draw is dropped and that page draws its own built-in code instead, so a broken
file never blanks the window. The page chunk the files ride in has a size cap (262,144 bytes
deflated, tested by `luCommandPageSplit.test.js`), so keep layouts compact.

## A layout file

```
{
  "page": "miners",            // the page; the file must be named <page>.<tab>.json
  "tab": "main",
  "version": 1,
  "blocks": [ ... ]            // drawn top to bottom, in this order
}
```

The order of the page is the order of the `blocks` list. There is no separate order key: to
reorder, move a block up or down in its list.

### Blocks

A block is an object with a `"type"` and that type's fields. The window draws it with one
component. The block types fall in three groups.

**Structure blocks** (work on any page):

| Type | Fields | Does |
| --- | --- | --- |
| `scroll` | `key` (required), `blocks` (required) | A scrolling area; `key` names the scroll position the window remembers. |
| `repeat` | `in` (required, an expression naming a list), `as` (name of each item), `blocks` (required) | Draws its blocks once per item. Inside, the item is reachable by its `as` name. |
| `card` | `blocks` (required), `title`, `badge`, `badge_tone` | A titled panel (the widget kit's card). |
| `columns` | `left`, `right` (both required block lists), `share` (0 to 1, left column width) | Two columns. |

**Text blocks**:

| Type | Fields | Does |
| --- | --- | --- |
| `hint` | `value` (required), `padTop`, `padBottom` | The grey hint line. |
| `line` | `value` (required), `style` (`warn`, `dim` or `faint`), `padTop`, `padBottom`, `maxLines`, `align`, `left`, `top` | One line of text. |
| `empty` | `title` (required), `sub` | The "nothing here yet" box. |
| `kpis` | `items` (required): each `caption`, `value` (required), `tone`, `small`, `width`, `padRight` | The row of figures at the top of a page. |

**Page blocks**: one type per piece of a page, named after its page: `center_row`, `finance_ledger`,
`ladders_steps`, `overview_tiles`, `production_jobs_left`, `queue_rows`, `settings_row`, and so on.
They draw their own widgets (tables, lists, pickers, badges, nav strips, buttons) from the page's
data. Most take only `when` and `unless`; a few hold child lists (`goal_card`, `queue_card`,
`ladders_body/left/right`, `members_body`, `ship_orders.expanded`). The Members page (`members_*`: toolbar, head, rows,
and the summary, work, skills, fits and history tabs) and the Operations page (`operations_side`, `operations_none`,
`operations_report`, `operations_op`) work the same way. The HUD parts are layouts named `command.<part>.json`
(`banner`, `feed`, `readout`, `topbar`, `roster`, `card`, `drawer`, `overview`); each lists its part's blocks
(`banner_mode`, `banner_what`, `banner_keys`, `feed_head`, `topbar_zoom`, `roster_list`, `card_meter`, ...) and the
HUD draws them in the order you give. A HUD layout with a missing or unknown block falls back to the built-in
order, so the HUD never disappears. The full list with every allowed field is
`tools/lu-command/lu-ui-schema.json`.

Every block may carry `when` and `unless`: an expression; the block is skipped when `when` is
false or `unless` is true.

### Expressions and templates

A string field marked "template" can hold `{expressions}`: `"{len(plans.goals)}"`,
`"{waiting} without a ship"`. An expression is a data path (`plans.goals`, `corp.name`), a number,
a quoted string, a list, a `==` or `!=` comparison, or a call of a function. Allowed functions:
`len`, `count`, `count_any`, `if`, plus the page's own `bottleneck`, `ceo_blockers`, `present`,
`missing`. The data paths are the fields of the window's data (the GetCorp reply); a path that is
not there reads as empty, never as an error.

Layout files are ASCII only.

## Theme

`theme.json` has four sections: `colors`, `fonts`, `spacing`, `icons`. A key you leave out keeps
its default, and a key the client does not know is ignored, so the check below flags typos.
Text colours are `"0xaarrggbb"` strings; fills are `[r, g, b, a]` numbers from 0 to 1; `tones`
are `["0xaarrggbb", [r, g, b, a]]` pairs; `card_padding` is `[left, top, right, bottom]`.

## Check a file

```
node tools/lu-command/lu-ui-check.js <file.json> [<file.json> ...]
node tools/lu-command/lu-ui-check.js --shipped        # every shipped layout and theme.json
```

Exit 0 means every file passed, 1 means a problem, 2 means bad arguments. A problem prints as
`<file>: <path>: <what is wrong>`, for example:

```
miners.main.json: blocks[0].blocks[1].value: must be a string, got number
miners.main.json: blocks[0].blocks[2].type: unknown block type "miners_grup" (known: ...)
miners.main.json: blocks[0].blocks[3]: missing required field "in"
miners.main.json: blocks[0].blocks[0].blcoks: unknown field "blcoks" (allowed: ...)
```

It checks: block types, required fields (the bindings a block cannot draw without), field types,
unknown or misspelt fields, `{}` templates and expression function names, the file name against
`page` + `tab`, ASCII, and for `theme.json` the colour formats and key names. It does not know
what data a path holds; the preview below shows that.

The same rules run over every shipped file in `server/tests/luUiLayoutSchema.test.js`, and the
test proves the check bites: broken copies (unknown block, missing field, wrong type, bad key,
unknown function) must fail with the file and path.

## See it without the game

The headless preview draws a page from your file with the Corp window's real code and stand-in
widgets, writes a text dump and an SVG, and prints whether the layout applied:

```
python3 -I server/tests/helpers/playerCorp/corp_window_preview.py \
    --corp server/tests/helpers/playerCorp/mock_getcorp_centers.json \
    --view centers --layout my/centers.main.json --out /some/folder
```

- `--view` is the page (`centers`, `miners`, `production:goals`, `queue:copying`, ...).
- `--layout FILE` draws that one file instead of the shipped one; `--layouts-dir DIR` a folder;
  `--no-layouts` the page's built-in code.
- `--corp` is the mock data the page shows; the mocks are in `server/tests/helpers/playerCorp/`.
- `--size large|medium|small` (1180x760, 1000x660, 800x560) draws the window at the three widths
  the real window has; check a change at all three.
- The run prints `layout: <page>.<tab> applied` when the file drew the page, `layout: ... fallback`
  when the client refused it, and `problems: 0`. The SVG is a sketch of order, grouping and
  wording, not a pixel-exact screenshot; the in-game look is still checked in the client by the
  owner.
- Set `TMPDIR` to a folder on the drive1/drive2 drives for the throwaway output.

The preview does not apply `theme.json`; check a theme with the check tool and look at it in the
client.

## Worked examples

Each block below is a whole layout file. The test writes it under its `file` name, checks it and
draws it in the preview with the named `view` and mock.

### Reorder and reword the Miners page

The shipped Miners page opens with its hint line. This copy puts the miners first, rewords the
hint and moves it under them (`miners.main.json`, view `miners`):

```json lu-example file=miners.main.json view=miners mock=mock_getcorp_miners.json
{
  "page": "miners",
  "tab": "main",
  "version": 1,
  "blocks": [
    {
      "type": "scroll",
      "key": "miners",
      "blocks": [
        {"type": "empty", "unless": "members", "title": "No miners yet",
         "sub": "Accept an applicant in Recruitment, or add one with /corpmember add miner."},
        {"type": "repeat", "in": "groups", "as": "group", "blocks": [
          {"type": "miners_group"}
        ]},
        {"type": "hint", "value": "Miners, grouped by the system of their last window.", "padTop": 8, "padBottom": 12},
        {"type": "miners_note", "when": "groups"}
      ]
    }
  ]
}
```

To add a block, add an object of a known type to a `blocks` list; to remove one, delete it (check
the "Needs a reviewer" list first); to reorder, move it.

### Trim the Plans (Production > Goals) page

A smaller figure row (two of the four), and each goal card shows only its head, summary and blockers
(`production.goals.json`, view `production:goals`). Dropping the requirement and bill tables from
the card is a pure layout change:

```json lu-example file=production.goals.json view=production:goals mock=mock_getcorp_plans.json
{
  "page": "production",
  "tab": "goals",
  "version": 1,
  "blocks": [
    {
      "type": "kpis",
      "items": [
        {"caption": "Goals", "value": "{len(plans.goals)}", "width": 0.5},
        {"caption": "Needs the CEO", "value": "{len(ceo_blockers(plans))}",
         "tone": "{if(len(ceo_blockers(plans)), 'bad')}", "width": 0.5, "padRight": 0}
      ]
    },
    {
      "type": "scroll",
      "key": "plans:{tab}",
      "blocks": [
        {"type": "empty", "unless": "plans.goals", "title": "No production goals",
         "sub": "Projects that deliver or build items show their plans here."},
        {"type": "repeat", "in": "plans.goals", "as": "goal", "blocks": [
          {"type": "goal_card", "blocks": [
            {"type": "goal_head"},
            {"type": "goal_summary"},
            {"type": "goal_blockers"}
          ]}
        ]}
      ]
    }
  ]
}
```

### Move a warning to the top of the Centers page

On the shipped Centers page the "bottleneck" warning sits under the centers card. Here it comes
first, and the ranges box is left out (`centers.main.json`, view `centers`):

```json lu-example file=centers.main.json view=centers mock=mock_getcorp_centers.json
{
  "page": "centers",
  "tab": "main",
  "version": 1,
  "blocks": [
    {
      "type": "scroll",
      "key": "centers",
      "blocks": [
        {"type": "empty", "unless": "centers", "title": "Not running",
         "sub": "Operation centers is not running on this server."},
        {"type": "line", "when": "bottleneck", "style": "warn", "value": "{bottleneck}", "padBottom": 12},
        {"type": "card", "when": "centers", "title": "Operation centers", "blocks": [
          {"type": "center_distribution"},
          {"type": "repeat", "in": "rows", "as": "entry", "blocks": [
            {"type": "center_row"},
            {"type": "center_shortfall"}
          ]},
          {"type": "center_add", "when": "options"}
        ]},
        {"type": "center_floors", "when": "floors"},
        {"type": "center_waiting", "when": "waiting"},
        {"type": "center_proposals", "when": "proposals"},
        {"type": "center_member_note", "unless": "isCEO"}
      ]
    }
  ]
}
```

### Change the theme

A theme file may be partial. This one turns the accent colour orange (the text colour and the
matching fill both) and widens the gap between cards. It is checked by the tool (the preview does
not draw themes); name it `theme.json`:

```json lu-example-theme file=theme.json
{
  "colors": {
    "accent": "0xffff9f43",
    "accent_rgba": [1.0, 0.62, 0.26, 1.0]
  },
  "spacing": {
    "card_gap": 16
  }
}
```

## Adding a page

A new tab or page needs two things a file cannot give: a place in the window where the page
draws (the `DrawLayoutPage('<page>.<tab>', ...)` call in `corpWindow.py`, where a layout replaces
the page's own code) and, for a page with new data, page blocks that draw it. Both are Python, so
they go to a reviewer. What you can do by file alone: take a page that is already on layouts (the
20 files above), and change it completely, using any block types that are registered, including
blocks of other pages' types where their data exists. To make a new file draw, it must be named
for a page and tab the window already asks for; a layout for an unasked page is ignored.

## Safe, and needs a reviewer

| Change | Safe by file | Needs a reviewer |
| --- | --- | --- |
| Reorder blocks, reword hint, line, empty and card text, change widths and padding | yes | |
| Change `tone`, `style`, `badge_tone`, theme colours, fonts and spacing | yes (look at all three sizes) | |
| Drop a text block or a figure | yes | |
| Drop or hide a block that carries a **press** (a button or a control: `center_add`, `settings_row`, `queue_rows`, `queue_filters`, `program_*`, `ladders_pick`, `recruit_applications`, `ship_orders` ...) | | yes: players lose the only way to do the action |
| Change a `when` / `unless` / `in` on a block with a press | | yes: it decides who can press |
| Edit `lu_ui.py`, `lu_ui_pages.py`, `corpWindow.py`, `server.js`, any press handler or server method | | yes, always |
| Add a block type, a function name or a new page | | yes |
| Anything that grows the page chunk toward its cap | | yes, run the size test |

Layouts hold no presses of their own: a press is made by a block type's Python. So a layout
cannot add a new action, only show or hide the ones that exist.

## Before you hand a change in

1. `node tools/lu-command/lu-ui-check.js <your files>` exits 0.
2. The preview prints `layout: <page>.<tab> applied` and `problems: 0` at `--size large`, `medium`
   and `small`.
3. `node --test server/tests/luUiLayoutSchema.test.js` (run it from `server/` with
   `--env-file=tests/quiet.env`) passes with your files in the shipped folder.
4. If a press is involved or Python changed, say so in the change text so a reviewer is asked.
