# Checks lib/client/corpWindow.py without a client:
#   - the whole file compiles and uses no Python 3-only syntax (the client is Python 2.7);
#   - the plain helpers (the text above make_corp_window) run, with globals standing in
#     for what luFleetCore's window.py provides, then the checks below.
# This runs under whichever python3 is installed, so the helpers must stay plain code
# with no client imports. ASCII only.
#
#   python3 -I test/helpers/corp_window_check.py [path/to/corpWindow.py]
#   python3 -I test/helpers/corp_window_check.py --source-only <client.py> [...]
#
# --source-only runs the source checks (compile, Python 3-only syntax, heightless widget
# aligns) on each path and stops there, so every file joined into the one client module is
# guarded, not only corpWindow.py.

import ast
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_PATH = os.path.join(HERE, '..', '..', '..', 'src', '_secondary', 'luCommand', 'client', 'corpWindow.py')
MARKER = re.compile(r'^def make_corp_window\(', re.M)
PRINT_FUNCTION = re.compile(r'^from __future__ import .*\bprint_function\b', re.M)


def stub_globals():
    # Copied from luFleetCore's client/window.py, which server.js appends corpWindow.py to.
    # Keep these in step with it: a stub that differs from window.py hides real bugs.
    TEXT = '0xffdbe5ee'
    DIM = '0xff8fa0b1'
    FAINT = '0xff5d6b7b'
    GOOD = '0xff7fe0a6'
    WARN = '0xffffb36b'
    BAD = '0xffff8a80'
    NEEDS = '0xffc58cff'
    IDLE_RGBA = (0.79, 0.82, 0.85, 1.0)
    WARN_RGBA = (1.0, 0.70, 0.42, 1.0)
    ACCENT_RGBA = (0.35, 0.78, 1.0, 1.0)
    MIDDOT = u'\u00b7'
    ARROW = u'\u2192'
    TIMES = u'\u00d7'

    def escape(value):
        text = value if isinstance(value, type(u'')) else str(value)
        return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')

    def colored(color, text):
        return '<color=%s>%s</color>' % (color, text)

    def faint(text):
        return colored(FAINT, text)

    def dim(text):
        return colored(DIM, text)

    def format_isk(value):
        try:
            number = float(value or 0)
        except (TypeError, ValueError):
            return '?'
        if number >= 1e9:
            return '%.2fB' % (number / 1e9)
        if number >= 1e6:
            return '%.2fM' % (number / 1e6)
        if number >= 1e3:
            return '%.0fk' % (number / 1e3)
        return '%d' % number

    def format_m3(value):
        number = int(round(float(value or 0)))
        return '{:,} m3'.format(number)

    def format_seconds(seconds):
        seconds = int(max(0, seconds or 0))
        if seconds < 60:
            return '%ds' % seconds
        minutes, rest = divmod(seconds, 60)
        if minutes < 60:
            return '%dm %02ds' % (minutes, rest)
        hours, minutes = divmod(minutes, 60)
        return '%dh %02dm' % (hours, minutes)

    def plural(count, word):
        return '%d %s%s' % (count, word, '' if count == 1 else 's')

    def faded(rgba, alpha):
        return (rgba[0], rgba[1], rgba[2], alpha)

    return {
        '__name__': 'corp_window_helpers',
        'TEXT': TEXT, 'DIM': DIM, 'FAINT': FAINT, 'GOOD': GOOD, 'WARN': WARN, 'BAD': BAD, 'NEEDS': NEEDS,
        'IDLE_RGBA': IDLE_RGBA, 'WARN_RGBA': WARN_RGBA, 'ACCENT_RGBA': ACCENT_RGBA,
        'MIDDOT': MIDDOT, 'ARROW': ARROW, 'TIMES': TIMES,
        'escape': escape, 'colored': colored, 'faint': faint, 'dim': dim,
        'format_isk': format_isk, 'format_m3': format_m3, 'format_seconds': format_seconds, 'plural': plural,
        'faded': faded,
    }


def load_helpers(path, source):
    match = MARKER.search(source)
    if not match:
        print('%s has no line starting with "def make_corp_window(", so the helpers cannot be cut out' % path)
        sys.exit(1)
    scope = stub_globals()
    exec(compile(source[:match.start()], path, 'exec'), scope)
    # corpLoader.py (the login module) carries CORP_WINDOW_ID and the CorpWindow class factory the
    # window uses; the helpers' names are not defined there, so this only adds the constants.
    loader = os.path.join(os.path.dirname(os.path.abspath(path)), 'corpLoader.py')
    if os.path.exists(loader):
        with open(loader) as handle:
            exec(compile(handle.read(), loader, 'exec'), scope)
    # lu_ui_pages.py shares the window's scope in the client (the same Corp page chunk); the
    # op timing text reads lu_ui_op_eta from it.
    pages = os.path.join(os.path.dirname(os.path.abspath(path)), 'lu_ui_pages.py')
    if os.path.exists(pages):
        with open(pages) as handle:
            exec(compile(handle.read(), pages, 'exec'), scope)
    return scope


CHECKS = []
SOURCE_CHECKS = []


def check(func):
    CHECKS.append(func)
    return func


def source_check(func):
    SOURCE_CHECKS.append(func)
    return func


def has_starred(target):
    if isinstance(target, ast.Starred):
        return True
    if isinstance(target, (ast.Tuple, ast.List)):
        return any(has_starred(item) for item in target.elts)
    return False


def python3_only_problems(tree, source):
    # Syntax the Python 2.7 client cannot parse, as (line, what) pairs.
    print_function = PRINT_FUNCTION.search(source) is not None
    found = []
    for node in ast.walk(tree):
        line = getattr(node, 'lineno', 0)
        if isinstance(node, ast.JoinedStr):
            found.append((line, 'f-string'))
        elif isinstance(node, ast.Nonlocal):
            found.append((line, 'nonlocal'))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if isinstance(node, ast.AsyncFunctionDef):
                found.append((line, 'async def'))
            if node.args.kwonlyargs:
                found.append((line, 'keyword-only argument'))
            if node.args.posonlyargs:
                found.append((line, 'positional-only argument'))
        elif isinstance(node, (ast.AsyncFor, ast.AsyncWith)):
            found.append((line, 'async for/with'))
        elif isinstance(node, ast.Await):
            found.append((line, 'await'))
        elif isinstance(node, ast.NamedExpr):
            found.append((line, 'walrus operator'))
        elif isinstance(node, ast.YieldFrom):
            found.append((line, 'yield from'))
        elif isinstance(node, (ast.BinOp, ast.AugAssign)) and isinstance(node.op, ast.MatMult):
            found.append((line, 'matrix-multiply operator'))
        elif isinstance(node, ast.Call) and not print_function:
            if isinstance(node.func, ast.Name) and node.func.id == 'print':
                bad = sorted(kw.arg for kw in node.keywords if kw.arg in ('sep', 'end', 'file', 'flush'))
                if bad:
                    found.append((line, 'print(%s=...) without from __future__ import print_function' % bad[0]))
        targets = []
        if isinstance(node, ast.Assign):
            targets = node.targets
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
            targets = [node.target]
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            targets = [item.optional_vars for item in node.items if item.optional_vars is not None]
        if any(has_starred(target) for target in targets):
            found.append((line, 'starred assignment target'))
    return sorted(set(found))


@source_check
def file_compiles(path, source):
    compile(source, path, 'exec')


@source_check
def python2_syntax_only(path, source):
    problems = python3_only_problems(ast.parse(source, path), source)
    assert not problems, '; '.join('line %d: %s' % item for item in problems)


@source_check
def no_python2_scope_shadows(path, source):
    # python 2.7 runs a list comprehension in the enclosing function's own scope (python 3
    # gives it a separate one), so its target becomes a local of that function: a helper the
    # function calls under the same name raises UnboundLocalError on the client while python
    # 3 runs the same code fine. A name a function both loops over and calls is broken on
    # both. The trimmed window gives its helpers one- and two-letter names, so keep a future
    # rename from landing on either clash.
    tree = ast.parse(source, path)
    problems = []

    def scope(label, body, params):
        bound = set(params)
        comp_targets = {}
        loop_targets = {}
        loads = set()
        calls = set()

        def walk(node, inside_comp):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                bound.add(node.name)  # def binds in this scope; its body is another scope
                return
            if isinstance(node, ast.ClassDef):
                bound.add(node.name)
                return
            if isinstance(node, ast.Lambda):
                return
            if isinstance(node, ast.ListComp):
                for generator in node.generators:
                    for target in ast.walk(generator.target):
                        if isinstance(target, ast.Name):
                            comp_targets[target.id] = target.lineno
                    walk(generator.iter, inside_comp)
                    for condition in generator.ifs:
                        walk(condition, True)  # the target is bound before the ifs
                walk(node.elt, True)
                return
            if isinstance(node, (ast.For, ast.AsyncFor)):
                for target in ast.walk(node.target):
                    if isinstance(target, ast.Name):
                        loop_targets[target.id] = target.lineno
                        bound.add(target.id)  # a loop target is a real local in both versions
                walk(node.iter, inside_comp)
                for child in node.body:
                    walk(child, inside_comp)
                for child in node.orelse:
                    walk(child, inside_comp)
                return
            if isinstance(node, ast.Name):
                if isinstance(node.ctx, ast.Store):
                    bound.add(node.id)
                elif not inside_comp:
                    loads.add(node.id)
                return
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not inside_comp:
                calls.add(node.func.id)
            for child in ast.iter_child_nodes(node):
                walk(child, inside_comp)

        for node in body:
            walk(node, False)
        # A function that binds the name itself means that local; only an otherwise unbound
        # comprehension target turns a use into python 2's UnboundLocalError.
        for name in sorted((set(comp_targets) & loads) - bound):
            problems.append('%s line %d: list-comprehension target %r is also used as a name here '
                            '(python 2.7 makes it a local)' % (label, comp_targets[name], name))
        for name in sorted(set(loop_targets) & calls):
            problems.append('%s line %d: loop target %r is also called here' % (label, loop_targets[name], name))

    def visit(node, prefix):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                params = [argument.arg for argument in child.args.args]
                params += [argument.arg for argument in getattr(child.args, 'kwonlyargs', [])]
                scope(prefix + child.name, child.body, params)
                visit(child, prefix + child.name + '.')
            elif isinstance(child, ast.ClassDef):
                scope(prefix + child.name, child.body, [])
                visit(child, prefix + child.name + '.')
            else:
                visit(child, prefix)

    scope('module', tree.body, [])
    visit(tree, 'module.')
    assert not problems, '; '.join(problems)


# link() and NumberField's holder Container have no height of their own, so under a CENTER*
# align (which keeps the widget's own height) they are drawn at height 0 and vanish. They
# need TOLEFT/TORIGHT. Widgets that do have a height (switch, Picker) are not affected.
@source_check
def no_center_align_on_heightless_widgets(path, source):
    found = []
    for node in ast.walk(ast.parse(source, path)):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Name):
            heightless = func.id == 'link'
        else:
            heightless = isinstance(func, ast.Attribute) and func.attr == 'NumberField'
        if not heightless:
            continue
        for kw in node.keywords:
            if kw.arg == 'align' and isinstance(kw.value, ast.Attribute) and kw.value.attr.startswith('CENTER'):
                found.append(kw.value.lineno)
    assert not found, 'link/NumberField with a CENTER align (drawn at height 0) at line %s' % (
        ', '.join(str(line) for line in sorted(set(found))))


@check
def helpers_load(h):
    assert 'CORP_WINDOW_ID' in h and 'corp_needs' in h, 'expected helpers are missing'


@check
def plain_formatters(h):
    assert h['corp_level'](3) == 'III', h['corp_level'](3)
    assert h['corp_level'](None) == '?'
    assert h['corp_percent'](0.5) == '50%', h['corp_percent'](0.5)
    assert h['corp_percent'](7) == '100%'
    assert h['corp_ago'](120) == '2m ago', h['corp_ago'](120)
    assert h['corp_ago'](86400 * 3) == '3d ago'
    assert h['corp_duration'](90000) == '1d 1h', h['corp_duration'](90000)


@check
def nav_groups_and_alias(h):
    groups = [(name, [key for key, label in entries]) for name, entries in h['CORP_NAV']]
    assert groups == [
        ('Corp', ['overview', 'members', 'miners', 'centers', 'ladders', 'recruitment']),
        ('Work', ['production', 'queue', 'operations']),
        ('Money', ['finance', 'market', 'programs']),
    ], groups
    assert h['CORP_NAV_SETTINGS'][0] == 'settings'
    assert h['corp_page_key']('plans') == 'production'
    assert h['corp_page_key']('members') == 'members'


@check
def nav_badges(h):
    corp = {
        'members': [{}] * 10,
        'plans': {'ceoBlockers': [{'goals': ['Athanor', 'Raitaru']}, {'goals': ['Athanor']}]},
    }
    assert h['corp_stuck_goals'](corp) == ['Athanor', 'Raitaru']
    badges = h['corp_nav_badges'](corp, h['corp_needs'](corp))
    assert badges['overview'] == ('2', 'bad'), badges  # Production and People
    assert badges['members'] == ('10', None), badges
    assert badges['production'] == ('2 stuck', 'bad'), badges
    assert 'operations' not in badges and 'programs' not in badges and 'recruitment' not in badges
    assert h['corp_nav_badges']({}, []) == {}
    quiet = h['corp_nav_badges']({'workQueue': {'open': 3, 'assigned': 1, 'oldestWaitMin': 30}}, [])
    assert quiet['queue'] == ('3', None), quiet
    late = h['corp_nav_badges']({'workQueue': {'open': 3, 'assigned': 1, 'oldestWaitMin': 240}}, [])
    assert late['queue'] == ('3', 'bad'), late
    assert 'queue' not in h['corp_nav_badges']({'workQueue': {'open': 0, 'assigned': 2, 'oldestWaitMin': 0}}, [])


@check
def work_queue_page_line(h):
    # The score and median words come from the server (lib/jobs/workQueue scoreWords, test/workQueuePage.test.js).
    assert h['corp_page_line']({'total': 312, 'offset': 0, 'limit': 25}) == '1-25 of 312'
    assert h['corp_page_line']({'total': 312, 'offset': 300, 'limit': 25}) == '301-312 of 312'
    assert h['corp_page_line']({'total': 0}) == '' and h['corp_page_line'](None) == ''
    assert h['corp_job_page_line']({'total': 40, 'offset': 15, 'limit': 15}, 'all') == 'Jobs 16-30 of 40'


@check
def production_tabs(h):
    keys = [key for key, _ in h['CORP_PRODUCTION_TABS']]
    assert keys == ['goals', 'blockers', 'jobs', 'stock', 'offices', 'work'], keys
    assert h['corp_production_tab']('jobs') == 'jobs'
    assert h['corp_production_tab'](None) == 'goals' and h['corp_production_tab']('nope') == 'goals'
    blockers = [{'code': 'NO_BLUEPRINT', 'typeID': n} for n in range(18)] + [
        {'code': 'NO_SKILLED_MEMBER', 'typeID': n} for n in range(18)] + [
        {'code': 'OUT_OF_SCOPE', 'typeID': 100 + n} for n in range(8)]
    corp = {'plans': {'goals': [{}], 'ceoBlockers': blockers,
                      'jobs': {'claimed': 2, 'ready': 100, 'waiting': 28}}}
    counts = h['corp_production_counts'](corp)
    assert counts == {'goals': (1, None), 'blockers': (26, 'bad'), 'jobs': (130, None)}, counts
    assert h['corp_production_counts']({'plans': {'goals': [], 'jobs': {}}}) == {}
    assert h['corp_production_counts']({}) == {}
    assert h['corp_jobs_total']({'claimed': 2, 'ready': 100, 'waiting': 28}) == 130
    assert h['corp_jobs_total']({'claimed': 'x', 'ready': 3, 'waiting': None}) == 3
    assert h['corp_jobs_total']({}) == 0 and h['corp_jobs_total'](None) == 0
    lines = h['corp_short_parts_lines']({'shortParts': [{'typeID': 600, 'name': 'Testhull', 'role': 'hull', 'needed': 10, 'have': 9, 'short': 1,
                                                         'takenBy': [{'who': 'Ship for A: Testhull', 'qty': 1}, {'who': 'Spare Testhull (Fit 1)', 'qty': 10}]},
                                                        {'typeID': 500, 'name': 'Plate', 'role': 'module', 'needed': 4, 'have': 0, 'short': 4, 'takenBy': []}]})
    assert lines == ['Hull short: 1 of 10 Testhull (have 9). Taken first by: Ship for A: Testhull 1; Spare Testhull (Fit 1) 10',
                     'Module short: 4 of 4 Plate (have 0)'], lines
    far = h['corp_short_parts_lines']({'shortParts': [{'typeID': 600, 'name': 'Iteron V', 'role': 'hull', 'needed': 20, 'have': 0, 'short': 20, 'takenBy': [],
                                                       'elsewhere': [{'division': 1, 'qty': 20}], 'reads': [3, 4]}]})
    assert far == ['Hull short: 20 of 20 Iteron V (have 0). 20 in Hangar 1 - this kit reads Hangar 3 and Hangar 4'], far
    assert h['corp_short_parts_lines']({}) == [] and h['corp_short_parts_lines'](None) == []
    bad = {'plans': {'jobs': {'claimed': 'x', 'ready': 4}, 'ceoBlockers': [{}]}}
    assert h['corp_production_counts'](bad) == {'blockers': (1, 'bad'), 'jobs': (4, None)}
    assert h['corp_production_counts']({'plans': {'jobs': 'nope'}}) == {}
    assert h['CORP_NEED_ACTIONS']['plans'] == ('Open', 'production:blockers')
    # Targets 'page:tab' split the way CorpController.go does: the page key resolves, the tab is a known one.
    page, _, tab = 'plans:jobs'.partition(':')
    assert h['corp_page_key'](page) == 'production' and h['corp_production_tab'](tab) == 'jobs'


@check
def other_offices_and_bottleneck(h):
    none = {'plans': {'goals': [{}]}}
    assert h['corp_other_offices'](none) == [] and h['corp_other_offices']({}) == []
    assert h['corp_other_offices']({'plans': {'stock': {'otherOffices': 'x'}}}) == []
    assert [key for key, _ in h['corp_production_tabs'](none)] == ['goals', 'blockers', 'jobs', 'stock', 'work']
    corp = {'plans': {'stock': {'otherOffices': [
        {'stationName': 'Hek II', 'systemName': 'Hek', 'security': 0.3, 'centerKey': 'k', 'waitingDeliveries': 1,
         'activeDeliveries': 2, 'kinds': [{'kind': 'ore', 'stacks': 1, 'volume': 12, 'inTransit': 2}]},
        {'stationName': 'Rens', 'centerKey': None, 'kinds': [{'kind': 'weird', 'stacks': 2}]},
        {'stationName': 'Old', 'centerKey': 'o', 'decommissioned': True, 'kinds': []}]}}}
    assert [key for key, _ in h['corp_production_tabs'](corp)][-2:] == ['offices', 'work']
    assert h['corp_production_counts'](corp) == {'offices': (3, None)}, h['corp_production_counts'](corp)
    cards = h['corp_office_cards'](corp)
    assert cards[0]['status'] is None and cards[1]['status'] == ('No center', 'off')
    assert cards[2]['status'] == ('Decommissioned', 'off')
    assert cards[0]['kinds'][0]['label'] == 'Ore' and cards[0]['kinds'][0]['transit'] == '2 on the way'
    assert cards[1]['kinds'][0]['label'] == 'weird' and cards[1]['kinds'][0]['transit'] == ''
    assert cards[0]['footer'] == '1 delivery waiting, 2 flying' and cards[1]['footer'] == '0 deliveries waiting, 0 flying'
    centers = {'plans': {'centers': {'bottleneck': {'text': 'Slow <b>', 'since': 1000000}}}}
    assert h['corp_bottleneck_line'](centers, 1000.0 + 7200) == 'Slow &lt;b&gt; Since 2h ago.'
    assert h['corp_bottleneck_line']({'plans': {'centers': {'bottleneck': None}}}, 0) is None
    assert h['corp_bottleneck_line']({'plans': {'centers': None}}, 0) is None and h['corp_bottleneck_line']({}, 0) is None


@check
def head_figures(h):
    corp = {
        'members': [{}] * 10, 'taxRate': 1.0,
        'recruitment': {'cap': {'limit': 100}, 'reputation': {'score': 41, 'tier': 'Known'}},
        'treasury': {'lastDay': {'gross': 34460000}},
    }
    figures = h['corp_head_figures'](corp)
    assert [f[0] for f in figures] == ['Members', 'Wallet', 'Earned 24h', 'Reputation'], figures
    assert figures[0][1:] == ('10', 'of 100'), figures[0]
    assert figures[2][2] == 'tax 100%', figures[2]
    assert figures[3][1:] == ('41', 'Known'), figures[3]
    assert len(h['corp_head_figures']({'members': []})) == 3


def athanor_corp():
    # What the first redesign screenshots showed: a stuck goal, 5 members without a ship, 0% tax.
    blockers = []
    for index in range(9):
        blockers.append({'code': 'NO_BLUEPRINT', 'typeID': 1000 + index, 'name': 'BP %d' % index,
                         'goals': ['Athanor for reactions']})
        blockers.append({'code': 'NO_SKILLED_MEMBER', 'typeID': 2000 + index, 'name': 'Build %d' % index,
                         'goals': ['Athanor for reactions']})
    for index in range(8):
        blockers.append({'code': 'OUT_OF_SCOPE', 'typeID': 3000 + index, 'name': 'Part %d' % index,
                         'goals': ['Athanor for reactions']})
    members = [{'characterID': 1 + n, 'name': 'Pilot %d' % n, 'state': 'docked'} for n in range(5)]
    members += [{'characterID': 10 + n, 'name': 'Flyer %d' % n, 'state': 'docked', 'ship': {'name': 'Venture'}}
                for n in range(5)]
    return {'members': members, 'taxRate': 0, 'plans': {'ceoBlockers': blockers},
            'treasury': {'lastDay': {'gross': 34460000}}}


@check
def needs_by_area(h):
    rows = h['corp_needs_by_area'](athanor_corp())
    assert [row['area'] for row in rows] == ['production', 'people', 'money'], [row['area'] for row in rows]
    production = rows[0]
    assert production['title'] == 'Production: Athanor for reactions is stuck', production['title']
    dot = ' %s ' % h['MIDDOT']
    assert production['sub'] == dot.join(['9 blueprints missing', '9 builds nobody has the skills for',
                                          '8 parts parked (planetary)']), production['sub']
    people = rows[1]
    assert people['title'].startswith('People: 5 members have no ship'), people['title']
    assert people['items'][0]['names'][0] == 'Pilot 0'
    assert rows[2]['action'] == ('Set tax', 'tax'), rows[2]['action']
    assert h['corp_area_count'](rows) == 3
    assert h['corp_needs_by_area']({'members': []}) == []


@check
def blocker_groups(h):
    corp = athanor_corp()
    goal = {'name': 'Athanor for reactions',
            'plan': {'tree': {'typeID': 1, 'runs': 1, 'children': [{'typeID': 1003, 'runs': 3}]}}}
    blockers = corp['plans']['ceoBlockers']
    # The same blueprint item also lacks skills: it shows once per group, with the other cause as a chip.
    blockers.append({'code': 'NO_SKILLED_MEMBER', 'typeID': 1000, 'name': 'BP 0', 'goals': ['Athanor for reactions']})
    groups = h['corp_blocker_groups'](blockers, [goal])
    assert [entry['goal'] for entry in groups] == ['Athanor for reactions'], groups
    entry = groups[0]
    assert [group['code'] for group in entry['groups']] == ['NO_BLUEPRINT', 'NO_SKILLED_MEMBER', 'OUT_OF_SCOPE']
    assert [len(group['items']) for group in entry['groups']] == [9, 10, 8], [len(g['items']) for g in entry['groups']]
    assert entry['count'] == 9 + 9 + 8, entry['count']
    first = entry['groups'][0]
    assert first['title'] == 'Get 9 blueprints' and first['tag'] == 'CEO' and first['tone'] == 'bad', first
    assert first['items'][0]['also'] == ['NO_SKILLED_MEMBER'], first['items'][0]
    assert first['items'][3]['runs'] == 3 and first['items'][1]['runs'] is None, first['items'][:4]
    parked = entry['groups'][2]
    assert parked['parked'] and parked['title'] == '8 parts need planetary production', parked
    assert h['corp_blocker_count'](blockers) == 26
    items = h['corp_blocker_items'](blockers)
    assert len(items) == 26 and items[0]['codes'] == ['NO_BLUEPRINT', 'NO_SKILLED_MEMBER'], items[0]
    # The screenshot data: three groups of 9, 9 and 8 items.
    plain = h['corp_blocker_groups'](athanor_corp()['plans']['ceoBlockers'])
    assert [len(group['items']) for group in plain[0]['groups']] == [9, 9, 8]
    assert h['corp_blocker_groups']([]) == []


def centers_corp():
    minimum = 'At least this many stay here; the rest follow the split. 0 = no minimum.'
    builder = 'Builders move here to meet this minimum.'
    centers = [
        {'key': 'hq', 'stationID': 60003760, 'isHQ': True, 'stationName': 'Jita IV - Moon 4', 'solarSystemID': 1,
         'systemName': 'Jita', 'security': 0.9, 'roles': ['mining', 'manufacturing'], 'radius': 1, 'guards': 0,
         'decommissioned': False, 'officeID': 5, 'lost': False,
         'distribution': {'minimums': {'mining': 3},
                          'fields': [['mining', 'Miners here', minimum], ['manufacturing', 'Manufacturing here', builder]],
                          'ignored': [], 'hint': minimum}},
        {'key': '60000001', 'stationID': 60000001, 'isHQ': False, 'stationName': 'Obe VII', 'solarSystemID': 2,
         'systemName': 'Obe', 'security': 0.3, 'roles': ['combat'], 'radius': 2, 'guards': 3,
         'decommissioned': False, 'officeID': 6, 'lost': True,
         'distribution': {'minimums': {'combat': 2}, 'fields': [['combat', 'Combat here', minimum]],
                          'ignored': ['Combat staging: 2 kept; the center is not usable, so it is ignored.'], 'hint': minimum}},
        {'key': '60000002', 'stationID': 60000002, 'isHQ': False, 'stationName': 'Hek II', 'solarSystemID': 3,
         'systemName': 'Hek', 'security': -0.1, 'roles': [], 'radius': 1, 'guards': 0,
         'decommissioned': True, 'officeID': 7, 'lost': False,
         'distribution': {'minimums': {}, 'fields': [], 'ignored': [], 'hint': minimum}},
    ]
    floors = {'combat': {'frigate': 0.5, 'destroyer': 0.3, 'cruiser': 0.1, 'battlecruiser': -0.3, 'battleship': -1.0},
              'mining': {'mining_frigate': 0.7, 'barge': 0.0, 'exhumer': -0.3, 'industrial_command': 0.0}}
    options = [{'stationID': 60003760, 'label': 'HQ - Jita IV - Moon 4 (0.9)'},
               {'stationID': 60000001, 'label': 'Obe VII (0.3)'}, {'stationID': 60000005, 'label': 'Perimeter I (0.9)'}]
    return {'members': [], 'plans': {'centers': {
        'list': centers, 'floors': floors, 'options': options, 'blockers': [], 'placements': {},
        'counts': {'hq': {'miner': 3, 'combat': 2}, '60000001': {'miner': 0, 'combat': 0},
                   '60000002': {'miner': 1, 'combat': 0}},
        'notes': {'60000001': ['Wants 2 combat pilots, has 0.', 'Auto: Hek (-0.1) is the lowest-security combat base; it takes them.']},
        'distribution': {'mode': 'auto', 'even': False,
                         'hint': 'Off: each pilot takes the lowest-security base its hull survives in (today). Default: off.',
                         'overrides': {'hq': {'mining': 3}, '60000001': {'combat': 2}}}},
        'explore': {'jumps': 1, 'maxSystems': 6}, 'ceoBlockers': []}}


@check
def centers_distribution(h):
    # Q1-Q8: the row carries the server's distribution block as sent (a field
    # per role the center has on, the minimums, the ignored lines and their
    # description), the empty/short notes, and the counts shape is untouched.
    corp = centers_corp()
    rows = h['corp_center_rows'](corp)
    hq, lost, off = rows
    assert hq['given']['fields'] == [['mining', 'Miners here', 'At least this many stay here; the rest follow the split. 0 = no minimum.'],
                                     ['manufacturing', 'Manufacturing here', 'Builders move here to meet this minimum.']], hq['given']
    assert hq['given']['minimums'] == {'mining': 3}
    assert hq['given']['hint'].startswith('At least this many stay here')
    assert hq['given']['ignored'] == []
    assert lost['given']['ignored'] == ['Combat staging: 2 kept; the center is not usable, so it is ignored.']
    assert off['given']['fields'] == [] and off['given']['minimums'] == {}
    assert hq['notes'] == []
    assert lost['notes'] == ['Wants 2 combat pilots, has 0.',
                             'Auto: Hek (-0.1) is the lowest-security combat base; it takes them.'], lost['notes']
    assert hq['pilots'] == '3 miners, 2 combat', hq['pilots']
    # No distribution sent (an older server): no fields, no notes, no crash.
    bare = centers_corp()
    del bare['plans']['centers']['distribution']
    del bare['plans']['centers']['notes']
    for center in bare['plans']['centers']['list']:
        del center['distribution']
    bare_rows = h['corp_center_rows'](bare)
    assert bare_rows[0]['given'] == {} and bare_rows[0]['notes'] == []
    assert bare_rows[0]['pilots'] == '3 miners, 2 combat'
    # (a) The data path is untouched: a refining field the server sends is carried as sent;
    # the page's own components leave it out of the distribution boxes (layout/probe row).
    refining = centers_corp()
    refining['plans']['centers']['list'][0]['distribution']['fields'].append(
        ['refining', 'Refining here', 'not used for placement yet.'])
    assert ['refining', 'Refining here', 'not used for placement yet.'] in \
        h['corp_center_rows'](refining)[0]['given']['fields']


@check
def centers_work_and_job_station(h):
    work = h['corp_center_work_text']
    # Owner 7 Dec: the line under the boxes shows the sale count with its number, 0 when
    # none; refining is no pilot role, so a stray refining count is left out of the line.
    assert work({'batches': 155, 'building': 6, 'researching': 16, 'selling': 0}) == \
        '155 batches, 6 building, 16 researching, 0 selling'
    assert work({'batches': 3, 'building': 2, 'researching': 1}) == '3 batches, 2 building, 1 researching, 0 selling'
    assert work({'batches': 1, 'refining': 2, 'selling': 1}) == '1 batch, 1 selling'
    assert work({'batches': 0, 'building': 0}) == '0 selling' and work({}) == '0 selling' and work(None) == '0 selling'
    corp = centers_corp()
    assert [row['work'] for row in h['corp_center_rows'](corp)] == ['0 selling', '0 selling', '0 selling']
    corp['plans']['centers']['list'][0]['work'] = {'batches': 2}
    assert h['corp_center_rows'](corp)[0]['work'] == '2 batches, 0 selling'
    why = h['corp_job_why']
    assert why({'status': 'ready'}) == '' and why({'status': 'waiting', 'reason': 'no blueprint'}) == 'no blueprint'
    assert why({'status': 'ready', 'station': 'Hek II'}) == 'at Hek II'
    assert why({'status': 'taken', 'member': 'Ann', 'station': 'Hek II'}) == 'Ann at Hek II'
    assert why({'status': 'waiting', 'reason': 'minerals short', 'station': 'Hek II'}) == 'minerals short at Hek II'
    assert why({'status': 'ready', 'station': 'Hek II - Moon 1 - Boundless Creation Factory'}) == 'at Hek II'
    assert why({'status': 'ready', 'station': ' - Far Outpost'}) == 'at  - Far Outpost'


@check
def copy_goal_value(h):
    # Owner 7 Dec: the Copying line's goal field shows the server's goal; a stored 0 stays 0
    # (copying off), and a row with no goal shows the default 10 for a copyable original
    # (0 otherwise) instead of a blank box.
    value = h['corp_copy_goal_value']
    assert value({'goal': 6, 'copyable': True}) == 6
    assert value({'goal': 0, 'copyable': True}) == 0
    assert value({'goal': '3', 'copyable': True}) == 3
    assert value({'copyable': True}) == 10 and value({}) == 0
    assert value({'copyable': False}) == 0 and value(None) == 0
    assert value({'goal': None, 'copyable': True}) == 10


@check
def centers_shortfall(h):
    # Owner 7 Dec: the server's why-short counts reach the row (the window draws them
    # as one line); a center with no counts carries None. A builder center carries
    # {have, want} for the builder line; it must reach the row untouched too.
    corp = centers_corp()
    corp['plans']['centers']['shortfalls'] = {
        'hq': {'short': 3, 'hull': 2, 'range': 1, 'held': 0},
        '60000001': {'short': 2, 'hull': 0, 'range': 0, 'held': 0, 'builders': {'have': 1, 'want': 3}},
    }
    rows = h['corp_center_rows'](corp)
    assert rows[0]['shortfall'] == {'short': 3, 'hull': 2, 'range': 1, 'held': 0}, rows[0].get('shortfall')
    assert rows[1]['shortfall'] == {'short': 2, 'hull': 0, 'range': 0, 'held': 0, 'builders': {'have': 1, 'want': 3}}, rows[1].get('shortfall')
    assert rows[2]['shortfall'] is None
    bare = centers_corp()
    assert h['corp_center_rows'](bare)[0]['shortfall'] is None


@check
def centers_security(h):
    assert h['corp_security_text'](0.5) == '0.5'
    assert h['corp_security_text'](1) == '1.0' and h['corp_security_text'](-0.1) == '-0.1'
    assert h['corp_security_text'](None) == '?' and h['corp_security_text']('x') == '?'
    colour = h['corp_security_colour']
    assert colour(1.0) == colour(0.5) == h['GOOD'], (colour(1.0), colour(0.5))
    assert colour(0.4) == colour(0.1) == h['WARN']
    assert colour(0.0) == colour(-1.0) == colour(0.04) == h['BAD']
    assert colour(None) == h['DIM']


@check
def centers_rows(h):
    corp = centers_corp()
    rows = h['corp_center_rows'](corp)
    assert [row['name'] for row in rows] == ['Jita IV - Moon 4', 'Obe VII', 'Hek II'], rows
    hq, lost, off = rows
    assert hq['callID'] == 0 and lost['callID'] == 60000001 and hq['isHQ'] and not lost['isHQ']
    assert hq['pilots'] == '3 miners, 2 combat' and lost['pilots'] == 'No pilots', (hq['pilots'], lost['pilots'])
    assert off['pilots'] == '1 miner'
    assert [(key, on) for key, _, on in hq['roles']] == [
        ('mining', True), ('combat', False), ('manufacturing', True), ('research', False), ('refining', False),
        ('trade', False), ('miningLogistics', False), ('combatLogistics', False)], hq['roles']
    assert [label for _, label, _ in hq['roles']] == ['Mining base', 'Combat staging', 'Manufacturing', 'Research',
                                                      'Refining', 'Trade hub', 'Mining Logistics', 'Combat Supply Hauler']
    assert hq['showGuards'] is True and lost['showGuards'] is False and hq['securityText'] == '0.9'
    assert hq['securityColour'] == h['GOOD'] and lost['securityColour'] == h['WARN'] and off['securityColour'] == h['BAD']
    assert hq['status'] is None
    assert lost['status'] == (h['CORP_CENTER_NO_OFFICE'], 'bad'), lost['status']
    assert lost['status'][0] == 'No corp office here; rent one in EVE to use this center.'
    assert off['status'] == ('Decommissioned', 'off') and off['decommissioned'] is True
    # A lost office shows over a decommission.
    both = centers_corp()
    both['plans']['centers']['list'][2]['lost'] = True
    assert h['corp_center_rows'](both)[2]['status'][1] == 'bad'
    assert [row['isStructure'] for row in rows] == [False, False, False]
    placed = centers_corp()
    placed['plans']['centers']['list'][1]['isStructure'] = True
    assert [row['isStructure'] for row in h['corp_center_rows'](placed)] == [False, True, False]
    # Player structures S2: a ticked role whose service is offline shows as a dim warn line.
    down = centers_corp()
    down['plans']['centers']['list'][0]['serviceOffline'] = ['manufacturing', 'research']
    assert h['corp_center_rows'](down)[0]['status'] == ('Manufacturing offline', 'warn'), h['corp_center_rows'](down)[0]['status']
    down['plans']['centers']['list'][0]['roles'] = ['mining', 'manufacturing', 'research']
    assert h['corp_center_rows'](down)[0]['status'] == ('Manufacturing, research offline', 'warn')
    down['plans']['centers']['list'][0]['serviceOffline'] = ['refining']
    assert h['corp_center_rows'](down)[0]['status'] is None, 'a role the center does not have'
    down['plans']['centers']['list'][2]['serviceOffline'] = ['manufacturing']
    down['plans']['centers']['list'][2]['roles'] = ['manufacturing']
    assert h['corp_center_rows'](down)[2]['status'] == ('Decommissioned', 'off'), 'decommissioned shows first'
    # Player structures S3: a destroyed or unanchored structure shows that word, not "No office".
    gone = centers_corp()
    gone['plans']['centers']['list'][1]['isStructure'] = True
    gone['plans']['centers']['list'][1]['structureLoss'] = 'destroyed'
    assert h['corp_center_rows'](gone)[1]['status'] == ('Destroyed', 'bad'), h['corp_center_rows'](gone)[1]['status']
    gone['plans']['centers']['list'][1]['structureLoss'] = 'unanchored'
    assert h['corp_center_rows'](gone)[1]['status'] == ('Unanchored', 'bad')
    del gone['plans']['centers']['list'][1]['structureLoss']
    assert h['corp_center_rows'](gone)[1]['status'] == (h['CORP_CENTER_NO_OFFICE'], 'bad'), 'a plain lost office'
    # Player structures S3: the days of fuel are carried for the card (None without them).
    fuelled = centers_corp()
    fuelled['plans']['centers']['list'][1]['fuel'] = {'daysLeft': 12.6}
    assert [row['fuelDays'] for row in h['corp_center_rows'](fuelled)] == [None, 12.6, None]
    assert h['corp_center_fuel'](12.6) == ('Fuel: 12 days', False), h['corp_center_fuel'](12.6)
    assert h['corp_center_fuel'](7) == ('Fuel: 7 days', False) and h['corp_center_fuel'](6.9) == ('Fuel: 6 days', True)
    assert h['corp_center_fuel'](1.5) == ('Fuel: 1 day', True) and h['corp_center_fuel'](0.2) == ('Fuel: 0 days', True)
    assert h['corp_center_rows']({}) == [] and h['corp_center_rows']({'plans': {}}) == []
    assert h['corp_centers_data']({'plans': {'centers': None}}) is None
    # Roles toggle in the server's order.
    center = {'roles': ['trade', 'mining']}
    assert h['corp_center_roles_after'](center, 'combat') == ['mining', 'combat', 'trade']
    assert h['corp_center_roles_after'](center, 'mining') == ['trade']
    assert center['roles'] == ['trade', 'mining']
    assert h['corp_center_pilots_text'](None) == 'No pilots'
    assert h['corp_center_pilots_text']({'miner': 1, 'combat': 0}) == '1 miner'
    assert h['corp_center_pilots_text']({'miner': 0, 'combat': 4}) == '4 combat'


@check
def centers_options_and_floors(h):
    corp = centers_corp()
    # The HQ and Obe are centers already: only Perimeter is offered.
    assert h['corp_center_add_options'](corp) == [('Perimeter I (0.9)', 60000005)], h['corp_center_add_options'](corp)
    assert h['corp_center_add_options']({}) == []
    tables = h['corp_floor_tables'](corp)
    assert [(table['kind'], table['title']) for table in tables] == [('combat', 'Combat'), ('mining', 'Mining')]
    assert [row[1] for row in tables[0]['rows']] == ['Frigate', 'Destroyer', 'Cruiser', 'Battlecruiser', 'Battleship']
    assert [row[1] for row in tables[1]['rows']] == ['Mining frigate', 'Barge', 'Exhumer', 'Orca/Porpoise']
    assert [row[2] for row in tables[0]['rows']] == [0.5, 0.3, 0.1, -0.3, -1.0]
    assert tables[1]['rows'][3][0] == 'industrial_command' and tables[1]['rows'][3][2] == 0.0
    assert [h['corp_security_text'](row[2]) for row in tables[1]['rows']] == ['0.7', '0.0', '-0.3', '0.0']
    assert h['corp_floor_tables']({}) == []
    choices = h['CORP_FLOOR_CHOICES']
    assert len(choices) == 21 and choices[0] == ('1.0', 1.0) and choices[-1] == ('-1.0', -1.0), choices
    assert ('0.3', 0.3) in choices and ('-0.3', -0.3) in choices and ('0.0', 0.0) in choices
    # Every floor the server can hold is one of the picker's values.
    assert all(value in [number for _, number in choices] for table in tables for _, _, value in table['rows'])


@check
def centers_explore_waiting_proposals(h):
    corp = centers_corp()
    rows = h['corp_explore_rows'](corp)
    # Explorers scan their base's radius (step 5): only the system cap is set here.
    assert [(row['key'], row['value'], row['min'], row['max']) for row in rows] == [('maxSystems', 6, 1, 15)], rows
    assert rows[0]['title'] == 'Systems at most' and rows[0]['hint'].startswith('The CEO sets 1 to 15.')
    assert h['corp_explore_rows']({}) == []
    # Nothing waits and nothing is proposed: no section, no menu count.
    assert h['corp_waiting_groups'](corp) == [] and h['corp_center_proposals'](corp) == []
    assert h['corp_centers_badge'](corp) is None and 'centers' not in h['corp_nav_badges'](corp, [])
    corp['plans']['centers']['proposals'] = []
    assert h['corp_center_proposals'](corp) == [] and h['corp_centers_badge'](corp) is None
    # Waiting pilots, from the CEO's blockers.
    corp['plans']['ceoBlockers'] = [
        {'code': 'CENTER_NO_SAFE_BASE', 'typeID': 7, 'name': '3 miners in mining frigates',
         'reason': 'have no safe base. Open an office in highsec near Jita.', 'goals': []},
        {'code': 'CENTER_NO_OFFICE', 'typeID': 60000001, 'name': 'Obe VII', 'reason': 'x', 'goals': []},
        {'code': 'CENTER_COVER_LOST', 'typeID': 60000002, 'name': '2 miners docked at Obe VI',
         'reason': '1 of 2 guards. Replace the lost guards or move the miners.', 'goals': []}]
    groups = h['corp_waiting_groups'](corp)
    assert groups == [{'name': '3 miners in mining frigates',
                       'reason': 'have no safe base. Open an office in highsec near Jita.'},
                      {'name': '2 miners docked at Obe VI',
                       'reason': '1 of 2 guards. Replace the lost guards or move the miners.'}], groups
    assert h['corp_centers_badge'](corp) == ('2', 'bad')
    assert h['corp_nav_badges'](corp, [])['centers'] == ('2', 'bad')
    corp['plans']['ceoBlockers'] = []
    # Proposals count on the menu, not red, and are never a need.
    corp['plans']['centers']['proposals'] = [{'title': 'Perimeter', 'reason': 'busy gate'}, {'title': 'Hek'}]
    assert h['corp_center_proposals'](corp) == [{'title': 'Perimeter', 'sub': 'busy gate', 'id': None},
                                                {'title': 'Hek', 'sub': '', 'id': None}]
    # Step 10: the proposal's age after its reason, and its id for Dismiss.
    corp['plans']['centers']['proposals'] = [{'id': 'ab12', 'kind': 'haulers', 'title': 'One more Hauler pilot',
                                              'reason': 'Waits are long.', 'sinceMs': 1000000 * 1000}]
    assert h['corp_center_proposals'](corp, 1000000 + 3 * 3600) == [
        {'title': 'One more Hauler pilot', 'sub': 'Waits are long. Since 3h ago.', 'id': 'ab12'}]
    assert h['corp_center_proposals'](corp)[0]['sub'] == 'Waits are long.'
    corp['plans']['centers']['proposals'] = [{'title': 'Perimeter', 'reason': 'busy gate'}, {'title': 'Hek'}]
    assert h['corp_centers_badge'](corp) == ('2', None)
    assert all('Perimeter' not in str(item) for item in h['corp_needs'](corp))


@check
def member_base_line(h):
    line = h['corp_member_base_line']
    assert line({}) is None and line({'base': None}) is None
    assert line({'base': {'stationName': 'Obe VII', 'reason': 'Lowest-security base its Venture survives.',
                          'waiting': False}}) == ('Obe VII - Lowest-security base its Venture survives.', None)
    assert line({'base': {'stationName': 'Jita IV', 'reason': None, 'waiting': False}}) == ('Jita IV', None)
    assert line({'base': {'stationName': None, 'reason': None, 'waiting': False}}) is None
    assert line({'base': {'stationName': 'Jita IV', 'reason': 'No safe base.', 'waiting': True}}) == (
        'Waiting for a safe base - No safe base.', 'warn')
    assert line({'base': {'waiting': True}}) == ('Waiting for a safe base', 'warn')


@check
def blocker_groups_without_goals(h):
    blockers = athanor_corp()['plans']['ceoBlockers'] + [
        {'code': 'CENTER_NO_SAFE_BASE', 'typeID': 70, 'name': '3 miners in mining frigates', 'reason': 'r1', 'goals': []},
        {'code': 'CENTER_NO_OFFICE', 'typeID': 60000001, 'name': 'Obe VII', 'reason': 'r2', 'goals': []},
        {'code': 'CENTER_NO_OFFICE', 'typeID': 60000009, 'name': 'Hek II', 'reason': 'r3'}]
    groups = h['corp_blocker_groups'](blockers)
    # The Corporation group is listed first; goals keep their order after it.
    assert [entry['goal'] for entry in groups] == ['Corporation', 'Athanor for reactions'], [e['goal'] for e in groups]
    assert [entry['corporation'] for entry in groups] == [True, False]
    corp = groups[0]
    assert corp['count'] == 3, corp['count']
    assert [group['code'] for group in corp['groups']] == ['CENTER_NO_OFFICE', 'CENTER_NO_SAFE_BASE']
    assert [len(group['items']) for group in corp['groups']] == [2, 1]
    assert corp['groups'][0]['title'] == 'Rent a corp office for 2 centers' and corp['groups'][0]['tag'] == 'CEO'
    assert corp['groups'][1]['title'] == '1 pilot group with no safe base', corp['groups'][1]['title']
    assert corp['groups'][0]['items'][0]['reason'] == 'r2' and corp['groups'][0]['items'][1]['name'] == 'Hek II'
    # The Blockers tab's number counts them too, so the view and its badge agree.
    assert h['corp_blocker_count'](blockers) == 26 + 3
    assert sum(entry['count'] for entry in groups) == h['corp_blocker_count'](blockers)
    # A goal-less blocker is not a stuck goal, and a goal's sub line ignores the group.
    corp_data = {'plans': {'ceoBlockers': blockers}}
    assert h['corp_stuck_goals'](corp_data) == ['Athanor for reactions']
    assert h['corp_goal_blocker_sub'](corp_data, 'Corporation') == ''
    rows = h['corp_needs_by_area'](corp_data)
    assert rows[0]['title'] == 'Production: Athanor for reactions is stuck'
    # Only goal-less blockers: one group, no goals.
    only = h['corp_blocker_groups']([blockers[-3]])
    assert [entry['goal'] for entry in only] == ['Corporation'] and only[0]['count'] == 1
    assert h['corp_blocker_label']('CENTER_NO_OFFICE') == 'Center has no office'


@check
def programs_and_settings(h):
    programs = {'buyback': {'percent': 90, 'divisionNumber': 1, 'divisionBalance': 3480000000},
                'srp': {'basis': 'percent', 'percent': 100, 'autoApproveLimit': 10000000, 'divisionNumber': 2},
                'week': {'buyback': {'windows': 2, 'paid': 34460000, 'quantity': 164650}}}
    rows = h['corp_buyback_rows'](programs)
    assert rows[0] == ('Price', '90% of regional value'), rows
    assert rows[1][1].startswith('Division 1 ') and rows[1][1].endswith('3.48B ISK'), rows
    assert rows[2] == ('This week', '34.46M ISK paid %s 164,650 units' % h['MIDDOT']), rows
    srp = h['corp_srp_rows'](programs)
    assert srp[0] == ('Pays', '100% of hull value') and srp[2] == ('Auto-approve up to', '10,000,000 ISK'), srp
    assert [key for key, _ in h['CORP_SETTINGS_TOPICS']] == ['ships', 'divisions', 'industry', 'wallet']
    corp = {'taxRate': 0.1, 'plans': {'stockpile': {'spares': 2}, 'shipBuying': {'enabled': False, 'available': False},
                                      'divisions': {'industry': 2, 'blueprints': 3, 'assets': 4, 'consumables': 5, 'trade': 6},
                                      'wage': {'perJob': 0}, 'explore': {'jumps': 1, 'maxSystems': 6},
                                      'funding': {'floor': 0}}}
    ships = h['corp_settings_rows'](corp, 'ships')
    assert [(row['key'], row['now'], row['edit']) for row in ships] == [
        ('spares', '2', True), ('buying', 'off, not available yet', False)], ships
    corp['plans']['shipBuying'] = {'enabled': False, 'available': True}
    assert h['corp_settings_rows'](corp, 'ships')[1]['now'] == 'off'
    corp['plans']['shipBuying'] = {'enabled': True, 'available': True}
    assert h['corp_settings_rows'](corp, 'ships')[1]['now'] == 'on'
    assert len(h['corp_settings_rows'](corp, 'divisions')) == 5
    del corp['plans']['divisions']['assets']
    divisions = dict((row['key'], row['now']) for row in h['corp_settings_rows'](corp, 'divisions'))
    assert divisions['division:industry'] == 'Division 2' and divisions['division:assets'] == 'not set', divisions
    corp['plans']['divisions']['assets'] = 4
    corp['plans']['divisions']['trade'] = 0
    assert dict((row['key'], row['now']) for row in h['corp_settings_rows'](corp, 'divisions'))['division:trade'] == 'Off'
    corp['plans']['divisions']['trade'] = 6
    assert h['corp_settings_rows'](corp, 'industry')[0]['now'] == '0 (none)'
    assert h['corp_settings_rows'](corp, 'explore') == []  # moved to the Centers page
    # PI phase 3: the surplus setting shows only when the server sends plans.pi.
    assert [row['key'] for row in h['corp_settings_rows'](corp, 'industry')] == ['wage']
    corp['plans']['pi'] = {'weeks': 2, 'targets': [], 'pilots': [], 'planets': []}
    pi_row = h['corp_settings_rows'](corp, 'industry')[1]
    assert (pi_row['key'], pi_row['now'], pi_row['edit']) == ('piWeeks', '2 weeks', True), pi_row
    corp['plans']['pi']['weeks'] = 0
    assert h['corp_settings_rows'](corp, 'industry')[1]['now'] == '0 (none)'
    del corp['plans']['pi']
    assert h['corp_blocker_label']('NO_PI_SOURCE') == 'No PI source'
    wallet = h['corp_settings_rows'](corp, 'wallet')
    assert [(row['key'], row['now']) for row in wallet] == [('floor', '0 (off)'), ('tax', '10%')], wallet
    corp['plans']['funding']['reservePercent'] = 25
    corp['plans']['blueprintFund'] = {'division': 2, 'balance': 1500000, 'target': 3000000}
    wallet = h['corp_settings_rows'](corp, 'wallet')
    assert [(row['key'], row['now']) for row in wallet] == [
        ('floor', '0 (off)'), ('reserve', '25%'), ('fund', 'Division 2, 1,500,000 ISK'), ('tax', '10%')], wallet
    assert all(row['hint'] for row in wallet[:3]), wallet
    assert [row['key'] for row in h['corp_settings_rows']({}, 'wallet')] == ['tax']
    assert h['corp_settings_rows']({}, 'ships') == []


@check
def settings_we_added(h):
    # Owner order 24 Nov: every setting WE add to Tokeiito's window has a plain hint under it (what it does, range, default).
    layout = {'jobFees': 1000, 'wages': 1002, 'reprocessTax': 1000, 'opPayouts': 1000, 'taxIncome': 1000}
    corp = {'taxRate': 0.1, 'plans': {'divisions': {'industry': 1, 'blueprints': 1, 'assets': 3, 'consumables': 4, 'trade': 5},
                                      'walletLayout': {'layout': layout, 'warnings': []}, 'blockedNotices': {'on': False},
                                      'blueprintFund': {'division': 1, 'balance': 0, 'target': 0},
                                      'combatMissions': {'rangeJumps': 3, 'maxLevel': 4}, 'funding': {'floor': 0}}}
    wallet = h['corp_settings_rows'](corp, 'wallet')
    keys = [row['key'] for row in wallet]
    assert keys == ['wallet:jobFees', 'wallet:wages', 'wallet:reprocessTax', 'wallet:opPayouts', 'wallet:taxIncome', 'notices',
                    'floor', 'fund', 'tax'], keys
    rows = dict((row['key'], row) for row in wallet)
    assert rows['wallet:jobFees']['now'] == 'Master' and rows['wallet:wages']['now'] == 'Division 3', rows
    for key in keys[:5]:
        assert rows[key]['hint'].endswith('Default: master wallet.') and rows[key]['edit'] is True, rows[key]
    assert rows['notices']['now'] == 'Off' and 'Default: on.' in rows['notices']['hint'], rows['notices']
    corp['plans']['blockedNotices']['on'] = True
    assert dict((row['key'], row['now']) for row in h['corp_settings_rows'](corp, 'wallet'))['notices'] == 'On'
    assert rows['fund']['now'].startswith('Division 1') and 'Division 1 is the master wallet' in rows['fund']['hint'], rows['fund']
    # Free division sharing: the hint says so and gives the default.
    for row in h['corp_settings_rows'](corp, 'divisions'):
        assert 'may share a division' in row['hint'] and 'Default: divisions 1 to 5 in order.' in row['hint'], row
    # The combat mission range and top level: titles, limits, defaults in the hint.
    combat = h['corp_explore_rows'](corp, 'combatMissions', h['CORP_COMBAT_MISSION_FIELDS'])
    assert [(row['key'], row['value'], row['min'], row['max']) for row in combat] == [
        ('rangeJumps', 3, 0, 10), ('maxLevel', 4, 1, 4)], combat
    assert 'default 3' in combat[0]['hint'] and 'default 4' in combat[1]['hint'], combat
    # Nothing is shown when the server does not send the plans (older server): no wallet rows, no switch.
    bare = h['corp_settings_rows']({'taxRate': 0.1, 'plans': {}}, 'wallet')
    assert [row['key'] for row in bare] == ['tax'], bare


@check
def operation_return_timing(h):
    timing = h['corp_op_timing_text']
    op = {'status': 'returning', 'attendees': [
        {'state': 'returning', 'homeInSeconds': 12},
        {'state': 'returning', 'homeInSeconds': 0},
        {'state': 'home', 'homeInSeconds': None},
    ]}
    assert timing(op) == 'Returning home, last ship in 12s', timing(op)
    op['attendees'][0]['homeInSeconds'] = 0
    assert timing(op) == 'Finishing the fleet return', timing(op)
    op['attendees'][0]['state'] = 'home'
    op['attendees'][1]['state'] = 'lost'
    assert timing(op) == 'Home - settling pay', timing(op)
    # Item 26 r2: flights already flying home while the ore settles say so (not 'New orders wait' alone).
    op['recallPending'] = {'secondsLeft': 0, 'headingHome': True}
    assert timing(op).startswith('Heading home - banking ore'), timing(op)
    op['recallPending'] = {'secondsLeft': 0, 'headingHome': False}
    assert timing(op).startswith('Recall pending: banking ore'), timing(op)


@check
def size_classes(h):
    assert h['corp_size_class'](1280) == 'large'
    assert h['corp_size_class'](1180) == 'large'
    assert h['corp_size_class'](1000) == 'medium'
    assert h['corp_size_class'](720) == 'small'
    assert h['corp_size_class'](None) == 'small'
    corp = {'members': [{}] * 10, 'taxRate': 0, 'recruitment': {'cap': {'limit': 100}},
            'treasury': {'lastDay': {'gross': 34460000}}}
    dot = ' %s ' % h['MIDDOT']
    line = h['corp_head_line'](corp, 'medium')
    assert line.startswith('Members 10 (of 100)' + dot + 'Wallet '), line
    assert 'Earned 24h 34.46M (tax 0%)' in line, line
    assert h['corp_head_line'](corp, 'small') == dot.join(['10 members', '0', '+34.46M 24h']), h['corp_head_line'](corp, 'small')


@check
def blocker_goals(h):
    # A spare hull's blocker is named "Spare <hull>" while its stockpile row is the bare hull name.
    plan = {'tree': {'typeID': 1, 'runs': 1, 'children': [{'typeID': 77, 'runs': 4}]}}
    plans = {'goals': [{'name': 'Goal A'}], 'shipOrders': [{'name': 'Ship for Pilot 0: Venture'}],
             'stockpile': {'goals': [{'name': 'Kryos', 'plan': plan}]}}
    goals = h['corp_blocker_goals'](plans)
    assert [goal['name'] for goal in goals] == ['Goal A', 'Ship for Pilot 0: Venture', 'Spare Kryos'], goals
    assert plans['stockpile']['goals'][0]['name'] == 'Kryos'
    blockers = [{'code': 'NO_BLUEPRINT', 'typeID': 77, 'name': 'BP', 'goals': ['Spare Kryos']}]
    groups = h['corp_blocker_groups'](blockers, goals)
    assert groups[0]['groups'][0]['items'][0]['runs'] == 4, groups
    assert h['corp_blocker_goals']({}) == []


@check
def working_summary(h):
    corp = {'members': [{'characterID': 1, 'name': 'A', 'state': 'docked'},
                        {'characterID': 2, 'name': 'B', 'state': 'docked', 'ship': {'name': 'V'},
                         'idle': {'inProgress': {'activity': 'mining'}}},
                        {'characterID': 3, 'name': 'C', 'state': 'docked', 'ship': {'name': 'V'},
                         'idle': {'inProgress': {'activity': 'mining'}}}]}
    working, total, parts, line = h['corp_working_summary'](corp)
    assert (working, total) == (2, 3), (working, total)
    assert parts[0] == (2, 'mining'), parts
    assert line.startswith('2 mining'), line
    assert '1 no ship' in line, line
    assert line.count(h['MIDDOT']) == 1, line


@check
def member_groups(h):
    corp = athanor_corp()
    corp['plans']['jobs'] = {'ready': 3}
    corp['members'][5]['idle'] = {'inProgress': {'activity': 'mining'}}
    corp['members'][6]['state'] = 'podded'
    members = corp['members']
    groups = h['corp_member_groups'](corp, members, 'state', 'name')
    assert [(g['key'], len(g['members'])) for g in groups] == [
        ('state:working', 1), ('state:shipless', 5), ('state:idle', 4)], [(g['key'], len(g['members'])) for g in groups]
    assert [g['open'] for g in groups] == [True, True, False]
    assert groups[1]['sub'] == 'orders are on the job board; 3 jobs ready', groups[1]['sub']
    assert groups[1]['link'] == ('Jobs', 'production:jobs')
    assert groups[0]['link'] is None
    corp['plans']['jobs'] = {}
    assert h['corp_member_groups'](corp, members, 'state', 'name')[1]['sub'] == 'orders are on the job board'
    assert [g['key'] for g in h['corp_member_groups'](corp, [], 'state', 'name')] == []
    flat = h['corp_member_groups'](corp, members, 'none', 'name')
    assert len(flat) == 1 and flat[0]['title'] == '' and len(flat[0]['members']) == 10
    members[0]['careerRole'] = 'miner'
    careers = h['corp_member_groups'](corp, members, 'career', 'name')
    assert [g['key'] for g in careers][0] == 'career:miner' and len(careers[0]['members']) == 1
    # Members with no or an unknown career land in a trailing Other group, so the groups add up to the All chip.
    members[1]['careerRole'] = 'wizard'
    careers = h['corp_member_groups'](corp, members, 'career', 'name')
    assert [g['key'] for g in careers][-1] == 'career:other', [g['key'] for g in careers]
    assert careers[-1]['title'] == 'Other' and len(careers[-1]['members']) == 9
    assert sum(len(g['members']) for g in careers) == 10
    op_names = h['corp_op_names'](corp)
    key = h['corp_member_group_key']
    assert key(members[0], 'career', op_names) == 'career:miner'
    assert key(members[1], 'career', op_names) == 'career:other'
    assert key(members[2], 'career', op_names) == 'career:other'
    assert key(members[0], 'none', op_names) == 'all'
    assert key(members[5], 'state', op_names) == 'state:working'
    assert key(members[6], 'state', op_names) == 'state:idle'
    for group in h['corp_member_groups'](corp, members, 'state', 'name'):
        for member in group['members']:
            assert key(member, 'state', op_names) == group['key']


def screenshot_ladders():
    # The ladders of the first redesign screenshots: 9 rows, 3 steps.
    def rung(rid, step, hull, skills, **extra):
        entry = {'rungID': rid, 'step': step, 'label': 'X %d' % step, 'hullName': hull, 'fit': 'Fit %d' % step,
                 'inheritedFit': False, 'closed': None, 'plan': 'Plan %d' % step, 'planSkills': skills}
        entry.update(extra)
        return entry

    def nofit(rid, step):
        return rung(rid, step, None, 0, fit=None, closed='NO_FIT', plan=None)

    careers = [
        {'role': 'miner', 'word': 'Miner', 'ladder': [rung('m1', 1, 'Venture', 22), rung('m2', 2, 'Pioneer', 33)],
         'subs': [{'key': 'mininglogistics', 'word': 'Mining Logistics', 'inUse': False,
                   'ladder': [rung('ml1', 1, 'Porpoise', 56), rung('ml2', 2, 'Porpoise', 89)]}]},
        {'role': 'combat', 'word': 'Combat', 'ladder': [rung('c1', 1, 'Tristan', 20)], 'subs': []},
        {'role': 'logistics', 'word': 'Fleet Logistics', 'ladder': [nofit('l1', 1)],
         'subs': [{'key': 'salvager', 'word': 'Salvager', 'inUse': True, 'secondShip': True,
                   'ladder': [rung('s1', 1, 'Heron', 31), rung('s2', 2, 'Noctis', 29), rung('s3', 3, 'Noctis', 52)]}]},
        {'role': 'explorer', 'word': 'Explorer', 'ladder': [rung('e1', 1, 'Heron', 39),
                                                          rung('e2', 2, 'Heron', 42, inheritedFit=True)],
         'subs': []},
        {'role': 'industrialist', 'word': 'Industrial', 'ladder': [rung('i1', 1, 'Kryos', 14)],
         'subs': [{'key': 'hauler', 'word': 'Hauler', 'inUse': True, 'variants': True,
                   'ladder': [rung('h1a', 1, 'Kryos', 22, holds='ore 55k'), rung('h1b', 1, 'Tayra', 11, holds='ore 70k')]},
                  {'key': 'scientist', 'word': 'Scientist', 'inUse': True, 'ladder': [nofit('sc1', 1)]}]},
    ]
    warnings = [
        {'key': 'logistics', 'step': 1, 'kind': 'NO_FIT', 'message': 'Fleet Logistics 1 has no fit', 'fix': 'Save a fit.'},
        {'key': 'industrialist', 'step': 1, 'kind': 'FIT_WONT_ONLINE', 'message': 'fit needs 145.5 MW, plan gives 126.5',
         'fix': 'Add Shield Upgrades IV'},
        {'key': 'industrialist', 'step': 1, 'kind': 'SKILL_NOT_IN_PLAN', 'message': 'misses 5 skills', 'fix': 'Add them'},
        {'key': 'scientist', 'step': 1, 'kind': 'NO_FIT', 'message': 'Scientist 1 has no fit', 'fix': 'Save a fit.'},
        {'key': 'mininglogistics', 'step': 2, 'kind': 'FIT_WONT_ONLINE', 'inUse': False,
         'message': 'Mining Logistics 2 needs 348 tf, plan gives 311.9', 'fix': 'Add CPU skills'},
        {'key': 'all', 'step': 1, 'kind': 'MAGIC_14', 'message': 'Magic 14 missing', 'fix': 'Put them in All 1'},
        {'key': 'miner', 'step': 1, 'kind': 'SAME_HOLDS', 'info': True, 'message': 'note'},
    ]
    members = [{'characterID': n, 'name': 'M%d' % n, 'careerRole': 'miner',
                'skills': {'flyingRungID': 'm1'}} for n in range(8)]
    members += [{'characterID': 20, 'name': 'Ind', 'careerRole': 'industrialist', 'skills': {'flyingRungID': 'h1b'}}]
    return {'careers': careers, 'members': members,
            'ladderSetup': {'available': True, 'warnings': warnings, 'allPlans': [{'step': 1, 'name': 'All 1', 'skills': 31}]}}


@check
def ladder_grid(h):
    grid = h['corp_ladder_grid'](screenshot_ladders())
    assert len(grid['rows']) == 9 and grid['steps'] == 3, (len(grid['rows']), grid['steps'])
    rows = dict((row['key'], row) for row in grid['rows'])
    miner = rows['miner']
    assert miner['note'] == '8 members', miner['note']
    assert len(miner['cells'][0]['here']) == 8 and miner['cells'][0]['lines'][0]['hull'] == 'Venture'
    assert miner['cells'][0]['lines'][0]['detail'] == '22 skills'
    assert miner['cells'][2] is None
    assert rows['logistics']['cells'][0]['lines'][0]['hull'] == 'no fit'
    assert rows['logistics']['cells'][0]['bad'] == 1
    ind = rows['industrialist']['cells'][0]
    assert ind['bad'] == 2 and 'fit too heavy' in ind['lines'][0]['detail'], ind['lines']
    assert rows['explorer']['cells'][1]['lines'][0]['detail'] == '42 skills %s same fit' % h['MIDDOT']
    hauler = rows['hauler']
    assert hauler['note'] == 'one line per fit' and len(hauler['cells'][0]['lines']) == 2
    assert hauler['cells'][0]['here'] == ['Ind']
    assert rows['mininglogistics']['note'] == 'not flown yet'
    assert rows['mininglogistics']['cells'][1]['soon'] == 1 and rows['mininglogistics']['cells'][1]['bad'] == 0
    assert [p['chip'] for p in grid['problems']] == ['fit', 'grid', 'skills', 'fit', 'skills'], \
        [p['chip'] for p in grid['problems']]
    assert grid['problems'][0]['target'] == ('logistics', 1)
    assert grid['problems'][4]['target'] == ('all', None)
    assert grid['problems'][1]['target'] == ('industrialist', 1)
    assert [n['message'] for n in grid['notes']] == ['note'], grid['notes']
    assert rows['miner']['loose'] == [] and rows['miner']['looseBad'] == 0
    assert [p['chip'] for p in grid['later']] == ['CPU']
    assert h['corp_ladder_grid']({})['rows'] == []


@check
def ladder_combat_supply_hauler_hint(h):
    # 15 Dec 2026 rename: the Combat second-ship sub says what it is on the Ladders page.
    corp = screenshot_ladders()
    for career in corp['careers']:
        if career['role'] == 'combat':
            career['subs'] = [{'key': 'combatCommand', 'word': 'Combat Supply Hauler', 'inUse': True, 'secondShip': True, 'ladder': []}]
    rows = dict((row['key'], row) for row in h['corp_ladder_grid'](corp)['rows'])
    assert rows['combatCommand']['title'] == 'Combat Supply Hauler', rows['combatCommand']['title']
    # Owner playtest 15 Dec, item 15: the text moved to the help page; the ladder row carries no hint.
    assert not rows['combatCommand'].get('hint'), rows['combatCommand']
    assert 'second ship that hauls supplies' in h['CORP_LADDER_HELP']['Combat Supply Hauler']
    assert 'not a remote-repair role' in h['CORP_LADDER_HELP']['Combat Supply Hauler']
    assert not rows['mininglogistics'].get('hint'), 'Mining Logistics is not renamed or hinted here'


@check
def ladder_picker_helpers(h):
    corp = screenshot_ladders()
    grid = h['corp_ladder_grid'](corp)
    assert h['corp_ladder_default_view'](grid) == ('problems', None)
    corp['ladderSetup']['warnings'] = []
    clean = h['corp_ladder_grid'](corp)
    assert h['corp_ladder_default_view'](clean) == ('miner', None)
    assert h['corp_ladder_default_view'](h['corp_ladder_grid']({})) == ('all', None)
    rows = dict((row['key'], row) for row in grid['rows'])
    assert h['corp_ladder_row_counts'](rows['industrialist']) == (2, 0)
    assert h['corp_ladder_row_counts'](rows['mininglogistics']) == (0, 1)
    assert h['corp_ladder_row_counts'](rows['combat']) == (0, 0)
    # The setup problems entry has more to show than in-use problems: notes and ladders nobody flies yet.
    corp['ladderSetup']['warnings'] = [{'key': 'miner', 'step': 1, 'kind': 'SAME_HOLDS', 'info': True, 'message': 'note'}]
    notes_only = h['corp_ladder_grid'](corp)
    assert notes_only['problems'] == [] and notes_only['later'] == [] and len(notes_only['notes']) == 1
    assert h['corp_ladder_default_view'](notes_only) == ('miner', None)


@check
def ladder_loose_warnings(h):
    corp = screenshot_ladders()
    corp['careers'][0]['subs'].append({'key': 'emptysub', 'word': 'Empty Sub', 'inUse': True, 'ladder': []})
    corp['ladderSetup']['warnings'] = [
        # A GAP sits on the step after the last rung; NO_STEPS on an empty ladder: neither has a cell.
        {'key': 'miner', 'step': 3, 'kind': 'GAP', 'message': 'Miner 3 is missing', 'fix': 'Save Miner 3.'},
        {'key': 'emptysub', 'step': 1, 'kind': 'NO_STEPS', 'message': 'Empty Sub has no steps', 'fix': 'Save Empty Sub 1.'},
        {'key': 'mininglogistics', 'step': 3, 'kind': 'GAP', 'inUse': False, 'message': 'ML 3 is missing', 'fix': 'Save it.'},
        {'key': 'miner', 'step': 2, 'kind': 'NO_PLAN', 'message': 'Miner 2 has no plan', 'fix': 'Save Miner 2.'},
        {'key': 'all', 'step': 2, 'kind': 'GAP', 'message': 'All 2 is missing', 'fix': 'Save All 2.'},
    ]
    grid = h['corp_ladder_grid'](corp)
    assert [p['target'] for p in grid['problems']] == [('miner', None), ('emptysub', None), ('miner', 2), ('all', None)],         [p['target'] for p in grid['problems']]
    assert [p['target'] for p in grid['later']] == [('mininglogistics', None)]
    rows = dict((row['key'], row) for row in grid['rows'])
    assert [w['kind'] for w in rows['miner']['loose']] == ['GAP']
    assert [w['kind'] for w in rows['emptysub']['loose']] == ['NO_STEPS']
    assert rows['miner']['cells'][1]['bad'] == 1
    assert h['corp_ladder_row_counts'](rows['miner']) == (2, 0)
    assert h['corp_ladder_row_counts'](rows['emptysub']) == (1, 0)
    assert h['corp_ladder_row_counts'](rows['mininglogistics']) == (0, 1)
    # A warning for a key that is no row has no target.
    corp['ladderSetup']['warnings'] = [{'key': 'nobody', 'step': 1, 'kind': 'GAP', 'message': 'm', 'fix': 'f'}]
    assert h['corp_ladder_grid'](corp)['problems'][0]['target'] is None


@check
def ladder_problem_words(h):
    word = h['corp_ladder_problem_word']
    assert word({'kind': 'FIT_WONT_ONLINE', 'message': 'X needs more calibration than a pilot has. It uses 380; he has 350.'}) == 'fit'
    assert word({'kind': 'FIT_WONT_ONLINE', 'message': 'It uses 147.5 MW; has 126.5 MW.'}) == 'grid'
    assert word({'kind': 'FIT_WONT_ONLINE', 'message': 'It uses 348 tf; has 311.9 tf.'}) == 'CPU'
    assert word({'kind': 'GAP'}) == 'plan' and word({'kind': 'NEW_KIND'}) == 'setup'
    # A ladder nobody flies yet still says its fit is too heavy.
    corp = screenshot_ladders()
    rows = dict((row['key'], row) for row in h['corp_ladder_grid'](corp)['rows'])
    cell = rows['mininglogistics']['cells'][1]
    assert 'fit too heavy' in cell['lines'][0]['detail'] and cell['soon'] == 1 and cell['bad'] == 0, cell


@check
def ladder_step_card(h):
    corp = screenshot_ladders()
    card = h['corp_ladder_step_card'](corp, 'industrialist', 1)
    assert card['title'] == 'Industrial 1' and card['plan'] == 'Plan 1' and card['skills'] == 14, card
    assert len(card['advice']) == 2 and card['advice'][0]['fix'] == 'Add Shield Upgrades IV'
    hauler = h['corp_ladder_step_card'](corp, 'hauler', 1)
    assert hauler['here'] == ['Ind'] and len(hauler['fits']) == 2
    assert h['corp_ladder_step_card'](corp, 'all', 1)['plan'] == 'All 1'
    assert h['corp_ladder_step_card'](corp, 'miner', 3) is None
    assert h['corp_ladder_step_card'](corp, 'nobody', 1) is None
    # A step with no fit has no hull to show, not a second 'no fit'.
    nofit = h['corp_ladder_step_card'](corp, 'logistics', 1)
    assert not nofit['fits'][0]['hull'] and nofit['fits'][0]['fit'] is None, nofit
    # The page's own grid gives the same card.
    grid = h['corp_ladder_grid'](corp)
    for key, step in (('industrialist', 1), ('hauler', 1), ('all', 1), ('miner', 3), ('nobody', 1)):
        assert h['corp_ladder_step_card'](corp, key, step, grid) == h['corp_ladder_step_card'](corp, key, step), key


@check
def member_detail(h):
    corp = {'treasury': {'byMember': [{'characterID': 7, 'gross': 21320000, 'lastWindowSecondsAgo': 300}]}}
    member = {'characterID': 7, 'walletBalance': 1500000, 'lossCount': 2, 'tier': 'rookie', 'subTitle': 'Hauler',
              'ship': {'name': 'Venture', 'source': 'issued'}, 'skills': {'totalSkillPoints': 99000}}
    figures = h['corp_member_figures'](corp, member)
    assert [entry[0] for entry in figures] == ['Wallet', 'Skill points', 'Earned for corp', 'Losses'], figures
    assert figures[1][1] == '99k' and figures[2][1] == '21.32M' and figures[3] == ('Losses', '2', 'bad'), figures
    # No SP total and no treasury: those figures are left out, not shown as 0.
    bare = h['corp_member_figures']({}, {'characterID': 8})
    assert [entry[0] for entry in bare] == ['Wallet', 'Losses'], bare
    assert h['corp_member_line'](member) == 'Rookie (Hauler) \u00b7 docked at home \u00b7 in Venture (corp)'
    rows = h['corp_skill_rows']({'requirements': [{'name': 'B', 'level': 3, 'trainedLevel': 3},
                                                  {'name': 'A', 'level': 4, 'trainedLevel': 3}]})
    assert rows == [('A', 4, 3), ('B', 3, 3)], rows
    assert h['corp_member_paid'](corp, 9) == {}


@check
def member_debt(h):
    # Corp economy step 3a: what a member owes for its kits; no debt field, no figure.
    owing = h['corp_member_figures']({}, {'characterID': 8, 'debt': {'owed': 8300000}})
    assert owing[1] == ('Owes the corp', '8.30M', 'warn'), owing
    assert h['corp_member_figures']({}, {'characterID': 8, 'debt': {'owed': 0}})[1][2] is None
    # The member wallet cap sits between the wallet and the debt; at the cap a warning, none worked out a dash.
    cap = {'cap': 400000000, 'isk': 200000000, 'hullName': 'Vexor', 'rungLabel': 'Combat 3'}
    capped = h['corp_member_figures']({}, {'characterID': 8, 'walletCap': cap, 'atWalletCap': True, 'debt': {'owed': 0}})
    assert [entry[0] for entry in capped[:3]] == ['Wallet', 'Wallet cap', 'Owes the corp'], capped
    assert capped[1] == ('Wallet cap', '400.00M', 'warn'), capped
    assert h['corp_member_figures']({}, {'characterID': 8, 'walletCap': None, 'atWalletCap': False})[1] == ('Wallet cap', '-', None)
    assert h['corp_member_figures']({}, {'characterID': 8})[1][0] != 'Wallet cap'
    assert h['corp_cap_note']({'walletCap': None}) is None
    assert h['corp_cap_note']({'walletCap': cap}) == 'Wallet cap 400.00M: twice 200.00M for the Vexor (Combat 3).'
    # An SRP claim kept unpaid at the wallet cap says so.
    kept = h['corp_claim_lines']({'name': 'A', 'hullName': 'Vexor', 'status': 'kept', 'note': 'kept: wallet at cap', 'amount': 1, 'value': 2})
    assert 'kept: wallet at cap' in kept[1] and 'paying' not in kept[1], kept
    # An op report names the profit shares held at the members' wallet cap (they stayed with the corp).
    report = {'type': 'fleet', 'combat': {'bounty': 2000000, 'loot': 0, 'kills': 5}, 'attendeeSharePercent': 50, 'attendance': [],
              'payment': {'done': True, 'corpShare': 1000000, 'memberShares': 500000, 'heldAtCap': 500000}}
    paid = [text for text in h['corp_report_lines'](report) if 'Paid: corp' in text]
    assert paid and '500k ISK held at wallet cap' in paid[0], paid
    report['payment'].pop('heldAtCap')
    paid = [text for text in h['corp_report_lines'](report) if 'Paid: corp' in text]
    assert paid and 'held at wallet cap' not in paid[0], paid
    line = h['corp_bought_lines']({'what': 'Vexor kit', 'price': 12300000, 'paid': 4000000, 'loan': 8300000})
    assert line == ['Vexor kit 12.30M', '4.00M paid, 8.30M loan'], line
    over = h['corp_bought_lines']({'price': 5, 'paid': 0, 'loan': 3, 'writtenOff': 2, 'unpriced': 1})
    assert over[0].startswith('kit ') and over[2].endswith('written off, 1 unpriced'), over
    text = h['corp_ship_order_text']({'state': 'docked', 'nextShip': {'reason': 'DEBT_CAP', 'name': 'Vexor'}})
    # The debt may be under the cap with too little room for the ship: the text says the ship takes it over.
    assert 'would take its debt over the cap' in text and 'Vexor' in text and h['WARN'] in text, text
    assert 'under the cap' not in text, text
    assert h['CORP_SHIP_WAIT_WORDS']['DEBT_CAP'] == 'would take its debt over the cap'


@check
def member_online_hours(h):
    def hour(h_, m=0):
        return (h_ * 60 + m) * 60000
    online = {'characterID': 1, 'name': 'B', 'schedule': {'state': 'online', 'late': False}}
    onbreak = {'characterID': 2, 'name': 'A', 'schedule': {'state': 'break', 'late': False}}
    offline = {'characterID': 3, 'name': 'C', 'schedule': {'state': 'offline', 'late': False}}
    plain = {'characterID': 4, 'name': 'D'}
    assert h['corp_member_online'](online) == ('online', 'Online', 'good')
    assert h['corp_member_online'](onbreak) == ('break', 'On a break', 'warn')
    assert h['corp_member_online'](offline) == ('offline', 'Offline', None)
    # Schedules off: the server sends no schedule and nothing is drawn.
    assert h['corp_member_online'](plain) is None
    assert h['corp_online_count']([plain]) is None and h['corp_online_count']([]) is None
    assert h['corp_online_count']([online, onbreak, offline, plain]) == (2, 3)
    assert not h['corp_has_schedules']([plain]) and h['corp_has_schedules']([plain, offline])
    assert [mode for mode, _ in h['corp_group_modes']([plain])] == ['state', 'career', 'none']
    assert [mode for mode, _ in h['corp_group_modes']([offline])] == ['state', 'career', 'online', 'none']
    corp = {}
    members = [offline, plain, onbreak, online]
    ordered = sorted(members, key=lambda member: h['corp_member_sort_key'](member, 'online', {}))
    assert [member['characterID'] for member in ordered] == [1, 2, 3, 4], ordered
    groups = h['corp_member_groups'](corp, members, 'online', 'online')
    assert [(g['key'], [m['characterID'] for m in g['members']]) for g in groups] == [
        ('online:online', [1, 2, 4]), ('online:offline', [3])], groups
    # No schedules: the Online grouping falls back to the State groups.
    assert h['corp_member_groups'](corp, [plain], 'online', 'name')[0]['key'].startswith('state:')
    assert h['corp_member_group_key'](offline, 'online', {}) == 'online:offline'
    assert h['corp_member_group_key'](onbreak, 'online', {}) == 'online:online'
    # Times are EVE time (UTC).
    assert h['corp_utc_clock'](hour(18, 10)) == '18:10' and h['corp_utc_clock'](None) == '--:--'
    sessions = [{'startMs': hour(18, 10), 'endMs': hour(23, 40)}, {'startMs': hour(26), 'endMs': hour(27, 30)}]
    assert h['corp_hours_text'](sessions) == '18:10-23:40, 02:00-03:30', h['corp_hours_text'](sessions)
    assert h['corp_hours_text']([]) == ''
    assert h['corp_hours_text']([dict(sessions[0], carried=True), sessions[1]]) == 'until 23:40, 02:00-03:30'
    breaks = [{'startMs': hour(19), 'endMs': hour(19, 15)}] * 5
    assert h['corp_breaks_text'](breaks) == '19:00-19:15, 19:00-19:15, 19:00-19:15 (+2 more)'
    assert h['corp_breaks_text'](breaks[:1]) == '19:00-19:15'
    assert h['corp_usual_text']({'startMin': 17 * 60 + 30, 'spanMin': 340, 'hoursPerDay': 6.0}) == 'about 17:30-23:10, 6 h a day'
    assert h['corp_usual_text']({'startMin': 22 * 60, 'spanMin': 300, 'hoursPerDay': 4.5}) == 'about 22:00-03:00, 4.5 h a day'
    assert h['corp_usual_text'](None) == ''
    now = hour(20)
    on = {'state': 'online', 'late': False, 'sessionEndsAtMs': hour(23, 40)}
    caption, value = h['corp_next_change_text'](on, now)
    assert caption == 'Logs off' and value.endswith('(23:40)') and value.startswith('in '), value
    off = {'state': 'offline', 'late': False, 'nextLogonAtMs': hour(24 + 17, 45)}
    caption, value = h['corp_next_change_text'](off, now)
    assert caption == 'Next logon' and value.endswith('(17:45)'), value
    assert h['corp_next_change_text'](dict(off, nextLogonAtMs=None), now) == ('Next logon', 'not soon')
    late = {'state': 'online', 'late': True, 'sessionEndsAtMs': None}
    assert h['corp_next_change_text'](late, now) == ('Logged off', 'when its work is done')
    assert h['corp_next_change_text'](None, now) is None


@check
def member_fits_and_work(h):
    state = h['corp_fit_state']
    assert state({'state': 'flying'}) == ('flying now', 'good')
    assert state({'state': 'training', 'seconds': 2 * 86400 + 17 * 3600}) == ('in 2d 17h', 'warn')
    assert state({'state': 'too_heavy'}) == ('fit too heavy', 'bad') and state({'state': 'x'}) == ('not yet', None)
    missing = h['corp_fit_missing']
    assert missing({'missing': []}) == 'nothing'
    assert missing({'missing': ['Mining IV', 'Industry III'], 'more': 1}) == '3 skills: Mining IV, Industry III and 1 more'
    assert missing({'detail': 'It uses 348 tf; has 311.9 tf.', 'missing': ['A']}) == 'It uses 348 tf; has 311.9 tf.'
    hour = 1794400000000 // 3600000 * 3600000
    windows = [{'characterID': 1, 'gross': 100, 'systemID': 5, 'activity': 'mining', 'windowEndMs': hour + 60000},
               {'characterID': 1, 'gross': 50, 'systemID': 6, 'activity': 'ratting', 'windowEndMs': hour + 120000},
               {'characterID': 1, 'gross': 10, 'systemID': 5, 'activity': 'none', 'windowEndMs': hour + 3600000}]
    assert h['corp_hour_rollup'](windows) == [(hour + 3600000, 1, 10.0, [5], []),
                                              (hour, 2, 150.0, [5, 6], ['mining', 'ratting'])]
    corp = {'members': [{'characterID': 1, 'careerRole': 'miner'}, {'characterID': 2, 'careerRole': 'miner'},
                        {'characterID': 3, 'careerRole': 'combat'}],
            'treasury': {'byMember': [{'characterID': 2, 'gross': 9}, {'characterID': 1, 'gross': 5}],
                         'recent': windows + [{'characterID': 2}]},
            'programs': {'claims': {'open': [{'characterID': 1}], 'recent': [{'characterID': 2}]}}}
    assert h['corp_member_rank'](corp, corp['members'][0]) == (2, 2)
    assert h['corp_member_rank'](corp, {'characterID': 9, 'careerRole': 'miner'}) is None
    assert len(h['corp_member_windows'](corp, 1)) == 3 and h['corp_member_claims'](corp, 1) == [{'characterID': 1}]


@check
def member_history(h):
    stats = {'days': [{'day': '2026-11-11'}, {'day': '2026-11-12', 'earned': 394000}]}
    assert h['corp_day_series'](stats) == [('11', 0.0), ('12', 394000.0)]
    assert h['corp_day_series'](None) == []
    sections = h['corp_work_sections']({'earned': 10, 'windows': 2, 'oreUnits': {'1230': 5},
                                        'jobs': {'runs': {'600': 2}, 'wage': 10000}, 'hauls': {'trips': 1},
                                        'combat': {'kills': 0}})
    assert [entry[0] for entry in sections] == ['Mining', 'Manufacturing', 'Hauling'], sections
    assert sections[0][2] == {'1230': 5} and sections[1][1] == [('Wages paid', '10k ISK')], sections
    assert sections[2][1] == [('Trips', '1')]
    assert h['corp_work_sections']({}) == []
    # PI phase 7: the Planets card's lines.
    now = 1794400000000
    planet = {'kind': 'extraction', 'perWeek': 1680, 'built': True, 'nextPickupAt': now + 86400000,
              'last': {'at': now - 86400000, 'carried': 1500, 'tax': 12345, 'real': False}}
    head, due, last = h['corp_planet_lines'](planet, now, 'Reactive Metals')
    assert head == 'extracts Reactive Metals 1,680/week', head
    assert due.startswith('Next pickup ') and last.endswith('1,500 units, 12k ISK tax'), (due, last)
    assert h['corp_planet_lines'](dict(planet, kind='factory', nextPickupAt=now), now, 'X')[:2] == ('makes X 1,680/week', 'Pickup due')
    head, due, last = h['corp_planet_lines'](dict(planet, built=False, last=None), now, 'X')
    assert (due, last) == ('First trip waiting', 'No pickup yet'), (due, last)
    assert h['corp_planet_lines'](dict(planet, last=dict(planet['last'], real=True)), now, 'X')[2].endswith('(flown)')
    # Storage full: the colony makes nothing until a pickup; the line says when that comes.
    assert h['corp_planet_lines'](dict(planet, full=True, nextPickupAt=now - 1), now, 'X')[1] == 'Storage full, pickup due'
    due = h['corp_planet_lines'](dict(planet, full=True), now, 'X')[1]
    assert due.startswith('Storage full, next pickup '), due
    assert h['corp_planet_lines'](dict(planet, full=True, flying=True), now, 'X')[1] == 'Storage full, pickup on its way'
    assert h['corp_planet_lines'](dict(planet, flying=True, nextPickupAt=now - 1), now, 'X')[1] == 'Pickup on its way'
    assert h['corp_planet_lines'](dict(planet, full=True, built=False), now, 'X')[1] == 'First trip waiting'
    assert h['corp_planet_lines'](dict(planet, built=False, flying=True), now, 'X')[1] == 'First trip on its way'
    # Only the time known (the colony record, the log line gone).
    last = h['corp_planet_lines'](dict(planet, last={'at': now - 86400000, 'carried': None, 'tax': None}), now, 'X')[2]
    assert last.startswith('Last pickup ') and 'units' not in last and 'tax' not in last, last
    day = 1794400000000
    rows = h['corp_event_days']([{'t': day}, {'t': day - 60000}, {'t': day - 3 * 86400000}])
    assert rows[0][0] and rows[1][0] is None and rows[2][0] and rows[2][0] != rows[0][0], rows


def run(func, *args):
    try:
        func(*args)
        print('ok   %s' % func.__name__)
        return True
    except Exception as error:
        print('FAIL %s: %s' % (func.__name__, error))
        return False


def main():
    args = sys.argv[1:]
    source_only = '--source-only' in args
    paths = [arg for arg in args if arg != '--source-only'] or [DEFAULT_PATH]
    if not source_only:
        paths = paths[:1]  # the helper checks cut one file's text; extra paths are source-only work
    failed = 0
    checks = 0
    for path in paths:
        with open(path, 'rb') as handle:
            source = handle.read().decode('ascii')
        for func in SOURCE_CHECKS:
            checks += 1
            if not run(func, path, source):
                failed += 1
                if func is file_compiles:
                    sys.exit(1)
    if not source_only:
        helpers = load_helpers(paths[0], source)
        for func in CHECKS:
            checks += 1
            if not run(func, helpers):
                failed += 1
    if failed:
        sys.exit(1)
    print('%d checks passed' % checks)


if __name__ == '__main__':
    main()
