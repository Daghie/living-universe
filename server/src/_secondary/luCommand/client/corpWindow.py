# LU Command's Corp window: the player corporation's NPC members, run as a console.
# A header with the corp's figures, a left nav in three groups (Corp: Overview, Members, Centers,
# Ladders, Recruitment; Work: Production, Operations; Money: Finance, Programs) with
# Settings as its own entry at the bottom, and one page drawn at a time.
# Opened from its Neocom button or /lucommand corp.
#
# server.js sends this file in the Corp page chunk (with lu_ui_pages.py), fetched by
# corpLoader.py on the first Corp window open and evaluated after window.py and lu_ui.py into
# the same client module, so window.py's helpers and colours are this file's globals and
# corpLoader.py's make_lazy_corp_window builds the window with make_corp_window(kit), whose
# page builders come from lu_ui.py and lu_ui_pages.py. The Neocom button lives in
# corpLoader.py. Helpers above make_corp_window() use no client modules. Keep this file ASCII.

import re
import time as corp_time

e = escape
f = faint
d = dim
m = colored
q = plural
F = format_isk
i = faded
# Short local names (e/f/d/m/q/F/i, the one-letter UI helpers below, t/l/c and the renamed
# methods) are plain aliases of window.py's helpers and this window's own; they keep the
# delivered source under the corpWindow growth tripwire (playerCorpOpWindowControls.test.js).

CORP_POLL_MS = 10000
# the hauler career is merged into the industrialist's.
CORP_CAREERS = ('miner', 'combat', 'logistics', 'explorer', 'industrialist')
CORP_CAREER_RGBA = {
    'miner': (0.91, 0.70, 0.22, 1.0),
    'hauler': (0.31, 0.70, 1.0, 1.0),
    'combat': (1.0, 0.36, 0.36, 1.0),
    'logistics': (0.34, 0.82, 0.54, 1.0),
    'explorer': (0.77, 0.55, 1.0, 1.0),
    'industrialist': (0.79, 0.82, 0.85, 1.0),
}
CR = CORP_CAREER_RGBA
CORP_CAREER_SHORT = {'miner': 'Miner', 'hauler': 'Hauler', 'combat': 'Combat', 'logistics': 'Logi',
                     'explorer': 'Explorer', 'industrialist': 'Industry'}
CORP_ROMAN = ('0', 'I', 'II', 'III', 'IV', 'V')
DOWN_ARROW = u'\u2193'
# The Production page was the Plans page; 'plans' stays an alias so old buttons work.
CORP_NAV = (
    ('Corp', (('overview', 'Overview'), ('members', 'Members'), ('miners', 'My miners'),
              ('centers', 'Centers'), ('ladders', 'Ladders'), ('recruitment', 'Recruitment'))),
    ('Work', (('production', 'Production'), ('queue', 'Work Queue'), ('operations', 'Operations'))),
    ('Money', (('finance', 'Finance'), ('market', 'Market'), ('programs', 'Programs'))),
)
CORP_NAV_SETTINGS = ('settings', 'Settings')


def corp_ops_enabled():
    # luCommand/server.js sends LU_CORP_OPS_ENABLED on the module's first line (luCorpOpsEnabled).
    # False hides the Operations tab; running ops still settle on the server. A missing line
    # (an older server) leaves Operations on.
    return globals().get('LU_CORP_OPS_ENABLED') is not False


def corp_command_enabled():
    return globals().get('LU_COMMAND_ENABLED') is not False


def corp_nav():
    if corp_ops_enabled():
        return CORP_NAV
    return tuple((group, tuple(entry for entry in entries if entry[0] != 'operations'))
                 for group, entries in CORP_NAV)
CORP_PAGE_ALIASES = {'plans': 'production'}
CORP_NAV_WIDTH = 200
# Window size classes: large from CORP_SIZE_MEDIUM px wide, medium from CORP_SIZE_SMALL, small below.
CORP_SIZE_MEDIUM = 1180
CORP_SIZE_SMALL = 900
# The narrowest the window can be made (CorpWindow.default_minSize).
CORP_SIZE_MIN = 720
CORP_NAV_WIDTHS = {'large': CORP_NAV_WIDTH, 'medium': 176, 'small': 44}
CORP_SIDE_WIDTHS = {'large': 256, 'medium': 220, 'small': 170}
# Filter chips wrap past this width (narrowest window per size).
CORP_CHIP_ROOM = {'small': 560, 'medium': 640}
CORP_RESIZE_DELAY_MS = 150
CORP_PRODUCTION_TABS = (('goals', 'Goals'), ('blockers', 'Blockers'), ('jobs', 'Jobs'),
                        ('stock', 'Hulls & ammo'), ('offices', 'Other offices'), ('work', 'Couriers & R&D'))
# The Work Queue's tabs (owner 2 Dec): the job orders and the copying goals.
CORP_QUEUE_TABS = (('orders', 'Orders'), ('copying', 'Copying'))
CORP_OFFICE_KINDS = {'ore': 'Ore', 'minerals': 'Minerals', 'salvage': 'Salvage', 'ships': 'Ships', 'items': 'Items',
                     'assembledShip': 'Assembled ships', 'container': 'Containers'}
CORP_SUB_MARK = u'\u21b3'
CORP_LADDER_LABEL = 150
CORP_OPEN_MARK = u'\u25b4'
CORP_CLOSED_MARK = u'\u25be'
CORP_BACK_MARK = u'\u2039'
CORP_HEAD_HEIGHT = 58
CORP_NAV_ICONS = {
    'overview': 'res:/ui/texture/windowicons/theagency.png',
    'members': 'res:/ui/texture/windowicons/member.png',
    'miners': 'res:/ui/texture/windowicons/member.png',
    'centers': 'res:/ui/texture/windowicons/corporation.png',
    'ladders': 'res:/ui/texture/windowicons/skills.png',
    'recruitment': 'res:/ui/texture/windowicons/peopleandplaces.png',
    'production': 'res:/ui/texture/windowicons/industry.png',
    'operations': 'res:/ui/texture/windowicons/fleet.png',
    'queue': 'res:/ui/texture/windowicons/journal.png',
    'finance': 'res:/ui/texture/windowicons/wallet.png',
    'market': 'res:/ui/texture/windowicons/market.png',
    'programs': 'res:/ui/texture/windowicons/lpstore.png',
    'settings': 'res:/ui/texture/windowicons/settings.png',
}
CORP_BLOCKER_WORDS = {'NO_BLUEPRINT': 'No blueprint', 'BPC_RUNS_SHORT': 'Copy runs short',
                      'NO_SKILLED_MEMBER': 'Nobody has the skills', 'NEEDS_INVENTION': 'Needs invention',
                      'OUT_OF_SCOPE': 'Cannot be built yet', 'MATERIALS_SHORT': 'Materials short',
                      'NO_FIT': 'No saved fit', 'NO_DATACORE_SOURCE': 'No datacore source',
                      'NO_LAB': 'No lab at HQ', 'NO_SOURCE': 'Only from loot', 'NO_PI_SOURCE': 'No PI source',
                      'CENTER_NO_OFFICE': 'Center has no office', 'CENTER_NO_SAFE_BASE': 'Pilots with no safe base'}
# Step 3 plan tree rows that are not manufacturing: invention and T1 copying.
CORP_PLAN_ACTIVITY_WORDS = {'invention': 'Invent', 'copy': 'Copy'}
# Blockers the corp clears on its own, by building or buying; the rest wait on the CEO.
CORP_BLOCKERS_CORP_FIXES = ('BPC_RUNS_SHORT', 'MATERIALS_SHORT')
CORP_DIVISION_ROLES = (
    ('industry', 'Industry', 'Ore, minerals, components'),
    ('blueprints', 'Blueprints', 'BPOs and BPCs'),
    ('assets', 'Assets', 'Ships and modules'),
    ('consumables', 'Consumables', 'Ammo, paste, fuel'),
    ('trade', 'Trade goods', 'Goods built for sale'),
)
CORP_PLAN_TONES = {'ready': 'good', 'short': 'warn', 'blocked': 'bad', 'unsupported': 'off'}
CORP_PLAN_ROW_LIMIT = 300
CORP_OPEN_STATUSES = ('draft', 'scheduled', 'rallying', 'running', 'returning')
CORP_LIVE_STATUSES = ('rallying', 'running', 'returning')

CORP_NAV_RGBA = (0.043, 0.063, 0.082, 1.0)
CORP_ASIDE_RGBA = (0.059, 0.082, 0.110, 1.0)
CORP_CARD_RGBA = (0.071, 0.102, 0.137, 1.0)
CORP_CARD2_RGBA = (0.090, 0.129, 0.173, 1.0)
C2 = CORP_CARD2_RGBA
CORP_RAISE_RGBA = (0.110, 0.157, 0.204, 1.0)
RA = CORP_RAISE_RGBA
CORP_FIELD_RGBA = (0.043, 0.067, 0.090, 1.0)
CORP_TRACK_RGBA = (0.149, 0.192, 0.239, 1.0)
CORP_LINE_RGBA = (1.0, 1.0, 1.0, 0.07)
CORP_LINE2_RGBA = (1.0, 1.0, 1.0, 0.13)
CORP_GOOD_RGBA = (0.50, 0.88, 0.65, 1.0)
CORP_BAD_RGBA = (1.0, 0.54, 0.50, 1.0)
CORP_NEEDS_RGBA = (0.77, 0.55, 1.0, 1.0)
CORP_DIM_RGBA = (0.37, 0.42, 0.48, 1.0)
CORP_ACCENT = '0xff59c7ff'
CORP_ACTIVITY_RGBA = {
    'mining': CR['miner'],
    'ratting': CR['combat'],
    'exploration': CR['explorer'],
    'manufacturing': CR['industrialist'],
    'buyback': CR['hauler'],
    'fleet_op': (1.0, 0.55, 0.45, 1.0),
    'roam_op': (0.95, 0.45, 0.65, 1.0),
}
CORP_ACTIVITY_SHORT = {'mining': 'Mining', 'ratting': 'Ratting', 'exploration': 'Exploration',
                       'manufacturing': 'Industry', 'buyback': 'Buyback', 'fleet_op': 'Fleet ops',
                       'roam_op': 'Roams'}
CORP_SLOT_RGBA = {'miner': CORP_CAREER_RGBA['miner'], 'hauler': CORP_CAREER_RGBA['hauler'],
                  'escort': CORP_CAREER_RGBA['combat'], 'dps': CORP_CAREER_RGBA['combat'],
                  'logi': CORP_CAREER_RGBA['logistics']}
CORP_SLOT_RGBA = {'miner': CORP_CAREER_RGBA['miner'], 'hauler': CORP_CAREER_RGBA['hauler'],
                  'escort': CORP_CAREER_RGBA['combat'], 'dps': CORP_CAREER_RGBA['combat'],
                  'logi': CORP_CAREER_RGBA['logistics']}
CORP_ORE_RGBA = ((0.85, 0.56, 0.23, 1.0), (0.73, 0.64, 0.48, 1.0), (0.56, 0.64, 0.72, 1.0),
                 (0.54, 0.48, 0.39, 1.0), (0.45, 0.55, 0.45, 1.0))


def corp_level(level):
    try:
        return CORP_ROMAN[max(0, min(5, int(level)))]
    except (TypeError, ValueError):
        return '?'


def corp_sp(points):
    points = int(points or 0)
    if points >= 1000000:
        return '%.1fM SP' % (points / 1e6)
    if points >= 1000:
        return '%dk SP' % (points // 1000)
    return '%d SP' % points


def corp_duration(seconds):
    seconds = int(max(0, seconds or 0))
    days, rest = divmod(seconds, 86400)
    if days >= 1:
        return '%dd %dh' % (days, rest // 3600)
    return format_seconds(seconds)


def corp_percent(fraction):
    return '%d%%' % int(max(0.0, min(1.0, float(fraction or 0))) * 100)


def corp_career_title(corp, role):
    for career in (corp or {}).get('careers') or []:
        if career.get('role') == role:
            return career.get('title') or role
    return role


def corp_initials(name):
    words = [word for word in (name or '').split() if word[:1].isalpha()]
    if not words:
        return '?'
    if len(words) == 1:
        return words[0][:2].upper()
    return (words[0][0] + words[-1][0]).upper()


def corp_article(word):
    return 'an' if (word or ' ')[0].lower() in 'aeiou' else 'a'


def corp_state_text(member):
    state = member.get('state') or 'docked'
    movement = member.get('movement') or {}
    if state == 'relocating':
        return 'relocating to the new HQ, arrives in %s' % corp_duration(movement.get('arrivesInSeconds'))
    if state == 'podded':
        return 'in a pod flying home, arrives in %s' % corp_duration(movement.get('arrivesInSeconds'))
    return 'docked at home'


def corp_ship_name(member):
    ship = member.get('ship')
    if not ship:
        return 'no ship'
    return '%s%s' % (ship.get('name'), ' (corp)' if ship.get('source') in ('corp', 'issued') else '')


# A member that needs a ship places a ship order; the corp's industrialists build the kit, and the member
# buys it at cost (or borrows: corp economy step 3a) and fits it.
CORP_ORDER_KINDS = {'replacement': 'replacement', 'starter': 'first ship', 'upgrade': 'upgrade', 'refit': 'refit',
                    'second': 'second ship'}


def corp_order_kind_word(order):
    # A Hauler pilot's further ships are its hauler ships, not a second ship.
    if order.get('kind') == 'second' and order.get('branchID') == 'hauler':
        return 'hauler ship'
    return CORP_ORDER_KINDS.get(order.get('kind'), order.get('kind') or '')


def corp_ship_order_text(member):
    order = member.get('shipOrder')
    if order:
        name = e(order.get('name'))
        kind = corp_order_kind_word(order)
        if order.get('ready'):
            return m(GOOD, 'Ordered a %s (%s): in the corp hangar, taking and fitting it.' % (name, kind))
        if order.get('status') == 'blocked':
            return m(BAD, 'Ordered a %s (%s): blocked, %s.' % (name, kind, e(order.get('reason') or 'see Plans')))
        detail = order.get('reason')
        return 'Ordered a %s (%s): the corp is building it%s.' % (name, kind, d(': ' + e(detail)) if detail else '')
    nxt = member.get('nextShip')
    if not nxt:
        # Not docked, or an older server: nothing is known to say.
        return ''
    name = e(nxt.get('name') or '')
    reason = nxt.get('reason')
    if reason == 'WANTED':
        kind = nxt.get('kind')
        if kind == 'starter':
            return 'Needs its first ship, a %s. Orders it at its next window.' % name
        if kind == 'replacement':
            return 'Needs a replacement %s. Orders it at its next window.' % name
        return 'Ready for a %s (%s). Orders it at its next window.' % (
            name, corp_order_kind_word(nxt) if kind else 'upgrade')
    if reason == 'RESTEP':
        return 'Moves up to %s on the ship it has; same fit.' % e(nxt.get('step') or name)
    if reason == 'NO_HULL_RUNGS':
        return m(BAD, 'This ladder has no saved fit or ship to order.')
    if reason == 'NO_HULL_ABOVE':
        return d("Flies the top step's ship.")
    if reason == 'NOT_TRAINED':
        return d('Next ship, a %s, once trained.' % name)
    if reason == 'NO_FIT':
        fit = e(nxt.get('detail') or '[Auto Corp] %s' % (nxt.get('step') or nxt.get('name') or ''))
        return m(BAD, 'Can fly a %s, but no %s fit is saved.' % (name, fit))
    if reason == 'FIT_WONT_ONLINE':
        detail = nxt.get('detail')
        fix = nxt.get('fix')
        return m(BAD, "Ready for a %s, but can't online its fit yet%s%s" % (
            name, ': ' + e(detail) + '.' if detail else '.', ' ' + e(fix) if fix else ''))
    if reason == 'FIT_REFUSED':
        fit = nxt.get('fit')
        return m(BAD, "Ready for a %s, but %s can't be used (see Ladders)." % (
            name, e(fit) if fit else 'its [Auto Corp] fit'))
    if reason == 'DEBT_CAP':
        return m(WARN, 'Waits for a %s: the ship would take its debt over the cap.' % name)
    if reason in ('CORP_CANNOT_SUPPLY', 'UPGRADE_BLOCKED', 'UPGRADE_GATE_FAILED'):
        detail = (nxt.get('blocked') or {}).get('detail')
        return d("Can fly a %s; orders it once the corp can supply it%s." % (
            name, ': ' + e(detail) if detail else ' and its fit'))
    return d('Nothing left to order on this ladder.')


# the ladder setup warnings (saved plan and fit names) for occupations
# members fly today; subs nobody flies yet show on the Ladders page only.
def corp_ladder_setup_warnings(corp):
    setup = (corp or {}).get('ladderSetup') or {}
    return [warning for warning in setup.get('warnings') or [] if not warning.get('info') and bool(warning.get('inUse', True))]


def corp_ladder_setup_needs(corp):
    warnings = corp_ladder_setup_warnings(corp)
    if not warnings:
        return []
    first = warnings[0]
    if len(warnings) == 1:
        title = '<b>Ladder setup:</b> %s' % e(first.get('message'))
        sub = e(first.get('fix') or '')
    else:
        title = '<b>%s in the ladder setup.</b>' % q(len(warnings), 'problem')
        sub = '%s%s' % (e(first.get('message')), ' and more' if len(warnings) > 1 else '')
    return [{'kind': 'ladders', 'mark': str(len(warnings)), 'tone': 'bad', 'title': title, 'sub': sub}]


CORP_LADDER_PROBLEM_WORDS = {'NO_STEPS': 'plan', 'NO_FIT': 'fit', 'FIT_REFUSED': 'fit', 'FIT_WITHOUT_PLAN': 'plan',
                             'EMPTY_PLAN': 'plan', 'GAP': 'plan', 'DUPLICATE_FIT': 'fit', 'SKILL_NOT_IN_PLAN': 'skills',
                             'DUPLICATE_PLAN': 'plan', 'UNKNOWN_WORD': 'name', 'MAGIC_14': 'skills',
                             'PI_NO_PLAN': 'plan', 'PI_NO_FIT': 'fit', 'PI_EMPTY_PLAN': 'plan'}


def corp_ladder_problem_word(warning):
    kind = warning.get('kind')
    if kind == 'FIT_WONT_ONLINE':
        message = warning.get('message') or ''
        if ' tf' in message:
            return 'CPU'
        # Calibration has no unit, so it falls through to 'fit'.
        return 'grid' if ' MW' in message else 'fit'
    return CORP_LADDER_PROBLEM_WORDS.get(kind, 'setup')


def corp_ladder_cell_line(rung, problems):
    if rung.get('closed') == 'NO_FIT':
        hull = 'no fit'
    else:
        hull = rung.get('hullName') or rung.get('label') or 'step %s' % rung.get('step')
    parts = []
    if not rung.get('plan'):
        parts.append('no plan')
    elif int(rung.get('planSkills') or 0) > 0:
        parts.append(q(int(rung.get('planSkills')), 'skill'))
    else:
        parts.append('empty plan')
    if rung.get('inheritedFit') and rung.get('fit'):
        parts.append('same fit')
    if rung.get('closed') and rung.get('closed') != 'NO_FIT':
        parts.append("can't fly")
    if any(problem.get('kind') == 'FIT_WONT_ONLINE' for problem in problems):
        parts.append('fit too heavy')
    if rung.get('holds'):
        parts.append(rung.get('holds'))
    if rung.get('mines'):
        parts.append(rung.get('mines'))
    return {'rungID': rung.get('rungID'), 'hull': hull, 'detail': (' %s ' % MIDDOT).join(parts)}


# {steps, rows, problems, later, notes}; rows[i]['cells'] has one entry per step (None when empty).


def corp_ladder_grid(corp):
    corp = corp or {}
    here = {}
    counts = {}
    for member in corp.get('members') or []:
        rung_id = (member.get('skills') or {}).get('flyingRungID')
        if rung_id:
            here.setdefault(rung_id, []).append(member.get('name') or '')
        counts[member.get('careerRole')] = counts.get(member.get('careerRole'), 0) + 1
    setup = corp.get('ladderSetup') or {}
    warnings = [warning for warning in setup.get('warnings') or [] if not warning.get('info')]
    by_cell = {}
    for warning in warnings:
        if warning.get('key') and warning.get('step') is not None:
            by_cell.setdefault((warning['key'], int(warning['step'])), []).append(warning)
    rows = []
    for career in corp.get('careers') or []:
        role = career.get('role')
        career_note = q(counts.get(role, 0), 'member')
        if career.get('variants'):
            career_note += ', one line per fit'
        rows.append({'key': role, 'role': role, 'kind': 'career', 'title': career.get('word') or career.get('title') or role,
                     'note': career_note, 'inUse': True, 'ladder': career.get('ladder') or []})
        for sub in career.get('subs') or []:
            notes = []
            if sub.get('secondShip'):
                notes.append('second ship')
            if sub.get('variants'):
                notes.append('one line per fit')
            if not sub.get('inUse'):
                notes.append('not flown yet')
            rows.append({'key': sub.get('key'), 'role': role, 'kind': 'sub', 'title': sub.get('word') or sub.get('key'),
                         'note': ', '.join(notes), 'inUse': bool(sub.get('inUse')), 'ladder': sub.get('ladder') or []})
    steps = 0
    for entry in rows:
        for rung in entry['ladder']:
            steps = max(steps, int(rung.get('step') or 0))
    for entry in rows:
        cells = []
        for step in range(1, steps + 1):
            rungs = [rung for rung in entry['ladder'] if int(rung.get('step') or 0) == step]
            if not rungs:
                cells.append(None)
                continue
            found = by_cell.get((entry['key'], step), [])
            names = []
            for rung in rungs:
                names.extend(here.get(rung.get('rungID'), []))
            in_use = [warning for warning in found if warning.get('inUse', True)]
            cells.append({'step': step, 'rows': rungs, 'lines': [corp_ladder_cell_line(rung, found) for rung in rungs],
                          'here': names, 'bad': len(in_use), 'soon': len(found) - len(in_use),
                          'warnings': found})
        entry['cells'] = cells
        loose = [warning for warning in warnings if warning.get('key') == entry['key']
                 and not (warning.get('step') is not None and 1 <= int(warning['step']) <= len(cells)
                          and cells[int(warning['step']) - 1])]
        entry['loose'] = loose
        entry['looseBad'] = sum(1 for warning in loose if warning.get('inUse', True))
        entry['looseSoon'] = len(loose) - entry['looseBad']
    problems = []
    later = []
    grid_keys = set(entry['key'] for entry in rows)
    for warning in warnings:
        item = {'chip': corp_ladder_problem_word(warning), 'text': warning.get('message') or '',
                'fix': warning.get('fix') or '', 'target': None}
        key = warning.get('key')
        if key == 'all':
            item['target'] = ('all', None)
        elif key in grid_keys:
            step = warning.get('step')
            has_cell = step is not None and 1 <= int(step) <= steps and any(
                entry['key'] == key and entry['cells'][int(step) - 1] for entry in rows)
            item['target'] = (key, int(step) if has_cell else None)
        (problems if warning.get('inUse', True) else later).append(item)
    notes = [warning for warning in setup.get('warnings') or [] if warning.get('info')]
    return {'steps': steps, 'rows': rows, 'problems': problems, 'later': later, 'notes': notes}


def corp_ladder_default_view(grid):
    if grid['problems']:
        return ('problems', None)
    return (grid['rows'][0]['key'], None) if grid['rows'] else ('all', None)


def corp_ladder_row_counts(entry):
    cells = [cell for cell in entry['cells'] if cell]
    return (sum(cell['bad'] for cell in cells) + entry.get('looseBad', 0),
            sum(cell['soon'] for cell in cells) + entry.get('looseSoon', 0))


def corp_ladder_step_card(corp, key, step, grid=None):
    grid = grid or corp_ladder_grid(corp)
    setup = (corp or {}).get('ladderSetup') or {}
    advice = [{'message': warning.get('message') or '', 'fix': warning.get('fix') or ''}
              for warning in setup.get('warnings') or []
              if not warning.get('info') and warning.get('key') == key and warning.get('step') is not None
              and int(warning['step']) == step]
    if key == 'all':
        plan = [entry for entry in setup.get('allPlans') or [] if int(entry.get('step') or 0) == step]
        return {'title': 'All %d' % step, 'fits': [],
                'plan': plan[0].get('name') if plan else None, 'skills': int(plan[0].get('skills') or 0) if plan else 0,
                'here': [], 'advice': advice}
    for entry in grid['rows']:
        if entry['key'] != key or step < 1 or step > len(entry['cells']):
            continue
        cell = entry['cells'][step - 1]
        if cell is None:
            return None
        fits = []
        for rung in cell['rows']:
            fits.append({'hull': rung.get('hullName'), 'fit': rung.get('fit'),
                         'inherited': bool(rung.get('inheritedFit')), 'plan': rung.get('plan'),
                         'skills': int(rung.get('planSkills') or 0), 'holds': rung.get('holds'), 'mines': rung.get('mines'),
                         'closed': rung.get('closedDetail'), 'closedFix': rung.get('closedFix')})
        plan = fits[0]['plan'] if fits else None
        return {'title': '%s %d' % (entry['title'], step), 'fits': fits, 'plan': plan,
                'skills': fits[0]['skills'] if fits else 0, 'here': cell['here'], 'advice': advice}
    return None


def corp_career_warning_needs(corp):
    grouped = {}
    order = []
    for member in (corp or {}).get('members') or []:
        for warning in member.get('warnings') or []:
            message = warning.get('message') or ''
            if message not in grouped:
                grouped[message] = {'warning': warning, 'members': []}
                order.append(message)
            grouped[message]['members'].append(member)
    needs = []
    for message in order:
        entry = grouped[message]
        members = entry['members']
        kind = entry['warning'].get('kind')
        if len(members) == 1:
            who = e(members[0].get('name'))
        else:
            who = '%d members' % len(members)
        if kind == 'NO_FIT':
            sub = 'Save a fit of that name under Corporation fittings.'
        elif kind == 'NO_PLAN':
            sub = 'Create it under Corporation skill plans.'
        elif kind == 'SKILL_NOT_IN_PLAN':
            sub = 'Add the skill to the plan. Unlisted skills are skipped.'
        elif kind == 'FIT_WONT_ONLINE':
            sub = entry['warning'].get('fix') or 'Add fitting skills (CPU Management, Power Grid Management...) to its plans, or lighten the fit.'
        else:
            sub = entry['warning'].get('fix') or 'Fix or replace the fit in the Fitting window.'
        chip_word = {'NO_FIT': 'fit', 'NO_PLAN': 'plan', 'SKILL_NOT_IN_PLAN': 'skills'}.get(kind, 'fit')
        needs.append({'kind': 'career', 'mark': '!', 'tone': 'bad', 'title': '<b>%s:</b> %s' % (who, e(message)),
                      'sub': sub, 'characterID': members[0].get('characterID'), 'chip': chip_word})
    return needs


def corp_requirement_counts(target):
    requirements = (target or {}).get('requirements') or []
    met = len([requirement for requirement in requirements
               if int(requirement.get('trainedLevel') or 0) >= int(requirement.get('level') or 0)])
    return met, len(requirements) - met


def corp_missing_requirements(target):
    lines = []
    for requirement in (target or {}).get('requirements') or []:
        need = int(requirement.get('level') or 0)
        have = int(requirement.get('trainedLevel') or 0)
        if have < need:
            lines.append('%s %s  %s' % (e(requirement.get('name')), corp_level(need),
                                        d('(has %s)' % corp_level(have))))
    return lines


def corp_ago(seconds):
    seconds = int(max(0, seconds or 0))
    if seconds < 3600:
        return '%dm ago' % (seconds // 60)
    if seconds < 172800:
        return '%dh ago' % (seconds // 3600)
    return '%dd ago' % (seconds // 86400)


def corp_signed(points):
    points = int(points or 0)
    return '+%d' % points if points > 0 else '%d' % points


def corp_cap_text(cap):
    cap = cap or {}
    limit = int(cap.get('limit') or 0)
    count = int(cap.get('members') or 0)
    head = 'Members  <b>%d / %s</b>' % (count, '{:,}'.format(limit))
    if cap.get('full'):
        head += '  ' + m(BAD, 'full')
    else:
        head += '  ' + d('%s free' % q(int(cap.get('free') or 0), 'place'))
    skills = ['%s %s' % (e(skill.get('name')), corp_level(skill.get('level')))
              for skill in cap.get('skills') or [] if int(skill.get('level') or 0) > 0]
    if skills:
        why = 'CEO: %s' % ', '.join(skills)
    else:
        why = 'The CEO needs Corporation Management to take anyone in.'
    return head, why


def corp_campaign_text(campaign):
    label = e(campaign.get('label'))
    status = campaign.get('status')
    if status == 'paying':
        return '%s  %s' % (label, d('paying...'))
    if status == 'active':
        return '<b>%s</b>  %s  %s' % (label, corp_duration(campaign.get('endsInSeconds')) + ' left',
                                      d('%s ISK' % F(campaign.get('cost'))))
    return d('%s  ended %s' % (label, corp_ago(campaign.get('endedSecondsAgo'))))


def corp_tax_rate_text(rate):
    try:
        return '%g%%' % round(float(rate or 0) * 100, 1)
    except (TypeError, ValueError):
        return '?'


def corp_claim_lines(claim):
    where = ' in %s' % e(claim.get('systemName')) if claim.get('systemName') else ''
    head = '<b>%s</b>  %s' % (e(claim.get('name')), d('%s lost%s' % (e(claim.get('hullName')), where)))
    status = claim.get('status')
    money = '%s ISK %s' % (F(claim.get('amount')), d('of %s' % F(claim.get('value'))))
    if status == 'pending':
        state = m(BAD, 'waiting %s' % corp_ago(claim.get('ageSeconds')).replace(' ago', ''))
    elif status == 'paid':
        state = m(GOOD, 'paid%s' % (' automatically' if claim.get('auto') else ''))
    elif status == 'denied':
        state = d('denied')
    elif status == 'kept':
        state = d(e(claim.get('note') or 'kept: wallet at cap'))
    else:
        state = 'paying'
    if claim.get('lastError'):
        state += '  ' + m(BAD, e(claim.get('lastError')))
    return head, '%s  %s' % (money, state)


def corp_day(at_ms):
    try:
        return corp_time.strftime('%d %b', corp_time.localtime(float(at_ms) / 1000.0))
    except (TypeError, ValueError):
        return '?'


def corp_clock(at_ms):
    try:
        return corp_time.strftime('%H:%M', corp_time.localtime(float(at_ms) / 1000.0))
    except (TypeError, ValueError):
        return '--:--'


# Online hours (member schedules). The server sends member['schedule'] = {'state': online|break|offline, 'late': bool}
# in the Members list (None when schedules are off: nothing is drawn then) and, with GetMemberDetail, the day plan.
# Times are EVE time (UTC).
CORP_ONLINE_WORDS = {'online': ('Online', 'good'), 'break': ('On a break', 'warn'), 'offline': ('Offline', None)}
CORP_POOL_WORDS = {'hardcore': 'Hardcore', 'normal': 'Normal', 'slacker': 'Slacker'}


def corp_utc_clock(at_ms):
    try:
        return corp_time.strftime('%H:%M', corp_time.gmtime(float(at_ms) / 1000.0))
    except (TypeError, ValueError, OverflowError):
        return '--:--'


def corp_member_online(member):
    # (state, words, tone) of the member's online state, or None when schedules are off.
    schedule = (member or {}).get('schedule')
    if not schedule:
        return None
    state = schedule.get('state') if schedule.get('state') in CORP_ONLINE_WORDS else 'online'
    words, tone = CORP_ONLINE_WORDS[state]
    return state, words, tone


def corp_has_schedules(members):
    return any(member.get('schedule') for member in members or [])


def corp_online_count(members):
    # (online now, members) over the members that carry a schedule; None when none do. A break counts as online.
    known = [member for member in members or [] if member.get('schedule')]
    if not known:
        return None
    return len([member for member in known if corp_member_online(member)[0] != 'offline']), len(known)


def corp_hours_text(sessions):
    # '18:10-23:40, 02:00-03:30' from [{'startMs', 'endMs'}]; an entry carried over from yesterday reads 'until 00:35'.
    return ', '.join('until %s' % corp_utc_clock(entry.get('endMs')) if entry.get('carried')
                     else '%s-%s' % (corp_utc_clock(entry.get('startMs')), corp_utc_clock(entry.get('endMs')))
                     for entry in sessions or [])


def corp_breaks_text(breaks, limit=3):
    shown = corp_hours_text((breaks or [])[:limit])
    if len(breaks or []) > limit:
        shown += ' (+%d more)' % (len(breaks) - limit)
    return shown


def corp_minutes_clock(minutes):
    minutes = int(minutes or 0) % 1440
    return '%02d:%02d' % (minutes // 60, minutes % 60)


def corp_usual_text(usual):
    # 'about 17:30-23:10, 6 h a day' for the member's usual hours, or ''.
    if not usual:
        return ''
    hours = float(usual.get('hoursPerDay') or 0)
    return 'about %s-%s, %s h a day' % (corp_minutes_clock(usual.get('startMin')),
                                        corp_minutes_clock(int(usual.get('startMin') or 0) + int(usual.get('spanMin') or 0)),
                                        ('%d' % hours) if hours == int(hours) else ('%.1f' % hours))


def corp_next_change_text(schedule, now_ms):
    # (caption, value) for when the member next logs on or off, or None.
    if not schedule:
        return None
    if schedule.get('state') == 'offline':
        at = schedule.get('nextLogonAtMs')
        if at is None:
            return 'Next logon', 'not soon'
        if at <= now_ms:
            return 'Next logon', 'now'
        return 'Next logon', 'in %s (%s)' % (corp_duration((at - now_ms) / 1000.0), corp_utc_clock(at))
    if schedule.get('late') or schedule.get('sessionEndsAtMs') is None:
        # Busy past its logoff: it goes offline once it is free.
        return ('Logged off', 'when its work is done') if schedule.get('late') else None
    at = schedule['sessionEndsAtMs']
    if at <= now_ms:
        return 'Logs off', 'now'
    return 'Logs off', 'in %s (%s)' % (corp_duration((at - now_ms) / 1000.0), corp_utc_clock(at))



def layout_has_repeat(node):
    # True when a layout holds a repeat block at ANY depth (blocks, columns left/right,
    # expanded, any container key). Operations and the Members Summary tab press real calls
    # from scope values their builders read; a repeat's `as` could rebind those values and
    # turn a control on in the wrong state, so those two pages refuse a layout with one
    # (the page's own code draws instead).
    if isinstance(node, dict):
        if node.get('type') == 'repeat':
            return True
        return any(layout_has_repeat(value) for value in node.values())
    if isinstance(node, list):
        return any(layout_has_repeat(item) for item in node)
    return False


def corp_open_ops(corp):
    return [op for op in ((corp or {}).get('ops') or {}).get('ops') or []
            if op.get('status') in CORP_OPEN_STATUSES]


def corp_op_limit(ops):
    return int(((ops or {}).get('limits') or {}).get('maxOpen') or 5)


def corp_op_count(ops, open_ops):
    used = ((ops or {}).get('limits') or {}).get('openUsed')
    return len(open_ops) if used is None else int(used)


def corp_op_full_hint(limit):
    return 'At most %d ops can be open at once.' % limit


def corp_live_op(corp):
    ops = corp_open_ops(corp)
    for op in ops:
        if op.get('status') in CORP_LIVE_STATUSES:
            return op
    return ops[0] if ops else None


def corp_op_names(corp):
    names = {}
    for op in corp_open_ops(corp):
        names[op.get('opID')] = op.get('name')
    return names


def corp_is_combat_op(op):
    return op.get('type') in ('fleet', 'roam')


def corp_op_tone(status):
    return {'running': 'live', 'rallying': 'warn', 'returning': 'warn', 'scheduled': 'accent'}.get(status, 'off')


def corp_op_chip_tone(op):
    # Waiting for the CEO is a call to act, not a running op.
    return 'warn' if corp_op_waiting(op) else corp_op_tone(op.get('status'))


def corp_op_status_word(status):
    return {'running': 'Running', 'rallying': 'Rallying', 'returning': 'Returning', 'scheduled': 'Scheduled',
            'draft': 'Draft'}.get(status, (status or '').capitalize())


def corp_op_waiting(op):
    # Called with no go order yet: the squad rallies to the op's staging
    # system and waits there for the CEO to send it to a belt. While members
    # still fly in, the card says Rallying with its timer instead.
    counts = corp_op_counts(op)
    return bool(op.get('waitingForOrder')) and not counts.get('travelling')


def corp_op_chip_word(op):
    return 'Waiting for your order' if corp_op_waiting(op) else corp_op_status_word(op.get('status'))


def corp_op_counts(op):
    counts = {}
    for attendee in op.get('attendees') or []:
        state = attendee.get('state') or 'home'
        counts[state] = counts.get(state, 0) + 1
    return counts


def corp_op_active(op):
    return [attendee for attendee in op.get('attendees') or []
            if attendee.get('state') not in ('left', 'lost', 'home')]


def corp_op_home_seconds(op):
    seconds = [int(attendee.get('homeInSeconds') or 0) for attendee in op.get('attendees') or []]
    return max(seconds) if seconds else 0


def corp_op_slot_sizes(op):
    sizes = {}
    for slot in op.get('slots') or []:
        sizes[slot.get('slot')] = int(slot.get('size') or 0)
    return sizes


def corp_op_slot(op, slot_name):
    for slot in op.get('slots') or []:
        if slot.get('slot') == slot_name:
            return slot
    return {}


def corp_op_slot_total(op):
    return sum(int(slot.get('size') or 0) for slot in op.get('slots') or [])


def corp_squad_work(op, squad):
    if corp_is_combat_op(op):
        return 'engage'
    squadID = squad.get('squadID')
    return 'haul' if squadID == 'hauler' else 'escort' if squadID == 'escort' else 'mine'


CORP_OP_COMBAT_ROLES = (('DPS', 'dps'), ('Logistics', 'logi'), ('Tackle', 'tackle'), ('Scout', 'scout'))
CORP_OP_MINING_ROLES = (('Miner', 'miner'), ('Hauler', 'hauler')) + CORP_OP_COMBAT_ROLES


def corp_op_roles(op):
    return list(CORP_OP_COMBAT_ROLES if corp_is_combat_op(op) else CORP_OP_MINING_ROLES)


# Target options for a fleet draft come from the server.
def corp_target_options(op):
    sites = op.get('targetOptions') or []
    options = [('Hold the system', 'hold')]
    for kind, label in (('rat_site', 'Belt rats'), ('hostile_site', 'Hostiles')):
        if [site for site in sites if site.get('kind') == kind]:
            options.append((label, 'kind:%s' % kind))
    for site in sites:
        label = site.get('name') or '%s' % site.get('siteID')
        if site.get('difficulty'):
            label = '%s (difficulty %d)' % (label, int(site.get('difficulty')))
        options.append((label, 'site:%s' % site.get('siteID')))
    target = op.get('target') or {}
    current = 'site:%s' % target.get('siteID') if target.get('siteID') else 'hold'
    if current not in [value for label, value in options]:
        options.append((target.get('name') or 'Target', current))
    return options, current


def corp_op_timing_text(op):
    status = op.get('status')
    counts = corp_op_counts(op)
    if status == 'scheduled':
        return 'Calls in %s' % corp_duration(op.get('scheduledInSeconds'))
    if status == 'draft':
        return 'Not called yet'
    pending = op.get('recallPending')
    if pending:
        # The recall is accepted but waits for the live ore to be banked (item 19): say so, not 'Running'.
        seconds = pending.get('secondsLeft')
        if pending.get('headingHome'):
            return 'Heading home - banking ore%s. New orders wait until the crew is home.' % (
                ' (about %s)' % corp_duration(seconds) if seconds else '')
        return 'Recall pending: banking ore%s. New orders wait until the crew is home.' % (
            ' (about %s)' % corp_duration(seconds) if seconds else '')
    if corp_op_waiting(op):
        line = 'Waiting for your order: %d docked, %d at the rally point. Send the squad below.' % (
            counts.get('docked', 0), counts.get('staged', 0))
        timeout = op.get('waitingTimeoutSeconds')
        if timeout is not None:
            line += ' Sessions end: first home in %s.' % corp_duration(timeout)
        return line
    if status == 'returning' and op.get('homeSettling'):
        return 'Home - settling pay'
    live_eta = lu_ui_op_eta(op)
    if status == 'returning' and live_eta:
        return 'Returning home %s %s' % (MIDDOT, live_eta[0].upper() + live_eta[1:] if live_eta.startswith('unknown') else live_eta)
    if status == 'returning':
        seconds = corp_op_home_seconds(op)
        if seconds > 0:
            return 'Returning home, last ship in %s' % corp_duration(seconds)
        if counts.get('returning'):
            return 'Finishing the fleet return'
        return 'Home - settling pay'
    if status == 'running' and op.get('nextChunkSeconds') is not None:
        return 'Running %s %s next ore in %s' % (corp_duration(op.get('runningSeconds')), MIDDOT,
                                                 corp_duration(op.get('nextChunkSeconds')))
    head = 'Running %s' % corp_duration(op.get('runningSeconds')) if status == 'running' else 'Rallying'
    line = '%s %s %d travelling, %d on site' % (head, MIDDOT, counts.get('travelling', 0), counts.get('staged', 0))
    next_in = [int(attendee.get('arrivesInSeconds'))
               for attendee in op.get('attendees') or [] if attendee.get('arrivesInSeconds') is not None]
    if status == 'rallying' and next_in and not live_eta:
        line += ' %s next ship in %s' % (MIDDOT, corp_duration(min(next_in)))
    if status == 'rallying' and live_eta:
        line += ' %s %s' % (MIDDOT, live_eta)
    return line


def corp_call_why(is_ceo, ceo, needs_share, status):
    # Owner 14 Dec: say why Call now / In 30 min / Schedule are grey (first reason that applies).
    if not is_ceo:
        return 'Only the CEO can call or schedule this op.'
    if needs_share:
        return 'Set the pilot profit share to call or schedule.'
    if not ceo:
        return 'Waiting for the last order to finish.'
    if status == 'scheduled':
        return 'Already scheduled: In 30 min is off. Change or clear it in Schedule below.'
    return ''


def corp_op_unlimited_hold(op):
    return (op.get('type') == 'fleet' and (op.get('target') or {}).get('kind') == 'hold'
            and not op.get('holdLimit'))


def corp_combat_where(op):
    route = op.get('route')
    if route:
        names = []
        at = int(route.get('index') or 0)
        for index, system in enumerate(route.get('systems') or []):
            name = e(system.get('name') or '?')
            names.append('<b>%s</b>' % name if index == at else name)
        return 'Route %s  %s' % (' > '.join(names), d(e(route.get('phase') or '')))
    target = op.get('target') or {}
    name = e(target.get('name') or 'Target')
    if target.get('kind') == 'hold':
        return name
    if target.get('cleared'):
        return '%s  %s' % (name, m(GOOD, 'cleared'))
    return '%s  %s' % (name, d('%s of %s ISK left' % (F(target.get('remainingValue')),
                                                         F(target.get('value')))))


def corp_combat_text(op):
    combat = op.get('combat') or {}
    share = op.get('attendeeSharePercent')
    return '%s  bounty <b>%s ISK</b>  loot %s ISK  %s share %s' % (
        q(int(combat.get('kills') or 0), 'kill'), F(combat.get('bounty')),
        F(combat.get('loot')), MIDDOT, 'unset' if share is None else '%d%%' % share)


def corp_combat_last(op):
    engagements = (op.get('combat') or {}).get('engagements') or []
    return e(engagements[-1].get('text') or '') if engagements else ''


def corp_report_value(report):
    if corp_is_combat_op(report):
        combat = report.get('combat') or {}
        return float(combat.get('bounty') or 0) + float(combat.get('loot') or 0)
    return float(report.get('oreValue') or 0)


def corp_report_lines(report):
    lines = []
    attendance = report.get('attendance') or []
    if corp_is_combat_op(report):
        payment = report.get('payment') or {}
        lines.append(corp_combat_where(report))
        lines.append(corp_combat_text(report))
        if payment.get('termsVersion') == 2:
            lines.append('Profit %s ISK after %s ISK in operating costs' % (
                F(payment.get('profit')), F(payment.get('operatingCosts'))))
        ammo = payment.get('ammoValuation') or {}
        price_sources = {'market': 'regional market estimate', 'history': 'market history estimate',
                         'catalog': 'catalog estimate', 'recorded': 'recorded cost'}
        for row in ammo.get('lines') or []:
            name = e(row.get('name') or ('Ammo type %s' % row.get('typeID')))
            source = price_sources.get(row.get('source'))
            cost = '%s ISK (%s)' % (F(float(row.get('amountCents') or 0) / 100), source) if source else 'unpriced'
            lines.append(d('%s x %s, %s' % (int(row.get('quantity') or 0), name, cost)))
        if ammo.get('complete') is False:
            lines.append(d('Some ammo usage could not be verified'))
        if report.get('roeText'):
            lines.append(d('Rules: %s' % e(report.get('roeText'))))
        if payment.get('done'):
            held = int(payment.get('heldAtCap') or 0)
            lines.append(m(GOOD, 'Paid: corp %s ISK, members %s ISK%s' % (
                F(payment.get('corpShare')), F(payment.get('memberShares')),
                ', %s ISK held at wallet cap' % F(held) if held > 0 else '')))
        elif payment:
            lines.append(d(e(payment.get('note') or 'Payout pending')))
    else:
        lines.append('Ore: %s worth <b>%s ISK</b>' % (format_m3(report.get('oreM3')), F(report.get('oreValue'))))
        deposit = report.get('deposit') or {}
        if deposit.get('delivered'):
            lines.append(m(GOOD, 'Delivered to the corp hangar'))
        else:
            lines.append(d(e(deposit.get('note') or 'Not delivered')))
        price_names = (('bid', 'regional bids'), ('history', 'market history'), ('catalog', 'catalog fallback'))
        for ore in report.get('ore') or []:
            sources = ore.get('priceSources') or {}
            parts = ['{:,} {}'.format(sources[key], title) for key, title in price_names if sources.get(key)]
            if parts:
                lines.append(d('{} ({})'.format(e(ore['name']), ', '.join(parts))))
        lines.extend(corp_mining_payment_lines(report))
    if report.get('endWhy'):
        lines.append('Ended: %s' % e(report.get('endWhy')))
    if int(report.get('ammoShort') or 0) > 0:
        short = int(report.get('ammoShort'))
        lines.append(m(BAD, 'Ammo short: %d load%s missing' % (short, '' if short == 1 else 's')))
    escapes = report.get('escapes') or {}  # hulls that warped out about to die
    if int(escapes.get('warpedOut') or 0) > 0:
        damaged = int(escapes.get('leftDamaged') or 0)
        lines.append('Warped out: %s%s' % (q(int(escapes.get('warpedOut')), 'time'),
                                           ', %d left damaged' % damaged if damaged else ''))
    if int(report.get('srpOwed') or 0) > 0:
        lines.append(m(BAD, 'SRP owed %s ISK' % F(report.get('srpOwed'))))
    if not attendance:
        lines.append(d('Nobody attended.'))
    return lines


def corp_mining_payment_lines(op):
    payment = op.get('payment') or {}
    if payment.get('proceedsKind') != 'ore_appraisal':
        return []
    profit = 'Profit {profit:,.2f} ISK after {operatingCosts:,.2f} ISK in costs'.format(**payment)
    share = 'Pilot share {pilotPool:,.2f} ISK'.format(**payment)
    return [profit, m(GOOD, share + ' paid') if payment['done'] else share + '. ' + e(payment.get('note') or 'Payout pending')]


# why an op's hulls cannot warp out on this server (op.escape.reason).
CORP_ESCAPE_UNAVAILABLE = {
    'setting_off': 'Off in the server settings.',
    'core_too_old': 'Not in LU yet: corp hulls have no pilot brain.',
    'pilot_brain_off': 'Not in LU yet: corp hulls have no pilot brain.',
}


def corp_escape_unavailable_text(escape_info):
    return CORP_ESCAPE_UNAVAILABLE.get((escape_info or {}).get('reason'), 'Not offered on this server.')



def corp_expected_tax(reputation):
    for factor in (reputation or {}).get('factors') or []:
        if factor.get('id') == 'taxRate':
            match = re.search(r'vs (\d+(?:\.\d+)?)% expected', factor.get('detail') or '')
            if match:
                return float(match.group(1))
    return None


def corp_needs(corp):
    corp = corp or {}
    needs = []
    recruitment = corp.get('recruitment') or {}
    cap = recruitment.get('cap') or {}
    for application in recruitment.get('applications') or []:
        ask = float(application.get('ask') or 0)
        offered = float(application.get('offered') or 0)
        title = e(application.get('careerTitle') or application.get('careerRole') or '')
        parts = [e((application.get('tier') or '').capitalize()), corp_sp(application.get('skillPoints'))]
        if application.get('flies'):
            parts.append('flies %s' % e(application.get('flies')))
        if application.get('hull'):
            parts.append('brings a %s' % e(application.get('hull')))
        if ask <= 0:
            parts.append('asks no bonus')
        else:
            parts.append('asks %s ISK, you offer %s' % (F(ask), F(offered)))
        parts.append('expires in %s' % corp_duration(application.get('expiresInSeconds')))
        needs.append({'kind': 'application', 'mark': corp_initials(application.get('name')), 'tone': 'needs',
                      'title': '<b>%s</b> wants to join as %s %s' % (e(application.get('name')),
                                                                     corp_article(title), title),
                      'sub': (' %s ' % MIDDOT).join(parts), 'application': application})
    if cap.get('full'):
        needs.append({'kind': 'full', 'mark': '!', 'tone': 'bad', 'title': '<b>The corporation is full.</b>',
                      'sub': "Train the CEO's Corporation Management skills to take more in."})
    home = corp.get('home')
    if home is not None and not home.get('hasOffice'):
        needs.append({'kind': 'office', 'mark': '!', 'tone': 'bad',
                      'title': '<b>No corp office at home.</b>',
                      'sub': 'Rent an office at %s for buyback, deliveries and corp hulls.'
                             % e(home.get('stationName') or 'the HQ station')})
    blockers = corp_plan_ceo_blockers(corp)
    if blockers:
        names = ', '.join(e(entry.get('name') or corp_blocker_label(entry.get('code'))) for entry in blockers[:3])
        needs.append({'kind': 'plans', 'mark': str(len(blockers)), 'tone': 'bad',
                      'title': '<b>%s only the CEO can clear.</b>' % q(len(blockers), 'plan blocker'),
                      'sub': 'Production goals wait on %s%s.' % (names, ' and more' if len(blockers) > 3 else '')})
    programs = corp.get('programs') or {}
    claims = [claim for claim in (programs.get('claims') or {}).get('open') or [] if claim.get('status') == 'pending']
    if claims:
        total = sum(float(claim.get('amount') or 0) for claim in claims)
        needs.append({'kind': 'claims', 'mark': str(len(claims)), 'tone': 'warn',
                      'title': '<b>%s waiting for you.</b>' % q(len(claims), 'SRP claim'),
                      'sub': '%s ISK total. Above the auto-approve limit, ask the CEO.' % F(total)})
    treasury = corp.get('treasury') or {}
    gross = float((treasury.get('lastDay') or {}).get('gross') or 0)
    if float(corp.get('taxRate') or 0) <= 0 and gross > 0:
        sub = 'Members earned %s ISK in 24h. The corp kept none.' % F(gross)
        expected = corp_expected_tax(recruitment.get('reputation'))
        if expected:
            sub += ' At %g%% (what recruits expect) that is about %s ISK a day.' % (
                expected, F(gross * expected / 100.0))
        needs.append({'kind': 'tax', 'mark': '%', 'tone': 'warn', 'title': '<b>Tax is 0%.</b>', 'sub': sub})
    if programs:
        # The ore buyback is always on (2026-11-09); only SRP can be off.
        off = []
        if not (programs.get('srp') or {}).get('enabled'):
            off.append('SRP')
        if off:
            title = '<b>SRP is off.</b>'
            sub = 'Recruits weigh it, and it adds reputation once it runs.'
            needs.append({'kind': 'programs', 'mark': str(len(off)), 'tone': 'accent', 'title': title, 'sub': sub})
    needs.extend(corp_ladder_setup_needs(corp))
    needs.extend(corp_career_warning_needs(corp))
    shipless = [member for member in corp.get('members') or []
                if not member.get('ship') and (member.get('state') or 'docked') == 'docked']
    if shipless:
        if len(shipless) == 1:
            title = '<b>%s has no ship.</b>' % e(shipless[0].get('name'))
        else:
            title = '<b>%d members have no ship.</b>' % len(shipless)
        blocked = [member for member in shipless if (member.get('shipOrder') or {}).get('status') == 'blocked']
        sub = 'They earn nothing until the corp builds their ships. Their orders come before projects on Plans.'
        if blocked:
            sub += ' %d of their orders %s blocked: see Needs the CEO on Plans.' % (
                len(blocked), 'is' if len(blocked) == 1 else 'are')
        needs.append({'kind': 'shipless', 'mark': str(len(shipless)), 'tone': 'warn', 'title': title, 'sub': sub,
                      'characterID': shipless[0].get('characterID'), 'chip': 'no ship',
                      'names': [member.get('name') or '?' for member in shipless]})
    return needs



CORP_AREA_LABELS = {'production': 'Production', 'people': 'People', 'ladders': 'Ladders', 'money': 'Money',
                    'recruitment': 'Recruitment'}
CORP_AREA_ORDER = ('production', 'people', 'ladders', 'money', 'recruitment')
CORP_NEED_AREAS = {'plans': 'production', 'shipless': 'people', 'career': 'people', 'ladders': 'ladders',
                   'tax': 'money', 'programs': 'money', 'claims': 'money', 'office': 'money',
                   'application': 'recruitment', 'full': 'recruitment'}
CORP_TONE_RANK = {'bad': 0, 'warn': 1, 'needs': 2, 'accent': 3}
# An area's action button: (label, target); a target is a page key or 'page:tab'.
CORP_NEED_ACTIONS = {'plans': ('Open', 'production:blockers'), 'ladders': ('Review', 'ladders'),
                     'tax': ('Set tax', 'tax'), 'programs': ('Review', 'programs'), 'claims': ('Review', 'programs')}


def corp_plain(markup):
    return re.sub(r'<[^>]+>', '', markup or '').strip().rstrip('.')


def corp_area_count(rows):
    return len(set(row['area'] for row in rows))



# Group order and words: what fixes the blocker, who does it. Any other code is its own group.
CORP_BLOCKER_GROUP_FIRST = ('NO_BLUEPRINT', 'NO_SKILLED_MEMBER')
CORP_BLOCKER_GROUP_LAST = ('OUT_OF_SCOPE',)
CORP_BLOCKER_GROUP_ROWS = 5
CORP_BLOCKER_SHORT = {'NO_BLUEPRINT': 'blueprint', 'NO_SKILLED_MEMBER': 'skills', 'OUT_OF_SCOPE': 'parked',
                      'BPC_RUNS_SHORT': 'copy runs', 'NEEDS_INVENTION': 'invention', 'MATERIALS_SHORT': 'materials',
                      'NO_FIT': 'no fit', 'NO_DATACORE_SOURCE': 'datacores', 'NO_LAB': 'no lab',
                      'NO_SOURCE': 'loot only', 'NO_PI_SOURCE': 'no PI', 'CENTER_NO_OFFICE': 'no office', 'CENTER_NO_SAFE_BASE': 'no safe base'}
# Blockers that hold up no goal (operation centers) sit in one group of their own, listed first.
CORP_BLOCKER_CORP_GROUP = 'Corporation'
CORP_BLOCKER_GROUP_MODES = (('fix', 'What fixes it'), ('goal', 'Goal'), ('item', 'Item'))


def corp_blocker_item_key(entry):
    return entry.get('typeID') if entry.get('typeID') is not None else entry.get('name')


def corp_plan_runs(goal):
    # typeID -> runs from a goal's (cut) requirement tree; a type met more than once adds up.
    runs = {}
    tree = ((goal or {}).get('plan') or {}).get('tree')
    pending = [tree] if tree else []
    while pending:
        node = pending.pop()
        if node.get('runs') and node.get('typeID') is not None:
            runs[node['typeID']] = runs.get(node['typeID'], 0) + int(node['runs'])
        pending.extend(node.get('children') or [])
    return runs


def corp_blocker_group_words(code, count, same_as=None):
    if code == 'NO_BLUEPRINT':
        return ('Get %s' % q(count, 'blueprint'), 'the corp owns none of these', 'CEO', 'bad', False)
    if code == 'NO_SKILLED_MEMBER':
        sub = 'no industrialist can build them'
        if same_as:
            sub += ' (same %d items)' % count
        return ('Train skills for %s' % q(count, 'build'), sub, 'CEO', 'warn', False)
    if code == 'OUT_OF_SCOPE':
        return ('%s need planetary production' % q(count, 'part'), 'cannot be fixed until PI is added',
                'parked', 'off', True)
    if code == 'CENTER_NO_OFFICE':
        return ('Rent a corp office for %s' % q(count, 'center'), 'a center lost its office and is skipped', 'CEO',
                'bad', False)
    if code == 'CENTER_NO_SAFE_BASE':
        return ('%s with no safe base' % q(count, 'pilot group'), 'they wait, and do no field work', 'CEO',
                'bad', False)
    return ('%s: %s' % (corp_blocker_label(code), q(count, 'item')), None, 'CEO', 'bad', False)


def corp_blocker_groups(blockers, goals=None):
    # The CEO's blockers per goal, grouped by what fixes them, goals in the order the blockers name them.
    # Blockers with no goal come first as one group named "Corporation" (corporation True).
    runs_by_goal = {}
    for goal in goals or []:
        runs_by_goal[goal.get('name')] = corp_plan_runs(goal)
    codes_by_item = {}
    order = []
    per_goal = {}
    for entry in blockers or []:
        key = corp_blocker_item_key(entry)
        codes = codes_by_item.setdefault(key, [])
        if entry.get('code') not in codes:
            codes.append(entry.get('code'))
        names = entry.get('goals') or [None]
        for name in names:
            if name not in per_goal:
                per_goal[name] = {}
                if name is None:
                    order.insert(0, name)
                else:
                    order.append(name)
            per_goal[name].setdefault(entry.get('code'), []).append(entry)
    result = []
    for name in order:
        by_code = per_goal[name]
        middle = [code for code in by_code if code not in CORP_BLOCKER_GROUP_FIRST + CORP_BLOCKER_GROUP_LAST]
        middle.sort(key=lambda code: str(code))
        codes = [code for code in CORP_BLOCKER_GROUP_FIRST if code in by_code] + middle + [
            code for code in CORP_BLOCKER_GROUP_LAST if code in by_code]
        runs = runs_by_goal.get(name) or {}
        groups = []
        keys_by_code = {}
        unique = set()
        for code in codes:
            items = []
            seen = set()
            for entry in by_code[code]:
                key = corp_blocker_item_key(entry)
                if key in seen:
                    continue
                seen.add(key)
                unique.add(key)
                items.append({'key': key, 'typeID': entry.get('typeID'),
                              'name': entry.get('name') or 'type %s' % entry.get('typeID'),
                              'runs': runs.get(entry.get('typeID')),
                              'also': [other for other in codes_by_item.get(key, []) if other != code],
                              'reason': entry.get('reason')})
            keys_by_code[code] = seen
            same = code == 'NO_SKILLED_MEMBER' and keys_by_code.get('NO_BLUEPRINT') == seen
            title, sub, tag, tone, parked = corp_blocker_group_words(code, len(items), same)
            groups.append({'code': code, 'title': title, 'sub': sub, 'tag': tag, 'tone': tone, 'parked': parked,
                           'items': items})
        result.append({'goal': CORP_BLOCKER_CORP_GROUP if name is None else name, 'corporation': name is None,
                       'count': len(unique), 'groups': groups})
    return result


def corp_blocker_items(blockers):
    items = {}
    for entry in blockers or []:
        key = corp_blocker_item_key(entry)
        item = items.setdefault(key, {'key': key, 'name': entry.get('name') or 'type %s' % entry.get('typeID'),
                                      'codes': [], 'goals': []})
        if entry.get('code') not in item['codes']:
            item['codes'].append(entry.get('code'))
        for name in entry.get('goals') or []:
            if name not in item['goals']:
                item['goals'].append(name)
    return sorted(items.values(), key=lambda item: (item['name'] or '').lower())


def corp_blocker_count(blockers):
    return len(set(corp_blocker_item_key(entry) for entry in blockers or []))


def corp_blocker_goals(plans):
    # Goals under the names the blockers use (a spare hull's blocker is "Spare <hull>").
    goals = list(plans.get('goals') or []) + list(plans.get('shipOrders') or [])
    for kit in (plans.get('stockpile') or {}).get('goals') or []:
        goals.append(dict(kit, name='Spare %s' % kit.get('name')))
    return goals


def corp_entry_blocker_sub(entry):
    parts = []
    for group in entry['groups']:
        count = len(group['items'])
        code = group['code']
        if code == 'NO_BLUEPRINT':
            parts.append('%s missing' % q(count, 'blueprint'))
        elif code == 'NO_SKILLED_MEMBER':
            parts.append('%s nobody has the skills for' % q(count, 'build'))
        elif code == 'OUT_OF_SCOPE':
            parts.append('%s parked (planetary)' % q(count, 'part'))
        else:
            parts.append('%d %s' % (count, corp_blocker_label(code).lower()))
    return (' %s ' % MIDDOT).join(parts)


def corp_goal_blocker_sub(corp, goal):
    for entry in corp_blocker_groups(corp_plan_ceo_blockers(corp)):
        if entry['goal'] == goal and not entry['corporation']:
            return corp_entry_blocker_sub(entry)
    return ''


def corp_needs_by_area(corp, needs=None):
    if needs is None:
        needs = corp_needs(corp)
    by_area = {}
    for item in needs:
        by_area.setdefault(CORP_NEED_AREAS.get(item.get('kind'), 'people'), []).append(item)
    rows = []
    for area in CORP_AREA_ORDER:
        items = by_area.get(area) or []
        if not items:
            continue
        label = CORP_AREA_LABELS[area]
        if area == 'production':
            goals = corp_stuck_goals(corp)
            if goals:
                entries = dict((entry['goal'], entry) for entry in corp_blocker_groups(corp_plan_ceo_blockers(corp))
                               if not entry['corporation'])
                for goal in goals:
                    rows.append({'area': area, 'key': 'production:%s' % goal, 'tone': 'bad', 'mark': '!',
                                 'title': '%s: %s is stuck' % (label, e(goal)),
                                 'sub': e(corp_entry_blocker_sub(entries[goal]) if goal in entries else ''), 'items': [],
                                 'action': CORP_NEED_ACTIONS['plans'], 'open': False})
                continue
        # Members with no ship lead the People row; the rest keep the order corp_needs gave.
        items = sorted(items, key=lambda item: 0 if item.get('kind') == 'shipless' else 1)
        tone = sorted([item.get('tone') for item in items], key=lambda tone: CORP_TONE_RANK.get(tone, 9))[0]
        first = items[0]
        title = '%s: %s' % (label, corp_plain(first.get('title')))
        sub = first.get('sub') or ''
        if len(items) > 1:
            sub = (sub + '  ' if sub else '') + '+ %d more' % (len(items) - 1)
        action = None
        for item in items:
            if item.get('kind') in CORP_NEED_ACTIONS:
                action = CORP_NEED_ACTIONS[item['kind']]
                break
        waiting = [item for item in items if item.get('kind') == 'application']
        rows.append({'area': area, 'key': area, 'tone': tone, 'mark': first.get('mark'), 'title': title, 'sub': sub, 'items': items, 'action': action,
                     'open': bool(waiting)})
    return rows


def corp_doing(member, op_names):
    op = member.get('op') or {}
    if op.get('opID'):
        name = op_names.get(op['opID']) or 'an op'
        return 'op:%s' % op['opID'], 'On %s' % name, name, 'good'
    state = member.get('state') or 'docked'
    if state == 'relocating':
        return 'moving', 'Relocating to the HQ', 'Relocating', 'accent'
    if state == 'podded':
        return 'podded', 'Podded, flying home', 'Podded', 'bad'
    if not member.get('ship'):
        return 'shipless', 'Idle, no ship', 'Idle ' + MIDDOT + ' no ship', 'warn'
    idle = member.get('idle') or {}
    activity = (idle.get('inProgress') or {}).get('activity') or (idle.get('lastWindow') or {}).get('activity')
    labels = {'mining': ('Mining on their own', 'Mining'), 'ratting': ('Ratting', 'Ratting'),
              'exploration': ('Exploring', 'Exploring'), 'manufacturing': ('Building', 'Building')}
    if activity in labels:
        return activity, labels[activity][0], labels[activity][1], None
    return 'idle', 'Idle', 'Idle', None


CORP_NOT_WORKING = ('shipless', 'idle', 'podded', 'moving')


def corp_working_summary(corp):
    op_names = corp_op_names(corp)
    counts = {}
    order = []
    words = {}
    working = 0
    members = (corp or {}).get('members') or []
    for member in members:
        key, _, short, _ = corp_doing(member, op_names)
        if key not in counts:
            counts[key] = 0
            order.append(key)
            if key == 'shipless':
                words[key] = 'no ship'
            elif key.startswith('op:'):
                words[key] = short
            else:
                words[key] = short.lower()
        counts[key] += 1
        if key not in CORP_NOT_WORKING:
            working += 1
    order.sort(key=lambda key: (key in CORP_NOT_WORKING, -counts[key]))
    line = (' %s ' % MIDDOT).join('%d %s' % (counts[key], words[key]) for key in order)
    return working, len(members), [(counts[key], key) for key in order], line


def corp_doing_rgba(key):
    if key.startswith('op:'):
        return CORP_GOOD_RGBA
    return {'mining': CR['miner'], 'ratting': CR['combat'],
            'exploration': CR['explorer'], 'manufacturing': CR['industrialist'],
            'moving': ACCENT_RGBA, 'podded': CORP_BAD_RGBA, 'shipless': CORP_DIM_RGBA}.get(key, IDLE_RGBA)


def corp_hourly_series(hourly, hours):
    by_age = {}
    for bucket in hourly or []:
        age = int(bucket.get('hoursAgo') or 0)
        by_age[age] = by_age.get(age, 0.0) + float(bucket.get('gross') or 0)
    series = []
    for age in range(hours - 1, -1, -1):
        if age == 0:
            label = 'now'
        elif age == hours - 1:
            label = '%dh ago' % age
        else:
            label = '%dh' % age
        series.append((label, by_age.get(age, 0.0)))
    return series


# A belt or ore site with no name of its own is labelled "<Family> Site <number>" (or only its number) by
# the server: an ID, never shown in the Belt picker.
CORP_SITE_ID_LABEL = re.compile(r"^\s*(?:(?:[\w'-]+\s+){0,3}site\s*#?\s*)?\d+\s*$", re.I)


def corp_site_name(site):
    name = str(site.get('name') or '').strip()
    if name and not CORP_SITE_ID_LABEL.match(name):
        return name
    return 'Ore anomaly' if site.get('kind') == 'anomaly' else 'Asteroid belt'


def corp_size_class(width):
    try:
        width = int(width or 0)
    except (TypeError, ValueError):
        width = 0
    if width >= CORP_SIZE_MEDIUM:
        return 'large'
    if width >= CORP_SIZE_SMALL:
        return 'medium'
    return 'small'


def corp_head_line(corp, size_class='medium'):
    figures = corp_head_figures(corp)
    parts = []
    for caption, value, small in figures:
        if size_class == 'small':
            if caption == 'Members':
                parts.append('%s members' % value)
            elif caption == 'Earned 24h':
                parts.append('+%s 24h' % value)
            elif caption == 'Wallet':
                parts.append(value)
        else:
            parts.append('%s %s%s' % (caption, value, ' (%s)' % small if small else ''))
    return (' %s ' % MIDDOT).join(parts)


def corp_page_key(page):
    page = CORP_PAGE_ALIASES.get(page, page)
    if page == 'operations' and not corp_ops_enabled():
        return 'overview'
    return page


def corp_stuck_goals(corp):
    names = []
    for blocker in corp_plan_ceo_blockers(corp):
        for goal in blocker.get('goals') or []:
            if goal not in names:
                names.append(goal)
    return names


def corp_production_tab(value):
    keys = [key for key, _ in CORP_PRODUCTION_TABS]
    return value if value in keys else keys[0]


def corp_production_counts(corp):
    plans = (corp or {}).get('plans')
    if not isinstance(plans, dict):
        return {}
    counts = {}
    goals = plans.get('goals') or []
    if goals:
        counts['goals'] = (len(goals), None)
    blockers = corp_blocker_count(corp_plan_ceo_blockers(corp))
    if blockers:
        counts['blockers'] = (blockers, 'bad')
    total = corp_job_counts(corp)['all']
    if total:
        counts['jobs'] = (total, None)
    offices = len(corp_other_offices(corp))
    if offices:
        counts['offices'] = (offices, None)
    return counts


def corp_production_tabs(corp):
    # The Other offices tab is drawn only while the corp has goods at another office.
    return [tab for tab in CORP_PRODUCTION_TABS if tab[0] != 'offices' or corp_other_offices(corp)]


def corp_other_offices(corp):
    stock = ((corp or {}).get('plans') or {}).get('stock')
    offices = stock.get('otherOffices') if isinstance(stock, dict) else None
    return [office for office in offices if isinstance(office, dict)] if isinstance(offices, list) else []


def corp_office_cards(corp):
    cards = []
    for office in corp_other_offices(corp):
        status = ('Decommissioned', 'off') if office.get('decommissioned') else (
            None if office.get('centerKey') else ('No center', 'off'))
        waiting = int(office.get('waitingDeliveries') or 0)
        kinds = [{'label': CORP_OFFICE_KINDS.get(kind.get('kind'), str(kind.get('kind') or 'Other')),
                  'figures': '%s, %s' % (q(int(kind.get('stacks') or 0), 'stack'), ('<1 m3' if 0 < float(kind.get('volume') or 0) < 1 else format_m3(kind.get('volume')))),
                  'transit': '%d on the way' % int(kind.get('inTransit') or 0) if kind.get('inTransit') else ''}
                 for kind in office.get('kinds') or []]
        cards.append({'name': office.get('stationName') or 'Unknown station', 'system': office.get('systemName') or '',
                      'securityText': corp_security_text(office.get('security')),
                      'securityColour': corp_security_colour(office.get('security')), 'status': status, 'kinds': kinds,
                      'footer': '%d %s waiting, %d flying' % (waiting, 'delivery' if waiting == 1 else 'deliveries',
                                                              int(office.get('activeDeliveries') or 0))})
    return cards


def corp_bottleneck_line(corp, now):
    # The server's text from the Centers payload, and when it began.
    entry = (corp_centers_data(corp) or {}).get('bottleneck')
    if not isinstance(entry, dict) or not entry.get('text'):
        return None
    since = entry.get('since')
    return e(entry['text']) + (' Since %s.' % corp_ago(now - float(since) / 1000.0) if since else '')



CORP_JOB_FILTERS = (('all', 'All'), ('ready', 'Ready'), ('waiting', 'Waiting'), ('taken', 'Taken'))
CORP_JOB_PAGE = 15
CORP_JOB_STATES = {'ready': ('ready', 'good'), 'waiting': ('waiting', 'warn'), 'taken': ('taken', 'accent')}


def corp_job_counts(corp, board=None):
    if board and board.get('counts'):
        counts = board['counts']
        return dict((key, int(counts.get(key) or 0)) for key, _ in CORP_JOB_FILTERS)
    jobs = ((corp or {}).get('plans') or {}).get('jobs')
    jobs = jobs if isinstance(jobs, dict) else {}
    # corp_jobs_total reads one field at a time too, so a bad value counts as 0.
    ready, waiting, taken = [corp_jobs_total({key: jobs.get(key)}) for key in ('ready', 'waiting', 'claimed')]
    return {'all': ready + waiting + taken, 'ready': ready, 'waiting': waiting, 'taken': taken}


def corp_jobs_stalled(corp, counts):
    if counts.get('taken') or not counts.get('ready'):
        return None
    builders = [member for member in (corp or {}).get('members') or [] if member.get('careerRole') == 'industrialist']
    if not builders:
        return 'Nobody has taken a job: the corp has no industrialist.'
    op_names = corp_op_names(corp)
    shipless = len([member for member in builders if not member.get('ship')])
    idle = len([member for member in builders if member.get('ship') and corp_doing(member, op_names)[0] == 'idle'])
    parts = [q(len(builders), 'industrialist')]
    if shipless:
        parts.append('%d has no ship' % shipless if shipless == 1 else '%d have no ship' % shipless)
    if idle:
        parts.append('%d idle' % idle)
    return 'Nobody has taken a job: %s.' % ', '.join(parts)


def corp_page_line(board, word='', size=25):
    total = int((board or {}).get('total') or 0)
    if not total:
        return ''
    start = int(board.get('offset') or 0)
    return ('%s %d-%d of %d' % (word, start + 1, min(total, start + int(board.get('limit') or size)), total)).strip()


def corp_job_page_line(board, status):
    return corp_page_line(board, 'Jobs' if status == 'all' else '%s jobs' % dict(CORP_JOB_FILTERS).get(status, 'All'), CORP_JOB_PAGE)



CORP_WALLET_ROLES = (('jobFees', 'Job fees', 'The wallet that pays job install fees.'),
                     ('wages', 'Wages', 'The wallet that pays the job wage.'),
                     ('reprocessTax', 'Reprocessing tax', 'The wallet that pays the reprocessing tax the corp funds.'),
                     ('opPayouts', 'Op payouts', "The wallet that takes the corp's share of op bounties."),
                     ('taxIncome', 'Corp tax in', 'The wallet that takes the corp tax members pay.'))
CORP_SETTINGS_TOPICS = (('ships', 'Ships & stock'), ('divisions', 'Hangar divisions'), ('industry', 'Industry'),
                        ('wallet', 'Tax & wallet'))


def corp_buyback_rows(programs):
    buyback = (programs or {}).get('buyback') or {}
    week = ((programs or {}).get('week') or {}).get('buyback') or {}
    rows = [('Price', '%d%% of regional value' % int(round(float(buyback.get('percent') or 0)))),
            ('Paid from', 'Division %s %s %s ISK' % (buyback.get('divisionNumber'), MIDDOT,
                                                     F(buyback.get('divisionBalance'))))]
    if int(week.get('windows') or 0):
        rows.append(('This week', '%s ISK paid %s %s units' % (F(week.get('paid')), MIDDOT,
                                                             corp_count(week.get('quantity')))))
    else:
        rows.append(('This week', 'No ore bought yet'))
    return rows


def corp_srp_rows(programs):
    srp = (programs or {}).get('srp') or {}
    if (srp.get('basis') or 'percent') == 'percent':
        pays = '%d%% of hull value' % int(round(float(srp.get('percent') or 0)))
    else:
        pays = 'A fixed amount per hull class'
    return [('Pays', pays),
            ('Idle losses', 'covered' if srp.get('coverIdle') else 'not covered (op losses always are)'),
            ('Auto-approve up to', '%s ISK' % corp_count(srp.get('autoApproveLimit'))),
            ('Paid from', 'Division %s %s %s ISK' % (srp.get('divisionNumber'), MIDDOT,
                                                     F(srp.get('divisionBalance'))))]


def corp_settings_rows(corp, topic):
    # One Settings topic as rows: [{key, title, now, what, hint, edit}]; edit is False for a row
    # that cannot be changed here. A setting the server does not send is left out.
    plans = (corp or {}).get('plans') or {}
    rows = []
    if topic == 'ships':
        stock = plans.get('stockpile')
        if stock is not None:
            spares = int(stock.get('spares') or 0)
            rows.append({'key': 'spares', 'title': 'Spare hulls per step', 'now': str(spares) if spares else '0 (off)',
                         'what': 'Fitted hulls kept for the steps members fly or reach next',
                         'hint': 'The CEO sets 0 to 20. 0 is off.', 'edit': True})
        buying = plans.get('shipBuying')
        if buying is not None:
            rows.append({'key': 'buying', 'title': 'Members may buy ships',
                         'now': 'on' if buying.get('enabled') else 'off' if buying.get('available')
                         else 'off, not available yet',
                         'what': 'Until the corp trades on the real market',
                         'hint': 'The corp builds hulls until it trades. Then pilots buy from real sell orders.', 'edit': bool(buying.get('available'))})
        routes = plans.get('haulRoutes')
        if routes is not None:
            rows.append({'key': 'haulRoutes', 'title': 'Hauler routes', 'now': (routes.get('style') or 'safer').capitalize(),
                         'what': 'The way deliveries and couriers fly',
                         'hint': 'Safer: the high-sec way if there is one, else null-sec last and at most 10 extra jumps per low-sec system left out. Shorter: fewest jumps. Both go around systems where the corp was attacked in the last 30 minutes, if they can.', 'edit': True})
    elif topic == 'divisions':
        layout = plans.get('divisions')
        if layout:
            for role, title, sub in CORP_DIVISION_ROLES:
                number = layout.get(role)
                rows.append({'key': 'division:%s' % role, 'title': title,
                             'now': 'not set' if number is None else 'Division %s' % number if number else 'Off', 'what': sub,
                             'hint': 'Members put and take items here. Functions may share a division, even all one. Default: divisions 1 to 5 in order.', 'edit': True})
    elif topic == 'industry':
        wage = plans.get('wage')
        if wage is not None:
            per_job = int(wage.get('perJob') or 0)
            rows.append({'key': 'wage', 'title': 'Job wage',
                         'now': '%s ISK' % corp_count(per_job) if per_job else '0 (none)',
                         'what': 'Paid per corp job a member finishes',
                         'hint': 'The Master Wallet pays per completed build, research or copy job, after %s corp tax.' % corp_tax_rate_text(
                                     (corp or {}).get('taxRate')), 'edit': True})
        pi = plans.get('pi')
        if pi is not None:
            weeks = int(pi.get('weeks') or 0)
            rows.append({'key': 'piWeeks', 'title': 'PI surplus', 'now': '%d weeks' % weeks if weeks else '0 (none)',
                         'what': 'Weeks of PI output kept on hand',
                         'hint': 'Weeks of PI output kept above plan demand. CEO range: 0 to 8.', 'edit': True})
    elif topic == 'wallet':
        wallets = (plans.get('walletLayout') or {}).get('layout')
        for role, title, hint in CORP_WALLET_ROLES if wallets else ():
            rows.append({'key': 'wallet:%s' % role, 'title': title, 'now': 'Master' if wallets.get(role) == 1000
                         else 'Division %d' % (wallets.get(role, 1000) - 999), 'what': 'Wallet it uses',
                         'hint': '%s Default: master wallet.' % hint, 'edit': True})
        if plans.get('blockedNotices') is not None:
            rows.append({'key': 'notices', 'title': 'Blocked job mail', 'now': 'On' if plans['blockedNotices'].get('on') else 'Off',
                         'what': 'Mail the CEO when a job is blocked',
                         'hint': 'Mails the CEO when corp jobs are blocked, and once at login. Default: on.', 'edit': True})
        treasury = (corp or {}).get('treasury') or {}
        if 'automaticSpendingReserve' in treasury:
            reserve = treasury.get('automaticSpendingReserve')
            rows.append({'key': 'spendingReserve', 'title': 'Fleet spending reserve',
                         'now': 'Invalid' if reserve is None else F(reserve),
                         'what': 'Minimum balance for fleet repairs and shares', 'edit': True})
        funding = plans.get('funding')
        if funding is not None:
            floor = int(funding.get('floor') or 0)
            rows.append({'key': 'floor', 'title': 'Wallet floor',
                         'now': '%s ISK' % corp_count(floor) if floor else '0 (off)',
                         'what': 'Below it the trader sells surplus into buy orders',
                         'hint': 'The trader sells ore first and keeps the stock reserve. A positive floor sets blueprint reserve.', 'edit': True})
            if funding.get('reservePercent') is not None:
                rows.append({'key': 'reserve', 'title': 'Stock kept back', 'now': '%d%%' % int(funding['reservePercent']),
                             'what': 'Never sold, never used by sale jobs',
                             'hint': 'Keep this share per type and at least 7 days of mineral use.',
                             'edit': True})
            if funding.get('stance'):
                rows.append({'key': 'stance', 'title': 'Market stance', 'now': funding['stance'].capitalize(),
                             'what': 'How hard the corp sells and builds for sale',
                             'hint': 'Cautious: 5% above cost, builds up to 75% of 7-day costs, 5 jumps. Steady: at cost, 100%, 10 jumps. Aggressive: 150%, 15 jumps, down to cost below floor.',
                             'edit': True})
        fund = plans.get('blueprintFund')
        if fund is not None:
            rows.append({'key': 'fund', 'title': 'Blueprint fund',
                         'now': 'Division %s, %s ISK' % (fund.get('division'), corp_count(int(fund.get('balance') or 0))),
                         'what': 'ISK above the reserve kept for missing blueprints',
                         'hint': 'Once an hour, 10% of the master wallet above the reserve (the wallet floor, or 50 M '
                                 'when the floor is 0) is moved into this wallet division until it covers the '
                                 'blueprints the plans miss (Production, Blockers). Only what the fund put in goes back, when it is more. '
                                 'Division 1 is the master wallet: nothing is set aside. '
                                 'The corp never buys them: the CEO is mailed when there is enough for the next one.',
                         'edit': True})
        rows.append({'key': 'tax', 'title': 'Tax rate', 'now': corp_tax_rate_text((corp or {}).get('taxRate')),
                     'what': 'Set in the EVE Corporation window', 'hint': None, 'edit': True})
    return rows



CORP_CENTER_ROLES = (('mining', 'Mining base'), ('combat', 'Combat staging'), ('manufacturing', 'Manufacturing'),
                     ('research', 'Research'), ('refining', 'Refining'), ('trade', 'Trade hub'),
                     ('miningLogistics', 'Mining Logistics'), ('combatLogistics', 'Combat Supply Hauler'))
CORP_CENTER_NO_OFFICE = 'No corp office here; rent one in EVE to use this center.'
CORP_CENTER_GUARDS_HINT = 'Combat pilots kept here to cover the miners.'
CORP_FLOOR_HELP = 'The lowest security this hull works in.'
CORP_FLOOR_TABLES = (
    ('combat', 'Combat', (('frigate', 'Frigate'), ('destroyer', 'Destroyer'), ('cruiser', 'Cruiser'),
                          ('battlecruiser', 'Battlecruiser'), ('battleship', 'Battleship'))),
    ('mining', 'Mining', (('mining_frigate', 'Mining frigate'), ('barge', 'Barge'), ('exhumer', 'Exhumer'),
                          ('industrial_command', 'Orca/Porpoise'))),
)
CORP_FLOOR_CHOICES = tuple(('%.1f' % (n / 10.0), round(n / 10.0, 1)) for n in range(10, -11, -1))
CORP_EXPLORE_FIELDS = (
    ('maxSystems', 'Systems at most', "Inside their base's radius", 1, 15, 'systems',
     'The CEO sets 1 to 15. Each system they work is loaded for a moment, so more costs the server more.'),)

CORP_COMBAT_MISSION_FIELDS = (
    ('rangeJumps', 'Agent range', 'From their base', 0, 10, 'jumps',
     'Combat pilots run a daily mission for a Security agent this many jumps out. The CEO sets 0 to 10; default 3. '
     'None in range: they rat.'),
    ('maxLevel', 'Top mission level', 'Their hull can only lower it', 1, 4, 'level',
     'The highest mission level combat pilots run. The CEO sets 1 to 4; default 4. Frigate 1, destroyer 2, cruiser 3, battleship 4.'),
)


def corp_security_text(security):
    try:
        return '%.1f' % float(security)
    except (TypeError, ValueError):
        return '?'


def corp_security_colour(security):
    try:
        value = round(float(security), 1)
    except (TypeError, ValueError):
        return DIM
    return GOOD if value >= 0.5 else WARN if value >= 0.1 else BAD


def corp_center_pilots_text(counts):
    miners = int((counts or {}).get('miner') or 0)
    combat = int((counts or {}).get('combat') or 0)
    parts = ([q(miners, 'miner')] if miners else []) + (['%d combat' % combat] if combat else [])
    return ', '.join(parts) or 'No pilots'


def corp_center_work_text(work):
    # One dim line from the server's work counts: the non-zero parts, and always the sale
    # count with its number (owner 7 Dec: '0 selling' when the center does not sell).
    work = work or {}
    parts = []
    for key in ('batches', 'building', 'researching', 'selling'):
        count = int(work.get(key) or 0)
        if key == 'selling':
            parts.append('%d selling' % count)
        elif count:
            parts.append('%d %s' % (count, 'batch' if key == 'batches' and count == 1 else key))
    return ', '.join(parts)


def corp_copy_goal_value(entry):
    # The Copying line's goal field: the server sends 10 by default for a copyable original
    # (planner DEFAULT_COPY_GOAL) and 0 for one that cannot be copied; a stored 0 stays 0
    # (copying off). A row with no goal at all (an older server) shows that same default
    # instead of a blank box. The field saves the player's edit through SetCopyGoal.
    entry = entry or {}
    goal = entry.get('goal')
    if goal is None:
        return 10 if entry.get('copyable') else 0
    try:
        return int(goal)
    except (TypeError, ValueError):
        return 10 if entry.get('copyable') else 0


def corp_job_why(line):
    # The member (taken) or reason cell of a job line, then "at <station>" away from the HQ.
    why = line.get('member') if line.get('status') == 'taken' else line.get('reason')
    station = line.get('station') or ''
    at = station.split(' - ')[0] or station
    return ('%s at %s' % (why, at) if why else 'at ' + at) if at else why or ''


def corp_center_roles_after(center, role):
    roles = set(center.get('roles') or []) ^ set([role])
    return [key for key, _ in CORP_CENTER_ROLES if key in roles]


def corp_centers_data(corp):
    centers = ((corp or {}).get('plans') or {}).get('centers')
    return centers if isinstance(centers, dict) else None


def corp_center_fuel(days):
    # The dim "Fuel: <n> days" line of a structure center, and whether it is under 7 days (warn).
    return 'Fuel: %s' % q(int(days), 'day'), days < 7


def corp_center_rows(corp):
    # One row per center, the HQ first. callID is 0 for the HQ, which is how the server names it.
    data = corp_centers_data(corp) or {}
    notes = data.get('notes') if isinstance(data.get('notes'), dict) else {}
    rows = []
    for center in data.get('list') or []:
        roles = center.get('roles') or []
        key = center.get('key') or str(center.get('stationID') or '')
        given = center.get('distribution') or {}
        down = [word for word in center.get('serviceOffline') or [] if word in roles]
        status = ((center.get('structureLoss') or '').capitalize() or CORP_CENTER_NO_OFFICE, 'bad') if center.get('lost') else (
            ('Decommissioned', 'off') if center.get('decommissioned') else (
                ('%s offline' % ', '.join(down).capitalize(), 'warn') if down else None))
        rows.append({'callID': 0 if center.get('isHQ') else int(center.get('stationID') or 0),
                     'isHQ': bool(center.get('isHQ')), 'isStructure': bool(center.get('isStructure')), 'name': center.get('stationName') or 'Unknown station',
                     'system': center.get('systemName') or '', 'securityText': corp_security_text(center.get('security')),
                     'securityColour': corp_security_colour(center.get('security')),
                     'roles': [(role, label, role in roles) for role, label in CORP_CENTER_ROLES],
                     # Q6: the server sends a field per role the center has on
                     # and the Q5 ignored lines; the row carries them as sent.
                     'given': given, 'notes': notes.get(key) or [],
                     # Owner 7 Dec: the server's why-short counts for a center below its
                     # minimum (hull / range / held), drawn as one line.
                     'shortfall': (data.get('shortfalls') or {}).get(key) if isinstance(data.get('shortfalls'), dict) else None,
                     'radius': int(center.get('radius') or 0), 'guards': int(center.get('guards') or 0),
                     'showGuards': 'mining' in roles, 'status': status, 'center': center,
                     'pilots': corp_center_pilots_text((data.get('counts') or {}).get(key)),
                     'work': corp_center_work_text(center.get('work')),
                     'fuelDays': (center.get('fuel') or {}).get('daysLeft'),
                     'decommissioned': bool(center.get('decommissioned'))})
    return sorted(rows, key=lambda row: not row['isHQ'])


def corp_center_add_options(corp):
    data = corp_centers_data(corp) or {}
    have = set(center.get('stationID') for center in data.get('list') or [])
    return [(option.get('label') or '', option['stationID']) for option in data.get('options') or []
            if option.get('stationID') not in have]


def corp_floor_tables(corp):
    floors = (corp_centers_data(corp) or {}).get('floors')
    if not floors:
        return []
    return [{'kind': kind, 'title': title, 'rows': [(hull, label, (floors.get(kind) or {}).get(hull))
                                                    for hull, label in hulls]} for kind, title, hulls in CORP_FLOOR_TABLES]


def corp_explore_rows(corp, plan='explore', fields=CORP_EXPLORE_FIELDS):
    explore = ((corp or {}).get('plans') or {}).get(plan)
    if explore is None:
        return []
    return [{'key': key, 'title': title, 'what': what, 'min': low, 'max': high, 'unit': unit, 'hint': hint,
             'value': int(explore.get(key) or 0)}
            for key, title, what, low, high, unit, hint in fields]


def corp_waiting_groups(corp):
    return [{'name': blocker.get('name') or 'Pilots', 'reason': blocker.get('reason') or ''}
            for blocker in ((corp or {}).get('plans') or {}).get('ceoBlockers') or []
            if blocker.get('code') in ('CENTER_NO_SAFE_BASE', 'CENTER_COVER_LOST')]


def corp_center_proposals(corp, now=None):
    # Step 10: the server's list (one per kind, never a need). now (seconds) adds "Since <ago>."
    proposals = (corp_centers_data(corp) or {}).get('proposals')
    out = []
    for proposal in proposals if isinstance(proposals, list) else []:
        if not isinstance(proposal, dict):
            continue
        since = proposal.get('sinceMs')
        sub = proposal.get('reason') or ''
        if since and now is not None:
            sub += ' Since %s.' % corp_ago(now - float(since) / 1000.0)
        out.append({'title': proposal.get('title') or 'Proposal', 'sub': sub, 'id': proposal.get('id')})
    return out


def corp_centers_badge(corp):
    waiting = len(corp_waiting_groups(corp))
    total = waiting + len(corp_center_proposals(corp))
    return (str(total), 'bad' if waiting else None) if total else None


def corp_member_base_line(member):
    base = (member or {}).get('base')
    if not isinstance(base, dict):
        return None
    reason = base.get('reason')
    if base.get('waiting'):
        return ('Waiting for a safe base' + (' - %s' % reason if reason else ''), 'warn')
    if not base.get('stationName'):
        return None
    return (base['stationName'] + (' - %s' % reason if reason else ''), None)


def corp_nav_badges(corp, needs):
    corp = corp or {}
    badges = {}
    areas = corp_area_count(corp_needs_by_area(corp, needs))
    if areas:
        badges['overview'] = (str(areas), 'bad')
    members = corp.get('members') or []
    if members:
        badges['members'] = (str(len(members)), None)
    setup = corp_ladder_setup_warnings(corp)
    if setup:
        badges['ladders'] = (str(len(setup)), 'bad')
    centers = corp_centers_badge(corp)
    if centers:
        badges['centers'] = centers
    stuck = corp_stuck_goals(corp)
    if stuck:
        badges['production'] = ('%d stuck' % len(stuck), 'bad')
    queue = corp.get('workQueue') or {}
    if queue.get('open'):
        badges['queue'] = (str(queue['open']), 'bad' if int(queue.get('oldestWaitMin') or 0) >= 240 else None)
    return badges


def corp_head_figures(corp):
    corp = corp or {}
    recruitment = corp.get('recruitment') or {}
    cap = recruitment.get('cap') or {}
    reputation = recruitment.get('reputation') or {}
    day = (corp.get('treasury') or {}).get('lastDay') or {}
    figures = [
        ('Members', str(len(corp.get('members') or [])),
         'of %s' % '{:,}'.format(int(cap.get('limit') or 0)) if cap.get('limit') else None),
        ('Wallet', F(corp_master_wallet(corp)), None),
        ('Earned 24h', F(day.get('gross')), 'tax %s' % corp_tax_rate_text(corp.get('taxRate'))),
    ]
    if reputation:
        figures.append(('Reputation', str(int(reputation.get('score') or 0)), reputation.get('tier') or None))
    return figures



def corp_blocker_label(code):
    return CORP_BLOCKER_WORDS.get(code) or (code or 'blocked').replace('_', ' ').capitalize()


def corp_materials_needed(plans):
    # Playtest 15 Dec item 7: every material that is short on any goal's or ship order's bill, with the
    # total short across them all (read from the bills the page already draws), biggest first.
    plans = plans or {}
    jobs = plans.get('jobs') or {}
    if jobs.get('materials') is not None:
        # The server's own total over every plan on the job board (same loop as 'Minerals short').
        return sorted(({'name': line.get('name') or 'type %s' % line.get('typeID'), 'short': float(line.get('short') or 0)}
                       for line in jobs['materials'] if float(line.get('short') or 0) > 0),
                      key=lambda entry: (-entry['short'], entry['name']))
    totals = {}
    for goal in list(plans.get('goals') or []) + list(plans.get('shipOrders') or []):
        plan = goal.get('plan') if isinstance(goal, dict) else None
        for line in (plan.get('bill') if isinstance(plan, dict) else None) or []:
            try:
                short = float(line.get('short') or 0)
            except (TypeError, ValueError):
                continue
            if short <= 0:
                continue
            key = line.get('typeID') or line.get('name')
            entry = totals.setdefault(key, {'name': line.get('name') or 'type %s' % line.get('typeID'), 'short': 0.0})
            entry['short'] += short
    return sorted(totals.values(), key=lambda entry: (-entry['short'], entry['name']))


def corp_count(value):
    try:
        return '{:,}'.format(int(value or 0))
    except (TypeError, ValueError):
        return '?'


def corp_short_parts_lines(goal):
    # A Short spare-kit row: what is short (the hull or which modules, with numbers) and
    # which order, project or other fit took the stock first. Display only: the server
    # sends goal['shortParts'] (planningRuntime), nothing is worked out here.
    lines = []
    for part in (goal or {}).get('shortParts') or []:
        word = 'Hull' if part.get('role') == 'hull' else 'Module'
        text = '%s short: %s of %s %s' % (word, corp_count(part.get('short')), corp_count(part.get('needed')),
                                          part.get('name') or 'type %s' % part.get('typeID'))
        text += ' (have %s)' % corp_count(part.get('have'))
        took = ['%s %s' % (entry.get('who'), corp_count(entry.get('qty'))) for entry in part.get('takenBy') or []]
        if took:
            text += '. Taken first by: %s' % '; '.join(took)
        there = ['%s in Hangar %s' % (corp_count(entry.get('qty')), entry.get('division')) for entry in part.get('elsewhere') or []]
        if there:
            reads = ' and '.join('Hangar %s' % number for number in part.get('reads') or [])
            text += '. %s - this kit reads %s' % (', '.join(there), reads or 'other divisions')
        lines.append(text)
    return lines


def corp_jobs_total(jobs):
    # Jobs on the board: taken + ready + waiting. A missing or bad field counts as 0.
    total = 0
    for key in ('claimed', 'ready', 'waiting'):
        try:
            total += int((jobs or {}).get(key) or 0)
        except (TypeError, ValueError):
            pass
    return total


def corp_plan_ceo_blockers(corp):
    plans = (corp or {}).get('plans') or {}
    return plans.get('ceoBlockers') or []


# A requirement tree as the rows it shows, parents first: ([(depth, node, key,
# has_children, is_open)], cut). The root starts open and every node under it
# closed, so two levels show; a key in `toggled` flips its node. Iterative, and
# stops at `limit` rows (cut is then True), so a deep tree cannot stall the client.
def corp_plan_rows(tree, toggled, prefix='', limit=CORP_PLAN_ROW_LIMIT):
    rows = []
    pending = [(0, tree, prefix + '0')] if tree else []
    while pending and len(rows) < limit:
        depth, node, key = pending.pop()
        children = node.get('children') or []
        is_open = bool(children) and ((depth == 0) != (key in toggled))
        rows.append((depth, node, key, bool(children), is_open))
        if is_open:
            for index in range(len(children) - 1, -1, -1):
                pending.append((depth + 1, children[index], '%s.%d' % (key, index)))
    return rows, bool(pending)



def corp_member_matches(member, career, search):
    if career and member.get('careerRole') != career:
        return False
    if search:
        needle = search.lower()
        haystack = ' '.join([member.get('name') or '', corp_ship_name(member), member.get('careerTitle') or '',
                             member.get('subTitle') or ''])
        return needle in haystack.lower()
    return True



CORP_MEMBER_TABS = (('summary', 'Summary'), ('fits', 'Fits & ships'), ('skills', 'Skills'), ('work', 'Work'),
                    ('history', 'History'))
CORP_NOT_RECORDED = 'Member history is not recorded on this server.'


def corp_member_paid(corp, characterID):
    for entry in ((corp or {}).get('treasury') or {}).get('byMember') or []:
        if entry.get('characterID') == characterID:
            return entry
    return {}


def corp_member_line(member):
    tier = 'Veteran' if member.get('tier') == 'veteran' else 'Rookie'
    if member.get('subTitle'):
        tier += ' (%s)' % member['subTitle']
    parts = [tier, corp_state_text(member)]
    if member.get('ship'):
        parts.append('in ' + corp_ship_name(member))
    return (' %s ' % MIDDOT).join(e(part) for part in parts)


def corp_member_figures(corp, member):
    skills = member.get('skills') or {}
    figures = [('Wallet', F(member.get('walletBalance')), None)]
    if 'walletCap' in member:
        cap = member['walletCap']
        figures.append(('Wallet cap', F(cap.get('cap')) if cap else '-', 'warn' if member.get('atWalletCap') else None))
    if member.get('debt') is not None:
        owed = float(member['debt'].get('owed') or 0)
        figures.append(('Owes the corp', F(owed), 'warn' if owed > 0 else None))
    if skills.get('totalSkillPoints') is not None:
        figures.append(('Skill points', corp_sp(skills['totalSkillPoints']).replace(' SP', ''), None))
    if (corp or {}).get('treasury') is not None:
        figures.append(('Earned for corp', F(corp_member_paid(corp, member.get('characterID')).get('gross')),
                        None))
    losses = int(member.get('lossCount') or 0)
    figures.append(('Losses', str(losses), 'bad' if losses else None))
    return figures


def corp_cap_note(member):
    # Fits & ships: the ship that sets the wallet cap.
    cap = member.get('walletCap')
    if not cap:
        return None
    return 'Wallet cap %s: twice %s for the %s (%s).' % (F(cap.get('cap')), F(cap.get('isk')), cap.get('hullName') or 'ship',
                                                        cap.get('rungLabel') or cap.get('rungKey') or '?')


def corp_bought_lines(buy):
    # Short lines: the card is about 212 px wide, so one line cannot hold the whole purchase.
    lines = ['%s %s' % (buy.get('what') or 'kit', F(buy.get('price'))),
             '%s paid, %s loan' % (F(buy.get('paid')), F(buy.get('loan')))]
    extra = []
    if float(buy.get('writtenOff') or 0) > 0:
        extra.append('%s written off' % F(buy['writtenOff']))
    if buy.get('unpriced'):
        extra.append('%d unpriced' % int(buy['unpriced']))
    if extra:
        lines.append(', '.join(extra))
    return lines


def corp_fit_state(fit):
    state = fit.get('state')
    if state == 'training':
        return ('in %s' % corp_duration(fit['seconds'])) if fit.get('seconds') is not None else 'training', 'warn'
    return {'flying': ('flying now', 'good'), 'ready': ('ready', 'good'), 'too_heavy': ('fit too heavy', 'bad'),
            'no_fit': ('no fit', 'bad')}.get(state, ('not yet', None))


def corp_fit_missing(fit):
    if fit.get('detail'):
        return fit['detail']
    missing = fit.get('missing') or []
    if not missing:
        return 'nothing'
    shown = ', '.join(missing) + (' and %d more' % fit['more'] if fit.get('more') else '')
    return '%s: %s' % (q(len(missing) + int(fit.get('more') or 0), 'skill'), shown)


def corp_member_windows(corp, characterID):
    return [entry for entry in ((corp or {}).get('treasury') or {}).get('recent') or []
            if entry.get('characterID') == characterID]


def corp_hour_rollup(windows):
    hours = {}
    for entry in windows:
        hour = int(float(entry.get('windowEndMs') or 0) // 3600000) * 3600000
        count, gross, systems, activities = hours.get(hour, (0, 0.0, [], []))
        if entry.get('systemID') and entry['systemID'] not in systems:
            systems = systems + [entry['systemID']]
        if entry.get('activity') and entry['activity'] != 'none' and entry['activity'] not in activities:
            activities = activities + [entry['activity']]
        hours[hour] = (count + 1, gross + float(entry.get('gross') or 0), systems, activities)
    return [(hour,) + hours[hour] for hour in sorted(hours, reverse=True)]


def corp_member_rank(corp, member):
    gross = dict((entry.get('characterID'), float(entry.get('gross') or 0))
                 for entry in ((corp or {}).get('treasury') or {}).get('byMember') or [])
    peers = [other.get('characterID') for other in (corp or {}).get('members') or []
             if other.get('careerRole') == member.get('careerRole')]
    peers.sort(key=lambda characterID: -gross.get(characterID, 0.0))
    if member.get('characterID') not in peers:
        return None
    return peers.index(member.get('characterID')) + 1, len(peers)


def corp_member_claims(corp, characterID):
    claims = ((corp or {}).get('programs') or {}).get('claims') or {}
    return [claim for claim in (claims.get('open') or []) + (claims.get('recent') or [])
            if claim.get('characterID') == characterID]


CORP_HISTORY_KINDS = (('all', 'All', None),
                      ('career', 'Career', ['joined', 'left', 'career', 'step', 'training_started', 'training_done']),
                      ('ships', 'Ships', ['ship_taken', 'ship_lost']), ('money', 'Money', ['srp']),
                      ('work', 'Work', ['work']))
CORP_STAT_RANGES = (('7 days', 7), ('30 days', 30), ('All', 'all'))
CORP_WORK_SECTIONS = (('jobs', 'Manufacturing', (('wage', 'Wages paid', True),)),
                      ('science', 'Science', (('research', 'Research jobs', False), ('copies', 'Copies', False),
                                              ('inventions', 'Invention jobs', False))),
                      ('hauls', 'Hauling', (('trips', 'Trips', False), ('m3', 'Volume, m3', False))),
                      ('combat', 'Combat', (('kills', 'Rats killed', False), ('bounties', 'Bounties', True))),
                      ('explore', 'Exploring', (('sites', 'Sites hacked', False), ('lootItems', 'Items looted', False))),
                      ('pi', 'Planetary industry', (('pickups', 'Pickups', False), ('units', 'Units', False), ('tax', 'Customs tax', True))))


def corp_day_series(stats):
    return [(day.get('day', '')[8:], float(day.get('earned') or 0)) for day in (stats or {}).get('days') or []]


def corp_planet_lines(planet, now_ms, product):
    kind = 'extracts' if planet.get('kind') == 'extraction' else 'makes'
    try:
        per_week = int(planet.get('perWeek') or 0)
    except (TypeError, ValueError):
        per_week = 0
    head = '%s %s %s/week' % (kind, product, '{:,}'.format(per_week))
    if not planet.get('built'):
        due = 'First trip on its way' if planet.get('flying') else 'First trip waiting'
    elif planet.get('flying'):
        due = 'Pickup on its way'
    elif (planet.get('nextPickupAt') or 0) <= now_ms:
        due = 'Pickup due'
    else:
        due = 'Next pickup %s' % corp_day(planet['nextPickupAt'])
    if planet.get('built') and planet.get('full'):
        due = 'Storage full, ' + due[0].lower() + due[1:]
    last = planet.get('last')
    if not last or not isinstance(last, dict):
        return head, due, 'No pickup yet'
    if last.get('carried') is None:
        return head, due, 'Last pickup %s' % corp_day(last.get('at'))
    try:
        carried = int(last.get('carried') or 0)
    except (TypeError, ValueError):
        carried = 0
    tail = '%s, %s units, %s ISK tax' % (corp_day(last.get('at')), '{:,}'.format(carried), F(last.get('tax')))
    return head, due, 'Last pickup %s%s' % (tail, ' (flown)' if last.get('real') else '')


def corp_work_sections(totals):
    totals = totals or {}
    out = []
    if totals.get('windows') or totals.get('oreUnits'):
        out.append(('Mining', [('Windows', '{:,}'.format(int(totals.get('windows') or 0))),
                               ('Earned', F(totals.get('earned')) + ' ISK')], totals.get('oreUnits')))
    for key, title, fields in CORP_WORK_SECTIONS:
        bucket = totals.get(key) or {}
        lines = [(words, F(bucket[field]) + ' ISK' if isk else '{:,}'.format(int(bucket[field])))
                 for field, words, isk in fields if bucket.get(field)]
        if lines or bucket.get('runs'):
            out.append((title, lines, bucket.get('runs')))
    return out


def corp_event_days(events):
    out = []
    last = None
    for event in events or []:
        day = corp_day(event.get('t'))
        out.append((day if day != last else None, event))
        last = day
    return out


def corp_skill_rows(target):
    rows = [(requirement.get('name') or '?', int(requirement.get('level') or 0),
             int(requirement.get('trainedLevel') or 0)) for requirement in (target or {}).get('requirements') or []]
    return sorted(rows, key=lambda entry: (entry[2] >= entry[1], entry[0]))


def corp_member_sort_key(member, key, op_names):
    name = (member.get('name') or '').lower()
    role = member.get('careerRole')
    if key == 'career':
        return (CORP_CAREERS.index(role) if role in CORP_CAREERS else 99, name)
    if key == 'next':
        target = (member.get('skills') or {}).get('nextRung')
        if not target:
            return (1, 0, name)
        return (0, int(target.get('remainingSeconds') or 0), name)
    if key == 'doing':
        return (corp_doing(member, op_names)[1], name)
    if key == 'wallet':
        return (-float(member.get('walletBalance') or 0), name)
    if key == 'online':
        online = corp_member_online(member)
        return ({'online': 0, 'break': 1, 'offline': 2}[online[0]] if online else 3, name)
    return (name,)


# The Members groups. State groups follow corp_doing: Working, Waiting for a ship (docked, no ship), and Idle
# (everything else that is not working: idle, podded, relocating).
CORP_GROUP_MODES = (('state', 'State'), ('career', 'Career'), ('none', 'None'))
CORP_ONLINE_GROUPS = (('online', 'Online'), ('offline', 'Offline'))


# The group modes to offer: Online only when the server sends online hours.
def corp_group_modes(members):
    if corp_has_schedules(members):
        return CORP_GROUP_MODES[:2] + (('online', 'Online'),) + CORP_GROUP_MODES[2:]
    return CORP_GROUP_MODES
CORP_STATE_GROUPS = (('working', 'Working'), ('shipless', 'Waiting for a ship'), ('idle', 'Idle'))


def corp_state_group(member, op_names):
    key = corp_doing(member, op_names)[0]
    if key == 'shipless':
        return 'shipless'
    if key in CORP_NOT_WORKING:
        return 'idle'
    return 'working'


# A member's group key: 'all', 'career:<role>' (or 'career:other'), or 'state:<working|shipless|idle>'.
def corp_member_group_key(member, mode, op_names):
    if mode == 'none':
        return 'all'
    if mode == 'career':
        role = member.get('careerRole')
        return 'career:%s' % (role if role in CORP_CAREERS else 'other')
    if mode == 'online':
        online = corp_member_online(member)
        return 'online:%s' % ('offline' if online and online[0] == 'offline' else 'online')
    return 'state:%s' % corp_state_group(member, op_names)


def corp_member_groups(corp, members, mode, sort):
    op_names = corp_op_names(corp)
    if mode == 'online' and not corp_has_schedules(members):
        mode = 'state'
    members = sorted(members, key=lambda member: corp_member_sort_key(member, sort, op_names))
    if mode == 'none':
        return [dict(key='all', title='', sub='', members=members, open=True, link=None)] if members else []
    buckets = {}
    for member in members:
        buckets.setdefault(corp_member_group_key(member, mode, op_names), []).append(member)
    groups = []
    if mode == 'career':
        for role in CORP_CAREERS:
            found = buckets.get('career:%s' % role)
            if found:
                groups.append(dict(key='career:%s' % role, title=corp_career_title(corp, role), sub='',
                                   members=found, open=True, link=None))
        if buckets.get('career:other'):
            groups.append(dict(key='career:other', title='Other', sub='', members=buckets['career:other'],
                               open=True, link=None))
        return groups
    if mode == 'online':
        for key, title in CORP_ONLINE_GROUPS:
            found = buckets.get('online:%s' % key)
            if found:
                groups.append(dict(key='online:%s' % key, title=title, sub='', members=found, open=True, link=None))
        return groups
    ready = int((((corp or {}).get('plans') or {}).get('jobs') or {}).get('ready') or 0)
    for key, title in CORP_STATE_GROUPS:
        found = buckets.get('state:%s' % key)
        if not found:
            continue
        sub = ''
        link = None
        if key == 'shipless':
            sub = 'orders are on the job board' + ('; %d jobs ready' % ready if ready else '')
            link = ('Jobs', 'production:jobs')
        groups.append(dict(key='state:%s' % key, title=title, sub=sub, members=found, open=key != 'idle', link=link))
    return groups


def corp_career_counts(members):
    counts = {}
    for member in members or []:
        role = member.get('careerRole')
        counts[role] = counts.get(role, 0) + 1
    return counts


def corp_ladder_states(skills, member=None):
    # [(label, 'met' | 'next' | 'todo', rung, flown)] along the ladder; flown is flyingRungID or the highest trained.
    target = (skills or {}).get('nextRung') or {}
    qualified = ((skills or {}).get('qualifiedRung') or {}).get('rungID')
    if member is not None and 'flyingRungID' in member:
        qualified = member.get('flyingRungID')
    states = []
    for rung in (skills or {}).get('ladder') or []:
        if rung.get('met'):
            state = 'met'
        elif rung.get('rungID') == target.get('rungID'):
            state = 'next'
        else:
            state = 'todo'
        states.append((rung.get('label'), state, rung, rung.get('rungID') == qualified))
    return states


def corp_step_number(rung, index=0):
    step = (rung or {}).get('step')
    return int(step) if step else index + 1


def corp_step_name(rung):
    return re.sub(r'\s*\([^)]*\)\s*$', '', (rung or {}).get('label') or '')


def corp_short(value, limit):
    value = value or ''
    if len(value) <= limit:
        return value
    return value[:max(1, limit - 2)].rstrip() + '..'


def corp_step_note(rung, state, flown, target):
    closed = rung.get('closed')
    if closed:
        return ('no fit' if closed == 'NO_FIT' else 'fit refused'), 'bad'
    if flown:
        return 'flying', 'good'
    if state == 'met':
        return 'trained', None
    if state == 'next':
        return corp_percent((target or {}).get('progress')), None
    if rung.get('inheritedFit'):
        return 'same fit', None
    return '', None


def corp_next_step_text(target):
    if not target:
        return ''
    name = e(corp_step_name(target) or target.get('label') or 'the next step')
    closed = target.get('closed')
    if closed == 'NO_FIT':
        return 'Next: %s, but no fit is saved for it yet.' % name
    if closed:
        return "Next: %s, but its fit can't be used (see Ladders)." % name
    way = target.get('way')
    hull = e(target.get('hullName') or '')
    fit = target.get('fit')
    if way == 'refit':
        return 'Next: %s, a refit of its %s%s.' % (name, hull or 'ship', ' (%s)' % e(fit) if fit else '')
    if way == 'restep':
        return 'Next: %s, same fit, no new ship.' % name
    if way == 'upgrade':
        return 'Next: %s, a new hull%s.' % (name, ': %s' % hull if hull else '')
    return ''


def corp_branch_text(branch):
    if branch.get('variants'):
        return corp_variant_branch_text(branch)
    rungs = branch.get('ladder') or []
    owned = branch.get('ownedRungID')
    parts = []
    bad = False
    after = None
    for index, rung in enumerate(rungs):
        if rung.get('rungID') == owned:
            parts.append('step %d, %s' % (corp_step_number(rung, index), e(rung.get('hullName') or rung.get('label'))))
            after = index + 1
    if not parts:
        parts.append('no ship yet')
        after = 0
    if after < len(rungs):
        rung = rungs[after]
        number = corp_step_number(rung, after)
        if rung.get('closed'):
            parts.append('step %d: %s' % (number, 'no fit saved' if rung.get('closed') == 'NO_FIT' else 'fit refused'))
            bad = True
        elif owned:
            parts.append('next: step %d, %s' % (number, e(rung.get('hullName') or rung.get('label'))))
    return (' %s ' % MIDDOT).join(parts), bad


CORP_SHIP_WAIT_WORDS = {'NOT_TRAINED': 'once trained', 'FIT_WONT_ONLINE': "can't online its fit yet", 'NO_FIT': 'no fit saved',
                        'FIT_REFUSED': 'fit refused', 'CORP_CANNOT_SUPPLY': 'once the corp can supply it',
                        'UPGRADE_BLOCKED': 'once the corp can supply it', 'UPGRADE_GATE_FAILED': 'once the corp can supply it',
                        'WANTED': 'ordered next', 'QUEUED': 'ordered after', 'DEBT_CAP': 'would take its debt over the cap',
                        'PASSED': 'not needed, a higher step is open'}


def corp_variant_branch_text(branch):
    ships = branch.get('ships') or []
    owned = [ship for ship in ships if ship.get('owned')]
    parts = []
    if owned:
        step = max(int(ship.get('step') or 0) for ship in owned)
        parts.append('step %d: %s' % (step, ', '.join(e(ship.get('hullName') or '') for ship in owned
                                                       if int(ship.get('step') or 0) == step)))
    else:
        parts.append('no ship yet')
    waiting = [ship for ship in ships if not ship.get('owned')]
    if waiting:
        parts.append('to come: %s' % ', '.join('%s (step %d, %s)' % (
            e(ship.get('hullName') or ''), int(ship.get('step') or 0),
            CORP_SHIP_WAIT_WORDS.get(ship.get('reason'), 'waiting')) for ship in waiting))
    bad = any(ship.get('reason') in ('NO_FIT', 'FIT_REFUSED', 'FIT_WONT_ONLINE') for ship in waiting)
    return (' %s ' % MIDDOT).join(parts), bad


def corp_division_split(treasury):
    divisions = (treasury or {}).get('divisions') or []
    used = [division for division in divisions if float(division.get('balance') or 0) > 0]
    return used, len(divisions) - len(used)


def corp_master_wallet(corp):
    for division in ((corp or {}).get('treasury') or {}).get('divisions') or []:
        if int(division.get('number') or 0) == 1:
            return float(division.get('balance') or 0)
    return float(((corp or {}).get('recruitment') or {}).get('divisionBalance') or 0)


def corp_hire_warning(recruitment, application):
    # The affordability flag can be absent on an older server.
    if application.get('affordable') is not False:
        return None
    recruitment = recruitment or {}
    number = recruitment.get('divisionNumber')
    name = recruitment.get('divisionName') or 'Division %s' % number
    return ("The corp's %s (division %s) holds %s ISK; this hire costs %s ISK. Fund this division to hire." %
            (name, number, F(recruitment.get('divisionBalance')), F(application.get('cost'))))


class CorpHook(object):
    # carbonui signals refuse lambdas and hold only weak references, so callbacks go
    # through one of these, kept on the widget it serves.
    def __init__(self, func):
        self.func = func
        self.done = False

    def Call(self, *args):
        self.func(*args)


def make_corp_window(kit):
    # The Neocom button and the lazy load live in corpLoader.py (the login module); this file
    # only builds the window once the page chunk has been fetched.
    owner = kit['owner']
    say = kit['say']
    remote = kit['remote']
    text = t = kit['text']
    bar = kit['bar']
    l = kit['Clickable']
    import uthread
    import blue
    import carbonui
    from carbonui import uiconst as C
    TP = C.TOTOP; TL = C.TOLEFT; TA = C.TOALL; TR = C.TORIGHT; CLE = C.CENTERLEFT; CRE = C.CENTERRIGHT
    UD = C.UI_DISABLED; UP = C.UI_PICKCHILDREN
    from carbonui.uicore import uicore
    from carbonui.primitives.container import Container as c
    from carbonui.primitives.containerAutoSize import ContainerAutoSize
    CA = ContainerAutoSize
    from carbonui.primitives.frame import Frame
    from carbonui.primitives.sprite import Sprite
    from carbonui.control.window import Window
    from carbonui.control.scrollContainer import ScrollContainer
    from carbonui.control.slider import Slider
    from carbonui.control.combo import Combo
    from carbonui.control.singlelineedits.singleLineEditInteger import SingleLineEditInteger
    from carbonui.control.singlelineedits.singleLineEditText import SingleLineEditText
    from carbonui.control.contextMenu.menuData import MenuData
    from carbonui.control.contextMenu.contextMenu import ShowMenu
    from eve.client.script.ui.control.eveLabel import EveLabelMedium, EveLabelLarge

    # The class is the one corpLoader.py built at login, so the Neocom button and the window
    # share its id, caption, icon and size defaults.
    CorpWindow = corp_window_class()

    class MenuSource(object):
        def __init__(self, build, gone):
            self.build = build
            self.gone = gone

        @property
        def destroyed(self):
            return self.gone()

        def GetMenu(self):
            return self.build()


    # lu_ui.py, joined ahead of this file by server.js, holds the widget kit (themed from
    # theme.json). Bind its names here, before the in-file builders below: the base line's
    # page code keeps its own aliases, and the P2 layout blocks call the kit names.
    ui = make_widget_kit(kit)
    tone_hex = ui['tone_hex']
    tone_rgba = ui['tone_rgba']
    career_rgba = ui['career_rgba']
    caps = ui['caps']
    line_under = ui['line_under']
    stack = ui['stack']
    card = ui['card']
    pin = ui['pin']
    actions = ui['actions']
    link = ui['link']
    chip = ui['chip']
    square = ui['square']
    career_tag = ui['career_tag']
    row = ui['row']
    rest_cell = ui['rest_cell']
    pair = ui['pair']
    kpi = ui['kpi']
    Clickable = l  # the P2 layout blocks draw clickable rows by this name
    button = ui['button']
    button_row = ui['button_row']
    hint_box = ui['hint_box']
    empty = ui['empty']
    segmented = ui['segmented']
    switch = ui['switch']
    status_pill = ui['status_pill']
    ladder_glyph = ui['ladder_glyph']
    strip = ui['strip']
    column_chart = ui['column_chart']
    gauge = ui['gauge']
    disc = ui['disc']
    big_ladder = ui['big_ladder']

    def T(parent, value):
        holder = c(parent=parent, align=TA, padLeft=10, clipChildren=True, state=UD)
        t(holder, value, align=CLE, maxLines=1)
        return holder

    def B(parent, key, value=None):
        line = r(parent, 26)
        c(parent=line, align=TP, height=1, bgColor=CORP_LINE_RGBA, state=UD)
        t(line, d(key), align=CLE, maxLines=1)
        if value is not None:
            t(line, value, align=CRE, maxLines=1)
        return line

    def V(parent, caption, value, small=None, tone=None, align=C.TOLEFT_PROP, width=0.25, padLeft=0, padRight=6,
            height=48):
        box = c(parent=parent, align=align, width=width, height=height, padLeft=padLeft, padRight=padRight,
                        bgColor=CORP_CARD_RGBA, state=UD)
        Frame(parent=box, color=i(tone_rgba(tone), 0.35) if tone else CORP_LINE_RGBA, state=UD)
        t(box, u(caption), align=TP, padLeft=10, padTop=6, maxLines=1)
        shown = '<b>%s</b>' % value
        if tone:
            shown = m(tone_hex(tone), shown)
        if small:
            shown += '  ' + d(small)
        t(box, shown, EveLabelMedium, align=TP, padLeft=10, padTop=1, maxLines=1)
        return box

    def U(parent, entries, padTop=8, align=C.TOLEFT):
        holder = r(parent, 24, padTop=padTop)
        for entry in entries:
            j(holder, align=align, **entry)
        return holder

    def g(parent, value, padTop=8):
        holder = s(parent, padTop=padTop, bgColor=i(ACCENT_RGBA, 0.06))
        Frame(parent=holder, color=i(ACCENT_RGBA, 0.3), state=UD)
        t(holder, d(value), align=TP, padding=(10, 8, 10, 8))
        return holder

    def z(parent, title, sub):
        holder = s(parent, padTop=10, padBottom=10)
        t(holder, '<b>%s</b>' % e(title), EveLabelMedium, align=TP, padLeft=4)
        t(holder, d(sub), align=TP, padLeft=4, padTop=2)
        return holder

    def G(parent, options, current, on_pick, enabled=True, align=TL, padLeft=0, padRight=0):
        holder = c(parent=parent, align=align, width=10, height=24, padLeft=padLeft, padRight=padRight,
                           bgColor=CORP_FIELD_RGBA, state=UP)
        Frame(parent=holder, color=CORP_LINE2_RGBA, state=UD)
        total = 4
        for label, value in options:
            on = value == current
            clickable = enabled and not on
            attributes = dict(parent=holder, align=TL, width=10, padding=(2, 2, 0, 2),
                              bgColor=i(ACCENT_RGBA, 0.14) if on else (0.0, 0.0, 0.0, 0.0))
            if clickable:
                part = l(onClick=lambda value=value: on_pick(value), hoverColor=RA, **attributes)
            else:
                part = c(state=UD, **attributes)
            if on:
                Frame(parent=part, color=i(ACCENT_RGBA, 0.45), state=UD)
            color = CORP_ACCENT if on else (DIM if enabled else FAINT)
            label_widget = t(part, m(color, '<b>%s</b>' % e(label)), align=C.CENTER)
            part.width = label_widget.textwidth + 20
            total += part.width + 2
        holder.width = total
        return holder

    def W(parent, on, align=C.TORIGHT, padRight=8):
        return h(parent, 'On' if on else 'Off', tone='good' if on else 'off', align=align, padRight=padRight)

    # The base line's short names for the kit's builders (the kit block above binds
    # the long names; the helpers above and the pages call these).
    s = stack
    p = pin
    r = row
    u = caps
    X = line_under
    A = actions
    h = chip
    J = career_tag
    j = button
    Q = disc

    # P4: the migrated pages' block components live in the kit (lu_ui.py), so this file keeps
    # its size tripwire headroom; each layouts/<page>.main.json decides its page's blocks.
    page_env = {
        'C': C, 'text': t, 'Clickable': l, 'container': c, 'row': r, 'stack': s, 'pin': p,
        'actions': A, 'chip': h, 'card': card, 'button': j, 'switch': switch, 'link': link,
        'line_under': X, 'font': EveLabelMedium, 'font_large': EveLabelLarge, 'caps': u,
        'tone_hex': tone_hex, 'tone_rgba': tone_rgba, 'career_rgba': career_rgba,
        'raise_rgba': RA, 'Frame': Frame, 'frame': Frame, 'auto': CA, 'gauge': gauge, 'bar': bar, 'strip': strip,
        'career_tag': J, 'segmented_row': G, 'switch_word': W, 'actions_list': U, 'z': z, 'V': V,
        'column_chart': column_chart, 'g': g, 'Slider': Slider, 'B': B,
        # These two are defined below this dict in this function: the lambdas look them up
        # when a page block draws, after make_corp_window has returned.
        'type_name': lambda typeID: type_name(typeID),
        'location_text': lambda itemID: location_text(itemID)}
    LU_UI_PAGE_COMPONENTS.update(lu_ui_centers_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_recruitment_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_overview_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_settings_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_ladders_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_copying_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_finance_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_market_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_queue_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_miners_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_programs_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_production_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_members_components(page_env))
    LU_UI_PAGE_COMPONENTS.update(lu_ui_operations_components(page_env))

    # P2 of the UI framework request: layout files (lu_ui.py loads them). A page whose
    # layout is present is drawn from it; every other page, and any broken layout, keeps
    # drawing from this file.
    layouts = lu_ui_layouts()

    class CorpView(object):
        def __init__(self, o, window, layouts=None):
            self.o = self.controller = o
            self.window = window
            self.layouts = layouts or {}
            content = window.content
            self.head = c(parent=content, align=TP, height=CORP_HEAD_HEIGHT, state=UP)
            self.nav = c(parent=content, align=TL, width=CORP_NAV_WIDTH, bgColor=CORP_NAV_RGBA,
                                 state=UP)
            c(parent=content, align=TL, width=1, bgColor=CORP_LINE_RGBA, state=UD)
            self.main = c(parent=content, align=TA, padding=(16, 14, 16, 4), state=UP)
            content.isTabStop = True
            self.foot = None
            self.scrolls = {}
            self.positions = {}
            self.edits = []
            self.combos = []
            self.member_rows = None
            self.member_compact = False
            self.built_page = None

        def Gone(self):
            return self.window is None or self.window.destroyed

        @property
        def size_class(self):
            return self.o.size_class

        def Typing(self):
            try:
                focus = uicore.registry.GetFocus()
            except Exception:
                return False
            for edit in self.edits:
                hook = getattr(edit, 'lu_hook', None)
                if focus is edit and not edit.destroyed and not (hook is not None and hook.done):
                    return True
            return self.Choosing()

        def Choosing(self):
            for combo in self.combos:
                ref = None if combo.destroyed else getattr(combo, '_comboDropDown', None)
                menu = ref() if callable(ref) else ref
                if menu is not None and not getattr(menu, 'destroyed', False):
                    return True
            return False

        def Render(self, force=False):
            corp = self.o.corp
            needs = corp_needs(corp) if corp else []
            self.nav.width = CORP_NAV_WIDTHS.get(self.size_class, CORP_NAV_WIDTH)
            self.RenderHead(corp)
            self.RenderNav(corp, needs)
            if not force and self.Typing() and self.built_page == self.o.page:
                return
            self.RenderPage(corp, needs)

        def UpdateFoot(self):
            if self.foot is None or self.foot.destroyed:
                return
            at = self.o.fetched_at
            if self.o.busy:
                value = 'Working...'
            elif not at:
                value = 'Loading...'
            else:
                value = 'Updated %ds ago' % int(max(0, corp_time.time() - at))
            self.foot.text = f(value)


        def RenderHead(self, corp):
            self.head.Flush()
            c(parent=self.head, align=C.TOBOTTOM, height=1, bgColor=CORP_LINE_RGBA, state=UD)
            if corp is None:
                t(self.head, d(e(self.o.message or 'Loading...')), EveLabelMedium,
                     align=CLE, left=18)
                return
            logo = c(parent=self.head, align=TL, width=44, padding=(16, 11, 0, 11),
                             bgColor=(0.10, 0.30, 0.42, 1.0), state=UD)
            Frame(parent=logo, color=(1.0, 1.0, 1.0, 0.15), state=UD)
            t(logo, '<b>%s</b>' % e((corp.get('ticker') or '?')[:4]), EveLabelMedium, align=C.CENTER)
            home = corp.get('home')
            if home is None:
                where = m(BAD, 'no HQ station')
            elif home.get('hasOffice'):
                where = e(home.get('stationName'))
            else:
                where = m(BAD, '%s: no corp office' % e(home.get('stationName')))
            if self.size_class != 'large':
                names = c(parent=self.head, align=TA, padLeft=12, state=UD)
                t(names, '<b>%s</b>  %s' % (e(corp.get('name')), d('[%s]' % e(corp.get('ticker')))),
                     EveLabelLarge, align=TP, padTop=10, maxLines=1)
                figures = e(corp_head_line(corp, self.size_class))
                if home is None or not home.get('hasOffice'):
                    figures = '%s %s %s' % (where, MIDDOT, figures)
                t(names, d(figures), align=TP, padTop=1, maxLines=1)
                return
            for caption, value, small in reversed(corp_head_figures(corp)):
                self.HeadFigure(caption, value, small)
            names = c(parent=self.head, align=TA, padLeft=12, state=UD)
            t(names, '<b>%s</b>  %s' % (e(corp.get('name')), d('[%s]' % e(corp.get('ticker')))),
                 EveLabelLarge, align=TP, padTop=10, maxLines=1)
            role = m(CORP_ACCENT, 'You are CEO') if corp.get('isCEO') else 'Member: only the CEO changes things'
            t(names, d('%s  %s  %s' % (where, MIDDOT, role)), align=TP, padTop=1, maxLines=1)

        def HeadFigure(self, caption, value, small):
            holder = c(parent=self.head, align=TR, width=10, padding=(0, 12, 0, 12),
                               state=UD)
            c(parent=holder, align=TL, width=1, bgColor=CORP_LINE_RGBA, state=UD)
            body = c(parent=holder, align=TA, padLeft=14, state=UD)
            top = t(body, u(caption), align=C.TOPLEFT, top=0, maxLines=1)
            shown = '<b>%s</b>' % e(value)
            if small:
                shown += '  ' + d(e(small))
            line = t(body, shown, EveLabelMedium, align=C.TOPLEFT, top=16, maxLines=1)
            holder.width = max(top.textwidth, line.textwidth) + 14 + 1 + 14
            return holder

        def NavEntry(self, parent, key, label, badge, on, align=TP, side=0):
            rail = self.size_class == 'small'
            entry = l(parent=parent, align=align, height=30, padBottom=1, padLeft=0 if rail else side,
                              padRight=0 if rail else side,
                              bgColor=i(ACCENT_RGBA, 0.12) if on else (0.0, 0.0, 0.0, 0.0),
                              hoverColor=i(ACCENT_RGBA, 0.2) if on else RA,
                              onClick=lambda key=key: self.o.go(key))
            if on:
                c(parent=entry, align=TL, width=2, bgColor=ACCENT_RGBA, state=UD)
            if rail or badge:
                entry.hint = label + (' (%s)' % badge[0] if badge else '')
            if rail:
                icon = CORP_NAV_ICONS.get(key)
                if icon:
                    Sprite(parent=entry, align=C.CENTER, width=16, height=16, texturePath=icon,
                           color=ACCENT_RGBA if on else CORP_DIM_RGBA, state=UD)
                else:
                    t(entry, d(e(label[:2])), align=C.CENTER)
                if badge:
                    Q(entry, 7, CORP_BAD_RGBA if badge[1] == 'bad' else CORP_DIM_RGBA, left=28, top=5)
                return entry
            left = 12
            icon = CORP_NAV_ICONS.get(key)
            if icon:
                Sprite(parent=entry, align=CLE, left=12, width=15, height=15, texturePath=icon,
                       color=ACCENT_RGBA if on else CORP_DIM_RGBA, state=UD)
                left = 36
            attributes = {}
            if badge:
                count = badge[0].split(' ')[0]
                pill = h(entry, '<b>%s</b>' % count if badge[1] in ('bad', 'live') else count,
                            tone=badge[1] if badge[1] in ('live', 'bad') else None, align=CRE, height=18)
                pill.left = 8
                attributes['width'] = max(20, self.nav.width - 16 - left - pill.width - pill.left - 6)
            t(entry, ('<b>%s</b>' % label) if on else d(label), EveLabelMedium, align=CLE,
                 left=left, maxLines=1, **attributes)
            return entry

        def RenderNav(self, corp, needs):
            self.nav.Flush()
            badges = corp_nav_badges(corp, needs) if corp else {}
            page = self.o.page
            rail = self.size_class == 'small'
            top = s(self.nav, padding=(0, 6, 0, 0) if rail else (8, 6, 8, 0))
            for group, entries in corp_nav():
                if rail:
                    c(parent=top, align=TP, height=10, state=UD)
                else:
                    t(top, u(group), align=TP, padLeft=12, padTop=12, padBottom=4, maxLines=1)
                for key, label in entries:
                    self.NavEntry(top, key, label, badges.get(key), key == page)
            bottom = c(parent=self.nav, align=C.TOBOTTOM, height=30, state=UD)
            Q(bottom, 6, CORP_GOOD_RGBA if self.o.fetched_at else CORP_DIM_RGBA,
                 left=19 if rail else 18, top=12)
            if corp_command_enabled():
                command = l(parent=self.nav, align=C.TOBOTTOM, height=30, padLeft=0 if rail else 8,
                                    padRight=0 if rail else 8, hoverColor=RA,
                                    onClick=self.o.open_command)
                if rail:
                    command.hint = 'Open LU Command'
                    t(command, d(ARROW), EveLabelMedium, align=C.CENTER)
                else:
                    t(command, d('Open LU Command ' + ARROW), EveLabelMedium, align=CLE, left=12)
            self.NavEntry(self.nav, CORP_NAV_SETTINGS[0], CORP_NAV_SETTINGS[1], None,
                          CORP_NAV_SETTINGS[0] == page, align=C.TOBOTTOM, side=8)
            self.foot = None if rail else t(bottom, '', align=C.TOPLEFT, left=30, top=8)
            self.UpdateFoot()


        def O(self, name, **attributes):
            attributes.setdefault('parent', self.main)
            scroll = ScrollContainer(**attributes)
            self.scrolls[name] = scroll
            return scroll

        def Columns(self, left_share=0.55, top=None):
            parent = top or self.main
            if self.size_class != 'large':
                scroll = self.O('left', parent=parent, align=TA)
                return s(scroll), s(scroll)
            left = self.O('left', parent=parent, align=C.TOLEFT_PROP, width=left_share)
            right = self.O('right', parent=parent, align=TA, padLeft=14)
            return left, right

        def RenderPage(self, corp, needs):
            page = self.o.page
            for name, scroll in self.scrolls.items():
                if not scroll.destroyed:
                    self.positions[(self.built_page, name)] = scroll.GetPositionVertical()
            self.main.Flush()
            self.scrolls = {}
            self.edits = []
            self.combos = []
            self.member_rows = None
            self.member_compact = False
            self.built_page = page
            if corp is None:
                z(self.main, 'LU Corp', self.o.message or 'Loading...')
                return
            draw = {'overview': self.PageOverview, 'members': self.PageMembers, 'miners': self.PageMiners,
                    'centers': self.PageCenters, 'operations': self.PageOperations,
                    'production': self.PagePlans, 'queue': self.PageQueue, 'settings': self.PageSettings, 'ladders': self.PageLadders, 'recruitment': self.PageRecruitment, 'programs': self.PagePrograms,
                    'finance': self.PageFinance, 'market': self.PageMarket}.get(page, self.PageOverview)
            try:
                draw(corp, needs)
            except Exception as error:
                lu_report_error('LU Corp', 'draw ' + page)
                z(self.main, 'LU Corp', LU_ERROR_LINE)
                return
            for name, scroll in self.scrolls.items():
                position = self.positions.get((page, name))
                if position:
                    scroll.ScrollToVertical(position)

        def Missing(self, what):
            z(self.main, 'Not running', '%s is not running on this server.' % what)

        def Busy(self):
            return self.o.busy

        def Ceo(self, corp):
            return bool(corp.get('isCEO')) and not self.o.busy

        def N(self, parent, value, on_commit, minValue=0, maxValue=2000000000, width=120, unit='ISK',
                        enabled=True, align=TL, padRight=0, unset=False):
            unit_width = max(28, 7 * len(unit)) if unit else 0
            holder = c(parent=parent, align=align, width=width + (unit_width + 6 if unit else 0),
                               padRight=padRight, state=UP)
            if unit:
                t(holder, f(unit), align=TR, padLeft=6, padTop=6, width=unit_width, maxLines=1)
            start = int(round(float(value or 0)))

            def commit(*args, **kw):
                if hook.done or edit.destroyed:
                    return
                current = int(edit.GetValue() or 0)
                # An unset value shows 0: Enter on a typed 0 still commits it (focus loss does not).
                if current == start and not kw.get('force'):
                    return
                hook.done = True
                for held in (True, False):
                    for _ in range(250):
                        if self.Gone():
                            return
                        if held:
                            waiting = uicore.uilib.leftbtn or uicore.uilib.rightbtn
                        else:
                            waiting = self.o.busy
                        if not waiting:
                            break
                        blue.pyos.synchro.SleepWallclock(20)
                if self.Gone():
                    return
                on_commit(current)

            hook = CorpHook(commit)
            enter = CorpHook(lambda *args: commit(force=True)) if unset else hook
            edit = SingleLineEditInteger(parent=holder, align=CLE, width=width, setvalue=start,
                                         minValue=minValue, maxValue=maxValue, OnReturn=enter.Call,
                                         OnFocusLost=hook.Call)
            edit.lu_hook = hook
            edit.lu_enter = enter
            if not enabled:
                edit.Disable()
            self.edits.append(edit)
            return edit

        def K(self, parent, options, current, on_pick, width=170, enabled=True, align=TL, padLeft=0,
                   padRight=0):
            hook = CorpHook(lambda *args: on_pick(args[-1]))
            combo = Combo(parent=parent, align=align, width=width, options=options, select=current,
                          callback=hook.Call, padLeft=padLeft, padRight=padRight)
            combo.lu_hook = hook
            if not enabled:
                combo.Disable()
            self.combos.append(combo)
            return combo

        Picker = K

        def S(self, parent, title, sub=None, height=38):
            holder = r(parent, height)
            c(parent=holder, align=TP, height=1, bgColor=CORP_LINE_RGBA, state=UD)
            labels = c(parent=holder, align=TL, width=158, padRight=8, state=UD)
            t(labels, '<b>%s</b>' % e(title), align=TP, padTop=5 if sub else 11, maxLines=1)
            if sub:
                t(labels, f(e(sub)), align=TP, maxLines=1)
            return c(parent=holder, align=TA, padTop=6, padBottom=5, state=UP)


        def PageOverview(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/overview.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names; a missing or broken layout draws a plain read-only list.
            rows = corp_needs_by_area(corp, needs)
            scope = {'corp': corp, 'rows': rows, 'needs': needs}
            if self.DrawLayoutPage('overview.main', self.main, scope):
                return
            scroll = self.O('overview', parent=self.main, align=TA)
            body = card(scroll, 'Needs you', badge=(q(corp_area_count(rows), 'area'), 'bad') if rows else None)
            if not rows:
                z(body, 'Nothing needs you', 'Applications, claims and settings awaiting the CEO.')
            for entry in rows:
                t(body, '<b>%s</b>' % e(entry.get('title')), align=TP, padTop=6)
                if entry.get('sub'):
                    t(body, d(e(entry.get('sub'))), align=TP, padTop=2)
        def SlotBar(self, parent, used, size, rgba, align=TL):
            size = max(size, used)
            holder = c(parent=parent, align=align, width=max(1, size) * 13, state=UD)
            for index in range(size):
                c(parent=holder, align=CLE, left=index * 13, width=10, height=14,
                          bgColor=rgba if index < used else CORP_TRACK_RGBA, state=UD)
            return holder


        def PageMembers(self, corp, needs):
            members = corp.get('members') or []
            selected = self.o.selected_member()
            self.member_compact = selected is not None
            if selected is not None:
                if self.size_class != 'small':
                    side = c(parent=self.main, align=TL, width=230, padRight=14,
                                     state=UP)
                    toolbar = r(side, 28, padBottom=6)
                    self.MemberBack(toolbar, selected)
                    self.SearchBox(toolbar, 180)
                    self.member_rows = self.O('rows', parent=side, align=TA)
                    self.RenderMemberRows()
                else:
                    self.MemberBack(r(self.main, 26, padBottom=6), selected, ' Back to members')
                self.MemberDetail(self.main, corp, selected)
                return
            # P4e part A: the member list is drawn from layouts/members.list.json (blocks in
            # lu_ui_pages.py); this method binds the data. A missing or broken layout draws a
            # plain read-only list, without the search, career, group-by or sort controls.
            if self.DrawLayoutPage('members.list', self.main,
                                   {'corp': corp, 'members': members}):
                return
            self.PlanMembersPlain(corp, members)

        def PlanMembersPlain(self, corp, members):
            # The member list without a usable layout: the members as the compact lines the
            # member detail's side list uses, read only (no search, career, group-by or sort
            # controls). A row still opens its member: that is the list's one way on, and a
            # damaged layout must not trap the page.
            body = c(parent=self.main, align=TA, state=UP)
            if not members:
                z(body, 'No NPC members yet', 'Accept an applicant in Recruitment. Test seed: /corpmember add miner.')
                return
            rows = self.O('rows', parent=body, align=TA)
            self.member_rows = rows
            op_names = corp_op_names(corp)
            shown = [member for member in members
                     if corp_member_matches(member, self.o.career_filter, self.o.search)]
            if not shown:
                z(rows, 'Nobody matches', 'Clear the search or pick another career.')
                return
            for member in sorted(shown, key=lambda member: corp_member_sort_key(
                    member, self.o.member_sort, op_names)):
                self.MemberLine(rows, member, op_names)

        def PageMiners(self, corp, needs):
            # Owner 7 Dec: "Where my miners are". A page on the UI framework:
            # layouts/miners.main.json decides the blocks (components in lu_ui.py); this
            # method binds the data and keeps a plain fallback when the layout is
            # missing or broken (it draws the page's own code).
            members = [member for member in corp.get('members') or [] if member.get('careerRole') == 'miner']
            groups = lu_ui_miner_groups(corp)
            scope = {'corp': corp, 'members': members, 'groups': groups}
            if self.DrawLayoutPage('miners.main', self.main, scope):
                return
            scroll = self.O('miners', parent=self.main, align=TA)
            if not members:
                z(scroll, 'No miners yet', 'Accept an applicant in Recruitment.')
                return
            for group in groups:
                body = card(scroll, group['title'])
                for entry in group['members']:
                    for line in entry['lines']:
                        t(body, e(line), align=TP, padTop=2, maxLines=1)

        def SearchBox(self, parent, width):
            box = c(parent=parent, align=TL, width=width, padRight=8, state=UP)
            hook = CorpHook(lambda *args: self.o.set_search(search.GetValue()))
            search = SingleLineEditText(parent=box, align=CLE, width=width - 8, setvalue=self.o.search,
                                        OnChange=hook.Call)
            search.lu_hook = hook
            try:
                search.SetHintText('Search')
            except Exception:
                pass
            self.edits.append(search)

        def MemberBack(self, parent, member, words=''):
            widget = link(parent, CORP_BACK_MARK + words, lambda: self.o.pick_member(member.get('characterID')),
                          align=TL, padRight=10)
            widget.hint = 'Back to the full table'

        def MemberColumns(self):
            if self.size_class == 'small':
                return (('name', 'Member ' + MIDDOT + ' ship', 250), ('next', 'Next step', 84), ('doing', 'Doing', 0))
            columns = (('name', 'Member ' + MIDDOT + ' ship', 170), ('career', 'Career', 100), ('next', 'Next step', 84),
                       (None, 'Progress', 124), ('doing', 'Doing', 0))
            counts = corp_online_count((self.o.corp or {}).get('members'))
            if counts is None:
                return columns
            # Online hours (member schedules): a narrow column with the count of members online in its header.
            return columns[:4] + (('online', 'Online %d' % counts[0], 84),) + columns[4:]

        def RenderMemberRows(self):
            rows = self.member_rows
            corp = self.o.corp
            if rows is None or rows.destroyed or corp is None:
                return
            rows.Flush()
            op_names = corp_op_names(corp)
            career = None if self.member_compact else self.o.career_filter
            members = [member for member in corp.get('members') or []
                       if corp_member_matches(member, career, self.o.search)]
            if not members:
                z(rows, 'Nobody matches', 'Clear the search.' if self.member_compact
                      else 'Clear the search or pick another career.')
                return
            widths = dict((key or label, width) for key, label, width in self.MemberColumns())
            groups = corp_member_groups(corp, members, self.o.member_group, self.o.member_sort)
            if self.member_compact:
                for group in groups:
                    if group.get('title'):
                        head = r(rows, 24, padTop=6)
                        t(head, u(group['title']), align=TL, padLeft=8, padTop=5, maxLines=1)
                        p(head, lambda box, count=len(group['members']): h(box, str(count), height=16,
                                                                                 align=CLE), padLeft=6)
                    for member in group['members']:
                        self.MemberLine(rows, member, op_names)
                return
            for group in groups:
                is_open = self.o.group_is_open(group)
                if group.get('title'):
                    self.MemberGroupHead(rows, group, is_open)
                if is_open:
                    for member in group['members']:
                        self.MemberRow(rows, member, op_names, widths)

        def MemberGroupHead(self, parent, group, is_open):
            o = self.o
            names = group['members']
            holder = c(parent=parent, align=TP, height=30 if is_open else 46, padTop=10,
                               state=UP)
            if group.get('link'):
                label, target = group['link']
                A(holder, [dict(label=label, func=o.go, args=(target,))], padRight=8)
            line = l(parent=holder, align=TA, hoverColor=RA,
                             onClick=lambda: o.toggle_group(group['key'], is_open))
            X(line)
            top = c(parent=line, align=TP, height=22, state=UD)
            t(top, f(CORP_OPEN_MARK if is_open else CORP_CLOSED_MARK), align=TL, padLeft=10, padTop=3)
            t(top, '<b>%s</b>' % e(group['title']), align=TL, padLeft=8, padTop=3)
            p(top, lambda box: h(box, str(len(names)), height=16, align=CLE), padLeft=8)
            if group.get('sub'):
                t(top, f(e(group['sub'])), align=TL, padLeft=10, padTop=4, maxLines=1)
            if not is_open:
                shown = ', '.join(e(member.get('name')) for member in names)
                t(line, d(shown), align=TP, padLeft=28, padTop=2, maxLines=1)

        def MemberRow(self, parent, member, op_names, widths):
            characterID = member.get('characterID')
            chosen = characterID == self.o.selected
            role = member.get('careerRole')
            rgba = career_rgba(role)
            line = l(parent=parent, align=TP, height=38,
                             bgColor=i(ACCENT_RGBA, 0.08) if chosen else (0.0, 0.0, 0.0, 0.0),
                             hoverColor=RA, onClick=lambda: self.o.pick_member(characterID))
            X(line)
            if chosen:
                c(parent=line, align=TL, width=2, bgColor=ACCENT_RGBA, state=UD)
            who = c(parent=line, align=TL, width=widths['name'], padLeft=10, state=UD)
            top = c(parent=who, align=TP, height=16, padTop=4, state=UD)
            t(top, '<b>%s</b>' % e(member.get('name')), align=TL, maxLines=1)
            if member.get('tier') == 'veteran':
                p(top, lambda holder: h(holder, 'Vet', tone='good', height=14, align=CLE), padLeft=6)
            if member.get('warnings'):
                p(top, lambda holder: h(holder, '!', tone='bad', height=14, align=CLE), padLeft=6)
            online = corp_member_online(member)
            if online and 'online' not in widths and online[0] != 'online':
                # Narrow table: no Online column, so only a member that is not simply online is marked.
                p(top, lambda holder: h(holder, 'Break' if online[0] == 'break' else 'Offline', tone=online[2] or 'off',
                                             height=14, align=CLE), padLeft=6)
            skills = member.get('skills') or {}
            target = skills.get('nextRung')
            if 'career' not in widths:
                parts = [corp_ship_name(member), CORP_CAREER_SHORT.get(role) or member.get('careerTitle') or role]
                if target and target.get('remainingSeconds'):
                    parts.append(corp_duration(target.get('remainingSeconds')))
                t(who, f(e((' %s ' % MIDDOT).join(part for part in parts if part))), align=TP,
                     padTop=2, maxLines=1)
            else:
                t(who, f(e(corp_ship_name(member))), align=TP, padTop=2, maxLines=1)
                cell = c(parent=line, align=TL, width=widths['career'], padLeft=10, clipChildren=True,
                                 state=UD)
                label = CORP_CAREER_SHORT.get(role) or member.get('careerTitle') or role
                if member.get('subTitle'):
                    J(cell, role, label, align=TP, height=16, padTop=4)
                    t(cell, f(e(member.get('subTitle'))), align=TP, padLeft=14, padTop=2,
                         maxLines=1)
                else:
                    J(cell, role, label)
            cell = c(parent=line, align=TL, width=widths['next'], padLeft=10,
                             state=UD)
            progress = None
            if 'Progress' in widths:
                progress = c(parent=line, align=TL, width=widths['Progress'], padLeft=10,
                                     state=UD)
            if target:
                if target.get('step'):
                    t(cell, '<b>Step %d</b>' % corp_step_number(target), align=TP, padTop=5, maxLines=1)
                    t(cell, f(e(target.get('hullName') or corp_step_name(target))), align=TP,
                         padTop=1, maxLines=1)
                else:
                    t(cell, e(target.get('label')), align=TP, padTop=11, maxLines=1)
                if progress is not None:
                    bar(progress, max(0.02, float(target.get('progress') or 0)), rgba, height=5, align=CLE,
                        width=60)
                    t(progress, f(corp_duration(target.get('remainingSeconds'))), align=CLE, left=68)
            elif not skills.get('ladder'):
                t(cell, d('No ladder'), align=CLE)
            else:
                t(cell, m(GOOD, 'Top of ladder'), align=CLE)
            if 'online' in widths:
                cell = c(parent=line, align=TL, width=widths['online'], padLeft=10, state=UD)
                online = corp_member_online(member)
                if online and online[2]:
                    h(cell, online[1] if online[0] == 'online' else 'Break', tone=online[2], align=CLE)
                elif online:
                    t(cell, d(online[1]), align=CLE)
            cell = c(parent=line, align=TA, padLeft=10, state=UP)
            key, _, short, tone = corp_doing(member, op_names)
            if tone:
                h(cell, e(short), tone=tone, align=CLE)
            else:
                t(cell, d(e(short)), align=CLE)

        def MemberLine(self, parent, member, op_names):
            characterID = member.get('characterID')
            chosen = characterID == self.o.selected
            line = l(parent=parent, align=TP, height=28,
                             bgColor=i(ACCENT_RGBA, 0.1) if chosen else (0.0, 0.0, 0.0, 0.0),
                             hoverColor=RA, onClick=lambda: self.o.pick_member(characterID))
            X(line)
            if chosen:
                c(parent=line, align=TL, width=2, bgColor=ACCENT_RGBA, state=UD)
            square(line, career_rgba(member.get('careerRole')), padRight=8).padLeft = 8
            online = corp_member_online(member)
            shown = corp_doing(member, op_names)[2]
            if online and online[0] != 'online':
                shown = 'on break' if online[0] == 'break' else 'offline'
            t(line, f(e(shown)), align=TR, padRight=8, padTop=7)
            if member.get('warnings'):
                p(line, lambda holder: h(holder, '!', tone='bad', height=14, align=CLE),
                    align=TR, padRight=6)
            name = e(member.get('name'))
            t(line, '<b>%s</b>' % name if chosen else name, align=TA, padTop=7, maxLines=1)

        def MemberDetail(self, parent, corp, member):
            o = self.o
            role = member.get('careerRole')
            rgba = career_rgba(role)
            box = c(parent=parent, align=TA, state=UP)
            head = r(box, 46, padBottom=10)
            avatar = c(parent=head, align=TL, width=44, padTop=1, padBottom=1,
                               bgColor=(rgba[0] * 0.3, rgba[1] * 0.3, rgba[2] * 0.3, 1.0), state=UD)
            Frame(parent=avatar, color=i(rgba, 0.5), state=UD)
            t(avatar, '<b>%s</b>' % corp_initials(member.get('name')), EveLabelMedium, align=C.CENTER)
            figures = corp_member_figures(corp, member)
            # Under the name at every size (beside it six boxes fill the header); two rows where it is narrowest.
            n = 3 if self.size_class != 'large' else len(figures)
            for k in range(0, len(figures), n):
                line = r(box, 46, padBottom=10 if k + n >= len(figures) else 6)
                for caption, value, tone in figures[k:k + n]:
                    V(line, caption, value, tone=tone, width=1.0 / n, height=46)
            names = c(parent=head, align=TA, padLeft=12, state=UD)
            t(names, '<b>%s</b>' % e(member.get('name')), EveLabelLarge, align=TP, maxLines=1)
            sub = r(names, 18, padTop=3)
            J(sub, role, member.get('careerTitle') or role or '?', padRight=8)
            if member.get('atWalletCap'):
                h(sub, 'At cap: pay held', tone='warn', padRight=8)
            t(sub, d(corp_member_line(member)), align=TA, padTop=2, maxLines=1)
            tabs = r(box, 30)
            X(tabs)
            for key, label in CORP_MEMBER_TABS:
                on = key == o.member_tab
                tab = l(parent=tabs, align=TL, width=10, hoverColor=RA,
                                onClick=lambda key=key: o.set_member_tab(key))
                tab.width = t(tab, '<b>%s</b>' % e(label) if on else d(e(label)),
                                 align=C.CENTER).textwidth + 24
                if on:
                    c(parent=tab, align=C.TOBOTTOM, height=2, bgColor=ACCENT_RGBA, state=UD)
            body = c(parent=box, align=TA, padTop=12, state=UP)
            # P4e parts A and B: the detail tabs draw from layouts/members.<tab>.json (blocks
            # in lu_ui_pages.py); a missing or broken layout draws the tab's plain read-only
            # text. The header, the avatar and the tab strip above stay this file's. The
            # Summary tab's Career change control presses SetMemberRole: the layout block
            # draws it through SummaryAttention exactly as before; the plain text has none.
            tab_layout = {'fits': 'members.fits', 'skills': 'members.skills',
                          'work': 'members.work', 'history': 'members.history',
                          'summary': 'members.summary'}.get(o.member_tab)
            if tab_layout is not None and self.DrawLayoutPage(
                    tab_layout, body, {'corp': corp, 'member': member}):
                return
            draw = {'fits': self.MemberFits, 'skills': self.MemberSkillsPlain,
                    'work': self.MemberWorkPlain,
                    'history': self.MemberHistoryPlain}.get(o.member_tab, self.MemberSummaryPlain)
            draw(body, corp, member, rgba)

        def MemberSummaryPlain(self, body, corp, member, rgba):
            # The Summary tab without a usable layout: the same cards, read only - no Career
            # change control, and the operation's name is plain text, not a link.
            left, right = self.Columns(0.5, top=body)
            self.SummaryLadder(left, member, rgba)
            self.SummaryAttention(left, corp, member, controls=False)
            self.MemberNow(right, corp, member, plain=True)
            stats = self.o.want_stats(member.get('characterID'))
            if corp_member_online(member):
                self.MemberHours(right, member, stats)
            self.SummaryEarned(right, member, rgba, stats)

        def SummaryLadder(self, parent, member, rgba):
            # The Summary tab's Career ladder card (the next step, the training line, the
            # second ships); the layout block members_summary_ladder and the plain fallback both draw it.
            skills = member.get('skills') or {}
            target = skills.get('nextRung')
            box = card(parent, 'Career ladder')
            if target:
                remaining = target.get('remainingSeconds')
                shown = 'Step %d' % corp_step_number(target) if target.get('step') else e(target.get('label'))
                t(box.lu_head, f('%s in %s' % (shown, corp_duration(remaining)) if remaining is not None
                                        else '%s: a skill no plan lists' % shown), align=TR, padTop=4)
            big_ladder(box, skills, rgba, member)
            next_line = corp_next_step_text(target)
            if next_line:
                t(box, f(next_line), align=TP, padTop=2)
            current = skills.get('training')
            if current:
                B(box, 'Training', '%s %s %s %s SP/h' % (e(current.get('name')), corp_level(current.get('level')),
                                                           MIDDOT, '{:,}'.format(int(current.get('spPerHour') or 0))))
            if target:
                B(box, 'Left for %s' % (('step %d' % corp_step_number(target)) if target.get('step')
                                           else e(target.get('label'))),
                     q(corp_requirement_counts(target)[1], 'skill'))
            elif skills.get('ladder'):
                t(box, m(GOOD, 'Top of the ladder. Nothing left to train.'), align=TP, padTop=6)
            self.SecondShips(box, member, rgba)

        def SummaryAttention(self, parent, corp, member, controls=True):
            # The Needs attention card. The CEO's Career row (the combo and the Change button,
            # which presses SetMemberRole through o.set_role) draws only when controls is on.
            box = card(parent, 'Needs attention')
            warnings = member.get('warnings') or []
            for warning in warnings:
                t(box, m(BAD, '! ' + e(warning.get('message') or '')), align=TP, padTop=2)
            if not warnings:
                line = r(box, 20)
                p(line, lambda holder: h(holder, 'nothing', tone='good', align=CLE), padRight=8)
                t(line, d('Ship, fit and skills are fine.'), align=TA, padTop=3, maxLines=1)
            if controls and corp.get('isCEO'):
                ceo = self.Ceo(corp)
                t(box, u('Career'), align=TP, padTop=12)
                line = r(box, 30, padTop=4)
                characterID = member.get('characterID')
                role = member.get('careerRole')
                choice = self.o.role_choice.get(characterID, role)
                options = [(e(corp_career_title(corp, career)), career) for career in CORP_CAREERS]
                j(line, 'Change', self.o.set_role, args=(characterID, choice),
                       enabled=ceo and choice != role, align=TR, padRight=0)
                self.K(line, options, choice, lambda value: self.o.choose_role(characterID, value),
                            width=180, enabled=ceo, align=TA, padRight=8)

        def SummaryEarned(self, parent, member, rgba, stats):
            # The Earned per day card (a 7-day column chart from the member detail's stats).
            box = card(parent, 'Earned per day, last 7 days')
            series = corp_day_series(stats)
            if stats is None:
                t(box, d('Reading...'), align=TP)
            elif any(value for _, value in series):
                column_chart(box, series, rgba, height=96)
            else:
                t(box, d('Nothing earned in these 7 days.'), align=TP)
            self.RecordedFrom(box, stats)

        def MemberHours(self, parent, member, stats):
            # Online hours (member schedules): the play style, usual hours and today's plan, UTC. Drawn only when
            # the server sends schedules; the plan comes with the member detail read.
            plan = (stats or {}).get('schedule')
            if stats is not None and not plan:
                return
            box = card(parent, 'Online hours (EVE time)')
            if stats is None:
                t(box, d('Reading...'), align=TP)
                return
            now_ms = corp_time.time() * 1000.0
            style = CORP_POOL_WORDS.get(plan.get('pool'), plan.get('pool') or '?')
            span = plan.get('poolRange') or {}
            if span:
                style += ' (%d-%d h a day)' % (span.get('minHours') or 0, span.get('maxHours') or 0)
            B(box, 'Play style', e(style))
            usual = corp_usual_text(plan.get('usual'))
            if usual:
                B(box, 'Usually online', e(usual))
            if plan.get('dayOff'):
                B(box, 'Today', 'Day off')
            else:
                B(box, 'Today', e(corp_hours_text(plan.get('sessions')) or 'no session'))
                if plan.get('breaks'):
                    B(box, 'Breaks', e(corp_breaks_text(plan.get('breaks'))))
            # The plan was read when the page opened; the state shown in the list is current.
            live = member.get('schedule') or {}
            change = corp_next_change_text(dict(plan, state=live.get('state', plan.get('state')),
                                                late=live.get('late', plan.get('late'))), now_ms)
            if change:
                B(box, change[0], e(change[1]))

        def MemberNow(self, parent, corp, member, plain=False):
            box = card(parent, 'Right now')
            key, words, _, tone = corp_doing(member, corp_op_names(corp))
            line = B(box, 'Doing')
            p(line, lambda holder: h(holder, e(words), tone=tone, align=CLE), align=TR)
            online = corp_member_online(member)
            if online:
                line = B(box, 'Online')
                if online[2]:
                    p(line, lambda holder: h(holder, online[1], tone=online[2], align=CLE), align=TR)
                else:
                    t(line, d(online[1]), align=CRE)
            op = member.get('op') or {}
            if op.get('opID'):
                line = B(box, 'Operation')
                if plain:
                    t(line, e(corp_op_names(corp).get(op['opID']) or 'an op'), align=TR)
                else:
                    link(line, e(corp_op_names(corp).get(op['opID']) or 'an op'),
                         lambda opID=op['opID']: self.o.show_op_page(opID), align=TR)
            base = corp_member_base_line(member)
            if base:
                B(box, 'Base')
                t(box, m(WARN, e(base[0])) if base[1] == 'warn' else e(base[0]), align=TP,
                     padBottom=4)
            idle = member.get('idle') or {}
            last = idle.get('lastWindow') or {}
            paid = corp_member_paid(corp, member.get('characterID'))
            parts = []
            if last.get('gross') is not None:
                parts.append('%s ISK' % F(last.get('gross')))
            if paid.get('lastWindowSecondsAgo') is not None:
                parts.append(corp_ago(paid['lastWindowSecondsAgo']))
            if parts:
                B(box, 'Last window', (' %s ' % MIDDOT).join(parts))
            if last.get('systemName'):
                B(box, 'Last window in', e(last['systemName']))
            if idle.get('nextWindowInSeconds') is not None:
                B(box, 'Next window', corp_duration(idle['nextWindowInSeconds']))

        def MemberSkillsPlain(self, body, corp, member, rgba):
            # The Skills tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('detail', parent=body, align=TA)
            skills = member.get('skills') or {}
            target = skills.get('nextRung')
            if target:
                self.TrainingCard(scroll, skills, target, rgba)
                t(scroll, u('Needed for the %s' % (target.get('label') or 'next step')), align=TP,
                  padTop=12)
                for name, need, have in corp_skill_rows(target):
                    t(scroll, '%s %s  %s' % (e(name), corp_level(need),
                                             'trained' if have >= need
                                             else d('has %s' % corp_level(have))),
                      align=TP, padLeft=14, padTop=2, maxLines=1)
            elif skills.get('ladder'):
                t(scroll, m(GOOD, 'Top of the ladder. Nothing left to train.'), align=TP)
            else:
                z(scroll, 'No ladder', "Build this career's ladder on the Ladders page.")
            if skills.get('ladder'):
                t(scroll, u('Ladder'), align=TP, padTop=12)
                for index, rung in enumerate(skills.get('ladder') or []):
                    t(scroll, '%d %s %s%s' % (corp_step_number(rung, index), MIDDOT,
                                              e(rung.get('label') or ''),
                                              '  trained' if rung.get('met') else ''),
                      align=TP, padLeft=14, padTop=2, maxLines=1)
            t(scroll, f('Only ladder skills are shown.'), align=TP, padTop=4)

        def MemberFits(self, body, corp, member, rgba):
            # The Fits & ships tab without a usable layout: the same fits and ships text, read
            # only (no ladder/all toggle, no fit rows to click, no online check chip). The
            # layout version is the page's normal look; this is the fallback.
            o = self.o
            left, right = self.Columns(0.62, top=body)
            box = card(left, 'Corp fits for this member')
            o.want_fits(member.get('characterID'))
            fits = o.fits
            if fits is None:
                t(box, d(e(o.fits_message or 'Reading the fits...')), align=TP)
            elif not fits:
                t(box, d('This career has no steps with a fit yet.'), align=TP, padTop=6)
            else:
                note = corp_cap_note(member)
                if note:
                    t(box, f(e(note)), align=TP, padTop=6)
                for fit in fits:
                    words, tone = corp_fit_state(fit)
                    missing = corp_fit_missing(fit)
                    t(box, '<b>%s</b>  %s  %s%s' % (
                        e(fit.get('fit') or fit.get('label') or '?'), e(fit.get('hull') or '-'),
                        e(words), '  ' + d(e(missing)) if missing else ''),
                      align=TP, padTop=4, maxLines=1)
                chosen = None
                for fit in fits:
                    if fit.get('rungID') == o.fit_open or (o.fit_open is None and chosen is None
                                                           and fit.get('state') == 'flying'):
                        chosen = fit
                        break
                chosen = chosen or fits[0]
                t(box, u('Selected fit: %s (%s)' % (chosen.get('fit') or chosen.get('label') or '?',
                                                     chosen.get('hull') or 'no hull')),
                  align=TP, padTop=12)
                t(box, f('  '.join(e(name) for name in chosen.get('modules') or ['no modules'])),
                  align=TP, padTop=4)
            self.MemberShipsCard(right, corp, member)

        def FitLine(self, parent, fit, columns, on):
            line = l(parent=parent, align=TP, height=30, hoverColor=RA,
                             bgColor=i(ACCENT_RGBA, 0.08) if on else (0.0, 0.0, 0.0, 0.0),
                             onClick=lambda: self.o.open_fit(fit.get('rungID')))
            X(line)
            words, tone = corp_fit_state(fit)
            name = '<b>%s</b>' % e(fit.get('fit') or fit.get('label') or '?')
            if fit.get('setsCap'):
                # In place of the branch words: the column has no room for both.
                name += ' ' + m(CORP_ACCENT, '<b>CAP</b>')
            elif fit.get('branch') or fit.get('other'):
                name += ' ' + f('branch' if fit.get('branch') else 'other career')
            values = [name, e(fit.get('hull') or '-'), None, d(e(corp_fit_missing(fit)))]
            for (label, width), value in zip(columns, values):
                cell = c(parent=line, align=TL if width else TA, width=width, padLeft=6,
                                 state=UD)
                if value is None:
                    h(cell, e(words), tone=tone, align=CLE)
                else:
                    t(cell, f(value) if fit.get('other') else value, align=CLE, maxLines=1)

        def MemberShipsCard(self, parent, corp, member):
            box = card(parent, 'Ships')
            self.MemberShips(box, corp, member, self.Ceo(corp))
            name = (member.get('shipOrder') or member.get('nextShip') or {}).get('name')
            for goal in ((corp.get('plans') or {}).get('stockpile') or {}).get('goals') or []:
                if name and (goal.get('name') or '').endswith(name):
                    B(box, 'Spare %s' % e(name), '%d / %d' % (int(goal.get('have') or 0),
                                                                     int(goal.get('quantity') or 0)))
            box = card(parent, 'Losses', padTop=12)
            claims = corp_member_claims(corp, member.get('characterID'))
            B(box, 'Ships lost', str(int(member.get('lossCount') or 0)))
            paid = sum(float(claim.get('amount') or 0) for claim in claims if claim.get('status') == 'paid')
            B(box, 'SRP paid, recent claims', F(paid))
            for claim in claims:
                t(box, '%s  %s' % (d(e(claim.get('hullName') or 'lost hull')), corp_claim_lines(claim)[1]),
                     align=TP, padTop=2, maxLines=1)
            debt = member.get('debt') or {}
            if debt.get('bought') or float(debt.get('owed') or 0) > 0 or float(debt.get('supplies7d') or 0) > 0:
                box = card(parent, 'Bought from the corp', padTop=12)
                B(box, 'Owes', F(debt.get('owed')))
                B(box, 'Written off', F(debt.get('writtenOff')))
                B(box, 'Paid back, 7 days', F(debt.get('repaid7d')))
                B(box, 'Supplies, 7 days', F(debt.get('supplies7d')))
                for buy in debt.get('bought') or []:
                    for n, line in enumerate(corp_bought_lines(buy)):
                        t(box, d(e(line)), align=TP, padTop=(6 if n == 0 else 1), maxLines=1)

        def MemberWorkPlain(self, body, corp, member, rgba):
            # The Work tab without a usable layout: the same text, read only, no controls.
            o = self.o
            scroll = self.O('detail', parent=body, align=TA)
            characterID = member.get('characterID')
            paid = corp_member_paid(corp, characterID)
            t(scroll, u('Earning'), align=TP, padTop=8)
            t(scroll, 'Windows  %s' % str(int(paid.get('windows') or 0)), align=TP, padLeft=14,
              padTop=2)
            t(scroll, 'Earned  %s' % F(paid.get('gross')), align=TP, padLeft=14, padTop=2)
            windows = corp_member_windows(corp, characterID)
            systems = []
            for entry in windows:
                name = location_text(entry.get('systemID'))
                if name and name not in systems:
                    systems.append(name)
            if windows:
                t(scroll, 'Where, last %s  %s' % (q(len(windows), 'window'),
                                                  e(', '.join(systems) or '?')),
                  align=TP, padTop=2, maxLines=1)
            # Owner 7 Dec: the same three "where my miners are" lines as the Miners page.
            # Only a mining window names a mining site (a ratting window has no site).
            last = (member.get('idle') or {}).get('lastWindow') or {}
            if last.get('activity') == 'mining':
                t(scroll, u('Mining site'), align=TP, padTop=8)
                for line in lu_ui_miner_lines(member):
                    t(scroll, e(line), align=TP, padLeft=14, padTop=2, maxLines=1)
            rank = corp_member_rank(corp, member)
            if rank and paid.get('gross'):
                t(scroll, 'Rank in %s by earned  %d of %d' % (
                    e(member.get('careerTitle') or 'career'), rank[0], rank[1]), align=TP,
                  padTop=2)
            t(scroll, u('Recorded work'), align=TP, padTop=12)
            stats = o.want_stats(characterID)
            self.PlanetsCard(scroll, (stats or {}).get('pi'))
            if stats is None:
                t(scroll, d('Reading...'), align=TP)
                return
            sections = corp_work_sections(stats.get('totals'))
            for title, lines, types in sections:
                t(scroll, u(title), align=TP, padTop=8)
                for words, value in lines:
                    t(scroll, '%s  %s' % (e(words), value), align=TP, padLeft=14, padTop=2,
                      maxLines=1)
                for typeID, count in sorted((types or {}).items(), key=lambda entry: -entry[1])[:12]:
                    t(scroll, '%s  %s' % (e(type_name(typeID)), '{:,}'.format(int(count))),
                      align=TP, padLeft=14, padTop=2, maxLines=1)
            if not sections:
                t(scroll, d('No work recorded in this range.'), align=TP)
            self.RecordedFrom(scroll, stats)

        def PlanetsCard(self, scroll, pi):
            if not pi or not isinstance(pi, dict):
                return
            box = card(scroll, 'Planets')
            planets = [planet for planet in pi.get('planets') or [] if isinstance(planet, dict)]
            words = [e(pi['ship'])] if pi.get('ship') else ['No PI ship']
            if pi.get('trip'):
                words.append(e(pi['trip']))
            try:
                waiting = int(pi.get('waiting') or 0)
            except (TypeError, ValueError):
                waiting = 0
            if waiting:
                words.append('%d due' % waiting)
            B(box, 'PI ship', ', '.join(words))
            if not planets:
                t(box, d('No planet picked yet.'), align=TP, padTop=2)
            now_ms = int(corp_time.time() * 1000)
            for planet in planets:
                head, due, last = corp_planet_lines(planet, now_ms, e(type_name(planet.get('product'))))
                B(box, e(planet.get('name') or '?'), due)
                t(box, f('%s %s %s' % (head, MIDDOT, last)), align=TP, padTop=0, maxLines=1)

        def MemberHistoryPlain(self, body, corp, member, rgba):
            # The History tab without a usable layout: the same text, read only, no controls.
            o = self.o
            scroll = self.O('detail', parent=body, align=TA)
            stats = o.want_stats(member.get('characterID'))
            self.RecordedFrom(scroll, stats)
            events = (stats or {}).get('events') or []
            if events:
                box = card(scroll, padTop=8)
                for caption, event in corp_event_days(events):
                    if caption:
                        t(box, u(caption), align=TP, padTop=8)
                    words = e(event.get('text') or '')
                    if event.get('isk'):
                        words += '  ' + d('%s ISK' % F(event['isk']))
                    t(box, '%s  %s' % (corp_clock(event.get('t')), words), align=TP, padTop=2,
                      maxLines=1)
                offset = int(stats.get('offset') or 0)
                count = int(stats.get('eventCount') or 0)
                if offset + len(events) < count:
                    t(scroll, d('%d older events.' % (count - offset - len(events))), align=TP,
                      padTop=2)
                return
            if stats is not None and o.history_kind != 'all':
                t(scroll, d('Nothing of this kind recorded yet.'), align=TP)
                return
            box = card(scroll, padTop=8)
            windows = corp_member_windows(corp, member.get('characterID'))
            for hour, count, gross, systems, activities in corp_hour_rollup(windows):
                where = ', '.join(name for name in (location_text(systemID) for systemID in systems) if name)
                what = ', '.join(CORP_ACTIVITY_SHORT.get(activity, activity).lower() for activity in activities)
                t(box, '%s %s  %s%s %s %s ISK%s' % (
                    corp_day(hour), corp_clock(hour), q(count, 'window'),
                    (' (%s)' % e(what)) if what else '', MIDDOT, F(gross),
                    (' %s %s' % (MIDDOT, e(where))) if where else ''), align=TP, padTop=2,
                  maxLines=1)
            for claim in corp_member_claims(corp, member.get('characterID')):
                t(box, 'Lost %s  %s' % (e(claim.get('hullName') or 'a hull'),
                                        corp_claim_lines(claim)[1]), align=TP, padTop=2, maxLines=1)
            if member.get('joinedAtMs'):
                t(box, '%s %s  Joined the corp' % (corp_day(member['joinedAtMs']),
                                                   corp_clock(member['joinedAtMs'])), align=TP,
                  padTop=2)

        def RecordedFrom(self, parent, stats):
            if stats is not None:
                since = stats.get('since')
                t(parent, f('Recorded from %s.' % corp_day(since) if since else CORP_NOT_RECORDED),
                     align=TP, padTop=6)

        def SecondShips(self, parent, member, rgba):
            for branch in member.get('branches') or []:
                rungs = branch.get('ladder') or []
                if not rungs:
                    continue
                pending = [rung for rung in rungs if not rung.get('met')]
                skills = {'ladder': rungs, 'nextRung': pending[0] if pending else None}
                line = r(parent, 18, padTop=8)
                note, bad = corp_branch_text(branch)
                if branch.get('variants'):
                    title = '<b>%s ships</b>' % e(branch.get('word') or '')
                else:
                    title = '<b>Second ship: %s</b>' % e(branch.get('word') or branch.get('branchID'))
                t(line, title, align=TL, padTop=1, maxLines=1)
                p(line, lambda holder, skills=skills, branch=branch: ladder_glyph(
                    holder, skills, rgba, member={'flyingRungID': branch.get('ownedRungID')}), padLeft=8)
                t(parent, m(BAD, note) if bad else f(note), align=TP, padTop=1)

        def TrainingCard(self, parent, skills, target, rgba):
            body = card(parent, rgba=C2, padTop=10, padBottom=0)
            current = skills.get('training')
            head = r(body, 16)
            if current:
                t(head, 'Training <b>%s %s</b>' % (e(current.get('name')), corp_level(current.get('level'))),
                     align=TA, maxLines=1)
                rate = r(body, 14, padTop=1)
                t(rate, f('%s SP/h' % '{:,}'.format(int(current.get('spPerHour') or 0))), align=TR)
            else:
                t(head, d('Not training'), align=TA)
            bar(body, max(0.01, float(target.get('progress') or 0)), rgba, height=6, align=TP, padTop=7,
                padBottom=6)
            met, missing = corp_requirement_counts(target)
            if missing == 0:
                summary = 'Every skill for the %s is trained.' % e(target.get('label'))
            elif missing == 1:
                summary = 'Only skill left for the %s. The other %d are trained.' % (e(target.get('label')), met)
            else:
                summary = '%d skills left for the %s; %d trained.' % (missing, e(target.get('label')), met)
            t(body, f(summary), align=TP)
            lines = corp_missing_requirements(target)
            if missing > 1:
                for value in lines[:6]:
                    t(body, f(value), align=TP, padTop=1)
                if len(lines) > 6:
                    t(body, f('and %d more' % (len(lines) - 6)), align=TP, padTop=1)

        def MemberShips(self, parent, corp, member, ceo):
            characterID = member.get('characterID')
            docked = (member.get('state') or 'docked') == 'docked'
            hangar = member.get('hangar') or []
            if not hangar:
                t(parent, d('No hull in the hangar.'), align=TP, padTop=6)
            for hull in hangar:
                line = r(parent, 26, padTop=6)
                source = {'corp': 'corp', 'issued': 'corp built', 'brought': 'own', 'starter': 'starter'}.get(
                    hull.get('source'), 'bought')
                holder = c(parent=line, align=TL, width=10, bgColor=C2, state=UD)
                Frame(parent=holder, color=CORP_LINE_RGBA, state=UD)
                label = t(holder, '%s %s' % (e(hull.get('name')), f(source)), align=CLE, left=9)
                holder.width = label.textwidth + 18
                if hull.get('active'):
                    p(line, lambda holder: h(holder, 'Active', tone='good', align=CLE, height=20),
                        padLeft=8)
                elif hull.get('backup'):
                    p(line, lambda holder: h(holder, 'Backup', align=CLE, height=20), padLeft=8)
            if member.get('lossCount'):
                t(parent, f('%s lost so far.' % q(int(member.get('lossCount') or 0), 'ship')),
                     align=TP, padTop=4)
            order_text = corp_ship_order_text(member)
            if order_text:
                t(parent, order_text, align=TP, padTop=6)


        def PageOperations(self, corp, needs):
            # P4e (Operations): the page is drawn from layouts/operations.main.json - the side
            # list and the detail (no operation yet / a finished op's report / an open op) are
            # blocks in lu_ui_pages.py that call the methods below, so every control sends
            # exactly the call it sent before. A missing or broken layout draws the plain
            # read-only page (OpSide with plain=True and OpDetailPlain: no buttons, no pickers).
            ops = corp.get('ops')
            if ops is None:
                self.Missing('Operations')
                return
            open_ops = corp_open_ops(corp)
            reports = (ops.get('reports') or [])[:8]
            chosen = self.o.chosen_op(open_ops, reports)
            scope = {'corp': corp, 'ops': ops, 'open_ops': open_ops, 'reports': reports,
                     'chosen': chosen}
            if self.DrawLayoutPage('operations.main', self.main, scope):
                return
            self.OpSide(self.main, ops, open_ops, reports, chosen, plain=True)
            detail = self.O('detail', parent=self.main, align=TA)
            if chosen is None:
                self.OpNone(detail, ops, open_ops, controls=False)
            elif chosen.get('closedAtMs') is not None or chosen in reports:
                self.ReportDetail(detail, chosen)
            else:
                self.OpDetailPlain(detail, corp, chosen)

        def OpSide(self, parent, ops, open_ops, reports, chosen, plain=False):
            side_box = c(parent=parent, align=TL, width=CORP_SIDE_WIDTHS.get(self.size_class, 256),
                                 padRight=14, state=UP)
            side_back = c(parent=side_box, align=TA, bgColor=CORP_ASIDE_RGBA, state=UP)
            Frame(parent=side_back, color=CORP_LINE_RGBA, state=UD)
            side = self.O('list', parent=side_back, align=TA, padding=(12, 14, 10, 10))
            if plain:
                self.OpListPlain(side, ops, open_ops, reports, chosen)
            else:
                self.OpList(side, ops, open_ops, reports, chosen)

        def OpNone(self, detail, ops, open_ops, controls=True):
            body = card(detail)
            if ops.get('isCEO'):
                sub = ('Draft with New op or a button below. Members answer calls within their jump range.')
            else:
                sub = 'The CEO drafts ops. Members answer calls within their jump range.'
            z(body, 'No operation yet', sub)
            if controls:
                self.NewOpButtons(body, ops, open_ops, padTop=4, here=True)

        def OpListPlain(self, parent, ops, open_ops, reports, chosen):
            # The side list without a layout: the same ops and finished reports as text, read
            # only (no + New op, and a card is not a link to its detail).
            limit = corp_op_limit(ops)
            used = corp_op_count(ops, open_ops)
            head = r(parent, 20)
            t(head, '<b>Operations</b>  %s' % f('%d of %d open' % (used, limit)), EveLabelMedium,
                 align=TL)
            if not ops.get('live'):
                t(parent, f('Ops run as plans only: no live fleet is flying.'), align=TP, padTop=4)
            for op in open_ops:
                staging = op.get('staging') or {}
                t(parent, '<b>%s</b> %s' % (e(op.get('name')), f('%s %s %s' % (
                    corp_op_chip_word(op), MIDDOT, e(staging.get('systemName') or '?')))),
                  align=TP, padTop=8, maxLines=1)
            if not open_ops:
                t(parent, f('No operation is open.'), align=TP, padTop=10)
            if reports:
                t(parent, u('Finished'), align=TP, padTop=16)
                for report in reports:
                    t(parent, '<b>%s</b> %s' % (e(report.get('name')), f('%d min' % int(round(
                        (report.get('durationMs') or 0) / 60000.0)))), align=TP, padTop=8, maxLines=1)

        def OpDetailPlain(self, parent, corp, op):
            # An open op without a layout: its name, state, figures, timing, rules and log as
            # text. Every control (Call now, Cancel, Reinforce, the setup fields, the who list,
            # the squad orders, the belt pick) is the layout's; none draws here.
            status = op.get('status')
            combat = corp_is_combat_op(op)
            head = r(parent, 44)
            title = r(head, 24)
            t(title, '<b>%s</b>' % e(op.get('name')), EveLabelLarge, align=C.TOLEFT)
            p(title, lambda holder: h(holder, corp_op_chip_word(op), tone=corp_op_chip_tone(op),
                                           align=C.CENTERLEFT), padLeft=10)
            staging = op.get('staging') or {}
            where = e(location_text(staging.get('beltID')) or staging.get('systemName') or '?')
            t(head, d('%s %s range %s' % (where, MIDDOT, q(int(op.get('jumpRange') or 0), 'jump'))),
              align=TP, padTop=2, maxLines=1)
            counts = corp_op_counts(op)
            figures = r(parent, 48, padTop=10)
            lost = counts.get('lost', 0)
            if combat:
                fight = op.get('combat') or {}
                V(figures, 'Kills / losses', '%d / %d' % (int(fight.get('kills') or 0), lost))
                V(figures, 'Bounty', F(fight.get('bounty')), 'ISK')
                V(figures, 'Loot', F(fight.get('loot')), 'ISK')
            else:
                V(figures, 'Ore mined', '{:,}'.format(int(op.get('oreM3') or 0)), 'm3')
                kills = sum(int(attendee.get('kills') or 0) for attendee in op.get('attendees') or [])
                V(figures, 'Kills / losses', '%d / %d' % (kills, lost))
                V(figures, 'Travelling', str(counts.get('travelling', 0) + counts.get('returning', 0)),
                    '%d on site' % counts.get('staged', 0))
            V(figures, 'Ships', str(len(corp_op_active(op))), 'of %d slots' % corp_op_slot_total(op),
              padRight=0)
            live = op.get('live') or {}
            if live.get('error'):
                t(parent, m(BAD, e(live.get('error'))), align=TP, padTop=8)
            t(parent, d(e(corp_op_timing_text(op))), align=TP, padTop=10)
            if combat:
                t(parent, corp_combat_where(op), align=TP, padTop=8)
                t(parent, corp_combat_text(op), align=TP, padTop=2)
            else:
                for line in corp_mining_payment_lines(op):
                    t(parent, line, align=TP, padTop=2)
            if status in ('rallying', 'running', 'returning'):
                self.OpStayedHome(parent, op)
            if not combat and op.get('ore'):
                self.OreCard(parent, op.get('ore'))
            for squad in op.get('squads') or []:
                t(parent, '<b>%s</b> %s' % (e(squad.get('label')), f('%s' % (
                    (squad.get('order') or {}).get('kind') or 'standby'))), align=TP, padTop=4)
            events = op.get('events') or []
            if events:
                body = card(parent, 'Log')
                for event in events[-10:]:
                    t(body, '%s  %s' % (f(corp_clock(event.get('atMs'))), e(event.get('text') or '')),
                      align=TP, padTop=2, maxLines=1)

        def NewOpButtons(self, parent, ops, open_ops, padTop=8, here=False):
            if not ops.get('isCEO'):
                return
            limit = corp_op_limit(ops)
            full = corp_op_count(ops, open_ops) >= limit
            free = not self.Busy() and not full
            call = self.o.start_call
            mining_hint = 'Drafts a mining op that rallies and waits for your order.'
            fleet_hint = 'Drafts a fleet op in this system; pick its target %s.' % (
                'once it is drafted' if here else 'on the Operations page')
            if full:
                mining_hint = fleet_hint = corp_op_full_hint(limit)
            U(parent, [dict(label='Mining op', func=call, args=('CreateOp', {}), enabled=free,
                                     hint=mining_hint),
                                dict(label='Fleet op', func=call, args=('CreateOp', {'type': 'fleet'}),
                                     enabled=free, hint=fleet_hint)], padTop=padTop)

        def OpList(self, parent, ops, open_ops, reports, chosen):
            limit = corp_op_limit(ops)
            used = corp_op_count(ops, open_ops)
            head = r(parent, 20)
            t(head, '<b>Operations</b>  %s' % f('%d of %d open' % (used, limit)), EveLabelMedium,
                 align=TL)
            if not ops.get('live'):
                t(parent, f('Ops run as plans only: no live fleet is flying.'), align=TP, padTop=4)
            if ops.get('isCEO'):
                line = r(parent, 24, padTop=8)
                widget = j(line, '+ New op', self.NewOpMenu, enabled=not self.Busy() and used < limit,
                                primary=True, align=TL, padRight=0)
                if used >= limit:
                    widget.hint = corp_op_full_hint(limit)
            for op in open_ops:
                self.OpCard(parent, op, op is chosen)
            if not open_ops:
                t(parent, f('No operation is open.'), align=TP, padTop=10)
            if reports:
                t(parent, u('Finished'), align=TP, padTop=16)
                for report in reports:
                    self.ReportCard(parent, report, report is chosen)
            g(parent, 'A called mining op rallies to its staging system and waits for your order. Send '
                             'it to a belt below, or from <b>LU Command</b>: select a squad, right-click a belt.', padTop=16)

        def NewOpMenu(self, *args):
            call = self.o.start_call

            def build():
                menu = MenuData()
                menu.AddCaption('Draft a new op')
                menu.AddEntry('Mining op (waits at home)', lambda: call('CreateOp', {}))
                menu.AddEntry('Mining op HERE (this system\'s belts and ore sites)', lambda: call('CreateOp', {'here': True}))
                menu.AddEntry('Fleet op in this system (pick its target after)', lambda: call('CreateOp', {'type': 'fleet'}))
                menu.AddEntry('Roam from here (3 systems, change after)',
                              lambda: call('CreateOp', {'type': 'roam', 'roamLength': 3}))
                return menu

            self.menu_source = MenuSource(build, self.Gone)
            uthread.new(ShowMenu, self.menu_source, None)

        def L(self, parent, chosen, on_click, height):
            holder = l(parent=parent, align=TP, height=height, padTop=8,
                               bgColor=i(ACCENT_RGBA, 0.07) if chosen else CORP_CARD_RGBA,
                               hoverColor=RA, onClick=on_click)
            Frame(parent=holder, color=i(ACCENT_RGBA, 0.45) if chosen else CORP_LINE_RGBA, state=UD)
            return c(parent=holder, align=TA, padding=(10, 7, 10, 6), state=UD)

        def OpCard(self, parent, op, chosen):
            body = self.L(parent, chosen, lambda opID=op.get('opID'): self.o.choose_op(opID), 50)
            head = r(body, 18)
            p(head, lambda holder: h(holder, corp_op_chip_word(op),
                                          tone=corp_op_chip_tone(op), align=C.CENTERRIGHT, height=16),
                align=C.TORIGHT)
            t(head, '<b>%s</b>' % e(op.get('name')), align=C.TOALL, maxLines=1)
            staging = op.get('staging') or {}
            parts = [e(staging.get('systemName') or '?'), q(len(corp_op_active(op)), 'ship')]
            if op.get('status') == 'running':
                parts.append(corp_duration(op.get('runningSeconds')))
            elif op.get('status') == 'scheduled':
                parts.append('in %s' % corp_duration(op.get('scheduledInSeconds')))
            t(body, f((' %s ' % MIDDOT).join(parts)), align=TP, padTop=2, maxLines=1)

        def ReportCard(self, parent, report, chosen):
            body = self.L(parent, chosen, lambda opID=report.get('opID'): self.o.choose_op(opID), 64)
            head = r(body, 18)
            minutes = int(round((report.get('durationMs') or 0) / 60000.0))
            t(head, f('%d min' % minutes), align=TR)
            t(head, '<b>%s</b>' % e(report.get('name')), align=TA, maxLines=1)
            attendance = report.get('attendance') or []
            lost = len(report.get('losses') or [])
            t(body, f('%d attended %s %d lost %s %s' % (len(attendance), MIDDOT, lost, MIDDOT, m(
                GOOD, '%s ISK' % F(corp_report_value(report))))), align=TP, padTop=2, maxLines=1)
            if corp_is_combat_op(report):
                note = q(int((report.get('combat') or {}).get('kills') or 0), 'kill')
            else:
                deposit = report.get('deposit') or {}
                note = '%s %s' % (format_m3(report.get('oreM3')),
                                  'delivered to hangar' if deposit.get('delivered') else 'not delivered')
            t(body, f(note), align=TP, padTop=1, maxLines=1)

        def OpDetail(self, parent, corp, op):
            ceo = self.Ceo(corp)
            is_ceo = bool(corp.get('isCEO'))
            call = self.o.start_call
            opID = op.get('opID')
            status = op.get('status')
            combat = corp_is_combat_op(op)
            draft = status in ('draft', 'scheduled')
            needs_share = bool(op.get('requiresPilotProfitShare'))
            mining_payment = 'oreAppraisal' in op
            rules_first = draft and (needs_share or op.get('profitShare') or mining_payment)
            head = r(parent, 44)
            entries = []
            if status in CORP_LIVE_STATUSES:
                entries.append(dict(label='Show in LU Command', func=self.o.show_op, args=(opID,)))
            if is_ceo and draft:
                can_call = ceo and not needs_share
                entries += [dict(label='Call now', func=call, args=('CallOp', {'opID': opID}), enabled=can_call, primary=True),
                            dict(label='In 30 min', func=call, args=('ScheduleOp', {'opID': opID, 'minutes': 30}),
                                 enabled=can_call and status == 'draft'),
                            dict(label='Cancel', func=call, args=('CloseOp', {'opID': opID}), enabled=ceo, danger=True)]
            if is_ceo and status in ('rallying', 'running'):
                entries += [dict(label='Reinforce', func=call, args=('ReinforceOp', {'opID': opID}), enabled=ceo),
                            dict(label='Recall all', func=call, args=('RecallOp', {'opID': opID}), enabled=ceo,
                                 danger=True)]
            if entries:
                A(head, entries)
            names = c(parent=head, align=TA, state=UD)
            title = r(names, 24)
            t(title, '<b>%s</b>' % e(op.get('name')), EveLabelLarge, align=C.TOLEFT)
            p(title, lambda holder: h(holder, corp_op_chip_word(op), tone=corp_op_chip_tone(op),
                                           align=C.CENTERLEFT), padLeft=10)
            staging = op.get('staging') or {}
            where = e(location_text(staging.get('beltID')) or staging.get('systemName') or '?')
            called = op.get('calledAtMs')
            sub = '%s %s range %s' % (where, MIDDOT, q(int(op.get('jumpRange') or 0), 'jump'))
            if called:
                sub += ' %s called %s ago' % (MIDDOT, corp_duration(corp_time.time() - float(called) / 1000.0))
            t(names, d(sub), align=TP, padTop=2, maxLines=1)
            why = corp_call_why(is_ceo, ceo, needs_share, status) if draft else ''
            if why:
                t(parent, m(WARN, why), align=TP, padTop=6)
            if is_ceo and status in ('rallying', 'running') and not op.get('emergencyDraft'):
                field = self.S(parent, 'Emergency draft', 'cuts every task now; cargo parks at the rally')
                # current is None: no option is the standing choice, so All (value '') stays clickable.
                G(field, [('All', '')] + [(label, role) for label, role in corp_op_roles(op)], None,
                  lambda value: self.o.start_call('CorpCall', {'method': 'EmergencyDraftOp',
                                                               'payload': {'opID': opID,
                                                                           'roles': [value] if value else []}}),
                  enabled=ceo)

            counts = corp_op_counts(op)
            active = corp_op_active(op)
            figures = r(parent, 48, padTop=10)
            lost = counts.get('lost', 0)
            if combat:
                fight = op.get('combat') or {}
                V(figures, 'Kills / losses', '%d / %d' % (int(fight.get('kills') or 0), lost))
                V(figures, 'Bounty', F(fight.get('bounty')), 'ISK')
                V(figures, 'Loot', F(fight.get('loot')), 'ISK')
            else:
                V(figures, 'Ore mined', '{:,}'.format(int(op.get('oreM3') or 0)), 'm3')
                kills = sum(int(attendee.get('kills') or 0) for attendee in op.get('attendees') or [])
                V(figures, 'Kills / losses', '%d / %d' % (kills, lost))
                V(figures, 'Travelling', str(counts.get('travelling', 0) + counts.get('returning', 0)),
                    '%d on site' % counts.get('staged', 0))
            V(figures, 'Ships', str(len(active)), 'of %d slots' % corp_op_slot_total(op), padRight=0)

            live = op.get('live') or {}
            if live.get('error'):
                t(parent, m(BAD, e(live.get('error'))), align=TP, padTop=8)
            t(parent, d(e(corp_op_timing_text(op))), align=TP, padTop=10)
            hold = op.get('holdLimit') or {}
            if not draft and hold.get('secondsLeft') is not None:
                t(parent, d('Time limit %d min, %s left' % (
                    int(hold.get('minutes') or 0), corp_duration(hold.get('secondsLeft')))), align=TP, padTop=2)
            elif corp_op_unlimited_hold(op):
                text(parent, dim('No time limit'), align=TP, padTop=2)

            c(parent=parent, align=TP, height=12, state=UD)
            if rules_first:
                self.OpRules(parent, op, ceo)
            if draft:
                self.OpSetup(parent, op, ceo)
            if not combat and status in ('rallying', 'running'):
                self.OpLaunch(parent, op, is_ceo and ceo)
            if status in ('rallying', 'running', 'returning'):
                self.OpStayedHome(parent, op)
            if (combat or mining_payment) and not rules_first:
                self.OpRules(parent, op, ceo)
            if op.get('squads') and not draft:
                body = card(parent, 'Squads')
                for index, squad in enumerate(op.get('squads') or []):
                    self.SquadRow(body, op, squad, is_ceo and status in ('rallying', 'running'), ceo,
                                  last=index == len(op.get('squads')) - 1)
                self.SquadRefusal(body, op)
            if not combat and op.get('ore'):
                self.OreCard(parent, op.get('ore'))
            events = op.get('events') or []
            if events:
                body = card(parent, 'Log')
                for index, event in enumerate(events[-10:]):
                    line = r(body, 20)
                    newest = index == len(events[-10:]) - 1
                    Q(line, 8, CORP_GOOD_RGBA if newest else ACCENT_RGBA, top=6)
                    t(line, f(corp_clock(event.get('atMs'))), align=TL, padLeft=16, width=60, padTop=3)
                    t(line, e(event.get('text') or ''), align=TA, padTop=3, maxLines=1)

        def OpSetup(self, parent, op, ceo):
            body = card(parent, 'Setup')
            if op.get('type') == 'fleet':
                self.OpTarget(body, op, ceo)
            elif op.get('type') == 'roam':
                self.OpRoute(body, op, ceo)
            if op.get('holdLimit'):
                self.OpHoldLimit(body, op, ceo)
            elif corp_op_unlimited_hold(op):
                # playerCorpHoldLimitMinutes is 0 and the op has no limit of its own.
                field = self.S(body, 'Time limit', 'minutes it holds the system')
                t(field, d('No time limit (set one with /corpmember op limit)'), align=TP, padTop=6, maxLines=1)
            self.OpSchedule(body, op, ceo)
            opID = op.get('opID')
            # Edits the server has not answered yet stay in the form (and in the next call).
            edits = self.o.op_form.get(opID) or {}
            sizes = dict(corp_op_slot_sizes(op), **(edits.get('slots') or {}))
            limits = ((self.o.corp or {}).get('ops') or {}).get('limits') or {}
            for slot in op.get('slots') or []:
                field = self.S(body, slot.get('label') or slot.get('slot'), 'ships wanted')
                name = slot.get('slot')

                def set_size(value, name=name):
                    wanted = self.o.op_edit(opID, op, slots={name: value})
                    self.o.start_call('SetOpSlots', {'opID': opID, 'slots': wanted[0]})

                self.N(field, sizes.get(name, 0), set_size, minValue=0,
                                 maxValue=int(limits.get('maxSlot') or 20), width=70, unit='ships',
                                 enabled=ceo)
            field = self.S(body, 'Range', 'jumps members will fly')
            jump = edits.get('jumpRange')
            self.N(field, op.get('jumpRange') if jump is None else jump, lambda value: self.o.start_call(
                'SetOpSlots', {'opID': opID, 'jumpRange': value,
                               'slots': self.o.op_edit(opID, op, jumpRange=value)[0]}), minValue=0,
                maxValue=int(limits.get('maxJumpRange') or 10), width=70, unit='jumps', enabled=ceo)
            self.OpWho(body, op, ceo)

        def OpTarget(self, parent, op, enabled):
            opID = op.get('opID')
            options, current = corp_target_options(op)
            field = self.S(parent, 'Target', 'where the fleet fights')

            def pick(value):
                kind, colon, rest = value.partition(':')
                if value == current:
                    return
                payload = {'opID': opID, 'siteID': rest} if kind == 'site' else {'opID': opID, 'kind': rest or kind}
                self.o.start_call('CorpCall', {'method': 'SetOpTarget', 'payload': payload})

            self.K(field, options, current, pick, width=300, enabled=enabled)
            if not op.get('targetOptions') and not (op.get('target') or {}).get('siteID'):
                t(parent, f('No combat anomaly or scanned signature. The fleet holds here.'),
                     align=TP, padTop=2)

        def OpRoute(self, parent, op, enabled):
            opID = op.get('opID')
            systems = (op.get('route') or {}).get('systems') or []
            field = self.S(parent, 'Systems', 'in the roam, 1 to 15')
            self.N(field, len(systems), lambda value: self.o.start_call('CorpCall', {
                'method': 'SetOpRoamLength', 'payload': {'opID': opID, 'length': value}}), minValue=1,
                maxValue=15, width=70, unit='stops', enabled=enabled)
            t(parent, '%s  %s' % (d('Route'), ' > '.join([e(system.get('name') or '?')
                                                              for system in systems])), align=TP, padTop=2)

        def OpHoldLimit(self, parent, op, enabled):
            opID = op.get('opID')
            limits = (((self.o.corp or {}).get('ops') or {}).get('limits') or {}).get('holdLimitMinutes') or {}
            field = self.S(parent, 'Time limit', 'minutes it holds the system')
            self.N(field, (op.get('holdLimit') or {}).get('minutes'), lambda value: self.o.start_call(
                'CorpCall', {'method': 'SetOpHoldLimit', 'payload': {'opID': opID, 'minutes': value}}),
                minValue=int(limits.get('min') or 10), maxValue=int(limits.get('max') or 480), width=70, unit='min',
                enabled=enabled)

        def OpSchedule(self, parent, op, enabled):
            opID = op.get('opID')
            scheduled = op.get('status') == 'scheduled'
            field = self.S(parent, 'Schedule', 'minutes until it calls itself')
            self.N(field, int(round((op.get('scheduledInSeconds') or 0) / 60.0)) if scheduled else 0,
                             lambda value: self.o.start_call('ScheduleOp', {'opID': opID, 'minutes': value}),
                             minValue=0, maxValue=10080, width=70, unit='min',
                             enabled=enabled and not op.get('requiresPilotProfitShare'), padRight=8)
            if scheduled:
                clear = ('ScheduleOp', {'opID': opID, 'minutes': 0})
                j(field, 'Clear schedule', self.o.start_call, args=clear, enabled=enabled,
                       align=TL)

        def OpLaunch(self, parent, op, enabled):
            belts = (op.get('staging') or {}).get('belts') or []
            if not belts and not (op.get('staging') or {}).get('sites'):
                return
            opID = op.get('opID')
            body = card(parent, 'Send the squad')
            field = self.S(body, 'Belt', 'where the miners fly and mine')
            options = [(e(corp_site_name(belt)), int(belt.get('id') or 0)) for belt in belts]
            send = lambda value: self.o.start_call(
                'OrderSquad', {'opID': opID, 'squadID': 'miner', 'order': 'mine', 'beltID': value})
            # Belts and ore anomalies here and in nearby systems (the server lists them, nearest first).
            sites = (op.get('staging') or {}).get('sites') or []
            if sites:
                options = [(e('%s: %s%s' % (site.get('systemName') or '?', corp_site_name(site),
                                            ' (ore site)' if site.get('kind') == 'anomaly' else '')), number)
                           for number, site in enumerate(sites)]
                send = lambda number: self.o.start_call(
                    'OrderSquad', {'opID': opID, 'squadID': 'miner', 'order': 'mine',
                                   'beltID': int(sites[number].get('id') or 0),
                                   'solarSystemID': int(sites[number].get('systemID') or 0)})
            # The pick is the squad's order, sent at once: the picker keeps showing it after the redraw. The
            # first entry is a placeholder, so the first belt can be picked too.
            keys = [(int(belt.get('id') or 0), 0) for belt in belts]
            if sites:
                keys = [(int(site.get('id') or 0), int(site.get('systemID') or 0)) for site in sites]
            picked = self.o.op_belt.get(opID)
            current = keys.index(picked) if picked in keys else -1

            def choose(number, send=send, keys=keys):
                if number is None or number < 0 or number >= len(keys):
                    return
                self.o.op_belt[opID] = keys[number]
                send(number if sites else keys[number][0])

            if sites:
                self.K(field, [('Pick a belt', -1)] + options, current, choose, width=300, enabled=enabled)
            else:
                self.K(field, [('Pick a belt', -1)] + [(label, number) for number, (label, _) in enumerate(options)],
                       current, choose, width=300, enabled=enabled)
            t(body, f('That is the order the squad waits for; ore starts after the first 10-minute chunk.'),
                 align=C.TOTOP, padTop=2, maxLines=1)

        def OpStayedHome(self, parent, op):
            refused = op.get('refusedAtCall') or []
            if not refused:
                return
            total = int(op.get('refusedCallTotal') or len(refused))
            t(parent, '<b>%d</b> %s' % (total, d('stayed home when the op was called')),
                 align=TP, padTop=12)
            t(parent, f('What each one lacked, when the call went out.'), align=TP, padTop=1,
                 maxLines=1)
            for refusal in refused[:4]:
                t(parent, f('%s: %s' % (e(refusal.get('name') or '?'),
                                               e(refusal.get('reason') or ''))),
                     align=TP, padTop=1, maxLines=1)
            if total > 4:
                t(parent, f('and %d more' % (total - 4)), align=TP, padTop=1)

        def OpWho(self, parent, op, enabled):
            opID = op.get('opID')
            preview = op.get('preview') or {}
            roles = corp_op_roles(op)
            attending = preview.get('attending') or []
            t(parent, '<b>%d</b> %s' % (len(attending), d('would answer the call now')), align=TP, padTop=10)
            for entry in attending:
                jumps = entry.get('jumps')
                where = 'far away' if jumps is None else 'In System' if int(jumps) == 0 else q(int(jumps), 'jump')
                label = '%s  %s' % (e(entry.get('name')), f(where))
                self.RoleRow(parent, opID, entry.get('characterID'), label, roles, entry.get('fleetRole'), enabled)
            refused = preview.get('refused') or []
            if not refused:
                return
            total = int(preview.get('refusedTotal') or len(refused))
            opened = opID in self.o.who_open
            t(parent, '<b>%d</b> %s' % (total, d('would stay home')), align=TP, padTop=10)
            for refusal in (refused if opened else refused[:4]):
                label = '%s: %s' % (e(refusal.get('name')), e(refusal.get('reason')))
                if opened and refusal.get('characterID'):  # the offline summary has no member to set a role for
                    self.RoleRow(parent, opID, refusal.get('characterID'), f(label), [('Set role', '')] + roles,
                                 '', enabled)
                else:
                    t(parent, f(label), align=TP, padTop=1)
            if len(refused) > 4 or opened:
                line = r(parent, 20, padTop=4)
                link(line, 'Show fewer' if opened else 'Show all %d, and set their roles' % len(refused),
                     lambda opID=opID: self.o.toggle_who(opID))
            if opened and total > len(refused):
                t(parent, f('The list shows %d of %d members.' % (len(refused), total)), align=TP,
                     padTop=2)

        def RoleRow(self, parent, opID, characterID, label, roles, current, enabled):
            line = r(parent, 26, padTop=2)

            def pick(value):
                if value and value != current:
                    self.o.start_call('CorpCall', {'method': 'SetOpRole', 'payload': {
                        'opID': opID, 'characterID': characterID, 'role': value}})

            self.K(line, roles, current, pick, width=110, enabled=enabled, align=TR)
            t(line, label, align=TA, padTop=5, maxLines=1)

        def OpRules(self, parent, op, ceo):
            combat = corp_is_combat_op(op)
            body = card(parent, 'Rules of engagement' if combat else 'Pilot profit share')
            status, opID, share = op.get('status'), op.get('opID'), op.get('attendeeSharePercent')
            editable = status in CORP_OPEN_STATUSES and status != 'returning'
            if combat:
                t(body, corp_combat_where(op), align=TP)
                t(body, corp_combat_text(op), align=TP, padTop=2)
                if corp_combat_last(op):
                    t(body, f(corp_combat_last(op)), align=TP, padTop=2)
                if not editable:
                    return
                roe = op.get('roe') or {}
                mode = roe.get('mode') or 'npcs'
                current = 'below' if mode == 'below' and roe.get('belowHullSize') == 'cruiser' else mode
                rules = {'npcs': {'mode': 'npcs'}, 'below': {'mode': 'below', 'belowHullSize': 'cruiser'},
                         'avoid': {'mode': 'avoid'}}
                field = self.S(body, 'Engage', e(op.get('roeText') or ''))
                G(field, [('Hostile NPCs', 'npcs'), ('Below cruiser', 'below'), ('Avoid fights', 'avoid')],
                          current, lambda value: self.o.start_call('SetOpRules', {'opID': opID, 'roe': rules[value]}),
                          enabled=ceo)
            else:
                for line in corp_mining_payment_lines(op):
                    t(body, line, align=TP, padTop=2)
                if not editable or (share is None and status not in ('draft', 'scheduled')):
                    t(body, 'Share unset' if share is None else '%d%%' % share, align=TP)
                    return
            base = 'of bounties and loot' if combat and not op.get('profitShare') else 'of profit'
            field = self.S(body, 'Attendee share', base)
            set_share = lambda value: self.o.start_call('SetOpRules', {'opID': opID, 'attendeeSharePercent': value})
            self.N(field, share, set_share, maxValue=100, width=70, unit='%', enabled=ceo, unset=share is None)
            if share is None:
                j(field, 'Set 0%', set_share, (0,), enabled=ceo)
            if combat:
                self.OpEscape(body, op, ceo)

        def OpEscape(self, parent, op, enabled):
            info = op.get('escape')
            if not info:
                return
            opID = op.get('opID')
            on = bool(info.get('on'))
            available = bool(info.get('available'))
            field = self.S(parent, 'Hulls warp out', 'when about to die')
            switch(field, on and available, lambda value: self.o.start_call('CorpCall', {
                'method': 'SetOpEscape', 'payload': {'opID': opID, 'on': bool(value)}}),
                enabled=enabled and available, align=TL, padRight=8)
            if available:
                W(field, on, align=TL, padRight=0)
            else:
                t(field, f(e(corp_escape_unavailable_text(info))), align=TA, padTop=1, maxLines=1)

        def SquadRow(self, parent, op, squad, can_order, ceo, last=False):
            holder = CA(parent=parent, align=TP, alignMode=TP, minHeight=44,
                                       state=UP)
            if not last:
                X(holder)
            rgba = CORP_SLOT_RGBA.get(squad.get('slot'), IDLE_RGBA)
            slot = corp_op_slot(op, squad.get('slot'))
            left = c(parent=holder, align=TL, width=118, state=UD)
            c(parent=left, align=C.TOPLEFT, left=0, top=9, width=3, height=26, bgColor=rgba,
                      state=UD)
            t(left, '<b>%s</b>' % e(squad.get('label')), align=C.TOPLEFT, left=12, top=8)
            bars = c(parent=left, align=C.TOPLEFT, left=12, top=24, width=104, height=14, state=UD)
            members = squad.get('members') or []
            self.SlotBar(bars, int(slot.get('used') or len(members)), min(int(slot.get('size') or 0), 8), rgba)
            work = corp_squad_work(op, squad)
            kind = (squad.get('order') or {}).get('kind') or 'standby'
            words = {'mine': 'Mine', 'haul': 'Haul', 'escort': 'Escort', 'engage': 'Engage'}
            right = c(parent=holder, align=TR, width=10, state=UP)
            seg = G(right, [(words[work], work), ('Stand by', 'standby')], kind if kind in (work, 'standby')
                            else None, lambda value, squadID=squad.get('squadID'): self.o.start_call(
                                'OrderSquad', {'opID': op.get('opID'), 'squadID': squadID, 'order': value}),
                            enabled=can_order and ceo, align=CRE)
            right.width = seg.width
            by_id = dict((attendee.get('characterID'), attendee) for attendee in op.get('attendees') or [])
            # Owner 14 Dec: one pilot per row, its status on that row (no wrapping). The right
            # column is the status slot: the pilot's own 'statusText' when the op sends one,
            # else the travelling/returning state words.
            if not members:
                t(holder, f('Nobody in this squad.'), align=TP, padding=(10, 13, 10, 12))
            room = self.SquadRoom(right.width)
            for number, characterID in enumerate(members):
                attendee = by_id.get(characterID) or {}
                pad_top = 12 if number == 0 else 0
                pad_bottom = 12 if number == len(members) - 1 else 0
                line = r(holder, 20, padTop=pad_top, padBottom=pad_bottom)
                # Inner padding keeps the text clear of the squad's order buttons (right column).
                line.padding = (10, 0, right.width + 10, 0)
                status = attendee.get('statusText') or (lu_ui_pilot_eta(op, attendee)[1] if attendee.get('eta') else (
                    attendee.get('state') if attendee.get('state') in ('travelling', 'returning') else ''))
                who = t(line, '%s %s' % (e(attendee.get('name') or characterID), f(e(attendee.get('shipName') or ''))),
                        align=TL, maxLines=1)
                if not status:
                    continue
                shown = t(line, f(e(status)), align=TR, padLeft=8, maxLines=1)
                if who.textwidth + shown.textwidth + 24 <= room:
                    continue
                # Owner 15 Dec: the status never draws over the name. When both do not fit on one line the
                # row wraps: the name keeps the first line, the status takes the line(s) under it.
                shown.Close()
                who.Close()
                lines = max(1, min(3, -(-int(shown.textwidth) // max(1, room))))
                line.height = 20 + 16 * lines
                t(line, '%s %s' % (e(attendee.get('name') or characterID), f(e(attendee.get('shipName') or ''))),
                  align=TP, maxLines=1)
                t(line, f(e(status)), align=TP, padTop=2, maxLines=lines)

        def SquadRoom(self, right_width):
            # The text width of a pilot row: the window (its real width, else the narrowest of its size
            # class) less the nav and list columns, the card's padding, the squad head column and the
            # order buttons.
            view = getattr(self.o, 'view', None)
            width = int(getattr(getattr(view, 'window', None), 'width', 0) or 0)
            if width < CORP_SIZE_MIN:
                width = {'large': CORP_SIZE_MEDIUM, 'medium': CORP_SIZE_SMALL}.get(self.size_class, CORP_SIZE_MIN)
            chrome = CORP_NAV_WIDTHS.get(self.size_class, CORP_NAV_WIDTH) + CORP_SIDE_WIDTHS.get(self.size_class, 256)
            return max(120, width - chrome - 75 - 20 - 118 - int(right_width))

        def SquadRefusal(self, parent, op):
            # Playtest-1 B: a refused squad order keeps its reason (plain words from the server) in the
            # card until the next call; the fading notify alone was missed.
            refused = self.o.refusal
            if refused and refused.get('method') == 'OrderSquad' and refused.get('opID') == op.get('opID'):
                t(parent, m(BAD, e('Refused: %s' % refused.get('message'))), align=TP, padTop=6)

        def OreCard(self, parent, ore):
            ore = sorted(ore, key=lambda entry: -int(entry.get('quantity') or 0))
            body = card(parent, 'Ore mined, by type', more='units')
            shown = ore[:4]
            rest = sum(int(entry.get('quantity') or 0) for entry in ore[4:])
            parts = [(int(entry.get('quantity') or 0), CORP_ORE_RGBA[index]) for index, entry in enumerate(shown)]
            if rest:
                parts.append((rest, CORP_ORE_RGBA[4]))
            strip(body, parts, height=10, padBottom=4)
            entries = [(CORP_ORE_RGBA[index], '%s %s' % (e(entry.get('name')),
                                                         '{:,}'.format(int(entry.get('quantity') or 0))))
                       for index, entry in enumerate(shown)]
            if rest:
                entries.append((CORP_ORE_RGBA[4], '%d more %s' % (len(ore) - 4, '{:,}'.format(rest))))
            for start in range(0, len(entries), 2):
                legend = r(body, 16, padTop=4)
                for rgba, value in entries[start:start + 2]:
                    cell = c(parent=legend, align=C.TOLEFT_PROP, width=0.5, state=UD)
                    square(cell, rgba, size=9)
                    t(cell, d(value), align=TA, padTop=1, maxLines=1)

        def ReportDetail(self, parent, report):
            combat = corp_is_combat_op(report)
            head = r(parent, 44)
            title = r(head, 24)
            t(title, '<b>%s</b>' % e(report.get('name')), EveLabelLarge, align=TL)
            p(title, lambda holder: h(holder, 'Finished', align=CLE), padLeft=10)
            staging = report.get('staging') or {}
            minutes = int(round((report.get('durationMs') or 0) / 60000.0))
            kind = 'Roam' if report.get('type') == 'roam' else 'Fleet op' if combat else 'Mining op'
            sub = '%s %s %s %s %d min' % (kind, MIDDOT, e(staging.get('systemName') or '?'), MIDDOT, minutes)
            if report.get('closedAtMs'):
                sub += ' %s ended %s' % (MIDDOT, corp_clock(report.get('closedAtMs')))
            t(head, d(sub), align=TP, padTop=2)
            attendance = report.get('attendance') or []
            lost = len(report.get('losses') or [])
            figures = r(parent, 48, padTop=10)
            V(figures, 'Attended', str(len(attendance)))
            V(figures, 'Lost', str(lost), tone='bad' if lost else None)
            if combat:
                fight = report.get('combat') or {}
                V(figures, 'Kills', str(int(fight.get('kills') or 0)))
                V(figures, 'Bounty + loot', F(corp_report_value(report)), 'ISK', padRight=0)
            else:
                V(figures, 'Ore', '{:,}'.format(int(report.get('oreM3') or 0)), 'm3')
                V(figures, 'Worth', F(report.get('oreValue')), 'ISK', padRight=0)
            body = card(parent, 'Result', padTop=12)
            for value in corp_report_lines(report):
                t(body, value, align=TP, padTop=2)
            if not combat and report.get('ore'):
                self.OreCard(parent, report.get('ore'))
            if attendance:
                body = card(parent, 'Attendance')
                key = 'kills' if combat else 'minedM3'
                for entry in sorted(attendance, key=lambda entry: -int(entry.get(key) or 0)):
                    line = r(body, 24)
                    X(line)
                    figure = q(int(entry.get('kills') or 0), 'kill') if combat else format_m3(entry.get('minedM3'))
                    if not combat and entry.get('share'):
                        figure += '  {:,.2f} ISK'.format(entry['share'])
                    t(line, figure, align=TR, padTop=5)
                    state = m(BAD, ' lost') if entry.get('lost') else f(' left early') if entry.get('left') else ''
                    if int(entry.get('escapes') or 0) > 0:  # warp-outs
                        state += f(' warped out %dx%s' % (int(entry.get('escapes')),
                                                              ', left damaged' if entry.get('leftDamaged') else ''))
                    t(line, '<b>%s</b>  %s%s' % (e(entry.get('name')), f(e(entry.get('shipName') or '')),
                                                    state), align=TA, padTop=5, maxLines=1)


        def PagePlans(self, corp, needs):
            plans = corp.get('plans')
            if not isinstance(plans, dict):
                g(self.main, 'Production goals appear when planning runs on this server.',
                         padTop=0)
                return
            tab = corp_production_tab(self.o.production_tab)
            if tab == 'offices' and not corp_other_offices(corp):
                tab = 'goals'
            strip_row = self.ProductionTabs(corp, tab)
            if tab == 'goals' and self.DrawLayoutPage('production.goals', self.main,
                                                      {'corp': corp, 'plans': plans, 'tab': tab},
                                                      restore=lambda: self.ProductionTabs(corp, tab)):
                return
            if tab == 'goals':
                self.ProductionFigures(plans)
            elif tab == 'blockers':
                # P4d: the Blockers tab is drawn from layouts/production.blockers.json; the
                # group-by controls sit on the tab strip, which the layout does not own, so
                # they are drawn only when the page has that layout (a broken layout flushes
                # the strip and the plain fallback leaves it without controls).
                if 'production.blockers' in self.layouts:
                    self.BlockerFilters(strip_row)
                if self.DrawLayoutPage('production.blockers', self.main,
                                       {'corp': corp, 'plans': plans, 'tab': tab},
                                       restore=lambda: self.ProductionTabs(corp, tab)):
                    return
                self.PlanBlockersPlain(plans, corp)
                return
            elif tab == 'jobs':
                # P4d: the Jobs tab is drawn from layouts/production.jobs.json; the status
                # filters sit on the tab strip, which the layout does not own, so they are
                # drawn only when the page has that layout (a broken layout flushes the
                # strip and the plain fallback leaves it without controls).
                if 'production.jobs' in self.layouts:
                    self.JobFilters(strip_row, plans, corp)
                if self.DrawLayoutPage('production.jobs', self.main,
                                       {'corp': corp, 'plans': plans, 'tab': tab},
                                       restore=lambda: self.ProductionTabs(corp, tab)):
                    return
                self.PlanJobsPlain(plans, corp)
                return
            elif tab == 'stock':
                # P4d: the Stock tab is drawn from layouts/production.stock.json; the notice
                # hint and the ammo cards ride on the layout's scroll. A missing or broken
                # layout draws the plain read-only list. (Drawn before the page's own scroll
                # is made, so the layout's scroll is the only one.)
                if self.DrawLayoutPage('production.stock', self.main,
                                       {'corp': corp, 'plans': plans, 'tab': tab},
                                       restore=lambda: self.ProductionTabs(corp, tab)):
                    return
                self.PlanStockPlain(plans)
                return
            elif tab == 'offices':
                # P4d: the Offices tab is drawn from layouts/production.offices.json; the
                # notice hint rides on the layout's scroll. A missing or broken layout draws
                # the plain read-only list. (Drawn before the page's own scroll is made, so
                # the layout's scroll is the only one.)
                if self.DrawLayoutPage('production.offices', self.main,
                                       {'corp': corp, 'plans': plans, 'tab': tab},
                                       restore=lambda: self.ProductionTabs(corp, tab)):
                    return
                self.PlanOfficesPlain(corp)
                return
            elif tab == 'work':
                # P4d: the Work tab is drawn from layouts/production.work.json (couriers and
                # R&D cards; a 'missing' hint when the server does not run them). Drawn before
                # the page's own scroll is made, so the layout's scroll is the only one.
                if self.DrawLayoutPage('production.work', self.main,
                                       {'corp': corp, 'plans': plans, 'tab': tab},
                                       restore=lambda: self.ProductionTabs(corp, tab)):
                    return
                self.PlanWorkPlain(plans, corp)
                return
            scroll = self.O('plans:%s' % tab, parent=self.main, align=TA)
            if plans.get('notice'):
                g(scroll, e(plans.get('notice')), padTop=0).padBottom = 12
            if tab == 'goals':
                self.BottleneckLine(scroll, corp)
                self.ProductionGoals(scroll, plans)

        def BottleneckLine(self, parent, corp):
            line = corp_bottleneck_line(corp, corp_time.time())
            if line:
                t(parent, m(WARN, line), align=TP, padBottom=12)

        def PlanOfficesPlain(self, corp):
            # The Offices tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('plans:offices', parent=self.main, align=TA)
            for entry in corp_office_cards(corp):
                place = '%s %s' % (d(e(entry['system'])),
                                   m(entry['securityColour'], entry['securityText']))
                t(scroll, '<b>%s</b>  %s' % (e(entry['name']), place), align=TP, padTop=8,
                  maxLines=1)
                if entry['status']:
                    t(scroll, d(e(entry['status'][0])), align=TP, padLeft=14, padTop=2)
                for kind in entry['kinds']:
                    t(scroll, '%s  %s %s' % (e(kind['label']), d(kind['figures']),
                                             m(WARN, kind['transit'])), align=TP, padLeft=14,
                      padTop=2, maxLines=1)
                t(scroll, f(entry['footer']), align=TP, padTop=2)

        def PlanWorkPlain(self, plans, corp):
            # The Work tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('plans:work', parent=self.main, align=TA)
            if plans.get('notice'):
                g(scroll, e(plans.get('notice')), padTop=0).padBottom = 12
            if plans.get('work') is None:
                g(scroll, 'Couriers and R&D are not running on this server.', padTop=0)
                return
            work = plans['work']
            names = dict((member.get('characterID'), member.get('name'))
                         for member in corp.get('members') or [])
            who = lambda memberID: e(names.get(memberID) or 'member %s' % memberID)
            couriers = work.get('couriers') or {}
            active = couriers.get('active') or []
            t(scroll, '%s  %s' % (u('Couriers'), d(
                '%d under way' % len(active) if active else 'contracts assigned to the corp')),
              align=TP, padTop=8, maxLines=1)
            if not active and not couriers.get('blocked') and not couriers.get('recent'):
                t(scroll, d('No corp courier contracts. Haulers take them when available.'),
                  align=TP, padTop=2)
            for haul in active:
                left = haul.get('secondsLeft')
                when = 'arrives in %dm' % max(1, (int(left) + 59) // 60) if left else (haul.get('stage') or '')
                t(scroll, '%s to %s%s  %s' % (
                    who(haul.get('memberID')), e(haul.get('to') or ''),
                    ' in %s' % e(haul['ship']) if haul.get('ship') else '',
                    f('%s, %s ISK reward' % (when, F(haul.get('reward'))))),
                  align=TP, padLeft=14, padTop=2, maxLines=1)
            for line in couriers.get('blocked') or []:
                t(scroll, m(WARN, e(line.get('text') or '')), align=TP, padLeft=14, padTop=2,
                  maxLines=1)
            for line in couriers.get('recent') or []:
                outcome = line.get('outcome') or ''
                t(scroll, '%s to %s: %s  %s' % (
                    who(line.get('memberID')), e(line.get('to') or ''), e(outcome),
                    corp_ago(line.get('secondsAgo'))), align=TP, padLeft=14, padTop=2,
                  maxLines=1)
            research = work.get('research') or {}
            projects = research.get('projects') or []
            t(scroll, '%s  %s' % (u('R&D agents'), d(
                '%d researching' % len(projects) if projects else 'industrialists with Science V')),
              align=TP, padTop=8, maxLines=1)
            if not projects:
                t(scroll, d('No research yet. With Science V and a science skill, industrialists use the nearest compatible agent.'),
                  align=TP, padTop=2)
            for project in projects:
                t(scroll, '%s  %s with %s  %s' % (
                    who(project.get('memberID')), e(project.get('field') or ''),
                    e(project.get('agent') or ''),
                    f('%s RP' % corp_count(project.get('points')))),
                  align=TP, padLeft=14, padTop=2, maxLines=1)
            for line in research.get('recent') or []:
                what = line.get('what') or ''
                detail = '%s x %s' % (corp_count(line.get('quantity')), line.get('name')) if what == 'handed in' else (
                    '%s with %s' % (line.get('name') or '', line.get('agent') or ''))
                t(scroll, '%s %s %s  %s' % (who(line.get('memberID')), e(what), e(detail),
                                            corp_ago(line.get('secondsAgo'))),
                  align=TP, padLeft=14, padTop=2, maxLines=1)
            t(scroll, f('Members pay 10,000 ISK per datacore. Industry gets them and traders sell spares.'),
              align=TP, padTop=4)

        def StripTabs(self, tabs, active, counts, on_pick):
            # One tab strip (the Production page's and the Work Queue's).
            strip_row = r(self.main, 28, padBottom=10)
            for key, label in tabs:
                on = key == active
                attributes = dict(parent=strip_row, align=TL, width=10, padRight=4,
                                  bgColor=RA if on else (0.0, 0.0, 0.0, 0.0))
                if on:
                    tab = c(state=UD, **attributes)
                else:
                    tab = l(hoverColor=RA, onClick=lambda key=key: on_pick(key), **attributes)
                label_widget = t(tab, ('<b>%s</b>' % e(label)) if on else d(e(label)),
                                    align=CLE, left=10)
                width = 20 + label_widget.textwidth
                if key in counts:
                    number, tone = counts[key]
                    pill = h(tab, '<b>%d</b>' % number if tone else str(number), tone=tone, on=on,
                                align=CLE, height=18)
                    pill.left = 10 + label_widget.textwidth + 6
                    width += 6 + pill.width
                tab.width = width
            return strip_row

        def ProductionTabs(self, corp, active):
            strip_row = self.StripTabs(corp_production_tabs(corp), active, corp_production_counts(corp),
                                       self.o.set_production_tab)
            if self.size_class != 'large' and active in ('blockers', 'jobs'):
                return r(self.main, 26, padBottom=10)
            return strip_row

        def ProductionFigures(self, plans):
            goals = plans.get('goals') or []
            blockers = corp_plan_ceo_blockers({'plans': plans})
            counts = {}
            for goal in goals:
                counts[goal.get('status')] = counts.get(goal.get('status'), 0) + 1
            figures = r(self.main, 48, padBottom=14)
            V(figures, 'Goals', str(len(goals)), width=0.25)
            V(figures, 'Ready', str(counts.get('ready', 0)), tone='good' if counts.get('ready') else None,
                width=0.25)
            stuck = counts.get('short', 0) + counts.get('blocked', 0)
            V(figures, 'Short or blocked', str(stuck), tone='warn' if stuck else None, width=0.25)
            V(figures, 'Needs the CEO', str(len(blockers)), tone='bad' if blockers else None, width=0.25,
                padRight=0)

        def ProductionGoals(self, scroll, plans):
            goals = plans.get('goals') or []
            if plans.get('shipOrders'):
                self.PlanShips(scroll, plans['shipOrders'])
            if not goals:
                z(scroll, 'No production goals', 'Projects that deliver or build items show their plans here.')
            for goal in goals:
                self.PlanGoal(scroll, goal)
            self.MaterialsNeeded(scroll, plans)

        def MaterialsNeeded(self, parent, plans):
            # The end of the Goals tab: one line per short material, the total across every bill.
            needed = corp_materials_needed(plans)
            parts = [entry for entry in (plans.get('jobs') or {}).get('components') or [] if float(entry.get('short') or 0) > 0]
            if not needed and not parts:
                return
            if needed:
                self.PlanHeader(parent, 'Materials needed', columns=('Short',))
            for entry in needed[:CORP_PLAN_ROW_LIMIT]:
                line = c(parent=parent, align=TP, height=22, state=UP)
                cell = c(parent=line, align=TR, width=72, state=UD)
                t(cell, m(BAD, '<b>%s</b>' % corp_count(entry['short'])), align=CRE)
                t(line, e(entry['name']), align=TL, padLeft=14, padTop=4, maxLines=1)
            if parts:
                self.PlanHeader(parent, 'Components short', columns=('Short',))
                for entry in parts[:CORP_PLAN_ROW_LIMIT]:
                    line = c(parent=parent, align=TP, height=22, state=UP)
                    cell = c(parent=line, align=TR, width=72, state=UD)
                    t(cell, m(BAD, '<b>%s</b>' % corp_count(entry['short'])), align=CRE)
                    t(line, e(entry.get('name') or 'type %s' % entry.get('typeID')), align=TL, padLeft=14, padTop=4, maxLines=1)





        def BlockerFilters(self, strip_row):
            # P4d: the Blockers tab's group-by controls, drawn onto the tab strip the layout
            # does not own; the layout file draws the columns under it.
            o = self.o
            mode = o.blocker_group
            for key, label in reversed(CORP_BLOCKER_GROUP_MODES):
                p(strip_row, lambda holder, key=key, label=label: h(
                    holder, label, on=mode == key, height=22, align=CLE,
                    on_click=lambda: o.set_blocker_group(key)), align=TR, padLeft=3)
            group_label = c(parent=strip_row, align=TR, width=10, padLeft=8, padRight=4,
                                    state=UD)
            group_label.width = t(group_label, f('Group by'), align=CLE).textwidth + 2

        def JobFilters(self, strip_row, plans, corp):
            # P4d: the Jobs tab's status filters, drawn onto the tab strip the layout does
            # not own; the layout file draws the board and the aside under it.
            o = self.o
            counts = corp_job_counts(corp, o.job_board)
            status = o.job_status
            for key, label in reversed(CORP_JOB_FILTERS):
                p(strip_row, lambda holder, key=key, label=label: h(
                    holder, '%s %d' % (label, counts.get(key, 0)), on=status == key, height=22,
                    align=CLE, on_click=lambda: o.set_paged('job_status', key)), align=TR,
                    padLeft=3)

        def PlanBlockersPlain(self, plans, corp):
            # The Blockers tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('plans:blockers', parent=self.main, align=TA)
            if plans.get('notice'):
                g(scroll, e(plans.get('notice')), padTop=0).padBottom = 12
            blockers = plans.get('ceoBlockers') or []
            groups = corp_blocker_groups(blockers, corp_blocker_goals(plans))
            if not blockers:
                z(scroll, 'Nothing is blocked', 'Nothing in the plans waits on the CEO.')
            for entry in groups:
                t(scroll, '<b>%s</b>  %s' % (e(entry['goal']), f('%s in %s' % (
                    q(entry['count'], 'blocked item'), q(len(entry['groups']), 'group')))),
                  align=TP, padTop=8, maxLines=1)
                for group in entry['groups']:
                    t(scroll, '%s  <b>%s</b>' % (m(WARN, e(group['tag'])), e(group['title'])),
                      align=TP, padTop=2, maxLines=1)
                    for item in group['items'][:6]:
                        t(scroll, d(e(item['name'])), align=TP, padLeft=14, maxLines=1)
            if blockers and not corp.get('isCEO'):
                t(scroll, f('Only the CEO can clear these.'), align=TP, padTop=4)
            blueprints = (plans.get('blueprints') or {}).get('items') or []
            if blueprints:
                t(scroll, u('Blueprints to buy'), align=TP, padTop=12)
                for item in blueprints[:8]:
                    price = item.get('price')
                    t(scroll, '%s  %s' % (e(item.get('name') or ''),
                                          d('%s ISK' % F(price) if price else 'price not known yet')),
                      align=TP, padTop=2, maxLines=1)
            goals = dict((goal.get('name'), goal) for goal in plans.get('goals') or [])
            stuck = [goals[entry['goal']] for entry in groups
                     if entry['goal'] in goals and not entry.get('corporation')]
            if stuck:
                t(scroll, u('Bill of materials'), align=TP, padTop=12)
                for goal in stuck:
                    bill = (goal.get('plan') or {}).get('bill') or []
                    short = len([line for line in bill if float(line.get('short') or 0) > 0])
                    t(scroll, '%s  %s' % (e(goal.get('name') or ''),
                                          d('%d of %d in stock' % (len(bill) - short, len(bill))
                                            if bill else 'no bill')), align=TP, padTop=2, maxLines=1)
            t(scroll, u('Other blocked work'), align=TP, padTop=12)
            other = [spare.get('name') or '' for spare in (plans.get('stockpile') or {}).get('goals') or []
                     if spare.get('status') == 'blocked']
            other += ['Ship order: %s' % (order.get('typeName') or order.get('name') or '')
                      for order in plans.get('shipOrders') or []
                      if order.get('status') not in ('ready', None)]
            if not other:
                t(scroll, d('No spare hull or ship order is held up.'), align=TP, padTop=2)
            for name in other[:12]:
                t(scroll, '<b>%s</b>' % e(name), align=TP, padTop=2, maxLines=1)

        def PlanJobsPlain(self, plans, corp):
            # The Jobs tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('plans:jobs', parent=self.main, align=TA)
            if plans.get('notice'):
                g(scroll, e(plans.get('notice')), padTop=0).padBottom = 12
            o = self.o
            board = o.job_board
            counts = corp_job_counts(corp, board)
            if plans.get('jobs') is None:
                g(scroll, 'The job board is not running on this server.', padTop=0)
                return
            if board is None:
                o.want_read('job')
                g(scroll, d(e(o.job_message or 'Loading the job board...')), padTop=0)
                return
            groups = board.get('groups') or []
            if not groups:
                t(scroll, d('No jobs here: nothing in the plans needs building.'
                            if o.job_status == 'all' else 'No %s jobs.' % o.job_status),
                  align=TP, padTop=8)
            for group in groups:
                lines = group.get('lines') or []
                ships = group.get('key') == 'ships'
                t(scroll, '<b>%s</b>  %s' % (e(group.get('title') or ''),
                                             f(q(len(lines), 'line') + ' on this page')),
                  align=TP, padTop=8, maxLines=1)
                for line in lines:
                    runs = line.get('jobs') if ships else line.get('runs')
                    label, tone = CORP_JOB_STATES.get(line.get('status'),
                                                      (line.get('status') or '', 'off'))
                    name = ('%s  %s' % (e(line.get('member') or 'A member'),
                                        e(line.get('name') or '')) if ships
                            else '<b>%s</b>' % e(line.get('name') or ''))
                    t(scroll, '%s  %s  %s' % (name, d('%s  %s' % (label, corp_count(runs))),
                                              f(e(corp_job_why(line)))), align=TP, padLeft=14,
                      maxLines=1)
                    for part in line.get('parts') or []:
                        t(scroll, d(e(part.get('name') or '')), align=TP, padLeft=28,
                          maxLines=1)
            t(scroll, d('%d ready  %d waiting  %d taken' % (
                counts.get('ready', 0), counts.get('waiting', 0), counts.get('taken', 0))),
              align=TP, padTop=8)
            stalled = corp_jobs_stalled(corp, counts)
            if stalled:
                t(scroll, d(e(stalled)), align=TP, padTop=2)
            jobs = plans.get('jobs') or {}
            minerals = jobs.get('minerals') or []
            if minerals:
                t(scroll, u('Minerals short'), align=TP, padTop=8)
                for entry in minerals:
                    t(scroll, '%s  %s' % (m(BAD, corp_count(entry.get('short'))),
                                          e(entry.get('name') or 'type %s' % entry.get('typeID'))),
                      align=TP, padLeft=14, maxLines=1)
                t(scroll, f('Miners start with ore for these minerals. Bought ore goes to Industry.'),
                  align=TP, padTop=2)
            failed = jobs.get('failed') or []
            if failed:
                t(scroll, u('Could not start'), align=TP, padTop=8)
                for entry in failed:
                    t(scroll, m(BAD, '%s: %s' % (e(entry.get('name') or ''),
                                                 e(entry.get('reason') or ''))),
                      align=TP, padLeft=14, maxLines=1)

        def PlanStockPlain(self, plans):
            # The Stock tab without a usable layout: the same text, read only, no controls.
            scroll = self.O('plans:stock', parent=self.main, align=TA)
            if plans.get('notice'):
                g(scroll, e(plans.get('notice')), padTop=0).padBottom = 12
            stock = plans.get('stockpile') or {}
            spares = int(stock.get('spares') or 0)
            t(scroll, '%s  %s' % (u('Spare hulls'), f('%d per step' % spares)), align=TP,
              padTop=8, maxLines=1)
            if not stock.get('goals'):
                t(scroll, d('Nothing to stock.' if spares else 'The stockpile is off.'),
                  align=TP, padTop=2)
            for kit in stock.get('goals') or []:
                status = (kit.get('status') or 'unsupported').capitalize()
                t(scroll, '%s  %s  %s / %s  %s' % (
                    e(kit.get('name') or ''), f(e(kit.get('fit') or 'hull only')),
                    corp_count(kit.get('have')), corp_count(kit.get('quantity')), d(status)),
                  align=TP, padLeft=14, padTop=2, maxLines=1)
            for key, title, more in (('ammo', 'Ammo stock', 'last 7 days of use'),
                                     ('fuel', 'Fuel blocks', 'structures'),
                                     ('cargo', 'Spare charges', 'spare kits')):
                if plans.get(key) is None:
                    continue
                t(scroll, '%s  %s' % (u(title), d(more)), align=TP, padTop=8, maxLines=1)
                if not plans[key]:
                    t(scroll, d('No ammo used. Each ratting trip draws one fitted load.'),
                      align=TP, padTop=2)
                for entry in plans[key]:
                    short = int(entry.get('short') or 0)
                    tag = ('Restock below %s' % corp_count(entry['restockBelow'])) if entry.get('restockWaits') else (
                        'Short' if short else 'Ready')
                    t(scroll, '%s  %s / %s  %s' % (
                        e(entry.get('name') or ''), corp_count(entry.get('have')),
                        corp_count(entry.get('target')), d(tag)), align=TP, padLeft=14,
                      padTop=2, maxLines=1)

        def CopyText(self, value):
            try:
                blue.pyos.SetClipboardData(value)
                say('Copied to the clipboard.')
            except Exception:
                say('Could not reach the clipboard.')



        def ChipFlow(self, holder, names, per_line=4):
            lines = 0
            for start in range(0, len(names), per_line):
                line = r(holder, 22, padTop=4 if lines else 0)
                for name in names[start:start + per_line]:
                    p(line, lambda box, name=name: h(box, e(name), align=CLE), padRight=4)
                lines += 1
            holder.height = lines * 26




        def PageQueue(self, corp, needs):
            # P4 of the UI framework: the Orders tab is drawn from layouts/queue.orders.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names and keeps the tab strip; a missing or broken layout
            # draws a plain read-only list. The Copying tab is unchanged.
            o = self.o
            self.StripTabs(CORP_QUEUE_TABS, o.queue_tab, {}, o.set_queue_tab)
            if o.queue_tab == 'copying':
                self.PageCopying(corp)
                return
            board = o.queue_board
            if board is None:
                o.want_read('queue')
                scroll = self.O('queue', parent=self.main, align=TA)
                t(card(scroll), d(e(o.queue_message or 'Loading the work queue...')), align=TP)
                return
            scope = {'corp': corp, 'board': board, 'rows': board.get('rows') or [],
                     'chips': board.get('chips') or {},
                     'rule': board.get('rule') or '',
                     'pager': corp_page_line(board),
                     'median': ('Median wait, last 24 h: ' + board['medianWords']) if board.get('medianWords') else ''}
            if self.DrawLayoutPage('queue.orders', self.main, scope,
                                   restore=lambda: self.StripTabs(CORP_QUEUE_TABS, o.queue_tab, {}, o.set_queue_tab)):
                return
            scroll = self.O('queue', parent=self.main, align=TA)
            g(scroll, e(board.get('rule') or ''), padTop=0).padBottom = 12
            body = card(scroll, padTop=8)
            rows = board.get('rows') or []
            if not rows:
                t(body, d('Nothing here.'), align=TP)
            for item in rows:
                who = item.get('member')
                t(body, '<b>%s</b> %s' % (e(item.get('label') or item.get('orderID') or ''),
                                          d(e('%s - %s' % (item.get('type'),
                                                           'taken by %s' % who if who else 'open')))),
                  align=TP, padTop=8, maxLines=1)
                if item.get('reason'):
                    t(body, d(e(item['reason'])), align=TP)
                if item.get('blockedBy'):
                    t(body, m(WARN, e('Nobody can take it: ' + item['blockedBy'])), align=TP)
            if board.get('medianWords'):
                t(body, f(e('Median wait, last 24 h: ' + board['medianWords'])), align=TP, padTop=6)

        def PageCopying(self, corp):
            # Owner 2 Dec + 7 Dec: the blueprint originals in the corp's research centers,
            # their copies and the goal the CEO sets per center, each center a collapsible
            # list. P4 of the UI framework: drawn from layouts/queue.copying.json
            # (components in lu_ui.py); this method binds the data. A missing or broken
            # layout draws a plain read-only list, never a blank page.
            o = self.o
            board = o.queue_board
            if board is None:
                o.want_read('queue')
                scroll = self.O('copygoals', parent=self.main, align=TA)
                t(card(scroll), d(e(o.queue_message or 'Loading the copying tab...')), align=TP)
                return
            scope = {'corp': corp, 'board': board, 'isCEO': bool(corp.get('isCEO')),
                     'ceo': bool(corp.get('isCEO')) and not o.busy,
                     'hint': board.get('hint') or '', 'centers': board.get('centers') or []}
            if self.DrawLayoutPage('queue.copying', self.main, scope):
                return
            scroll = self.O('copygoals', parent=self.main, align=TA)
            g(scroll, e(scope['hint']), padTop=0).padBottom = 12
            if not scope['centers']:
                z(scroll, 'No blueprint originals', 'Blueprint originals in your research centers show here.')
            for center in scope['centers']:
                body = card(scroll, e(center.get('title') or ''))
                for entry in center.get('rows') or []:
                    t(body, '<b>%s</b>  %s' % (e(entry.get('name') or 'Blueprint'),
                                               d('Copies %s  Coming %s  Goal %s' % (
                                                   corp_count(entry.get('copies')), corp_count(entry.get('coming')),
                                                   corp_copy_goal_value(entry)))), align=TP, padTop=6)
            if not corp.get('isCEO'):
                t(scroll, f('Only the CEO can set copy goals.'), align=TP, padTop=4)

        def PageMarket(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/market.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names; a missing or broken layout draws a plain read-only list.
            board = self.o.market_board
            if board is None:
                self.o.want_read('market')
                z(self.main, 'Market', self.o.market_message or 'Loading the market...')
                return
            scope = {'corp': corp, 'board': board, 'kpis': board.get('kpis') or [],
                     'cards': board.get('cards') or []}
            if self.DrawLayoutPage('market.main', self.main, scope):
                return
            scroll = self.O('market', parent=self.main, align=TA)
            body = card(scroll, 'Market')
            for caption, value, small, tone in scope['kpis']:
                t(body, '<b>%s</b>  %s' % (e(caption), e(value)), align=TP, padTop=3)
            for title, rows, more in scope['cards']:
                t(body, '<b>%s</b>' % e(title), align=TP, padTop=6)
                for head, detail in rows:
                    t(body, '%s  %s' % (e(head), d(e(detail))), align=TP, padTop=2)

        def Chips(self, parent, entries, name):
            now, room = getattr(self.o, name), CORP_CHIP_ROOM.get(self.size_class, 860)
            line, used = r(parent, 22, padBottom=4), 0
            for key, label in entries:
                draw = lambda where, key=key, label=label: h(where, label, on=now == key, height=22, padRight=3,
                                                                on_click=lambda: self.o.set_paged(name, key))
                box = draw(line)
                if used and used + box.width > room:
                    box.Close()
                    line, used = r(parent, 22, padBottom=4), 0
                    box = draw(line)
                used += box.width

        def Pager(self, body, board, key, line):
            foot = r(body, 26, padTop=10)
            offset = int(board.get('offset') or 0)
            limit = int(board.get('limit') or (CORP_JOB_PAGE if key == 'job' else 25))
            name = key + '_offset'
            A(foot, [dict(label='&lt;', func=self.o.set_paged, args=(name, max(0, offset - limit)),
                                enabled=offset > 0),
                           dict(label='&gt;', func=self.o.set_paged, args=(name, offset + limit),
                                enabled=offset + limit < int(board.get('total') or 0))])
            t(foot, f(line), align=CLE)

        def PlanShips(self, parent, orders):
            toggled = self.o.plan_toggled
            waiting = len([order for order in orders if order.get('orderKind') in ('replacement', 'starter')])
            body = card(parent, 'Ship orders', more='%d without a ship' % waiting if waiting else 'planned before projects')
            for order in orders:
                key = 'o%s' % order.get('goalID')
                status = order.get('status') or 'unsupported'
                line = l(parent=body, align=TP, height=22, hoverColor=RA,
                                 onClick=lambda key=key: self.o.toggle_plan(key))
                p(line, lambda holder, status=status: h(holder, status.capitalize(), align=CRE,
                                                             tone=CORP_PLAN_TONES.get(status, 'off')), align=TR)
                t(line, '%s <b>%s</b>  %s' % (m(CORP_ACCENT, '-' if key in toggled else '+'), e(
                    order.get('name') or ''), f(e(CORP_ORDER_KINDS.get(order.get('orderKind'), '')))),
                     align=TL, padTop=4)
                if key in toggled:
                    self.PlanGoal(body, order)

        def PlanGoal(self, parent, goal):
            status = goal.get('status') or 'unsupported'
            tone = CORP_PLAN_TONES.get(status, 'off')
            plan = goal.get('plan') or {}
            body = card(parent)
            head = r(body, 22)
            p(head, lambda holder: h(holder, status.capitalize(), tone=tone, align=CRE),
                align=TR)
            t(head, '<b>%s</b>' % e(goal.get('name') or 'Goal'), EveLabelMedium, align=TL, padTop=2)
            parts = ['%s %s %s %s' % ('Build' if goal.get('kind') == 'manufacture' else 'Deliver',
                                      corp_count(goal.get('quantity')), TIMES,
                                      e(goal.get('typeName') or 'type %s' % goal.get('typeID')))]
            seconds = (plan.get('estimates') or {}).get('jobTimeSeconds')
            if seconds:
                parts.append('about %s of jobs' % corp_duration(seconds))
            t(body, d((' %s ' % MIDDOT).join(parts)), align=TP, padTop=2)
            if goal.get('reason'):
                t(body, m(tone_hex(tone), e(goal.get('reason'))), align=TP, padTop=4)
            for line in corp_short_parts_lines(goal):
                t(body, m(tone_hex(tone), e(line)), align=TP, padTop=2)
            waits = [entry for entry in plan.get('blockers') or [] if entry.get('ceoOnly')]
            if waits:
                t(body, m(BAD, 'Waits on the CEO: %s' % ', '.join(
                    e(entry.get('name') or corp_blocker_label(entry.get('code'))) for entry in waits)),
                    align=TP, padTop=4)
            for entry in plan.get('blockers') or []:
                if not entry.get('ceoOnly'):
                    why = ' - %s' % e(entry['reason']) if entry.get('reason') else ''
                    t(body, f('%s: %s%s' % (corp_blocker_label(entry.get('code')),
                                                   e(entry.get('name') or ''), why)), align=TP, padTop=2)
            goal_key = 'g%s:' % goal.get('goalID')
            toggled = self.o.plan_toggled
            if plan.get('tree'):
                self.PlanHeader(body, 'Requirements')
                rows, cut = corp_plan_rows(plan['tree'], toggled, goal_key)
                for depth, node, key, branch, is_open in rows:
                    self.PlanLine(body, node, depth, key if branch else None, is_open)
                if cut:
                    t(body, f('Showing the first %d rows: close a branch to see the rest.' % len(rows)),
                         align=TP, padTop=4)
            bill = plan.get('bill') or []
            if bill:
                bill_key = goal_key + 'bill'
                short = [entry for entry in bill if float(entry.get('short') or 0) > 0]
                shown = bill if bill_key in toggled else short
                head = self.PlanHeader(body, 'Bill of materials')
                if len(shown) < len(bill) or bill_key in toggled:
                    link(head, 'show all %d' % len(bill) if bill_key not in toggled else 'short only',
                         lambda: self.o.toggle_plan(bill_key), padLeft=8)
                if not shown:
                    t(body, f('Everything on the bill is in stock.'), align=TP, padTop=4)
                for entry in shown[:CORP_PLAN_ROW_LIMIT]:
                    self.PlanLine(body, entry)

        def PlanHeader(self, parent, title, columns=None):
            head = r(parent, 20, padTop=12)
            X(head)
            for label in columns or ('Short', 'In stock', 'Needed'):
                cell = c(parent=head, align=C.TORIGHT, width=72, state=C.UI_DISABLED)
                t(cell, f('<b>%s</b>' % label.upper()), align=C.CENTERRIGHT)
            t(head, u(title), align=C.TOLEFT, padTop=3)
            return head

        def PlanLine(self, parent, node, depth=0, key=None, is_open=False):
            short = float(node.get('short') or 0) > 0
            attributes = dict(parent=parent, align=TP, height=22,
                              bgColor=i(CORP_BAD_RGBA, 0.07) if short else (0.0, 0.0, 0.0, 0.0))
            if key:
                line = l(onClick=lambda: self.o.toggle_plan(key), hoverColor=RA,
                                 **attributes)
            else:
                line = c(state=UP, **attributes)
            cell = c(parent=line, align=TR, width=72, state=UD)
            t(cell, m(BAD, '<b>%s</b>' % corp_count(node.get('short'))) if short else f('0'),
                 align=CRE)
            for value in (node.get('inStock'), node.get('needed')):
                cell = c(parent=line, align=TR, width=72, state=UD)
                t(cell, corp_count(value), align=CRE)
            name = c(parent=line, align=TA, padLeft=depth * 14, state=UP)
            mark = c(parent=name, align=TL, width=14, state=UD)
            if key:
                t(mark, m(CORP_ACCENT, '-' if is_open else '+'), align=CLE)
            activity = node.get('activity')
            title = e(node.get('name') or 'type %s' % node.get('typeID'))
            if activity in CORP_PLAN_ACTIVITY_WORDS:
                title = '%s %s' % (f(CORP_PLAN_ACTIVITY_WORDS[activity]), title)
            t(name, title, align=TL, padTop=4, maxLines=1)
            runs = int(node.get('runs') or 0)
            if runs and activity == 'invention':
                detail = '  %s at %d%%' % (q(runs, 'attempt'), int(round(float(node.get('chance') or 0) * 100)))
                if node.get('decryptor'):
                    detail += ', with a decryptor'
                t(name, f(detail), align=TL, padTop=4)
            elif runs and activity == 'copy':
                t(name, f('  %d %s of %s' % (runs, 'copy' if runs == 1 else 'copies', q(int(node.get('licensedRuns') or 1), 'run'))),
                     align=TL, padTop=4)
            elif runs:
                t(name, f('  %s' % q(runs, 'run')), align=TL, padTop=4)
            for code in node.get('blockers') or []:
                p(name, lambda holder, code=code: h(
                    holder, corp_blocker_label(code), tone='warn' if code in CORP_BLOCKERS_CORP_FIXES else 'bad',
                    align=CLE, height=16), padLeft=6)
            return line


        # ---- P2: the Plans page drawn from layouts/production.goals.json ----------------
        # Each method below draws one block of a layout file. The layout decides which blocks
        # run, in which order, which data path feeds each one and what its labels say; the
        # drawing (and so the look) is here, unchanged from the page's own code above. The
        # page's own PagePlans is the fallback: it runs when the layout is missing, broken,
        # or leaves out a block type this page does not register.

        COMPONENTS = ('kpis', 'scroll', 'hint', 'line', 'empty', 'ship_orders', 'goal_card',
                      'goal_head', 'goal_summary', 'goal_reason', 'goal_ceo_waits', 'goal_blockers',
                      'requirements', 'bill', 'materials_needed')

        def LayoutComponent(self, kind):
            # 'goal_card' -> LayoutGoalCard, and so on. One name per block type.
            return getattr(self, 'Layout' + ''.join(part.capitalize() for part in kind.split('_')))

        def LayoutFunctions(self):
            return {'bottleneck': lambda corp: corp_bottleneck_line(corp, corp_time.time()),
                    'ceo_blockers': lambda plans: (plans or {}).get('ceoBlockers') or [],
                    'present': lambda plans, key: (plans or {}).get(key) is not None,
                    'missing': lambda plans, key: (plans or {}).get(key) is None}

        # Pages that press real calls from scope values their builders read: a layout with a
        # repeat block (its `as` can rebind those values) draws the page's own code instead.
        NO_REPEAT_PAGES = ('operations.main', 'members.summary')

        def DrawLayoutPage(self, key, parent, scope, restore=None):
            layout = self.layouts.get(key)
            if layout is None:
                return False
            components = dict((kind, self.LayoutComponent(kind)) for kind in self.COMPONENTS)
            # P4 pages register their block types with the kit (lu_ui_page_components), so
            # their drawing lives outside this file; the page's own components stay as the
            # pilot page has them.
            components.update(lu_ui_page_components(self))
            context = {'components': components, 'functions': self.LayoutFunctions()}
            def drawFallback():
                # A layout the client cannot draw must not take the page down: clear what it
                # drew, put back what was drawn under it (the page's tab strip), and let
                # PagePlans draw the page's own code, as with a missing layout. The problem
                # check runs before drawing, but the page may already have drawn controls
                # onto the strip (the Production filters), so it flushes like the exception.
                parent.Flush()
                self.scrolls = {}
                self.edits = []
                self.combos = []
                if restore is not None:
                    restore()
                return False
            try:
                if lu_ui_layout_problem(layout, components, context['functions']):
                    return drawFallback()
                if key in self.NO_REPEAT_PAGES and layout_has_repeat(layout):
                    return drawFallback()
                lu_ui_render(layout.get('blocks') or [], parent, scope, context)
            except Exception:
                return drawFallback()
            return True

        def LayoutKpis(self, parent, block, scope, context):
            figures = row(parent, 48, padBottom=14)
            for item in block.get('items') or []:
                if not isinstance(item, dict):
                    continue
                caption = lu_ui_template(item.get('caption') or '', scope, context['functions'])
                value = lu_ui_template(item.get('value'), scope, context['functions'])
                tone = lu_ui_template(item.get('tone'), scope, context['functions']) if 'tone' in item else None
                attributes = {}
                if 'small' in item:
                    attributes['small'] = lu_ui_template(item.get('small'), scope, context['functions'])
                attributes['width'] = item.get('width', 0.25)
                attributes['padRight'] = item.get('padRight', 6)
                kpi(figures, caption, value, tone=tone, **attributes)

        def LayoutScroll(self, parent, block, scope, context):
            key = lu_ui_template(block.get('key') or '', scope, context['functions'])
            scroll = self.O(key, parent=parent, align=C.TOALL)
            lu_ui_render(block.get('blocks') or [], scroll, scope, context)

        def LayoutHint(self, parent, block, scope, context):
            value = lu_ui_template(block.get('value') or '', scope, context['functions'])
            box = hint_box(parent, escape(value), padTop=block.get('padTop', 0))
            box.padBottom = block.get('padBottom', 12)

        def LayoutLine(self, parent, block, scope, context):
            value = lu_ui_template(block.get('value') or '', scope, context['functions'])
            style = block.get('style')
            if style == 'warn':
                value = colored(WARN, value)
            elif style == 'dim':
                value = dim(value)
            elif style == 'faint':
                value = faint(value)
            attributes = {}
            for name in ('padTop', 'padBottom', 'maxLines', 'left', 'top'):
                if name in block:
                    attributes[name] = block[name]
            text(parent, value, align=getattr(C, block.get('align') or 'TOTOP', C.TOTOP), **attributes)

        def LayoutEmpty(self, parent, block, scope, context):
            title = lu_ui_template(block.get('title') or '', scope, context['functions'])
            sub = lu_ui_template(block.get('sub') or '', scope, context['functions'])
            empty(parent, title, sub)

        def LayoutShipOrders(self, parent, block, scope, context):
            orders = lu_ui_eval(block.get('data'), scope, context['functions']) if block.get('data') else None
            orders = orders or []
            toggled = self.controller.plan_toggled
            waiting = len([order for order in orders if order.get('orderKind') in ('replacement', 'starter')])
            inner = dict(scope)
            inner['waiting'] = waiting
            title = lu_ui_template(block.get('title') or 'Ship orders', scope, context['functions'])
            if waiting:
                more = lu_ui_template(block.get('more') or '', inner, context['functions'])
            else:
                more = lu_ui_template(block.get('more_empty') or '', inner, context['functions'])
            body = card(parent, title, more=more)
            for order in orders:
                if not isinstance(order, dict):
                    continue
                key = 'o%s' % order.get('goalID')
                status = order.get('status') or 'unsupported'
                line = Clickable(parent=body, align=C.TOTOP, height=22, hoverColor=CORP_RAISE_RGBA,
                                 onClick=lambda key=key: self.controller.toggle_plan(key))
                pin(line, lambda holder, status=status: chip(holder, status.capitalize(), align=C.CENTERRIGHT,
                                                             tone=CORP_PLAN_TONES.get(status, 'off')), align=C.TORIGHT)
                text(line, '%s <b>%s</b>  %s' % (colored(CORP_ACCENT, '-' if key in toggled else '+'),
                                                 escape(order.get('name') or ''),
                                                 faint(escape(CORP_ORDER_KINDS.get(order.get('orderKind'), '')))),
                     align=C.TOLEFT, padTop=4)
                if key in toggled:
                    order_scope = dict(scope)
                    order_scope['goal'] = order
                    lu_ui_render(block.get('expanded') or [], body, order_scope, context)

        def LayoutGoalCard(self, parent, block, scope, context):
            body = card(parent)
            lu_ui_render(block.get('blocks') or [], body, scope, context)

        def LayoutGoalHead(self, parent, block, scope, context):
            goal = scope.get('goal') or {}
            status = goal.get('status') or 'unsupported'
            tone = CORP_PLAN_TONES.get(status, 'off')
            head = row(parent, 22)
            pin(head, lambda holder: chip(holder, status.capitalize(), tone=tone, align=C.CENTERRIGHT),
                align=C.TORIGHT)
            text(head, '<b>%s</b>' % escape(goal.get('name') or 'Goal'), EveLabelMedium, align=C.TOLEFT, padTop=2)

        def LayoutGoalSummary(self, parent, block, scope, context):
            goal = scope.get('goal') or {}
            plan = goal.get('plan') or {}
            parts = ['%s %s %s %s' % ('Build' if goal.get('kind') == 'manufacture' else 'Deliver',
                                      corp_count(goal.get('quantity')), TIMES,
                                      escape(goal.get('typeName') or 'type %s' % goal.get('typeID')))]
            seconds = (plan.get('estimates') or {}).get('jobTimeSeconds')
            if seconds:
                parts.append('about %s of jobs' % corp_duration(seconds))
            text(parent, dim((' %s ' % MIDDOT).join(parts)), align=C.TOTOP, padTop=2)

        def LayoutGoalReason(self, parent, block, scope, context):
            goal = scope.get('goal') or {}
            tone = CORP_PLAN_TONES.get(goal.get('status') or 'unsupported', 'off')
            if goal.get('reason'):
                text(parent, colored(tone_hex(tone), escape(goal.get('reason'))), align=C.TOTOP, padTop=4)
            for line in corp_short_parts_lines(goal):
                text(parent, colored(tone_hex(tone), escape(line)), align=C.TOTOP, padTop=2)

        def LayoutGoalCeoWaits(self, parent, block, scope, context):
            plan = (scope.get('goal') or {}).get('plan') or {}
            waits = [entry for entry in plan.get('blockers') or [] if entry.get('ceoOnly')]
            if not waits:
                return
            text(parent, colored(BAD, 'Waits on the CEO: %s' % ', '.join(
                escape(entry.get('name') or corp_blocker_label(entry.get('code'))) for entry in waits)),
                align=C.TOTOP, padTop=4)

        def LayoutGoalBlockers(self, parent, block, scope, context):
            plan = (scope.get('goal') or {}).get('plan') or {}
            for entry in plan.get('blockers') or []:
                if entry.get('ceoOnly'):
                    continue
                why = ' - %s' % escape(entry['reason']) if entry.get('reason') else ''
                text(parent, faint('%s: %s%s' % (corp_blocker_label(entry.get('code')),
                                                 escape(entry.get('name') or ''), why)), align=C.TOTOP, padTop=2)

        def LayoutRequirements(self, parent, block, scope, context):
            goal = scope.get('goal') or {}
            tree = (goal.get('plan') or {}).get('tree')
            if not tree:
                return
            title = lu_ui_template(block.get('title') or 'Requirements', scope, context['functions'])
            self.PlanHeader(parent, title, columns=block.get('columns'))
            goal_key = 'g%s:' % goal.get('goalID')
            rows, cut = corp_plan_rows(tree, self.controller.plan_toggled, goal_key)
            for depth, node, key, branch, is_open in rows:
                self.PlanLine(parent, node, depth, key if branch else None, is_open)
            if cut and block.get('cut'):
                cut_scope = dict(scope)
                cut_scope['rows'] = len(rows)
                text(parent, faint(lu_ui_template(block.get('cut'), cut_scope, context['functions'])),
                     align=C.TOTOP, padTop=4)

        def LayoutMaterialsNeeded(self, parent, block, scope, context):
            self.MaterialsNeeded(parent, scope.get('plans') or {})

        def LayoutBill(self, parent, block, scope, context):
            goal = scope.get('goal') or {}
            bill = (goal.get('plan') or {}).get('bill') or []
            if not bill:
                return
            goal_key = 'g%s:' % goal.get('goalID')
            bill_key = goal_key + 'bill'
            toggled = self.controller.plan_toggled
            short = [entry for entry in bill if float(entry.get('short') or 0) > 0]
            shown = bill if bill_key in toggled else short
            title = lu_ui_template(block.get('title') or 'Bill of materials', scope, context['functions'])
            head = self.PlanHeader(parent, title, columns=block.get('columns'))
            if len(shown) < len(bill) or bill_key in toggled:
                link_scope = dict(scope)
                link_scope['total'] = len(bill)
                label = lu_ui_template(block.get('link_short') if bill_key in toggled else block.get('link_all'),
                                       link_scope, context['functions'])
                link(head, label, lambda: self.controller.toggle_plan(bill_key), padLeft=8)
            if not shown and block.get('empty'):
                text(parent, faint(lu_ui_template(block.get('empty'), scope, context['functions'])),
                     align=C.TOTOP, padTop=4)
            for entry in shown[:CORP_PLAN_ROW_LIMIT]:
                self.PlanLine(parent, entry)


        def PageLadders(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/ladders.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the grid, the resolved view and the picker rows the layout names; a missing or
            # broken layout draws a plain read-only list, never a blank page.
            setup = corp.get('ladderSetup')
            if not isinstance(setup, dict) or not setup.get('available'):
                g(self.main, 'Ladders need reference data on this server.', padTop=0)
                return
            o = self.o
            grid = corp_ladder_grid(corp)
            view = o.ladder_view
            helping = view == 'help'
            if helping:
                view_key = None
            else:
                if not isinstance(view, tuple) or not self.LadderKnown(grid, view[0]):
                    view = corp_ladder_default_view(grid)
                view_key = view[0]
            picker_rows = []
            if grid['problems'] or grid['later'] or grid['notes']:
                note = 'what is stuck' if grid['problems'] else ('not flown yet' if grid['later'] else 'notes')
                picker_rows.append({'key': 'problems', 'title': 'Setup problems', 'note': note,
                                    'bad': len(grid['problems']), 'soon': len(grid['later']),
                                    'sub': False, 'role': None})
            for entry in grid['rows']:
                bad, soon = corp_ladder_row_counts(entry)
                picker_rows.append({'key': entry['key'], 'title': entry['title'],
                                    'note': entry.get('note') or '', 'bad': bad, 'soon': soon,
                                    'sub': entry['kind'] == 'sub', 'role': entry['role']})
            picker_rows.append({'key': 'all', 'title': 'All', 'note': 'every member',
                                'bad': 0, 'soon': 0, 'sub': False, 'role': None})
            picker_rows.append(corp_pi_pick(setup))
            scope = {'corp': corp, 'setup': setup, 'grid': grid, 'helping': helping,
                     'view_key': view_key,
                     'open_step': view[1] if isinstance(view, tuple) else None,
                     'picker_rows': picker_rows}
            if self.DrawLayoutPage('ladders.main', self.main, scope):
                return
            scroll = self.O('ladders', parent=self.main, align=TA)
            body = card(scroll, 'Ladders')
            for entry in picker_rows:
                t(body, '<b>%s</b>  %s' % (e(entry['title']), d(e(entry['note']))), align=TP, padTop=4)
            for item in grid['problems']:
                t(body, m(BAD, e(item['text'])), align=TP, padTop=2)

        def LadderKnown(self, grid, key):
            return key in ('problems', 'all', 'pi') or any(entry['key'] == key for entry in grid['rows'])

        def PageRecruitment(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/recruitment.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names; a missing or broken layout draws a plain read-only list.
            recruitment = corp.get('recruitment')
            if recruitment is None:
                self.Missing('Recruitment')
                return
            scope = {'corp': corp, 'recruitment': recruitment, 'ceo': self.Ceo(corp),
                     'isCEO': bool(corp.get('isCEO'))}
            if self.DrawLayoutPage('recruitment.main', self.main, scope):
                return
            scroll = self.O('recruitment', parent=self.main, align=TA)
            body = card(scroll, 'Recruitment')
            applications = recruitment.get('applications') or []
            if not applications:
                z(body, 'Nobody is waiting', 'Applications arrive every hour or so. Campaigns bring more.')
            for application in applications:
                t(body, '<b>%s</b>  %s' % (e(application.get('name')),
                                           d(e(application.get('careerTitle') or application.get('careerRole') or ''))),
                     align=TP, padTop=6)
            for career in recruitment.get('careers') or []:
                t(body, '%s  %s ISK' % (e(career.get('title') or career.get('role')), F(career.get('joinBonus'))),
                     align=TP, padTop=2)
            if not corp.get('isCEO'):
                t(scroll, f('Only the CEO can accept or reject.'), align=TP)
        def PagePrograms(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/programs.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names; a missing or broken layout draws a plain read-only
            # list, never a control, so no press can go out from a page it cannot draw.
            programs = corp.get('programs')
            if programs is None:
                self.Missing('Corp programs')
                return
            if self.DrawLayoutPage('programs.main', self.main, {'corp': corp, 'programs': programs}):
                return
            scroll = self.O('programs', parent=self.main, align=TA)
            body = card(scroll, 'Programs')
            srp = programs.get('srp') or {}
            for title, on, rows in (
                    ('Ore buyback', True, corp_buyback_rows(programs)),
                    ('Ship replacement (SRP)', srp.get('enabled'), corp_srp_rows(programs))):
                t(body, '<b>%s</b>  %s' % (e(title), 'On' if on else 'Off'), align=TP, padTop=6)
                for label, value in rows:
                    t(body, '%s  <b>%s</b>' % (e(label), e(value)), align=TP, padTop=2, maxLines=1)
            claims = programs.get('claims') or {}
            t(body, u('SRP claims'), align=TP, padTop=12, padBottom=4)
            open_claims = claims.get('open') or []
            recent = claims.get('recent') or []
            if not open_claims and not recent:
                t(body, f('No claims'), align=TP, padTop=2)
            for claim in open_claims:
                head, money = corp_claim_lines(claim)
                t(body, '%s  %s' % (head, money), align=TP, padTop=2, maxLines=1)
            for claim in recent[:8]:
                head, money = corp_claim_lines(claim)
                t(body, '%s  %s  %s' % (head, money, f(corp_ago(claim.get('decidedSecondsAgo')))),
                  align=TP, padTop=2, maxLines=1)

        def PageCenters(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/centers.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method
            # binds the data the layout names; a missing or broken layout draws a plain
            # read-only list, never a blank page.
            data = corp_centers_data(corp)
            scope = {'corp': corp, 'centers': data, 'isCEO': bool(corp.get('isCEO')), 'ceo': self.Ceo(corp),
                     'distribution': (data or {}).get('distribution') or {},
                     'bottleneck': corp_bottleneck_line(corp, corp_time.time()),
                     'rows': corp_center_rows(corp), 'options': corp_center_add_options(corp),
                     'floors': corp_floor_tables(corp), 'explore': corp_explore_rows(corp),
                     'missions': corp_explore_rows(corp, 'combatMissions', CORP_COMBAT_MISSION_FIELDS),
                     'waiting': corp_waiting_groups(corp),
                     'proposals': corp_center_proposals(corp, corp_time.time())}
            if self.DrawLayoutPage('centers.main', self.main, scope):
                return
            scroll = self.O('centers', parent=self.main, align=TA)
            if data is None:
                z(scroll, 'Not running', 'Operation centers is not running on this server.')
                return
            body = card(scroll, 'Operation centers')
            for entry in scope['rows']:
                t(body, '<b>%s</b>  %s' % (e(entry['name']), d(e(entry['work']))), align=TP, padTop=4)
            if not corp.get('isCEO'):
                t(scroll, f('Only the CEO can change these.'), align=TP)

        def CenterCall(self, method, payload):
            self.o.start_call('CorpCall', {'method': method, 'payload': payload})

        def PageSettings(self, corp, needs):
            # P4 of the UI framework: each topic is drawn from layouts/settings.<topic>.json
            # (components in lu_ui.py). This method binds the rows the layout names; a missing
            # or broken layout draws a plain read-only list, never a blank page.
            topic = self.o.settings_topic
            rows = corp_settings_rows(corp, topic)
            scope = {'corp': corp, 'rows': rows, 'topic': topic,
                     'topic_title': dict(CORP_SETTINGS_TOPICS).get(topic, '')}
            if self.DrawLayoutPage('settings.%s' % topic, self.main, scope):
                return
            scroll = self.O('settings', parent=self.main, align=TA)
            body = card(scroll, dict(CORP_SETTINGS_TOPICS).get(topic, ''))
            if not rows:
                t(body, d('These settings are not running on this server.'), align=TP)
            for entry in rows:
                t(body, '<b>%s</b>  %s' % (e(entry['title']), d(e(entry['now']))), align=TP, padTop=4)
            if not corp.get('isCEO'):
                t(body, f('Only the CEO can change these.'), align=TP, padTop=8)

        def PageFinance(self, corp, needs):
            # P4 of the UI framework: the whole page is drawn from layouts/finance.main.json
            # (components in lu_ui.py, so this file keeps its size tripwire). This method binds
            # the data the layout names; a missing or broken layout draws a plain read-only list.
            treasury = corp.get('treasury')
            if treasury is None:
                self.Missing('The background simulation')
                return
            used, unused = corp_division_split(treasury)
            sim = treasury.get('simulation') or {}
            scope = {'corp': corp, 'treasury': treasury, 'used': used, 'unused': unused,
                     'flow_stopped': not (sim.get('moneyFlow') or {}).get('enabled', True),
                     'member_debt': corp.get('memberDebt'), 'members_at_cap': corp.get('membersAtWalletCap'),
                     'show_member_money': bool(corp.get('memberDebt')) or corp.get('membersAtWalletCap') is not None}
            if self.DrawLayoutPage('finance.main', self.main, scope):
                return
            scroll = self.O('finance', parent=self.main, align=TA)
            body = card(scroll, 'Finance')
            day = treasury.get('lastDay') or {}
            t(body, '<b>Members earned 24h</b>  %s' % F(day.get('gross')), align=TP, padTop=6)
            t(body, '<b>Tax collected 24h</b>  %s' % F(day.get('tax')), align=TP, padTop=2)
            t(body, '<b>Wallets</b>  %s' % F(treasury.get('divisionTotal')), align=TP, padTop=2)
            members = sorted(treasury.get('byMember') or [],
                             key=lambda entry: -float(entry.get('gross') or 0))
            for entry in members[:8]:
                t(body, '%s  %s' % (e(entry.get('name')), F(entry.get('gross'))), align=TP, padTop=2,
                  maxLines=1)

    def type_name(typeID):
        try:
            import evetypes
            return evetypes.GetName(int(typeID))
        except Exception:
            return 'type %s' % typeID

    def location_text(itemID):
        if not itemID:
            return None
        try:
            return cfg.evelocations.Get(itemID).name
        except Exception:
            return None

    class CorpController(object):
        def __init__(self):
            self.corp = None
            self.message = None
            # The last call the server refused, kept in the window until the next call:
            # {'method', 'applicationID', 'message'}.
            self.refusal = None
            self.selected = None
            self.view = None
            self.busy = False
            self.polling = False
            self.neocom = None
            self.fetched_at = None
            self.page = 'overview'
            self.career_filter = None
            self.search = ''
            self.member_sort = 'next'
            self.member_group = 'state'
            self.member_tab = 'summary'
            self.fits = None
            self.fits_key = None
            self.fits_all = False
            self.fits_loading = False
            self.fits_message = None
            self.fit_open = None
            self.stats = None
            self.stats_key = None
            self.stats_loading = False
            self.stats_range = 7
            self.history_kind = 'all'
            self.history_offset = 0
            self.group_open = {}
            self.ladder_view = None
            self.role_choice = {}
            self.center_choice = None
            # (c) Per center, whether its distribution boxes are open; closed by default.
            self.center_open = set()
            # Owner 7 Dec: per research center, whether its Copying list is open.
            self.copying_open = set()
            # Owner 14 Dec: My miners systems the player flipped from their default fold.
            self.miners_flipped = set()
            self.op_selected = None
            self.op_form = {}
            self.op_belt = {}
            self.campaign_kind = 'general'
            self.campaign_role = None
            self.campaign_days = 1
            self.finance_hours = 6
            self.show_empty_divisions = False
            self.plan_toggled = set()
            self.production_tab = 'goals'
            self.queue_tab = 'orders'
            self.blocker_group = 'fix'
            self.blocker_open = {}
            self.blocker_more = set()
            self.job_status = self.queue_filter = 'all'
            self.queue_type = ''
            for key in ('job', 'queue', 'market'):
                self.reset_paged(key)
                setattr(self, key + '_seq', 0)
                setattr(self, key + '_offset', 0)
                setattr(self, key + '_loading', None)
            self.job_open = set()
            self.size_class = 'large'
            self.resize_pending = False
            self.program_edit = set()
            self.settings_topic = CORP_SETTINGS_TOPICS[0][0]
            self.setting_edit = None
            self.who_open = set()
            self.needs_open = {}

        def window(self):
            try:
                return CorpWindow.GetIfOpen()
            except Exception:
                return None

        def open(self):
            try:
                self.open_window()
            except Exception as error:
                # Logged, shown, and left so the next open starts clean: no half-drawn window
                # or view survives to answer "already open".
                self.view = None
                lu_report_error('LU Corp', 'open', False)
                try:
                    CorpWindow.CloseIfOpen()
                except Exception:
                    pass

        def open_window(self):
            wnd = self.window()
            if wnd is None:
                wnd = CorpWindow.Open()
                try:
                    room_x, room_y = int(uicore.desktop.width), int(uicore.desktop.height)
                    min_x, min_y = CorpWindow.default_minSize
                    if wnd.width > room_x:
                        wnd.width = max(min_x, room_x)
                    if wnd.height > room_y:
                        wnd.height = max(min_y, room_y)
                    left = max(0, min(wnd.left, room_x - wnd.width))
                    top = max(0, min(wnd.top, room_y - wnd.height))
                    if left != wnd.left:
                        wnd.left = left
                    if top != wnd.top:
                        wnd.top = top
                except Exception:
                    pass
            else:
                try:
                    wnd.Maximize()
                except Exception:
                    pass
            if self.view is None or self.view.window is not wnd:
                self.view = CorpView(self, wnd, layouts)
                wnd.OnResize_ = self.on_resize
                wnd.OnEndScale_ = self.on_end_scale
            try:
                self.size_class = corp_size_class(wnd.width)
            except Exception:
                pass
            self.view.Render()
            if not self.polling:
                self.polling = True
                uthread.new(self.poll)

        def poll(self):
            try:
                waited = CORP_POLL_MS
                while owner.usable() and self.view is not None and not self.view.Gone():
                    try:
                        if waited >= CORP_POLL_MS:
                            waited = 0
                            self.fetch()
                        elif self.view is not None:
                            self.view.UpdateFoot()
                    except Exception as error:
                        lu_report_error('LU Corp', 'poll')
                    blue.pyos.synchro.SleepWallclock(1000)
                    waited += 1000
            finally:
                self.polling = False

        def fetch(self):
            try:
                self.fetch_corp()
            except Exception as error:
                lu_report_error('LU Corp', 'refresh')

        def fetch_corp(self):
            try:
                reply = remote('GetCorp')
            except Exception as error:
                reply = {'success': False, 'message': 'The request failed: %s' % error}
                lu_report_error('LU Corp', 'GetCorp')
            if reply.get('success') is True:
                self.corp = lu_ui_fill_status_text(reply.get('corp'))
                self.message = reply.get('message')
                self.fetched_at = corp_time.time()
                self.prune_refusal()
                live = dict((o.get('opID'), o.get('status')) for o in ((self.corp or {}).get('ops') or {}).get('ops') or [])
                for opID in [k for k in self.op_belt if live.get(k) not in ('rallying', 'running')]:
                    del self.op_belt[opID]
                for opID in [k for k in self.op_form if live.get(k) != 'draft' and not self.busy]:
                    del self.op_form[opID]
                if self.page == 'production' and self.production_tab == 'jobs':
                    self.start_read('job')
                elif self.page in ('queue', 'market'):
                    self.start_read(self.page)
            else:
                self.message = reply.get('message') or 'Refused.'
            self.R()

        def refused_for(self, applicationID, methods):
            # The kept refusal of one of these calls for this applicant, or None.
            refused = self.refusal
            if refused and refused.get('method') in methods and applicationID is not None \
                    and refused.get('applicationID') == applicationID:
                return refused
            return None

        def prune_refusal(self):
            # A refused Accept stays while its reason holds: it goes once its applicant joined, or once what it
            # was refused for (the server's code) no longer holds. Any other refusal stays until the next call.
            refused = self.refusal
            if not refused:
                return
            # A refusal belongs to the corp it was made in: a player who changed corp no longer sees it.
            if refused.get('corporationID') != (self.corp or {}).get('corporationID'):
                self.refusal = None
                return
            if refused.get('method') != 'AcceptApplication':
                return
            recruitment = (self.corp or {}).get('recruitment') or {}
            applicationID = refused.get('applicationID')
            for entry in recruitment.get('history') or []:
                if entry.get('applicationID') == applicationID and entry.get('outcome') == 'accepted':
                    self.refusal = None
                    return
            code = refused.get('code')
            if code == 'PLAYER_CORP_RECRUIT_CORP_FULL':
                if not (recruitment.get('cap') or {}).get('full'):
                    self.refusal = None
                return
            for application in recruitment.get('applications') or []:
                if application.get('applicationID') != applicationID:
                    continue
                if code == 'PLAYER_CORP_RECRUIT_WALLET_TOO_LOW' and application.get('affordable') is True:
                    self.refusal = None
                elif code == 'PLAYER_CORP_RECRUIT_BONUS_TOO_LOW' and application.get('meetsAsk'):
                    self.refusal = None
                return


        def on_resize(self, wnd, *args):
            if self.resize_pending or corp_size_class(getattr(wnd, 'width', 0)) == self.size_class:
                return
            self.resize_pending = True
            uthread.new(self.resize_later, wnd)

        def resize_later(self, wnd):
            try:
                blue.pyos.synchro.SleepWallclock(CORP_RESIZE_DELAY_MS)
            finally:
                self.resize_pending = False
            if not getattr(wnd, 'destroyed', False):
                self.apply_size(corp_size_class(getattr(wnd, 'width', 0)))

        def on_end_scale(self, wnd, *args):
            self.apply_size(corp_size_class(getattr(wnd, 'width', 0)))

        def apply_size(self, size_class):
            if size_class == self.size_class:
                return
            self.size_class = size_class
            self.R(force=True)

        def R(self, force=False):
            try:
                if self.view is not None and not self.view.Gone():
                    self.view.Render(force)
            except Exception as error:
                say(m(BAD, 'LU Corp could not draw: %s' % e(error)))
                lu_report_error('LU Corp', 'draw')
                try:
                    self.view.main.Flush()
                    z(self.view.main, 'LU Corp', LU_ERROR_LINE)
                except Exception:
                    pass

        def area_open(self, entry):
            return self.needs_open.get(entry.get('key'), bool(entry.get('open')))

        def toggle_area(self, key, is_open):
            self.needs_open[key] = not is_open
            self.R()

        def go(self, page):
            page, _, tab = (page or '').partition(':')
            self.page = corp_page_key(page)
            self.setting_edit = None
            self.program_edit = set()
            if tab and self.page == 'production':
                self.set_production_tab(tab)
                return
            if self.page in ('queue', 'market'):
                self.reload_paged(self.page)
                return
            self.R()

        def selected_member(self):
            for member in (self.corp or {}).get('members') or []:
                if member.get('characterID') == self.selected:
                    return member
            return None

        def show_member(self, characterID):
            self.selected = characterID
            self.career_filter = None
            self.search = ''
            for member in (self.corp or {}).get('members') or []:
                if member.get('characterID') == characterID:
                    self.group_open[corp_member_group_key(member, self.member_group, corp_op_names(self.corp))] = True
                    break
            self.go('members')

        def set_career_filter(self, role):
            self.career_filter = role
            self.R()

        def set_search(self, value):
            self.search = value or ''
            if self.view is not None and not self.view.Gone():
                self.view.RenderMemberRows()

        def set_member_sort(self, key):
            self.member_sort = key
            self.R()

        def set_ladder_view(self, view):
            self.ladder_view = view
            self.R()

        def set_production_tab(self, key):
            self.production_tab = corp_production_tab(key)
            if self.production_tab == 'jobs':
                self.reload_paged('job')
                return
            self.R()

        def set_queue_tab(self, key):
            self.queue_tab = key if key in [entry for entry, _ in CORP_QUEUE_TABS] else 'orders'
            # Orders and Copying read different boards: reload the one shown.
            self.reload_paged('queue')


        def reset_paged(self, key):
            setattr(self, key + '_board', None)
            setattr(self, key + '_message', None)

        def reload_paged(self, key):
            setattr(self, key + '_seq', getattr(self, key + '_seq') + 1)
            self.reset_paged(key)
            self.R()

        def start_read(self, key):
            seq = getattr(self, key + '_seq')
            if getattr(self, key + '_loading') != seq:
                setattr(self, key + '_loading', seq)
                uthread.new(self.fetch_paged, key, seq)

        def want_read(self, key):
            if getattr(self, key + '_board') is None and getattr(self, key + '_message') is None:
                self.start_read(key)

        def fetch_paged(self, key, seq):
            # The Work Queue page reads the job orders or, on its Copying tab,
            # the copy goals (owner 2 Dec).
            copying = key == 'queue' and self.queue_tab == 'copying'
            try:
                try:
                    if key == 'job':
                        reply = remote('CorpCall', {'method': 'GetJobBoard', 'payload': {
                            'status': self.job_status, 'offset': self.job_offset, 'limit': CORP_JOB_PAGE}})
                    elif key == 'market':
                        reply = remote('CorpCall', {'method': 'GetMarketPage', 'payload': {}})
                    elif copying:
                        reply = remote('CorpCall', {'method': 'GetCopyGoals', 'payload': {}})
                    else:
                        reply = remote('CorpCall', {'method': 'GetWorkQueue', 'payload': {
                            'filter': self.queue_filter, 'type': self.queue_type, 'offset': self.queue_offset,
                            'limit': 25}})
                except Exception as error:
                    reply = {'message': 'The request failed: %s' % error}
                reply = reply if isinstance(reply, dict) else {}
                board = reply.get('data') if reply.get('success') is True and reply.get('ok') else None
                if seq == getattr(self, key + '_seq'):
                    ok = isinstance(board, dict)
                    setattr(self, key + '_board', board if ok else None)
                    setattr(self, key + '_message', None if ok else reply.get('message') or 'The %s could not be read.' % (
                        'copy goals' if copying else {'job': 'job board', 'market': 'market page'}.get(key, 'work queue')))
                    if ok and not copying:
                        setattr(self, key + '_offset', int(board.get('offset') or 0))
            finally:
                if getattr(self, key + '_loading') == seq:
                    setattr(self, key + '_loading', None)
            self.R()

        def set_paged(self, name, value):
            setattr(self, name, value)
            key = name.split('_')[0]
            if not name.endswith('_offset'):
                setattr(self, key + '_offset', 0)
            self.reload_paged(key)

        def toggle_job(self, key):
            self.job_open ^= set([key])
            self.R()

        def set_blocker_group(self, mode):
            self.blocker_group = mode
            self.R()

        def blocker_is_open(self, key, default):
            return self.blocker_open.get(key, default)

        def toggle_blocker(self, key, is_open):
            self.blocker_open[key] = not is_open
            self.R()

        def toggle_blocker_more(self, key):
            self.blocker_more ^= set([key])
            self.R()

        def toggle_program_edit(self, key):
            self.program_edit ^= set([key])
            self.R()

        def set_settings_topic(self, key):
            self.settings_topic = key
            self.setting_edit = None
            self.R()

        def set_setting_edit(self, key):
            self.setting_edit = key
            self.R()

        def set_member_group(self, mode):
            self.member_group = mode
            self.R()

        def group_is_open(self, group):
            return self.group_open.get(group.get('key'), bool(group.get('open')))

        def toggle_group(self, key, is_open):
            self.group_open[key] = not is_open
            self.R()

        def want_fits(self, characterID):
            key = (characterID, self.fits_all)
            if self.fits_key != key:
                self.fits = None
                self.fits_message = None
                if not self.fits_loading:
                    self.fits_key = key
                    self.fits_loading = True
                    uthread.new(self.fetch_fits, key)

        def fetch_fits(self, key):
            try:
                try:
                    reply = remote('CorpCall', {'method': 'GetMemberDetail',
                                                'payload': {'characterID': key[0], 'all': key[1]}})
                except Exception as error:
                    reply = {'success': False, 'message': 'The request failed: %s' % error}
                data = reply.get('data')
                if self.fits_key != key:
                    pass
                elif reply.get('success') is True and reply.get('ok') and isinstance(data, dict):
                    self.fits = data.get('fits') or []
                else:
                    self.fits_message = reply.get('message') or 'The fits could not be read.'
            finally:
                self.fits_loading = False
            self.R()

        def want_stats(self, characterID):
            tab = self.member_tab
            history = tab == 'history'
            key = (characterID, self.stats_range if tab == 'work' else 7, self.history_offset if history else 0,
                   self.history_kind if history else 'all')
            if self.stats_key != key and not self.stats_loading:
                self.stats_key = key
                self.stats = None
                self.stats_loading = True
                uthread.new(self.fetch_stats, key)
            return self.stats if self.stats_key == key else None

        def fetch_stats(self, key):
            kinds = dict((name, value) for name, _, value in CORP_HISTORY_KINDS).get(key[3])
            try:
                try:
                    reply = remote('CorpCall', {'method': 'GetMemberDetail', 'payload': {
                        'characterID': key[0], 'fits': False, 'stats': {'range': key[1], 'offset': key[2], 'kinds': kinds}}})
                except Exception:
                    reply = {}
                data = reply.get('data')
                ok = reply.get('success') is True and reply.get('ok') and isinstance(data, dict)
                self.stats = dict((data.get('stats') if ok else None) or {}, pi=(data.get('pi') if ok else None),
                                  schedule=(data.get('schedule') if ok else None))
            finally:
                self.stats_loading = False
            self.R()

        def set_stats(self, name, value):
            setattr(self, name, value)
            if name == 'history_kind':
                self.history_offset = 0
            self.R()

        def set_fits_all(self, value):
            self.fits_all = bool(value)
            self.R()

        def open_fit(self, rungID):
            self.fit_open = rungID
            self.R()

        def set_member_tab(self, key):
            self.member_tab = key
            if key == 'fits':
                self.fits_key = None
            self.R()

        def pick_member(self, characterID):
            self.selected = None if characterID == self.selected else characterID
            self.fits_key = None
            self.fit_open = None
            self.stats_key = None
            self.history_offset = 0
            self.R()

        def choose_center(self, stationID):
            self.center_choice = stationID
            self.R()

        def add_center(self, stationID):
            self.start_call('CorpCall', {'method': 'SetCenter', 'payload': {'stationID': stationID, 'roles': []}})

        def choose_role(self, characterID, role):
            self.role_choice[characterID] = role
            self.R()

        def chosen_op(self, open_ops, reports):
            for entry in list(open_ops) + list(reports):
                if entry.get('opID') == self.op_selected:
                    return entry
            if open_ops:
                return open_ops[0]
            return reports[0] if reports else None

        def choose_op(self, opID):
            self.op_selected = opID
            self.R()

        def show_op_page(self, opID):
            self.op_selected = opID
            self.go('operations')

        def set_campaign_kind(self, kind):
            self.campaign_kind = kind
            self.R()

        def set_campaign_role(self, role):
            self.campaign_role = role
            self.R()

        def set_campaign_days(self, days):
            self.campaign_days = days
            self.R()

        def set_finance_hours(self, hours):
            self.finance_hours = hours
            self.R()

        def toggle_empty_divisions(self):
            self.show_empty_divisions = not self.show_empty_divisions
            self.R()

        def toggle_plan(self, key):
            self.plan_toggled ^= set([key])
            self.R()

        def toggle_center(self, key):
            # (c) One center's distribution boxes, open or closed; the page redraws closed.
            self.center_open ^= set([key])
            self.R()

        def toggle_copying(self, key):
            # Owner 7 Dec: one research center's Copying list, open or closed.
            self.copying_open ^= set([key])
            self.R()

        def toggle_miners(self, key):
            self.miners_flipped ^= set([key])
            self.R()

        def toggle_who(self, opID):
            self.who_open ^= set([opID])
            self.R()

        def open_command(self, *args):
            uthread.new(owner.open_command)

        def open_corp_panel(self, *args):
            try:
                uicore.cmd.OpenCorporationPanel()
            except Exception as error:
                say(m(BAD, 'Could not open the Corporation window: %s' % e(error)))

        def show_op(self, opID):
            uthread.new(self.do_show_op, opID)

        def do_show_op(self, opID):
            try:
                owner.fetch_state()
            except Exception:
                pass
            serial = None
            for crew in owner.crews():
                if crew.get('opID') == opID:
                    serial = crew.get('serial')
                    break
            owner.open_command()
            if serial is None:
                return
            for _ in range(24):
                if owner.layer is not None:
                    break
                blue.pyos.synchro.SleepWallclock(250)
            owner.select(serial)

        def set_role(self, characterID, role):
            self.role_choice.pop(characterID, None)
            self.start_call('SetMemberRole', {'characterID': characterID, 'careerRole': role})

        def accept(self, applicationID):
            self.start_call('AcceptApplication', {'applicationID': applicationID})

        def offer_and_accept(self, application):
            self.start_calls([('SetJoinBonus', {'careerRole': application.get('careerRole'),
                                                'amount': int(application.get('ask') or 0)}),
                              ('AcceptApplication', {'applicationID': application.get('applicationID')})])

        def reject(self, applicationID):
            self.start_call('RejectApplication', {'applicationID': applicationID})

        def start_campaign(self, kind, role):
            payload = {'kind': kind, 'days': self.campaign_days}
            if role:
                payload['careerRole'] = role
            self.start_call('StartCampaign', payload)

        def set_bonus(self, role, amount):
            self.start_call('SetJoinBonus', {'careerRole': role, 'amount': amount})

        def set_starter(self, enabled):
            self.start_call('SetStarterProgram', {'enabled': bool(enabled)})

        def set_buyback(self, payload):
            self.start_call('SetBuyback', payload)

        def set_srp(self, payload):
            self.start_call('SetSrp', payload)

        def approve_claim(self, claimID):
            self.start_call('ApproveClaim', {'claimID': claimID})

        def deny_claim(self, claimID):
            self.start_call('DenyClaim', {'claimID': claimID})

        def op_edit(self, opID, op, slots=None, jumpRange=None):
            # A Setup field the player changed: kept (with the slot sizes of the draw) until the answer
            # to the call has been fetched, so the next edit starts from it, not from a stale redraw.
            edits = self.op_form.setdefault(opID, {'slots': {}, 'jumpRange': None, 'v': 0})
            merged = dict(corp_op_slot_sizes(op), **edits['slots'])
            merged.update(slots or {})
            edits['slots'] = merged
            if jumpRange is not None:
                edits['jumpRange'] = jumpRange
            edits['v'] += 1
            return merged, edits['v']

        def start_call(self, method, payload):
            self.start_calls([(method, payload)])

        def start_calls(self, calls):
            if self.busy:
                return
            self.busy = True
            self.refusal = None
            self.R()
            uthread.new(self.do_calls, calls)

        def do_calls(self, calls):
            stamps = dict((opID, edits['v']) for opID, edits in self.op_form.items())
            try:
                for method, payload in calls:
                    try:
                        reply = remote(method, payload)
                    except Exception as error:
                        reply = {'success': False, 'message': 'The request failed: %s' % error}
                        lu_report_error('LU Corp', method, False)
                    ok = reply.get('success') is True and reply.get('ok')
                    message = reply.get('message') or ('Done.' if ok else 'Refused.')
                    shown = e(message)
                    say(shown if ok else m(BAD, shown))
                    if not ok:
                        # A notify fades; the window keeps the refusal beside what was refused.
                        self.refusal = {'method': method, 'applicationID': (payload or {}).get('applicationID'),
                                        'corporationID': (self.corp or {}).get('corporationID'),
                                        'code': reply.get('code'), 'opID': (payload or {}).get('opID'),
                                        'message': message}
                        break
            finally:
                self.busy = False
            self.fetch()
            for opID, v in stamps.items():
                if (self.op_form.get(opID) or {}).get('v') == v:
                    del self.op_form[opID]

        def dispose(self):
            self.view = None
            if self.neocom is not None:
                self.neocom.remove()
                self.neocom = None
            try:
                CorpWindow.CloseIfOpen()
            except Exception:
                pass

    return CorpController()
