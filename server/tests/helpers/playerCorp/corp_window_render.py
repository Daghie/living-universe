# Draws every LU Corp window page against stand-in carbonui widgets, without a client, and
# then presses every button and link the pages made. It catches the errors a static check
# cannot: a misspelled name, a wrong argument, a key the payload does not carry. It does
# not check how anything looks.
#
#   python3 -I test/helpers/corp_window_render.py [path/to/corpWindow.py] [payload.json ...]
#
# Each payload file is a GetCorp reply's `data` (the window's `corp`). With none, the
# built-in sample below is used. ASCII only.

import json
import os
import re
import sys
import time
import traceback
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_check as checks  # noqa: E402

DEFAULT_PATH = os.path.join(HERE, '..', '..', '..', 'src', '_secondary', 'luCommand', 'client', 'corpWindow.py')
TAGS = re.compile(r'<[^>]+>')
# Work the window hands to uthread.new: run after the draw that asked for it, as the client would.
# The poll loop never ends, so it is never run.
TASKS = []
CURRENT = {'corp': None}
# The stand-in desktop, in UI points.
DESKTOP = (1600, 900)
# LU_RENDER_TREE: write one canonical JSON line per drawn view (label, widget tree with every
# attribute), so two revisions of corpWindow.py can be diffed structure for structure. Off by
# default: the test entry point prints only what it always printed.
TREE_PATH = os.environ.get('LU_RENDER_TREE')
TREES = []


def tree_value(value):
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        # The window's footer reads the clock: its words are not part of what a page draws.
        return re.sub(r'Updated \d+s ago', 'Updated Ns ago', value)
    if isinstance(value, (tuple, list)):
        return [tree_value(item) for item in value]
    if isinstance(value, dict):
        return [[str(key), tree_value(value[key])] for key in sorted(value, key=lambda key: str(key))]
    if callable(value):
        return 'callable:%s' % getattr(value, '__name__', type(value).__name__)
    return 'type:%s' % type(value).__name__


def tree_of(widget):
    attrs = {}
    for key in sorted(vars(widget)):
        if key in ('parent', 'children'):
            continue
        attrs[key] = tree_value(getattr(widget, key))
    return {'type': type(widget).__name__, 'attrs': attrs,
            'children': [tree_of(child) for child in getattr(widget, 'children', [])]}


def run_tasks(problems, label):
    while TASKS:
        func, args = TASKS.pop(0)
        if getattr(func, '__name__', '') == 'poll':
            continue
        try:
            func(*args)
        except Exception:
            problems.append('%s task %s: %s' % (label, getattr(func, '__name__', func), traceback.format_exc()))


class Widget(object):
    # Any carbonui widget: keeps what it was given, has sizes, and lets every method be called.
    callbacks = []

    def __init__(self, *args, **attributes):
        self.width = 10
        self.height = 10
        self.left = 0
        self.top = 0
        self.textwidth = 40
        self.displayWidth = 800
        self.displayHeight = 600
        self.destroyed = False
        self.enabled = True
        self.hint = None
        self.children = []
        parent = attributes.get('parent')
        for key, value in attributes.items():
            setattr(self, key, value)
        if isinstance(parent, Widget):
            parent.children.append(self)
        for key in ('onClick', 'func', 'callback', 'OnChange', 'OnSetValue', 'OnReturn', 'OnChanged'):
            value = attributes.get(key)
            if not callable(value):
                continue
            args = tuple(attributes.get('args') or ())
            if type(self).__name__ == 'Combo' and key == 'callback':
                # A combo calls back with (combo, label, value): pick its first option.
                options = attributes.get('options') or [('x', 1)]
                args = (self, options[0][0], options[0][1])
            Widget.callbacks.append((value, args))

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return lambda *args, **kwargs: None

    def Flush(self):
        self.children = []

    def Close(self):
        self.destroyed = True

    def GetPositionVertical(self):
        return 0.0

    def GetValue(self):
        return self.__dict__.get('setvalue', self.__dict__.get('value', 0)) or 0

    def GetText(self):
        return ''


class Window(Widget):
    instance = None

    def __init__(self, *args, **attributes):
        Widget.__init__(self, *args, **attributes)
        self.content = Widget()

    @classmethod
    def GetIfOpen(cls, *args, **kwargs):
        return Window.instance

    @classmethod
    def Open(cls, *args, **kwargs):
        Window.instance = cls()
        return Window.instance

    @classmethod
    def CloseIfOpen(cls, *args, **kwargs):
        Window.instance = None


class Names(types.ModuleType):
    # A module whose every attribute is its own name (uiconst aligns, states) or a widget class.
    def __init__(self, name, values=None):
        types.ModuleType.__init__(self, name)
        for key, value in (values or {}).items():
            setattr(self, key, value)

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return name


def install_modules():
    widgets = {}
    for name in ('Container', 'ContainerAutoSize', 'Frame', 'Sprite', 'VectorArc', 'ScrollContainer', 'Button',
                 'Slider', 'Combo', 'SingleLineEditInteger', 'SingleLineEditText', 'MenuData'):
        widgets[name] = type(name, (Widget,), {})
    modules = {
        'uthread': Names('uthread', {'new': lambda func, *args, **kwargs: TASKS.append((func, args))}),
        'blue': Names('blue', {'pyos': types.SimpleNamespace(
            synchro=types.SimpleNamespace(SleepWallclock=lambda ms: None),
            SetClipboardData=lambda value: None)}),
        'carbonui': Names('carbonui', {'Density': types.SimpleNamespace(COMPACT='COMPACT')}),
        'carbonui.uiconst': Names('carbonui.uiconst'),
        'carbonui.uicore': Names('carbonui.uicore', {'uicore': types.SimpleNamespace(
            registry=types.SimpleNamespace(GetFocus=lambda: None),
            uilib=types.SimpleNamespace(leftbtn=False, rightbtn=False),
            desktop=types.SimpleNamespace(width=DESKTOP[0], height=DESKTOP[1]))}),
        'carbonui.primitives': Names('carbonui.primitives'),
        'carbonui.primitives.container': Names('x', {'Container': widgets['Container']}),
        'carbonui.primitives.containerAutoSize': Names('x', {'ContainerAutoSize': widgets['ContainerAutoSize']}),
        'carbonui.primitives.frame': Names('x', {'Frame': widgets['Frame']}),
        'carbonui.primitives.sprite': Names('x', {'Sprite': widgets['Sprite']}),
        'carbonui.primitives.vectorarc': Names('x', {'VectorArc': widgets['VectorArc']}),
        'carbonui.control': Names('carbonui.control'),
        'carbonui.control.window': Names('x', {'Window': Window}),
        'carbonui.control.scrollContainer': Names('x', {'ScrollContainer': widgets['ScrollContainer']}),
        'carbonui.control.button': Names('x', {'Button': widgets['Button']}),
        'carbonui.button': Names('carbonui.button'),
        'carbonui.button.const': Names('x', {'ButtonVariant': types.SimpleNamespace(
            PRIMARY='PRIMARY', GHOST='GHOST', NORMAL='NORMAL')}),
        'carbonui.control.slider': Names('x', {'Slider': widgets['Slider']}),
        'carbonui.control.combo': Names('x', {'Combo': widgets['Combo']}),
        'carbonui.control.singlelineedits': Names('carbonui.control.singlelineedits'),
        'carbonui.control.singlelineedits.singleLineEditInteger': Names(
            'x', {'SingleLineEditInteger': widgets['SingleLineEditInteger']}),
        'carbonui.control.singlelineedits.singleLineEditText': Names(
            'x', {'SingleLineEditText': widgets['SingleLineEditText']}),
        'carbonui.control.contextMenu': Names('carbonui.control.contextMenu'),
        'carbonui.control.contextMenu.menuData': Names('x', {'MenuData': widgets['MenuData']}),
        'carbonui.control.contextMenu.contextMenu': Names('x', {'ShowMenu': lambda *args, **kwargs: None}),
        'eve': Names('eve'), 'eve.client': Names('eve.client'), 'eve.client.script': Names('eve.client.script'),
        'eve.client.script.ui': Names('eve.client.script.ui'),
        'eve.client.script.ui.control': Names('eve.client.script.ui.control'),
        'eve.client.script.ui.control.eveLabel': Names('x', {'EveLabelMedium': 'EveLabelMedium',
                                                             'EveLabelLarge': 'EveLabelLarge'}),
    }
    modules['carbonui'].uiconst = modules['carbonui.uiconst']
    sys.modules.update(modules)


DRAWN = []


def make_kit(calls, said):
    def text(parent, value, *args, **attributes):
        DRAWN.append(value or '')
        label = Widget(parent=parent, **attributes)
        label.text = value
        label.textwidth = 6 * len(TAGS.sub('', value or ''))
        return label

    def remote(method, payload=None, *args, **kwargs):
        calls.append((method, payload))
        if method == 'GetCorp':
            # A refetch after a press gets the same corp back, so later pages still draw it.
            return {'success': True, 'corp': CURRENT['corp']}
        call = (payload or {}).get('method') if method == 'CorpCall' else method
        if call in REPLIES:
            return {'success': True, 'ok': True, 'data': REPLIES[call](payload.get('payload') if method == 'CorpCall' else payload)}
        return {'success': True, 'ok': True, 'data': {}}

    owner = types.SimpleNamespace(usable=lambda: True, open_command=lambda *args: None,
                                  crews=lambda *args: [])
    return {'sm': Widget(), 'owner': owner, 'say': said.append, 'remote': remote, 'text': text,
            'bar': lambda *args, **kwargs: Widget(), 'Clickable': type('Clickable', (Widget,), {}),
            'NeocomButton': type('NeocomButton', (Widget,), {})}


def sample_job_board(payload):
    line = {'key': 'a', 'name': 'Standup Manufacturing Plant I blueprint, invention', 'runs': 1, 'status': 'waiting',
            'reason': 'no blueprint for this item in any corporation hangar the planner can reach'}
    ship = {'key': 'ship:1', 'kind': 'ship', 'name': 'Venture + 3 modules', 'member': 'Pilot 0', 'jobs': 4,
            'status': 'ready', 'parts': [{'key': 'b', 'name': 'Venture', 'runs': 1, 'status': 'ready'}]}
    taken = {'key': 'c', 'name': 'Rifter', 'runs': 2, 'status': 'taken', 'member': 'Flyer 1'}
    return {'counts': {'all': 30, 'ready': 4, 'waiting': 24, 'taken': 2}, 'total': 30,
            'offset': (payload or {}).get('offset') or 0, 'limit': 15,
            'groups': [{'key': 'ships', 'title': 'Ships for members', 'lines': [ship]},
                       {'key': 'goal:1', 'lines': [line],
                        'title': 'Goal: A very long project name that will not fit beside the line count'},
                       {'key': 'taken', 'title': 'Taken', 'lines': [taken]}]}


# The pi block GetMemberDetail sends for a PI pilot: None sends none (PI_CASE['planets'] is the planet list).
PI_CASE = {'planets': None}
# Whether the server sends online hours (the schedule on each member and in the detail reply).
SCHEDULE_CASE = {'on': True}
# The window decides "Pickup due" against the real clock (corp_time.time()), so the
# sample pickups are timed from it too: a fixed date here turns every pickup due once it passes.
NOW_MS = int(time.time() * 1000)


def sample_pi(count):
    planets = []
    for index in range(count):
        built = index != 1
        planets.append({'planetID': 40900001 + index, 'name': 'Planet %d' % index, 'systemID': 30000142,
                        'kind': 'factory' if index % 2 else 'extraction', 'product': 2398, 'perWeek': 1680 + index,
                        'built': built, 'nextPickupAt': NOW_MS + 86400000 * index if built else None,
                        'full': index == 4, 'flying': index == 5 and count == 6,
                        'last': {'at': NOW_MS - 86400000, 'carried': 1500, 'tax': 12345, 'real': index == 2}
                        if index != 3 else None})
    return {'ship': 'Occator' if count else None, 'trip': 'on a PI pickup at Planet 5' if count == 6 else None,
            'waiting': 1 if count else 0, 'planets': planets}


def sample_member_detail(payload):
    fit = {'rungID': 'miner_1', 'label': 'Miner 1 (Venture)', 'step': 1, 'hull': 'Venture', 'fit': 'Miner 1',
           'modules': ['Miner I', '2x Mining Laser Upgrade I'], 'missing': [], 'state': 'flying'}
    fits = [fit, dict(fit, rungID='miner_2', state='training', seconds=7200, missing=['Mining IV'], modules=[]),
            dict(fit, rungID='miner_3', state='too_heavy', detail='It uses 348 tf; has 311.9 tf.', branch='salvage'),
            dict(fit, rungID='miner_4', state='not_yet', missing=['A I'] * 8, more=3),
            dict(fit, rungID='miner_5', state='no_fit', detail='Miner 5', other=True)]
    stats = None
    if (payload or {}).get('stats'):
        day = {'day': '2026-11-12', 'earned': 394000, 'windows': 3, 'oreUnits': {'1230': 520},
               'jobs': {'runs': {'600': 2}, 'wage': 10000}, 'hauls': {'trips': 1, 'm3': 300}}
        events = [{'t': 1794400000000 - index * 3600000, 'kind': 'work', 'text': '%d mining windows' % index,
                   'isk': 1000 * index} for index in range(30)]
        stats = {'since': 1794000000000, 'days': [dict(day, day='2026-11-%02d' % (6 + index)) for index in range(7)],
                 'totals': day, 'events': events, 'eventCount': 45, 'offset': payload['stats'].get('offset') or 0}
    extra = {} if PI_CASE['planets'] is None else {'pi': sample_pi(PI_CASE['planets'])}
    # Online hours (member schedules): the day plan; left out when schedules are off.
    if SCHEDULE_CASE['on']:
        extra['schedule'] = {'state': 'online', 'late': False, 'pool': 'normal', 'poolRange': {'minHours': 5, 'maxHours': 10},
                             'dayOff': False, 'sessions': [{'startMs': 1794424200000, 'endMs': 1794444000000}],
                             'breaks': [{'startMs': 1794430000000, 'endMs': 1794430900000}],
                             'sessionEndsAtMs': 1794444000000, 'nextLogonAtMs': None,
                             'usual': {'startMin': 1050, 'spanMin': 340, 'hoursPerDay': 6.0, 'daysOff': 2, 'days': 14}}
    if (payload or {}).get('fits') is False:
        return dict({'stats': stats}, **extra)
    return dict({'fits': fits, 'all': bool((payload or {}).get('all')), 'stats': stats}, **extra)


def sample_work_queue(payload):
    rows = [{'orderID': 'batch:a', 'type': 'build', 'state': 'open', 'label': 'Venture for Pilot 0', 'priority': 'urgent',
             'headStartMin': 240, 'waitedMin': 80, 'words': u'Urgent (+4 h) \u00b7 waited 1 h 20 min', 'reason': 'member has no ship',
             'blockedBy': 'no free industrialist'},
            {'orderID': 'haul:7', 'type': 'haul', 'state': 'assigned', 'label': 'Tritanium to the hub', 'priority': 'normal',
             'headStartMin': 0, 'waitedMin': 5, 'words': u'Normal \u00b7 waited 5 min', 'reason': None, 'member': 'Flyer 1'},
            {'orderID': 'batch:z', 'type': 'build', 'state': 'open', 'label': 'Sale build', 'priority': 'filler',
             'headStartMin': -100000, 'waitedMin': 600, 'words': u'Filler \u00b7 waited 10 h', 'reason': 'sale'}]
    chips = {'states': [['all', 'All 3'], ['open', 'Open 2'], ['assigned', 'Taken 1'], ['blocked', 'Blocked 1']],
             'types': [['', 'All types 3'], ['build', 'Build 2'], ['haul', 'Haul 1']]}
    return {'counts': {'byState': {'all': 3, 'open': 2, 'assigned': 1, 'blocked': 1}, 'byType': {'build': 2, 'haul': 1}},
            'chips': chips, 'rows': rows, 'total': 312, 'offset': (payload or {}).get('offset') or 0, 'limit': 25,
            'medians': {'haul': 12, 'build': 135}, 'medianWords': 'build 2 h 15 min, haul 12 min',
            'rule': 'Work is done in order of priority plus waiting time. Urgent work counts as if it had already waited 4 hours.'}


def sample_copy_goals(payload):
    # The Copying tab's rows (owner 2 Dec): blueprint originals in the research
    # centers, their copies and coming copies, the goal and its state.
    return {
        'cap': 10,
        'hint': 'Blueprint originals in your research centers. Set how many copies to keep; copying stops when the corp has that many. '
                'The cap of 10 copies per blueprint, counted across the corp, still applies.',
        'centers': [
            {'stationID': 60000001, 'title': 'HQ - Jita IV-4 - Caldari Navy Assembly Plant',
             'name': 'Jita IV-4 - Caldari Navy Assembly Plant',
             'rows': [
                 {'stationID': 60000001, 'blueprintTypeID': 1600, 'name': 'Rifter blueprint', 'me': 10, 'te': 20,
                  'originals': 2, 'copies': 4, 'coming': 2, 'goal': 6, 'copyable': True, 'state': 'Working'},
                 {'stationID': 60000001, 'blueprintTypeID': 1601, 'name': 'Praxis blueprint', 'me': 0, 'te': 0,
                  'originals': 1, 'copies': 10, 'coming': 0, 'goal': 10, 'copyable': True, 'state': 'Goal reached'},
             ]},
            {'stationID': 60000002, 'title': 'Research center - Amarr VIII - Emperor Family Academy',
             'name': 'Amarr VIII - Emperor Family Academy',
             'rows': [
                 {'stationID': 60000002, 'blueprintTypeID': 1602, 'name': 'Badger blueprint', 'me': 2, 'te': 4,
                  'originals': 1, 'copies': 0, 'coming': 0, 'goal': 0, 'copyable': True, 'state': 'Off'},
             ]},
        ],
    }


def sample_market_page(payload):
    return {'kpis': [['Sold 24 h', '12.4M', '5 sales', None], ['Selling now', '3 lines', None, None],
                     ['On runs', '1', '8.0M net', None], ['Building for sale', '2', '3.1M profit', None],
                     ['Profit / 7 d costs', '4.0M / 9.0M', None, 'warn']],
            'cards': [
                ['Selling now', [['1,200 x Tritanium', 'at Jita IV, waiting for the trader'],
                                 ['Run to Amarr VIII', '2 lines, about 8.0M net, on the way']], None],
                ['Building for buy orders', [['40 x Hobgoblin I', 'bid 9.5K net each, 2.0K profit each, building'],
                                             ['Skipped: Warrior I', 'pressured'], ['Skipped: Bouncer I', 'no bid'],
                                             ['Skipped: Hammerhead I', 'inputs'], ['Skipped: Acolyte I', 'hold line']], None],
                ['Price pressure', [['Tritanium', 'The Forge: 12% down, back to 2% in about 18 h']], 'its own selling'],
                ['Trade division, no buyer', [['300 x Gneiss', 'nobody buys it']], None],
                ['Recent sales', [['2.1M ISK', '50 x Hobgoblin I at The Forge, 2 h ago']], None]]}


# Replies of the read calls the window makes, by method.
REPLIES = {'GetJobBoard': sample_job_board, 'GetMemberDetail': sample_member_detail, 'GetWorkQueue': sample_work_queue,
           'GetMarketPage': sample_market_page, 'GetCopyGoals': sample_copy_goals}


def sample_corp():
    corp = checks.athanor_corp()
    ladders = checks.screenshot_ladders()
    corp.update(ladders)
    # A PI blocker on the Ladders page (owner 8 Dec), so the page draws its PI line.
    corp['ladderSetup']['warnings'] = corp['ladderSetup'].get('warnings', []) + [
        {'key': 'pi', 'step': 1, 'kind': 'PI_NO_FIT',
         'message': 'No [Auto Corp] PI 1 fit; PI pilots have no PI ship',
         'fix': 'Save a fit named [Auto Corp] PI 1 in the Fitting window (Corporation fittings).'}]
    corp['ladderSetup']['piLine'] = ('No [Auto Corp] PI 1 fit; PI pilots have no PI ship; '
                                     'PI pilots: Pilot One (step 2), Pilot Two (step 1)')
    # The PI row (owner playtest 15 Dec, item 3): blocked, with pilots, last and next pickup.
    corp['ladderSetup']['piRow'] = {
        'state': 'blocked', 'reason': 'No [Auto Corp] PI 1 fit; PI pilots have no PI ship', 'colonies': 2,
        'pilots': [{'name': 'Pilot One', 'step': 2}, {'name': 'Pilot Two', 'step': 1}],
        'last': {'at': 1765000000000, 'carried': 1234, 'tax': 56, 'pilot': 'Pilot One', 'planet': 'Sky I'},
        'next': {'at': 4102444800000, 'due': False, 'pilot': 'Pilot Two', 'planet': 'Sky II'},
        'flying': [], 'notes': []}
    corp['isCEO'] = True
    goal = {'goalID': 1, 'name': 'Athanor for reactions', 'kind': 'manufacture', 'typeID': 35835,
            'typeName': 'Athanor', 'quantity': 1, 'status': 'blocked', 'reason': 'Needs blueprints',
            'plan': {'status': 'blocked', 'tree': {'typeID': 35835, 'name': 'Athanor', 'needed': 1, 'runs': 1,
                                                   'children': [{'typeID': 1003, 'name': 'BP 3', 'runs': 3}]},
                     'bill': [{'typeID': 34, 'name': 'Tritanium', 'needed': 10, 'inStock': 5, 'short': 5}],
                     'blockers': [{'code': 'MATERIALS_SHORT', 'name': 'Tritanium', 'reason': '5 short'}],
                     'estimates': {'jobTimeSeconds': 3600}}}
    corp['programs'] = {
        'isCEO': True, 'hasOffice': True,
        'buyback': {'percent': 90, 'divisionNumber': 1, 'divisionBalance': 3480000000},
        'srp': {'enabled': True, 'basis': 'percent', 'percent': 100, 'coverIdle': False, 'autoApproveLimit': 10000000,
                'divisionNumber': 2, 'divisionBalance': 100000000,
                'classes': [{'hullClass': 'frigate', 'label': 'Frigates', 'fixed': 1000000}]},
        'week': {'buyback': {'windows': 3, 'quantity': 164650, 'paid': 34460000, 'value': 38000000},
                 'srp': {'paid': 1, 'denied': 0, 'overdue': 0}},
        'claims': {'open': [{'claimID': 'c1', 'status': 'pending', 'memberName': 'Pilot 0', 'shipName': 'Venture',
                             'amount': 500000}], 'recent': []},
    }
    # The first member's money, windows, claims and join date, for the member tabs.
    corp['treasury'] = dict(corp.get('treasury') or {}, byMember=[{'characterID': 0, 'gross': 21320000, 'windows': 37,
                                                                   'lastWindowSecondsAgo': 300}],
                            recent=[{'characterID': 0, 'gross': 394000, 'systemID': 30002187, 'activity': 'mining',
                                     'windowEndMs': 1794400000000 + index * 900000} for index in range(6)])
    corp['programs']['claims']['recent'] = [{'characterID': 0, 'hullName': 'Venture', 'status': 'paid',
                                             'amount': 500000}]
    # Corp economy step 3a: the first member owes the corp for a kit; the corp total on the Finance page.
    corp['members'][0]['debt'] = {'owed': 8300000, 'writtenOff': 0, 'cap': 1000000000, 'repaid7d': 120000, 'supplies7d': 650000,
                                  'bought': [{'what': 'Vexor kit', 'price': 12300000, 'paid': 4000000, 'loan': 8300000}]}
    corp['memberDebt'] = {'owed': 8300000, 'members': 1, 'repaid7d': 120000, 'writtenOff': 0, 'memberPay7d': 4120000}
    # The member wallet cap: the first member is at its cap (pay held); the Finance page counts it.
    corp['members'][0].update({'walletCap': {'cap': 24600000, 'isk': 12300000, 'hullName': 'Vexor', 'rungLabel': 'Combat 3',
                                             'rungKey': 'combat-3'}, 'atWalletCap': True})
    corp['membersAtWalletCap'] = 1
    corp['members'][0].update({'joinedAtMs': 1794000000000, 'lossCount': 1, 'tier': 'veteran',
                               'idle': {'nextWindowInSeconds': 600, 'lastWindow': {'systemName': 'Obe', 'gross': 394000}}})
    # Online hours: the first members are online, on a break and offline (a later check takes the schedules away).
    for index, member in enumerate(corp['members']):
        member['schedule'] = {'state': ('online', 'break', 'offline')[index % 3], 'late': False}
    corp['workQueue'] = {'open': 2, 'assigned': 1, 'oldestWaitMin': 80}
    corp['ops'] = {'isCEO': True, 'live': True, 'limits': {'maxOpen': 5}, 'ops': [], 'reports': []}
    corp['recruitment'] = {'cap': {'limit': 100, 'members': 36, 'free': 64, 'skills': []}, 'applications': [],
                           'history': [], 'reputation': {'score': 41, 'tier': 'Known'}, 'applicationsPerDay': 3,
                           'veteranShare': 0.2}
    plans = corp['plans']
    plans.update({
        'goals': [goal],
        'shipOrders': [{'goalID': 'ship:1', 'characterID': 1, 'memberName': 'Pilot 0', 'orderKind': 'starter',
                        'name': 'Ship for Pilot 0: Venture', 'typeName': 'Venture', 'status': 'short', 'plan': goal['plan']}],
        'stockpile': {'spares': 1, 'goals': [{'goalID': 'stock:648', 'name': 'Kryos', 'fit': 'Hauler 1',
                                              'status': 'blocked', 'have': 0, 'quantity': 1, 'plan': goal['plan']}]},
        'ammo': [{'typeID': 1, 'name': 'Scourge Light Missile', 'target': 100, 'have': 20, 'short': 80}],
        'jobs': {'ready': 2, 'waiting': 1, 'claimed': 1,
                 'lines': [{'name': 'Venture', 'runs': 1, 'status': 'ready', 'goal': 'Ship order'},
                           {'name': 'Kryos', 'runs': 1, 'status': 'claimed', 'member': 'Flyer 1'}],
                 'minerals': [{'typeID': 34, 'name': 'Tritanium', 'short': 5}]},
        'work': {'couriers': {'active': [], 'recent': [], 'blocked': []}, 'research': {'projects': [], 'recent': []}},
        'divisions': {'industry': 2, 'blueprints': 3, 'assets': 4, 'consumables': 5},
        'walletLayout': {'layout': {'jobFees': 1000, 'wages': 1002, 'reprocessTax': 1000, 'opPayouts': 1000, 'taxIncome': 1000},
                         'warnings': []},
        'blockedNotices': {'on': True}, 'blueprintFund': {'division': 1, 'balance': 0, 'target': 0},
        'combatMissions': {'rangeJumps': 3, 'maxLevel': 4},
        'explore': {'jumps': 1, 'maxSystems': 6}, 'wage': {'perJob': 10000},
        'shipBuying': {'enabled': False, 'available': False},
        'funding': {'floor': 1000000, 'sales': [], 'blocked': []},
    })
    plans['centers'] = checks.centers_corp()['plans']['centers']
    plans['stock'] = {'otherOffices': OFFICES}
    plans['centers']['bottleneck'] = BOTTLENECK
    plans['ceoBlockers'] = list(plans['ceoBlockers']) + [
        {'code': 'CENTER_NO_SAFE_BASE', 'typeID': 70, 'name': '3 miners in mining frigates',
         'reason': 'have no safe base. Open an office in highsec near Jita.', 'goals': []},
        {'code': 'CENTER_NO_OFFICE', 'typeID': 60000001, 'name': 'Obe VII', 'reason': 'no office', 'goals': []}]
    corp['members'][0]['base'] = {'stationName': 'Obe VII', 'reason': 'Lowest-security mining base its Venture survives.',
                                  'waiting': False}
    corp['members'][1]['base'] = {'stationName': None, 'reason': 'No safe base.', 'waiting': True}
    return corp


def miners_variants(make):
    # The Miners page with one miner and with several, across two systems (the empty corp in
    # main() is the 0-miner row). The site fields are what the server's member row sends:
    # idle.lastWindow siteKind/siteName and the ore rows with their names.
    def miner(index, system, system_id, kind, site, ore, ago, center='Obe VII'):
        return {'characterID': index, 'name': 'Miner %d' % index, 'careerRole': 'miner',
                'careerTitle': 'Miner', 'state': 'docked', 'ship': {'name': 'Venture'},
                'base': {'stationName': center, 'reason': 'A mining base.', 'waiting': False},
                'schedule': {'state': 'online', 'late': False},
                'idle': {'nextWindowInSeconds': 600,
                         'lastWindow': {'activity': 'mining', 'systemID': system_id, 'systemName': system,
                                        'beltID': 40009001 if kind == 'belt' else None,
                                        'siteID': 40009001 if kind == 'anomaly' else None,
                                        'siteKind': kind, 'siteName': site, 'ore': ore,
                                        'gross': 394000, 'endedSecondsAgo': ago}}}
    one = make()
    one['members'] = [miner(1, 'Obe', 2, 'belt', 'Obe IV - Asteroid Belt 2',
                            [{'typeID': 1230, 'quantity': 1000, 'name': 'Veldspar'}], 300)]
    many = make()
    many['members'] = [
        miner(1, 'Obe', 2, 'belt', 'Obe IV - Asteroid Belt 2',
              [{'typeID': 1230, 'quantity': 1000, 'name': 'Veldspar'}], 300),
        miner(2, 'Saisio', 3, 'anomaly', 'Asteroid Belt Remnants',
              [{'typeID': 22, 'quantity': 250, 'name': 'Arkonor'}], 5400, 'Jita IV - Moon 4'),
        {'characterID': 3, 'name': 'Miner 3', 'careerRole': 'miner', 'careerTitle': 'Miner',
         'state': 'docked', 'ship': {'name': 'Venture'}, 'base': None,
         'schedule': {'state': 'online', 'late': False},
         'idle': {'nextWindowInSeconds': 600, 'lastWindow': None}},
        {'characterID': 4, 'name': 'Flyer', 'careerRole': 'combat', 'careerTitle': 'Combat pilot',
         'state': 'docked', 'ship': {'name': 'Rifter'}, 'schedule': {'state': 'online', 'late': False}},
    ]
    return [('miners-one', one), ('miners-many', many)]


def centers_variants(make):
    # The Centers page as a member who is not the CEO, with proposals (step 10), with every station already a
    # center, and with the server not running centers.
    member = make()
    member['isCEO'] = False
    proposals = make()
    proposals['plans']['centers']['proposals'] = [{'id': 'ab12', 'title': 'Perimeter I', 'reason': 'A busy gate', 'sinceMs': 1000}, {'title': 'Hek II'}]
    full = make()
    full['plans']['centers']['options'] = []
    full['plans']['centers']['floors'] = {}
    off = make()
    off['plans']['centers'] = None
    return [('centers-member', member), ('centers-proposals', proposals), ('centers-full', full), ('centers-off', off)]


def load_lu_ui(scope, source_path):
    # The client files beside corpWindow.py, as luCommand/server.js sends them: lu_ui.py (kit and
    # layout engine, the login module) and lu_ui_pages.py (the page components, the Corp page
    # chunk; fetched before corpWindow.py runs in the client). corpLoader.py carries the Corp
    # window class and constants the loader installs at login. Their theme.json rides as
    # LU_UI_THEME_JSON, as server.js sends it in the chunk; absent, the kit's own defaults (the
    # current colours) stand. A corpWindow.py with no lu_ui.py beside it (an older revision) runs
    # on its own, which is what a before/after render compares against. Layout files ride as
    # LU_UI_LAYOUTS_JSON, keyed '<page>.<tab>', as server.js sends them; LU_LAYOUTS_JSON replaces
    # them for a bite, and LU_LAYOUTS_DIR reads another folder.
    if not source_path:
        return
    folder = os.path.dirname(os.path.abspath(source_path))
    ui_path = os.path.join(folder, 'lu_ui.py')
    if not os.path.exists(ui_path):
        return
    theme_path = os.path.join(folder, 'theme.json')
    if os.path.exists(theme_path):
        with open(theme_path) as handle:
            scope['LU_UI_THEME_JSON'] = handle.read()
    override = os.environ.get('LU_LAYOUTS_JSON')
    if override is not None:
        scope['LU_UI_LAYOUTS_JSON'] = override
    else:
        layouts = {}
        layouts_dir = os.environ.get('LU_LAYOUTS_DIR') or os.path.join(folder, 'layouts')
        if os.path.isdir(layouts_dir):
            for name in sorted(os.listdir(layouts_dir)):
                if not name.endswith('.json'):
                    continue
                try:
                    with open(os.path.join(layouts_dir, name)) as handle:
                        layout = json.loads(handle.read())
                except (IOError, ValueError):
                    continue
                if not isinstance(layout, dict) or not isinstance(layout.get('page'), str) \
                        or not isinstance(layout.get('tab'), str) or not isinstance(layout.get('blocks'), list):
                    continue
                layouts['%s.%s' % (layout['page'], layout['tab'])] = layout
        scope['LU_UI_LAYOUTS_JSON'] = json.dumps(layouts)
    with open(ui_path) as handle:
        exec(compile(handle.read(), ui_path, 'exec'), scope)
    pages_path = os.path.join(folder, 'lu_ui_pages.py')
    if os.path.exists(pages_path):
        with open(pages_path) as handle:
            exec(compile(handle.read(), pages_path, 'exec'), scope)
    loader_path = os.path.join(folder, 'corpLoader.py')
    if os.path.exists(loader_path):
        with open(loader_path) as handle:
            exec(compile(handle.read(), loader_path, 'exec'), scope)


def base_scope(window_path, source_path=None):
    # luFleetCore's window.py, which corpWindow.py is appended to, when given; else the check's stand-ins.
    if not window_path:
        scope = checks.stub_globals()
    else:
        scope = {'__name__': 'lu_window'}
        with open(window_path) as handle:
            exec(compile(handle.read(), window_path, 'exec'), scope)
    load_lu_ui(scope, source_path)
    return scope


def base_scope_shipped_layouts(window_path, source_path=None):
    # The checks below assert the pages as shipped, so they read client/layouts even when a
    # caller (the pilot layout rows) overrode LU_UI_LAYOUTS_JSON for one view. The override
    # is put back before the checks return.
    saved = {}
    for name in ('LU_LAYOUTS_JSON', 'LU_LAYOUTS_DIR'):
        if name in os.environ:
            saved[name] = os.environ.pop(name)
    try:
        return base_scope(window_path, source_path)
    finally:
        for name, value in saved.items():
            os.environ[name] = value


def refused(tb):
    # True when the deepest frame of a traceback is this file or the hook that forwards the press.
    while tb.tb_next is not None:
        tb = tb.tb_next
    return tb.tb_frame.f_code.co_name in ('render_all', 'Call')


def render_all(source, path, corp, window_path=None):
    problems = []
    scope = base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    said = []
    controller = scope['make_corp_window'](make_kit(calls, said))
    CURRENT['corp'] = corp
    controller.open()
    # A click on a tab, a nav entry or a sort header must not hand focus to the Search field: the window's
    # content has to be a tab stop, so the client's walk up from the click ends inside the window.
    view = getattr(controller, 'view', None)
    if view is None or vars(view.window.content).get('isTabStop') is not True:
        problems.append('window content is not a tab stop: a click on a tab moves focus to Search')
    controller.corp = corp
    pages = [key for _, entries in scope['CORP_NAV'] for key, _ in entries] + [scope['CORP_NAV_SETTINGS'][0]]
    views = [('page', page) for page in pages]
    for key, _ in scope.get('CORP_PRODUCTION_TABS', ()):
        views.append(('production', key))
    # The Work Queue's tabs (owner 2 Dec): Orders and Copying.
    for key, _ in scope.get('CORP_QUEUE_TABS', ()):
        views.append(('queue', key))
    for key, _ in scope.get('CORP_BLOCKER_GROUP_MODES', ()):
        views.append(('blockers', key))
    for key, _ in scope.get('CORP_SETTINGS_TOPICS', ()):
        views.append(('settings', key))
    if hasattr(controller, 'program_edit'):
        views.append(('programs', 'edit'))
    # The member detail's tabs, each with the first member open.
    for key, _ in scope.get('CORP_MEMBER_TABS', ()):
        views.append(('member', key))
    # Every page again at the medium and small window sizes, a member open at small.
    if hasattr(controller, 'size_class'):
        member_tabs = [key for key, _ in scope.get('CORP_MEMBER_TABS', ())]
        for size_class in ('medium', 'small'):
            views += [('size:%s' % size_class, page) for page in pages]
            if member_tabs:
                views += [('size:%s' % size_class, 'member:' + key) for key in member_tabs]
            else:
                views.append(('size:%s' % size_class, 'members:open'))
    # LU_RENDER_VIEWS='production:goals,...' draws only the named views (a bite needs one
    # view, not the whole window); the checks above still run their own.
    only = os.environ.get('LU_RENDER_VIEWS')
    if only:
        wanted = [part for part in only.split(',') if part]
        views = [entry for entry in views if '%s:%s' % entry in wanted]
    for kind, key in views:
        if kind == 'page':
            controller.page = key
        elif kind == 'production':
            controller.page = 'production'
            controller.production_tab = key
        elif kind == 'queue':
            controller.page = 'queue'
            controller.queue_tab = key
            controller.queue_board = None
            controller.queue_message = None
            controller.queue_seq = getattr(controller, 'queue_seq') + 1
        elif kind == 'settings':
            controller.page = 'settings'
            controller.settings_topic = key
        elif kind.startswith('size:'):
            controller.size_class = kind.split(':', 1)[1]
            controller.production_tab = 'goals'
            controller.queue_tab = 'orders'
            if key == 'members:open' or key.startswith('member:'):
                controller.page = 'members'
                members = corp.get('members') or []
                controller.selected = members[0].get('characterID') if members else None
                if key.startswith('member:'):
                    controller.member_tab = key.split(':', 1)[1]
            else:
                controller.page = key
                controller.selected = None
        elif kind == 'member':
            controller.page = 'members'
            members = corp.get('members') or []
            controller.selected = members[0].get('characterID') if members else None
            controller.member_tab = key
        elif kind == 'programs':
            controller.page = 'programs'
            controller.program_edit = set(['buyback', 'srp'])
        else:
            controller.page = 'production'
            controller.production_tab = 'blockers'
            controller.blocker_group = key
        label = '%s:%s' % (kind, key)
        Widget.callbacks = []
        try:
            controller.view.Render()
            run_tasks(problems, label)
            # A task may have read something (the job board, a member's fits): press what the page shows now.
            Widget.callbacks = []
            controller.view.Render()
            run_tasks(problems, label)
        except Exception:
            problems.append('%s draw: %s' % (label, traceback.format_exc().strip().splitlines()[-1]))
            problems.append(traceback.format_exc())
            continue
        if TREE_PATH:
            # Before any press: what the page drew, every widget and attribute, in draw order.
            TREES.append({'label': label, 'tree': tree_of(controller.view.window.content)})
        pressed = list(Widget.callbacks)
        for func, args in pressed:
            state = (controller.page, getattr(controller, 'production_tab', None), getattr(controller, 'queue_tab', None))
            view_state = (controller.blocker_group, dict(controller.blocker_open), set(controller.blocker_more),
                          set(controller.plan_toggled))
            # A callback that wants arguments (a slider, a combo) gets stand-ins, one more each try.
            extra = ()
            while True:
                try:
                    func(*(args + extra))
                except TypeError as error:
                    # Only a refused call is retried: the error is raised at this call or at the CorpHook that
                    # forwards it, never inside the callback's own body.
                    if 'positional argument' in str(error) and refused(sys.exc_info()[2]) and len(extra) < 3:
                        extra = extra + (Widget(),) if not extra else extra + (1,)
                        continue
                    problems.append('%s press: %s' % (label, traceback.format_exc()))
                except Exception:
                    problems.append('%s press: %s' % (label, traceback.format_exc()))
                else:
                    try:
                        run_tasks(problems, label)
                    except Exception:
                        problems.append('%s press: %s' % (label, traceback.format_exc()))
                break
            for message in said:
                if 'could not draw' in message:
                    problems.append('%s press drew an error: %s' % (label, message))
            del said[:]
            controller.page, tab, queue_tab = state
            if tab is not None:
                controller.production_tab = tab
            if queue_tab is not None:
                controller.queue_tab = queue_tab
            controller.blocker_group, controller.blocker_open, controller.blocker_more, controller.plan_toggled = view_state
        if controller.corp is not corp:
            problems.append('%s: a press lost the corp' % label)
            controller.corp = corp
        print('ok   %s (%d controls)' % (label, len(pressed)))
    # Step 10: a proposal with an id draws Dismiss for the CEO only (every control was pressed
    # above). A filtered run did not press them, so the check belongs to the whole run.
    listed = (((corp.get('plans') or {}).get('centers') or {}).get('proposals') or [])
    if not only and any(isinstance(entry, dict) and entry.get('id') for entry in listed):
        dismissed = [payload for method, payload in calls
                     if method == 'CorpCall' and (payload.get('payload') or {}).get('id') == 'ab12'
                     and payload.get('method') == 'DismissProposal']
        if bool(corp.get('isCEO')) != bool(dismissed):
            problems.append('Dismiss is drawn for the CEO only (isCEO=%r, pressed %d)' % (corp.get('isCEO'), len(dismissed)))
    return problems


def ops_variants(make):
    # The Operations page and Overview tile with the open-op limit reached, and as a member who is not the CEO.
    drafts = [{'opID': 'op%d' % number, 'name': 'Op %d' % number, 'type': 'mining', 'status': 'draft',
               'staging': {'systemName': 'Testsystem'}} for number in range(1, 6)]
    full = make()
    full['ops']['ops'] = drafts
    quiet = make()
    quiet['isCEO'] = False
    quiet['ops']['isCEO'] = False
    member = make()
    member['isCEO'] = False
    member['ops']['isCEO'] = False
    member['ops']['ops'] = drafts[:2]
    return [('ops-at-limit', full), ('ops-member-empty', quiet), ('ops-member-open', member)]


OFFICES = [
    {'stationID': 60000002, 'stationName': 'Hek II', 'systemName': 'Hek', 'security': 0.5, 'centerKey': '60000002',
     'decommissioned': False, 'waitingDeliveries': 2, 'activeDeliveries': 1,
     'kinds': [{'kind': 'ore', 'stacks': 3, 'quantity': 900, 'volume': 90, 'inTransit': 1},
               {'kind': 'items', 'stacks': 1, 'quantity': 2, 'volume': 10, 'inTransit': 0}]},
    {'stationID': 60000009, 'stationName': 'Rens VI', 'systemName': 'Rens', 'security': 0.9, 'centerKey': None,
     'decommissioned': False, 'waitingDeliveries': 0, 'activeDeliveries': 0,
     'kinds': [{'kind': 'minerals', 'stacks': 1, 'quantity': 5, 'volume': 1, 'inTransit': 0}]},
    {'stationID': 60000010, 'stationName': 'Old Base', 'systemName': 'Old', 'security': -0.2, 'centerKey': '60000010',
     'decommissioned': True, 'waitingDeliveries': 1, 'activeDeliveries': 0,
     'kinds': [{'kind': 'salvage', 'stacks': 2, 'quantity': 8, 'volume': 4, 'inTransit': 0}]},
]
BOTTLENECK = {'kind': 'haulers', 'waitMin': 95, 'previousMin': 60, 'since': 1000,
              'text': 'Deliveries wait 95 min for a Hauler and it keeps rising. One more Hauler pilot would help.'}


def drawn_text(controller, corp, size_class, page, tab):
    controller.corp = corp
    controller.size_class = size_class
    controller.page = page
    controller.production_tab = tab
    del DRAWN[:]
    controller.view.Render()
    return '\n'.join(DRAWN)


def check_offices_and_bottleneck(source, path, window_path=None):
    # The Other offices tab and the bottleneck line: drawn only when the server sent them, at all three sizes.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    with_all = sample_corp()
    with_all['plans']['stock'] = {'otherOffices': OFFICES}
    with_all['plans']['centers']['bottleneck'] = BOTTLENECK
    bare = sample_corp()
    del bare['plans']['stock']
    del bare['plans']['centers']['bottleneck']
    CURRENT['corp'] = with_all
    controller.open()
    for size in ('large', 'medium', 'small'):
        shown = drawn_text(controller, with_all, size, 'production', 'offices')
        for want in ('Other offices', 'Hek II', 'Rens VI', 'Old Base', 'Decommissioned', 'No center', 'Ore', 'Minerals',
                     'Salvage', '1 on the way', '2 deliveries waiting, 1 flying', '0 deliveries waiting, 0 flying',
                     '1 delivery waiting, 0 flying'):
            if want not in shown:
                problems.append('%s: Other offices tab does not draw %r' % (size, want))
        if 'keeps rising' in shown:
            problems.append('%s: the bottleneck line is drawn on the Other offices tab' % size)
        shown = drawn_text(controller, with_all, size, 'production', 'goals')
        if BOTTLENECK['text'] not in shown or 'Since ' not in shown:
            problems.append('%s: Goals tab does not draw the bottleneck line' % size)
        if 'Other offices' not in shown:
            problems.append('%s: the Other offices tab is not in the strip' % size)
        shown = drawn_text(controller, with_all, size, 'centers', 'goals')
        if BOTTLENECK['text'] not in shown:
            problems.append('%s: Centers page does not draw the bottleneck line' % size)
        shown = drawn_text(controller, bare, size, 'production', 'goals')
        if 'keeps rising' in shown or 'Other offices' in shown:
            problems.append('%s: bottleneck line or tab drawn with nothing sent' % size)
        shown = drawn_text(controller, bare, size, 'production', 'offices')
        if 'Hek II' in shown or 'Other offices' in shown:
            problems.append('%s: the Other offices tab drew with no offices' % size)
        shown = drawn_text(controller, bare, size, 'centers', 'goals')
        if 'keeps rising' in shown:
            problems.append('%s: Centers page draws a bottleneck that was not sent' % size)
    print('ok   other offices and bottleneck line')
    return problems


def check_pi_planets(source, path, window_path=None):
    # PI phase 7: the Work tab's Planets card with no pi block, 0, 1 and 6 planets, at all sizes.
    problems = []
    scope = base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    for size in ('large', 'medium', 'small'):
        for count in (None, 0, 1, 6):
            PI_CASE['planets'] = count
            controller.corp = corp
            controller.size_class = size
            controller.page = 'members'
            controller.selected = corp['members'][0].get('characterID')
            controller.member_tab = 'work'
            controller.stats_key = None
            controller.stats = None
            del DRAWN[:]
            controller.view.Render()
            run_tasks(problems, 'pi')
            del DRAWN[:]
            controller.view.Render()
            shown = chr(10).join(DRAWN)
            if count is None:
                if 'PLANETS' in shown.upper():
                    problems.append('%s: the Planets card is drawn with no pi block' % size)
                continue
            wants = ['Planets']
            if count == 0:
                wants += ['No planet picked yet', 'No PI ship']
            if count >= 1:
                wants += ['Occator', 'Planet 0', 'Pickup due', 'extracts', '1,680', 'Last pickup', '1,500 units', '12']
            if count == 6:
                wants += ['Planet 5', 'First trip waiting', 'Next pickup', 'No pickup yet', 'on a PI pickup at Planet 5',
                          '1 due', 'Recorded work', 'Storage full, next pickup', 'Pickup on its way']
            for want in wants:
                if want.lower() not in shown.lower():
                    problems.append('%s: Planets card with %s planets does not draw %r' % (size, count, want))
    PI_CASE['planets'] = None
    print('ok   Planets card')
    return problems


def check_member_hours(source, path, window_path=None):
    # Member schedules S-6: the Members list's Online column and the detail's Online hours card are drawn when the
    # server sends schedules and not at all when it does not, at all sizes. The list is on the UI framework (P4e):
    # this check asserts the page as shipped, so it reads client/layouts even when a caller overrides the layouts
    # for one view (a pilot-only payload would otherwise draw the list's plain fallback, which has no header).
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    for scheduled in (True, False):
        corp = sample_corp()
        if not scheduled:
            for member in corp['members']:
                member['schedule'] = None
        SCHEDULE_CASE['on'] = scheduled
        CURRENT['corp'] = corp
        controller.open()
        for size in ('large', 'medium', 'small'):
            for view in ('list', 'detail', 'detail-off'):
                controller.corp = corp
                controller.size_class = size
                controller.page = 'members'
                controller.member_tab = 'summary'
                controller.selected = None if view == 'list' else corp['members'][0].get('characterID')
                controller.stats_key = None
                controller.stats = None
                if view == 'detail-off':
                    SCHEDULE_CASE['on'] = False
                del DRAWN[:]
                controller.view.Render()
                run_tasks(problems, 'hours')
                del DRAWN[:]
                controller.view.Render()
                shown = chr(10).join(DRAWN).lower()
                SCHEDULE_CASE['on'] = scheduled
                label = '%s/%s/%s' % ('on' if scheduled else 'off', size, view)
                wants, unwanted = [], []
                if view == 'list':
                    (wants if scheduled else unwanted).append('offline' if size == 'small' else 'online 6')
                    if not scheduled:
                        unwanted.append('offline')
                elif scheduled and view == 'detail':
                    wants = ['online hours', 'play style', 'normal (5-10 h a day)', 'usually online', 'about 17:30-23:10',
                             'today', 'breaks', 'logs off']
                else:
                    unwanted = ['online hours', 'play style']
                    if view == 'detail' or not scheduled:
                        unwanted.append('breaks')
                for want in wants:
                    if want not in shown:
                        problems.append('%s: the page does not draw %r' % (label, want))
                for word in unwanted:
                    if word in shown:
                        problems.append('%s: the page draws %r' % (label, word))
    SCHEDULE_CASE['on'] = True
    print('ok   Online hours')
    return problems


def check_industry_centers(source, path, window_path=None):
    # Step 11c: "at <station>" on a Jobs line and the work line under a center's pilots are drawn only when sent, at all sizes.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    away = sample_corp()
    away['plans']['centers']['list'][0]['work'] = {'batches': 3, 'building': 2, 'researching': 1, 'refining': 0}
    bare = sample_corp()
    board = sample_job_board(None)
    board['groups'][1]['lines'][0]['station'] = 'Amarr VIII Far Base'
    CURRENT['corp'] = away
    controller.open()
    for size in ('large', 'medium', 'small'):
        controller.job_board = board
        shown = drawn_text(controller, away, size, 'production', 'jobs')
        if 'at Amarr VIII Far Base' not in shown:
            problems.append('%s: a Jobs line does not draw its station' % size)
        controller.job_board = sample_job_board(None)
        if 'at Amarr' in drawn_text(controller, bare, size, 'production', 'jobs'):
            problems.append('%s: a Jobs line draws a station that was not sent' % size)
        if '3 batches, 2 building, 1 researching, 0 selling' not in drawn_text(controller, away, size, 'centers', 'goals'):
            problems.append('%s: the Centers page does not draw the work line' % size)
        if 'batches,' in drawn_text(controller, bare, size, 'centers', 'goals'):
            problems.append('%s: the Centers page draws a work line that was not sent' % size)
        # Player structures S1: the "Structure" chip is drawn only for a structure center.
        placed = sample_corp()
        placed['plans']['centers']['list'][0]['isStructure'] = True
        if 'Structure' not in drawn_text(controller, placed, size, 'centers', 'goals'):
            problems.append('%s: the Centers page does not mark a structure center' % size)
        if 'Structure' in drawn_text(controller, bare, size, 'centers', 'goals'):
            problems.append('%s: the Centers page marks a station center as a structure' % size)
    print('ok   industry centers in the window')
    return problems


def chip_lines(widget, labels):
    # The lines of chips under widget whose label is in labels: [[(label, width), ...], ...], destroyed ones left out.
    lines = []
    line = []
    for child in widget.children:
        if child.destroyed:
            continue
        words = [TAGS.sub('', part.__dict__.get('text') or '') for part in child.children]
        found = [word for word in words if word in labels]
        if found and child.__dict__.get('onClick'):
            line.append((found[0], child.width))
        else:
            lines.extend(chip_lines(child, labels))
    return ([line] if line else []) + lines


def check_market_page(source, path, window_path=None):
    # The Market page: the five figures and the five cards, drawn from the server's rows at all three sizes.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller = scope['make_corp_window'](make_kit(calls, []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    for size in ('large', 'medium', 'small'):
        controller.market_board = None
        controller.market_message = None
        drawn_text(controller, corp, size, 'market', 'goals')
        run_tasks(problems, 'market:%s' % size)
        shown = drawn_text(controller, corp, size, 'market', 'goals')
        for want in ('SOLD 24 H', '4.0M / 9.0M', '1,200 x Tritanium', 'Run to Amarr VIII', 'Hobgoblin I',
                     'Skipped: Warrior I', 'pressured', 'The Forge: 12% down, back to 2% in about 18 h',
                     '300 x Gneiss', 'nobody buys it', '2.1M ISK'):
            if want not in shown:
                problems.append('%s: the Market page does not draw %r' % (size, want))
    if not [call for call in calls if call[0] == 'CorpCall' and call[1].get('method') == 'GetMarketPage']:
        problems.append('the Market page does not read the server')
    return problems


def check_work_queue(source, path, window_path=None):
    # The Work Queue page: priority and wait in words, the reason, why nobody can take it, the 3.11 explanation, paging.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller = scope['make_corp_window'](make_kit(calls, []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    for size in ('large', 'medium', 'small'):
        controller.queue_board = None
        controller.queue_message = None
        drawn_text(controller, corp, size, 'queue', 'goals')
        run_tasks(problems, 'queue:%s' % size)
        shown = drawn_text(controller, corp, size, 'queue', 'goals')
        for want in ('in order of priority plus waiting time', 'Urgent (+4 h) ' + chr(0xb7) + ' waited 1 h 20 min',
                     'member has no ship', 'Nobody can take it: no free industrialist', 'taken by Flyer 1',
                     'Normal ' + chr(0xb7) + ' waited 5 min', 'Filler ' + chr(0xb7) + ' waited 10 h', '1-25 of 312',
                     'haul 12 min', 'build 2 h 15 min', 'Open 2', 'Haul 1'):
            if want not in shown:
                problems.append('%s: the Work Queue page does not draw %r' % (size, want))
    reads = [call[1]['payload'] for call in calls if call[0] == 'CorpCall' and call[1].get('method') == 'GetWorkQueue']
    if not reads or reads[0] != {'filter': 'all', 'type': '', 'offset': 0, 'limit': 25}:
        problems.append('the Work Queue page does not read the first page: %r' % (reads[:1],))
    controller.set_paged('queue_filter', 'blocked')
    run_tasks(problems, 'queue filter')
    if calls[-1][1]['payload'].get('filter') != 'blocked':
        problems.append('a filter does not read again')
    if controller.queue_offset != 0 or controller.queue_filter != 'blocked':
        problems.append('a new filter does not go back to the first page')
    # Previous and Next: labels are markup, so a bare '<' would open a tag and draw nothing.
    controller.queue_board = sample_work_queue(None)
    drawn_text(controller, corp, 'large', 'queue', 'goals')
    pager = []

    def find_buttons(node):
        for child in node.children:
            if hasattr(child, 'label') and getattr(child, 'func', None) == controller.set_paged:
                pager.append(child.label)
            find_buttons(child)
    find_buttons(controller.view.main)
    if pager != ['&gt;', '&lt;'] and pager != ['&lt;', '&gt;']:
        problems.append('the pager buttons are labelled %r' % (pager,))
    controller.queue_board = sample_work_queue({'offset': 25})
    controller.set_paged('queue_offset', 25)
    if controller.queue_offset != 25:
        problems.append('Next does not move the offset')
    # Every queue type at once: the chips wrap onto more lines in the small window and never run past its edge
    # (the narrowest window of each size leaves the page about 940, 680 and 600 wide).
    kinds = ('build', 'science', 'sale', 'deliver', 'haul', 'courier', 'pi', 'kit')
    full = sample_work_queue(None)
    full['chips']['types'] = [['', 'All types 96']] + [[kind, '%s %d' % (kind.capitalize(), 12)] for kind in kinds]
    full['chips']['states'][1] = ['open', 'Open 80 (6 filler)']
    labels = set(label for _, label in full['chips']['types'] + full['chips']['states'])
    for size in ('large', 'medium', 'small'):
        controller.queue_board = full
        shown = drawn_text(controller, corp, size, 'queue', 'goals')
        lines = chip_lines(controller.view.main, labels)
        drawn = sorted(label for line in lines for label, _ in line)
        if drawn != sorted(labels):
            problems.append('%s: the Work Queue chips drawn are %r' % (size, drawn))
        for line in lines:
            if len(line) > 1 and sum(width for _, width in line) > {'large': 900, 'medium': 660}.get(size, 600):
                problems.append('%s: a line of Work Queue chips runs past the edge: %r' % (size, line))
        if size == 'small' and len(lines) < 3:
            problems.append('small: the Work Queue type chips do not wrap (%d lines)' % len(lines))
        if 'Open 80 (6 filler)' not in shown:
            problems.append('%s: the Open chip does not name the filler' % size)
    print('ok   Work Queue page')
    return problems


def check_copy_goals(source, path, window_path=None):
    # Owner 2 Dec + 7 Dec: the Work Queue's Copying tab. Each research center is one
    # collapsible list, closed by default; opening it draws the blueprint originals with
    # their goal fields (the server's goal, 10 by default for a copyable original) and a
    # hint line under each; pressing a goal field sends SetCopyGoal with its station, type
    # and new goal.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls, said = [], []
    controller = scope['make_corp_window'](make_kit(calls, said))
    corp = sample_corp()
    corp['isCEO'] = True
    CURRENT['corp'] = corp
    controller.open()
    # Closed by default: the centers' titles draw, their rows and fields do not.
    for size in ('large', 'medium', 'small'):
        controller.corp = corp
        controller.size_class = size
        controller.page = 'queue'
        controller.queue_tab = 'copying'
        del DRAWN[:]
        controller.view.Render()
        run_tasks(problems, 'copy goals closed %s' % size)
        del DRAWN[:]
        controller.view.Render()
        shown = chr(10).join(DRAWN)
        for text in ('Copying', 'Blueprint originals in your research centers', 'HQ - JITA IV-4',
                     'RESEARCH CENTER - AMARR VIII'):
            if text not in shown:
                problems.append('%s: the Copying tab does not draw %r' % (size, text))
        for text in ('Rifter blueprint', 'Praxis blueprint', 'Badger blueprint', 'Copies 4',
                     'copies to keep at this center'):
            if text in shown:
                problems.append('%s: the Copying tab draws %r with the centers closed' % (size, text))
    # Open both research centers: the lists and their goal fields draw.
    controller.copying_open.add('copy:60000001')
    controller.copying_open.add('copy:60000002')
    for size in ('large', 'medium', 'small'):
        controller.corp = corp
        controller.size_class = size
        controller.page = 'queue'
        controller.queue_tab = 'copying'
        del DRAWN[:]
        controller.view.Render()
        run_tasks(problems, 'copy goals %s' % size)
        del DRAWN[:]
        controller.view.Render()
        shown = chr(10).join(DRAWN)
        for text in ('Rifter blueprint', 'ME 10', 'TE 20', '2 originals here', 'Copies 4', 'Coming 2', 'Working',
                     'Praxis blueprint', 'Goal reached', 'Badger blueprint', 'Off',
                     'copies to keep at this center'):
            if text not in shown:
                problems.append('%s: the open Copying tab does not draw %r' % (size, text))
        if shown.count('copies to keep at this center') < 3:
            problems.append('%s: the goal field hint is not under every field' % size)
    # The goal field shows the server's goal; a row with none shows the default 10 (a
    # non-copyable row shows 0), and a stored 0 stays 0 (copying off).
    controller.corp = corp
    controller.size_class = 'large'
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'copy goals values')
    values = [edit.GetValue() for edit in getattr(controller.view, 'edits', [])
              if getattr(edit, 'lu_hook', None) is not None]
    if values != [6, 10, 0]:
        problems.append('the goal fields show %r, expected the server goals [6, 10, 0]' % (values,))
    rows = controller.queue_board['centers'][0]['rows']
    rows[0].pop('goal')
    rows[1]['copyable'] = False
    rows[1].pop('goal')
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'copy goals default')
    values = [edit.GetValue() for edit in getattr(controller.view, 'edits', [])
              if getattr(edit, 'lu_hook', None) is not None]
    if values != [10, 0, 0]:
        problems.append('a row with no goal shows %r, expected [10, 0, 0]' % (values,))
    # Pressing a goal field sends SetCopyGoal with its station, type and goal.
    controller.corp = corp
    controller.size_class = 'large'
    controller.page = 'queue'
    controller.queue_tab = 'copying'
    controller.queue_board = None
    controller.queue_message = None
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'copy goals press')
    del DRAWN[:]
    controller.view.Render()
    edits = [edit for edit in getattr(controller.view, 'edits', []) if getattr(edit, 'lu_hook', None) is not None]
    if not edits:
        problems.append('the Copying tab draws no goal fields')
    else:
        field = edits[0]
        field.setvalue = 7
        before = len(calls)
        try:
            field.OnReturn()
            run_tasks(problems, 'copy goal press')
        except Exception:
            problems.append('a goal field press raised: %s' % traceback.format_exc())
        sent = [payload for method, payload in calls[before:]
                if method == 'CorpCall' and isinstance(payload, dict) and payload.get('method') == 'SetCopyGoal']
        expected = {'stationID': 60000001, 'blueprintTypeID': 1600, 'goal': 7}
        if not sent:
            problems.append('pressing the goal field sent no SetCopyGoal')
        elif sent[0].get('payload') != expected:
            problems.append('the goal field sent %r, expected %r' % (sent[0].get('payload'), expected))
    # A member sees the tab and is told the CEO sets the goals.
    member = sample_corp()
    member['isCEO'] = False
    CURRENT['corp'] = member
    controller.corp = member
    controller.page = 'queue'
    controller.queue_tab = 'copying'
    controller.queue_board = None
    controller.queue_message = None
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'copy goals member')
    del DRAWN[:]
    controller.view.Render()
    shown = chr(10).join(DRAWN)
    if 'Rifter blueprint' not in shown:
        problems.append('a member does not see the Copying tab rows')
    if 'Only the CEO can set copy goals.' not in shown:
        problems.append('a member is not told only the CEO can set copy goals')
    print('ok   Copy goals tab')
    return problems


def check_op_profit_share(source, path, window_path=None):
    # The Operations page draws from layouts/operations.main.json (P4e), so this check asserts
    # the page as shipped: it reads client/layouts even when a caller overrode the layouts.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()

    def call_buttons(widget):
        for child in widget.children:
            label = vars(child).get('label')
            if label in ('Call now', 'In 30 min', 'Set 0%'):
                yield label, child.enabled
            for item in call_buttons(child):
                yield item

    for op_type, terms in (('fleet', {'profitShare': True}), ('mining', {'oreAppraisal': None})):
        op = dict(terms, opID='op1', name='Op 1', type=op_type, status='draft',
                  staging={'systemName': 'Testsystem'}, requiresPilotProfitShare=True, attendeeSharePercent=None)
        corp['ops']['ops'] = [op]
        shown = drawn_text(controller, corp, 'large', 'operations', 'goals')
        if shown.count('Attendee share') != 1 or shown.index('Attendee share') > shown.find('SETUP'):
            problems.append('%s: the profit share is missing, duplicated or below setup' % op_type)
        if dict(call_buttons(controller.view.main)) != {'Call now': False, 'In 30 min': False, 'Set 0%': True}:
            problems.append('%s: only Set 0%% should be enabled before the CEO sets a share' % op_type)
        del op['requiresPilotProfitShare']
        op['attendeeSharePercent'] = 0
        drawn_text(controller, corp, 'large', 'operations', 'goals')
        if dict(call_buttons(controller.view.main)) != {'Call now': True, 'In 30 min': True}:
            problems.append('%s: an explicit zero did not enable calling or scheduling' % op_type)
    return problems


def check_recruit_wallet(source, path, window_path=None):
    # Recruitment: a hire the corp wallet division cannot pay is named and its Accept greyed out; a refused
    # Accept is shown in the window, beside the applicant it was for. The page is drawn from its shipped
    # layout (P4, 7 Dec), so this check reads client/layouts even when a caller overrode the layouts.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller = scope['make_corp_window'](make_kit(calls, []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    base = {'careerRole': 'miner', 'careerTitle': 'Miner', 'tier': 'rookie', 'skillPoints': 500000,
            'expiresInSeconds': 3600, 'offered': 5000000, 'meetsAsk': True}
    corp['recruitment'].update({
        'division': 1000, 'divisionNumber': 1, 'divisionName': 'Master Wallet', 'divisionBalance': 1000000,
        'applications': [dict(base, applicationID='a1', name='Poor Pick', ask=4000000, cost=4000000, affordable=False),
                         dict(base, applicationID='a2', name='Cheap Pick', ask=500000, cost=500000, affordable=True)],
    })
    shown = drawn_text(controller, corp, 'large', 'recruitment', 'goals')
    want = "The corp's Master Wallet (division 1) holds 1.00M ISK; this hire costs 4.00M ISK."
    if want not in shown:
        problems.append('the Recruitment page does not name the wallet that cannot pay: %r' % want)
    accepts = []

    def find_accepts(node):
        for child in node.children:
            if getattr(child, 'label', None) == 'Accept' and getattr(child, 'func', None) == controller.accept:
                accepts.append((child.args[0], child.enabled))
            find_accepts(child)
    find_accepts(controller.view.main)
    if sorted(accepts) != [('a1', False), ('a2', True)]:
        problems.append('Accept is not greyed out for the hire the wallet cannot pay: %r' % (accepts,))
    controller.refusal = {'method': 'AcceptApplication', 'applicationID': 'a2',
                          'message': 'Not hired: the corp wallet <cannot> pay.'}
    shown = drawn_text(controller, corp, 'large', 'recruitment', 'goals')
    if 'Not hired: the corp wallet &lt;cannot&gt; pay.' not in shown:
        problems.append('a refused Accept is not shown in the window')
    controller.refusal = {'method': 'AcceptApplication', 'applicationID': 'gone', 'message': 'That application is gone.'}
    if 'That application is gone.' not in drawn_text(controller, corp, 'large', 'recruitment', 'goals'):
        problems.append('a refused Accept for an application no longer listed is not shown')
    # The window says the wallet once: a refused Accept takes the warning's place under that applicant.
    controller.refusal = {'method': 'AcceptApplication', 'applicationID': 'a1', 'message': 'Refused for the poor one.'}
    shown = drawn_text(controller, corp, 'large', 'recruitment', 'goals')
    if 'Refused for the poor one.' not in shown or want in shown:
        problems.append('an unaffordable applicant with a refused Accept does not show the refusal alone')
    # A refused call is kept until the next call; its code says when it no longer holds.
    replies = {'AcceptApplication': {'success': True, 'ok': False, 'message': 'Refused here.'}}
    kit = make_kit(calls, [])
    plain = kit['remote']
    kit['remote'] = lambda method, payload=None: replies.get(method) or plain(method, payload)
    controller = scope['make_corp_window'](kit)
    controller.open()
    controller.corp = corp
    controller.accept('a2')
    run_tasks(problems, 'recruit accept')
    if (controller.refusal or {}).get('message') != 'Refused here.' or controller.refusal.get('applicationID') != 'a2':
        problems.append('a refused Accept is not kept: %r' % (controller.refusal,))
    controller.reject('a2')
    run_tasks(problems, 'recruit reject')
    if controller.refusal is not None:
        problems.append('the next call does not clear a refusal: %r' % (controller.refusal,))

    def refuse(applicationID, code):
        replies['AcceptApplication'] = {'success': True, 'ok': False, 'message': 'Refused here.', 'code': code}
        controller.accept(applicationID)
        run_tasks(problems, 'recruit accept %s' % code)
        if (controller.refusal or {}).get('code') != code:
            problems.append('a %s refusal is not kept with its code: %r' % (code, controller.refusal))

    # A wallet refusal stays while the wallet still cannot pay, across refreshes, and goes once it can.
    applications = corp['recruitment']['applications']
    poor = applications[0]
    refuse('a1', 'PLAYER_CORP_RECRUIT_WALLET_TOO_LOW')
    controller.fetch()
    if (controller.refusal or {}).get('applicationID') != 'a1' or \
            'Refused here.' not in drawn_text(controller, corp, 'large', 'recruitment', 'goals'):
        problems.append('a refresh drops a wallet refusal that still applies: %r' % (controller.refusal,))
    # Accepted from the Overview to-do row, the refusal stays on that row (its area open, as when pressed).
    controller.area_open = lambda entry: True
    if 'Refused here.' not in drawn_text(controller, corp, 'large', 'overview', 'goals'):
        problems.append('an Accept refused from the Overview to-do is not shown on its row')
    poor['affordable'] = True
    controller.fetch()
    if controller.refusal is not None or 'Refused here.' in drawn_text(controller, corp, 'large', 'recruitment', 'goals'):
        problems.append('a wallet refusal stays after the wallet can pay: %r' % (controller.refusal,))
    # A bonus refusal goes once the bonus covers the ask, not because the wallet can pay.
    poor['meetsAsk'] = False
    refuse('a1', 'PLAYER_CORP_RECRUIT_BONUS_TOO_LOW')
    poor['meetsAsk'] = True
    controller.fetch()
    if controller.refusal is not None:
        problems.append('a bonus refusal stays once the bonus covers the ask: %r' % (controller.refusal,))
    # A full-corp refusal stays while the corp is full, though the wallet can pay, and goes once it is not.
    corp['recruitment']['cap']['full'] = True
    refuse('a1', 'PLAYER_CORP_RECRUIT_CORP_FULL')
    corp['recruitment']['cap']['full'] = False
    controller.fetch()
    if controller.refusal is not None:
        problems.append('a full-corp refusal stays once the corp has room: %r' % (controller.refusal,))
    # A refusal for an applicant who has since joined goes on the next refresh; one gone otherwise stays.
    poor['affordable'] = False
    refuse('a1', 'PLAYER_CORP_RECRUIT_WALLET_TOO_LOW')
    corp['recruitment']['applications'] = applications[1:]
    corp['recruitment']['history'] = [{'applicationID': 'a1', 'name': 'Poor Pick', 'outcome': 'accepted',
                                       'secondsAgo': 5}]
    controller.fetch()
    if controller.refusal is not None:
        problems.append('a refusal stays after its applicant joined: %r' % (controller.refusal,))
    corp['recruitment']['history'] = []
    refuse('a1', 'PLAYER_CORP_APPLICATION_NOT_FOUND')
    controller.fetch()
    if (controller.refusal or {}).get('applicationID') != 'a1':
        problems.append('a refusal for an application gone unhired is dropped: %r' % (controller.refusal,))
    # A player who changed corp no longer sees a refusal made in the old one.
    corp['corporationID'] = 98000002
    controller.fetch()
    if controller.refusal is not None:
        problems.append('a refusal stays after the player changed corp: %r' % (controller.refusal,))
    print('ok   Recruitment wallet')
    return problems


def check_open_on_screen(source, path, window_path=None):
    # A new window whose saved size and place are off a smaller desktop is brought back on screen.
    problems = []
    scope = base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    CURRENT['corp'] = sample_corp()
    opened = Window.Open
    saved = {'width': 1800, 'height': 1000, 'left': -300, 'top': 200}

    def open_saved(cls, *args, **kwargs):
        wnd = opened.__func__(cls, *args, **kwargs)
        for key, value in saved.items():
            setattr(wnd, key, value)
        return wnd

    before = Window.instance
    Window.instance = None
    Window.Open = classmethod(open_saved)
    try:
        controller.open()
    finally:
        Window.Open = opened
    wnd = Window.instance
    if wnd.width > DESKTOP[0] or wnd.height > DESKTOP[1]:
        problems.append('a new window keeps a size bigger than the desktop: %dx%d' % (wnd.width, wnd.height))
    if wnd.left < 0 or wnd.top < 0 or wnd.left + wnd.width > DESKTOP[0] or wnd.top + wnd.height > DESKTOP[1]:
        problems.append('a new window is left off screen at %d,%d' % (wnd.left, wnd.top))
    run_tasks(problems, 'open')
    Window.instance = before
    print('ok   a new window opens on screen')
    return problems


def check_page_layouts(source, path, window_path=None):
    # P4 (7 Dec): the Overview and Recruitment pages draw from their shipped layouts in the
    # harness. A missing or broken layout would draw the plain fallback, and the other checks
    # would still pass on the strings both paths share, so this row reads the DrawLayoutPage
    # decision itself. The bite: take a layout file away and this row fails.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    CURRENT['corp'] = sample_corp()
    controller.open()
    controller.corp = CURRENT['corp']
    seen = []
    view_class = type(controller.view)
    original = view_class.DrawLayoutPage

    def watched(self, key, parent, scope_value, restore=None):
        applied = original(self, key, parent, scope_value, restore)
        seen.append((key, applied))
        return applied

    view_class.DrawLayoutPage = watched
    try:
        for page in ('overview', 'recruitment'):
            del seen[:]
            controller.page = page
            controller.view.Render()
            if (page + '.main', True) not in seen:
                problems.append('the %s page did not draw from layouts/%s.main.json: %r'
                                % (page, page, list(seen)))
        # P4c: Finance, Market and the Work Queue's Orders tab draw from their own layouts
        # (the board calls are answered from the stand-in server, as in their checks above).
        controller.market_board = sample_market_page(None)
        controller.queue_board = sample_work_queue(None)
        for page, key in (('finance', 'finance.main'), ('market', 'market.main'),
                          ('queue', 'queue.orders')):
            del seen[:]
            controller.page = page
            controller.view.Render()
            if (key, True) not in seen:
                problems.append('the %s page did not draw from layouts/%s.json: %r'
                                % (page, key, list(seen)))
        # P4c-PROG: Programs (both cards closed) draws from its own layout too.
        del seen[:]
        controller.page = 'programs'
        controller.program_edit = set()
        controller.view.Render()
        if ('programs.main', True) not in seen:
            problems.append('the programs page did not draw from layouts/programs.main.json: %r'
                            % (list(seen),))
        # P4d: the Production page's Blockers, Jobs, Stock, Offices and Work tabs draw from
        # their layouts.
        controller.job_board = sample_job_board(None)
        for tab in ('blockers', 'jobs', 'stock', 'offices', 'work'):
            del seen[:]
            controller.page = 'production'
            controller.production_tab = tab
            controller.view.Render()
            if ('production.' + tab, True) not in seen:
                problems.append('the %s tab did not draw from layouts/production.%s.json: %r'
                                % (tab, tab, list(seen)))
    finally:
        view_class.DrawLayoutPage = original
    print('ok   the Overview, Recruitment, Finance, Market, Work Queue, Programs and Blockers/Jobs '
          'pages draw from their layouts')
    return problems


def check_finance_page(source, path, window_path=None):
    # P4c: the Finance page at all three sizes (the five figures, the chart chooser, by
    # activity, by member and the latest windows), then no rows, one row and three rows in
    # each table. The strings are the ones PageFinance drew before the migration.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    treasury = corp['treasury']
    treasury['hourly'] = [{'hoursAgo': 3, 'gross': 1000000}, {'hoursAgo': 0, 'gross': 2500000}]
    treasury['byActivity'] = [
        {'activity': 'mining', 'label': 'Mining', 'gross': 12400000, 'tax': 1240000, 'windows': 12},
        {'activity': 'ratting', 'label': 'Ratting (combat sites)', 'gross': 6200000, 'tax': 620000,
         'windows': 5},
        {'activity': 'exploration', 'label': 'Exploration', 'gross': 3100000, 'tax': 0, 'windows': 2}]
    treasury['byMember'] = [
        {'characterID': 0, 'name': 'Pilot 0', 'gross': 21320000, 'tax': 2132000, 'windows': 37,
         'lastActivity': 'mining'},
        {'characterID': 1, 'name': 'Flyer 1', 'gross': 9400000, 'tax': 940000, 'windows': 22,
         'lastActivity': 'ratting'}]
    for size in ('large', 'medium', 'small'):
        shown = drawn_text(controller, corp, size, 'finance', 'goals')
        for want in ('MEMBERS EARNED 24H', 'TAX COLLECTED 24H', 'WALLETS', 'KILLS / LOSSES',
                     'NEXT WINDOW', 'EARNED PER HOUR', 'BY ACTIVITY', 'BY MEMBER', 'LATEST WINDOWS',
                     'Mining', 'Ratting', 'Exploration', 'Pilot 0', 'Flyer 1',
                     'One Master Wallet tax journal entry per member window'):
            if want not in shown:
                problems.append('%s: the Finance page does not draw %r' % (size, want))
    # Mission LP: the corp's share with its start, and an LP column per member; absent without LP.
    plain = drawn_text(controller, corp, 'large', 'finance', 'goals')
    for gone in ('Mission LP to the corp', '<b>LP</b>'):
        if gone in plain:
            problems.append('finance without mission LP draws %r' % gone)
    with_lp = dict(corp, treasury=dict(treasury, lp={'corp': 4321, 'sinceSecondsAgo': 7200},
                                       byMember=[dict(treasury['byMember'][0], lp=43210), treasury['byMember'][1]]))
    for size in ('large', 'small'):
        shown = drawn_text(controller, with_lp, size, 'finance', 'goals')
        for want in ('Mission LP to the corp: <b>4k</b>', 'counted since 2h', '<b>LP</b>', '43k'):
            if want not in shown:
                problems.append('%s: finance with mission LP does not draw %r' % (size, want))
    empty = sample_corp()
    empty['treasury']['hourly'] = []
    empty['treasury']['byActivity'] = []
    empty['treasury']['byMember'] = []
    shown = drawn_text(controller, empty, 'large', 'finance', 'goals')
    for want in ('No income yet', 'Nobody has earned yet'):
        if want not in shown:
            problems.append('finance with no rows does not draw %r' % want)
    one = sample_corp()
    one['treasury']['byActivity'] = [{'activity': 'mining', 'label': 'Mining', 'gross': 1, 'windows': 1}]
    one['treasury']['byMember'] = [{'characterID': 0, 'name': 'Solo', 'gross': 1, 'windows': 1}]
    shown = drawn_text(controller, one, 'large', 'finance', 'goals')
    for want in ('Mining', 'Solo'):
        if want not in shown:
            problems.append('finance with one row does not draw %r' % want)
    for gone in ('Ratting', 'Flyer 1'):
        if gone in shown:
            problems.append('finance with one row draws %r' % gone)
    # The stopped-flow warning and the wallet divisions line, as PageFinance drew them.
    flow = sample_corp()
    flow['treasury']['simulation'] = {'moneyFlow': {'enabled': False}}
    shown = drawn_text(controller, flow, 'large', 'finance', 'goals')
    if 'Member money flow is stopped: windows pass but earn nothing.' not in shown:
        problems.append('finance with the flow stopped does not draw the warning')
    divisions = sample_corp()
    divisions['treasury']['divisions'] = [{'number': 1, 'name': 'Master Wallet', 'balance': 5},
                                          {'number': 2, 'name': 'Industry', 'balance': 0}]
    shown = drawn_text(controller, divisions, 'large', 'finance', 'goals')
    for want in ('Wallet divisions:', 'Master Wallet 5', '1 of 2 in use', '1 empty'):
        if want not in shown:
            problems.append('finance with wallet divisions does not draw %r' % want)
    print('ok   Finance page')
    return problems


def check_market_page_rows(source, path, window_path=None):
    # P4c: the Market page's cards come from the server's list: none, one, three, in its order.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    board = sample_market_page(None)
    titles = [card[0].upper() for card in board['cards']]
    # A card title can repeat a KPI caption (Selling now): only assert absence for titles that
    # are not drawn by the figures row.
    figures = set(kpi[0].upper() for kpi in board['kpis'])
    for count in (0, 1, 3):
        controller.market_board = dict(board, cards=board['cards'][:count])
        shown = drawn_text(controller, corp, 'large', 'market', 'goals')
        for title in titles[:count]:
            if title not in shown:
                problems.append('market with %d cards does not draw %r' % (count, title))
        for title in titles[count:]:
            if title not in figures and title in shown:
                problems.append('market with %d cards draws %r' % (count, title))
    print('ok   Market page cards')
    return problems


def check_work_queue_rows(source, path, window_path=None):
    # P4c: the Work Queue's Orders card lists the rows the server sent and says so when it is
    # empty: none, one, three.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    board = sample_work_queue(None)
    labels = [row['label'] for row in board['rows']]
    for count in (0, 1, 3):
        controller.queue_board = dict(board, rows=board['rows'][:count])
        shown = drawn_text(controller, corp, 'large', 'queue', 'orders')
        run_tasks(problems, 'queue rows %d' % count)
        if count == 0 and 'Nothing here.' not in shown:
            problems.append('the empty Work Queue does not say Nothing here.')
        for label in labels[:count]:
            if label not in shown:
                problems.append('queue with %d rows does not draw %r' % (count, label))
        for label in labels[count:]:
            if label in shown:
                problems.append('queue with %d rows draws %r' % (count, label))
    print('ok   Work Queue cards')
    return problems


def check_centers_distribution(source, path, window_path=None):
    # Q1-Q8 + owner 7 Dec: the Pilot distribution switch with its hint; each center's
    # minimum boxes sit in a collapsible field, closed by default; refining has no pilot
    # distribution, so its box never draws. A field press sends SetCenterDistribution.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller = scope['make_corp_window'](make_kit(calls, []))
    corp = sample_corp()
    # A refining field the server sent (an older save can hold one) must never draw.
    corp['plans']['centers']['list'][0]['distribution']['fields'].append(
        ['refining', 'Refining here', 'not used for placement yet.'])
    # Owner 7 Dec: a center below its minimum draws the server's why-short line, and a
    # builder center says how many builders it has and how many it wants.
    corp['plans']['centers']['shortfalls'] = {
        'hq': {'short': 3, 'hull': 2, 'range': 1, 'held': 0},
        '60000001': {'short': 2, 'hull': 0, 'range': 0, 'held': 0, 'builders': {'have': 1, 'want': 3}},
    }
    CURRENT['corp'] = corp
    controller.open()
    for size in ('large', 'medium', 'small'):
        shown = drawn_text(controller, corp, size, 'centers', 'goals')
        for want in ('Pilot distribution', 'Off: each pilot takes the lowest-security base its hull survives in',
                     'Distribution</b>',
                     'short 3: 2 hull too small for this sec, 1 out of range, 0 held/on op',
                     'short 2: only 1 builder; wants 3',
                     'Wants 2 combat pilots, has 0.',
                     'Auto: Hek (-0.1) is the lowest-security combat base; it takes them.',
                     'Combat staging: 2 kept; the center is not usable, so it is ignored.'):
            if want not in shown:
                problems.append('%s: the Centers page does not draw %r' % (size, want))
        for gone in ('Miners here', 'Manufacturing here', 'Refining here', 'not used for placement yet.',
                     'Builders move here to meet this minimum.',
                     'At least this many stay here; the rest follow the split'):
            if gone in shown:
                problems.append('%s: the Centers page draws %r with the boxes closed' % (size, gone))
    # Opening a center's distribution shows its boxes (and still no refining box).
    controller.center_open.add('center:hq')
    for size in ('large', 'medium', 'small'):
        shown = drawn_text(controller, corp, size, 'centers', 'goals')
        for want in ('Miners here', 'Manufacturing here',
                     'Builders move here to meet this minimum.',
                     'At least this many stay here; the rest follow the split'):
            if want not in shown:
                problems.append('%s: the open Centers page does not draw %r' % (size, want))
        if 'Refining here' in shown:
            problems.append('%s: the open Centers page draws the refining box' % size)
    # The split-on hint comes from the server too.
    even = sample_corp()
    even['plans']['centers']['distribution']['even'] = True
    even['plans']['centers']['distribution']['hint'] = 'Each base with the role gets the same number of miners and combat pilots.'
    shown = drawn_text(controller, even, 'large', 'centers', 'goals')
    if 'Each base with the role gets the same number of miners and combat pilots.' not in shown:
        problems.append('large: the even-mode hint is not drawn')
    # Pressing the HQ's first minimum field sends SetCenterDistribution for it.
    controller.corp = corp
    controller.size_class = 'large'
    controller.page = 'centers'
    controller.production_tab = 'goals'
    controller.center_open.add('center:hq')
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'centers distribution')
    del DRAWN[:]
    controller.view.Render()
    edits = [edit for edit in getattr(controller.view, 'edits', []) if getattr(edit, 'lu_hook', None) is not None]
    if not edits:
        problems.append('the Centers page draws no fields')
    else:
        before = len(calls)
        for field in edits:
            field.setvalue = 7
            try:
                field.OnReturn()
                run_tasks(problems, 'center field press')
            except Exception:
                problems.append('a center field press raised: %s' % traceback.format_exc())
        sent = [payload.get('payload') for method, payload in calls[before:]
                if method == 'CorpCall' and isinstance(payload, dict) and payload.get('method') == 'SetCenterDistribution']
        expected = {'stationID': 0, 'role': 'mining', 'minimum': 7}
        if expected not in sent:
            problems.append('pressing the fields sent no %r (sent %r)' % (expected, sent))
    # The switch sends the mode it is turned to.
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.corp = corp
    Widget.callbacks = []
    del DRAWN[:]
    controller.view.Render()
    run_tasks(problems, 'centers switch')
    before = len(calls)
    for func, args in list(Widget.callbacks):
        try:
            func(*args)
            # A call sets the controller busy and runs in a task: let it finish
            # before the next control, or its call is dropped.
            run_tasks(problems, 'centers switch')
        except TypeError:
            continue
        except Exception:
            problems.append('a Centers page control raised: %s' % traceback.format_exc())
    sent = [payload for method, payload in calls[before:]
            if method == 'CorpCall' and isinstance(payload, dict) and payload.get('method') == 'SetCenterDistribution'
            and (payload.get('payload') or {}).get('mode')]
    if not sent:
        problems.append('the Pilot distribution switch sent no mode')
    elif sent[0].get('payload', {}).get('mode') != 'even':
        problems.append('the off switch sent %r, expected even' % (sent[0].get('payload'),))
    print('ok   centers distribution')
    return problems


def page_text(controller, corp, size_class, page, setup, problems):
    # Draw one page after the caller set its own state (topic, view, edit), twice as the
    # preview tool does, and return everything its labels drew.
    controller.corp = corp
    controller.size_class = size_class
    controller.page = page
    setup(controller)
    for _ in (0, 1):
        del DRAWN[:]
        controller.view.Render()
        run_tasks(problems, page)
    return '\n'.join(DRAWN)


def check_settings_layout(source, path, window_path=None):
    # P4: every Settings topic draws from layouts/settings.<topic>.json: the topic sidebar,
    # the column headers and one line per setting; an editor opens in place and its field
    # sends the same CorpCall; a member gets no Edit links; the wallet topic keeps the
    # surplus-sales card; and with the layouts gone the page draws its plain list.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller = scope['make_corp_window'](make_kit(calls, []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()

    def no_state(controller):
        controller.setting_edit = None

    def keep(controller):
        pass

    topics = [('ships', 'Ships &amp; stock', ['Spare hulls per step', 'Members may buy ships']),
              ('divisions', 'Hangar divisions', ['Blueprints']),
              ('industry', 'Industry', ['Job wage']),
              ('wallet', 'Tax &amp; wallet', ['Job fees', 'Wallet floor'])]
    for size in ('large', 'medium', 'small'):
        for topic, title, rows in topics:
            def pick(controller, topic=topic):
                controller.settings_topic = topic
                controller.setting_edit = None
            shown = page_text(controller, corp, size, 'settings', pick, problems)
            if 'Each topic is one short page.' not in shown:
                problems.append('%s: the %s topic does not draw the topic sidebar (layout not applied?)'
                                % (size, topic))
            for want in [title] + rows:
                if want not in shown:
                    problems.append('%s: the %s topic does not draw %r' % (size, topic, want))
    # An open editor replaces the row's value with its field, and the field sends its call.
    controller.settings_topic = 'ships'
    controller.setting_edit = 'spares'
    shown = page_text(controller, corp, 'large', 'settings', keep, problems)
    for want in ('Done', 'hulls'):
        if want not in shown:
            problems.append('the spares editor does not draw %r' % (want,))
    edits = [edit for edit in getattr(controller.view, 'edits', []) if getattr(edit, 'lu_hook', None) is not None]
    if not edits:
        problems.append('the spares editor draws no field')
    else:
        before = len(calls)
        for field in edits:
            field.setvalue = 7
            try:
                field.OnReturn()
                run_tasks(problems, 'settings field press')
            except Exception:
                problems.append('a settings field press raised: %s' % traceback.format_exc())
        sent = [payload.get('payload') for method, payload in calls[before:]
                if method == 'CorpCall' and isinstance(payload, dict)
                and payload.get('method') == 'SetStockpileSpares']
        if {'spares': 7} not in sent:
            problems.append('pressing the spares field sent no SetStockpileSpares (sent %r)' % (sent,))
    # A member sees the rows but no Edit links and the CEO note.
    member = sample_corp()
    member['isCEO'] = False
    controller.settings_topic = 'ships'
    controller.setting_edit = None
    shown = page_text(controller, member, 'large', 'settings', no_state, problems)
    if 'Only the CEO can change these.' not in shown:
        problems.append('a member is not told only the CEO changes these')
    if '>Edit</color>' in shown:
        problems.append('a member is offered Edit links')
    # The wallet topic keeps the surplus-sales card when the server sends sales or blocked lines.
    selling = sample_corp()
    selling['plans']['funding']['blocked'] = [{'text': '15 unclaimed sale jobs'}]
    selling['plans']['funding']['sales'] = [{'value': 1200000, 'secondsAgo': 300,
                                             'lines': [{'quantity': 1500, 'name': 'Tritanium'}]},
                                            {'value': 0, 'secondsAgo': 600, 'unpaid': True, 'note': 'unpaid - payment refused',
                                             'lines': [{'quantity': 600, 'name': 'Pyroxeres'}]}]
    controller.settings_topic = 'wallet'
    shown = page_text(controller, selling, 'large', 'settings', no_state, problems)
    for want in ('SURPLUS SALES', '15 unclaimed sale jobs', 'Tritanium', 'unpaid - payment refused'):
        if want not in shown:
            problems.append('the wallet topic does not draw %r' % (want,))
    controller.settings_topic = 'ships'
    shown = page_text(controller, selling, 'large', 'settings', no_state, problems)
    if 'SURPLUS SALES' in shown:
        problems.append('the ships topic draws the surplus-sales card')
    # Layouts gone: the page draws its plain read-only list, never a blank page.
    saved = os.environ.get('LU_LAYOUTS_JSON')
    os.environ['LU_LAYOUTS_JSON'] = '{}'
    try:
        plain_scope = base_scope(window_path, path)
        exec(compile(source, path, 'exec'), plain_scope)
    finally:
        if saved is None:
            os.environ.pop('LU_LAYOUTS_JSON', None)
        else:
            os.environ['LU_LAYOUTS_JSON'] = saved
    plain = plain_scope['make_corp_window'](make_kit([], []))
    plain.open()
    shown = page_text(plain, corp, 'large', 'settings', no_state, problems)
    if 'Spare hulls per step' not in shown or 'Members may buy ships' not in shown:
        problems.append('without the layouts the Settings page does not draw its plain list')
    for gone in ('What it does', 'Each topic is one short page.', '>Edit</color>'):
        if gone in shown:
            problems.append('the plain Settings fallback draws %r' % (gone,))
    print('ok   settings layout')
    return problems


def check_ladders_layout(source, path, window_path=None):
    # P4: the Ladders page draws from layouts/ladders.main.json: the picker, the setup
    # problems card, the help page (through the bar's button), the All view, an opened step
    # card, the member note and the no-reference-data message; without the layout it draws
    # its plain list.
    problems = []
    scope = base_scope_shipped_layouts(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    controller = scope['make_corp_window'](make_kit([], []))
    corp = sample_corp()
    CURRENT['corp'] = corp
    controller.open()
    grid = scope['corp_ladder_grid'](corp)

    def default_view(controller):
        controller.ladder_view = None

    for size in ('large', 'medium', 'small'):
        shown = page_text(controller, corp, size, 'ladders', default_view, problems)
        for want in ('Setup problems', 'what is stuck', 'Fleet Logistics 1 has no fit',
                     'Fix opens the step with the full advice.', 'All 1'):
            if want not in shown:
                problems.append('%s: the Ladders page does not draw %r' % (size, want))
        if 'Occupations:' in shown:
            problems.append('%s: the Ladders page draws the help page by default' % size)
    # The bar's own button opens the help page.
    Widget.callbacks = []
    page_text(controller, corp, 'large', 'ladders', default_view, problems)
    pressed = False
    for func, args in list(Widget.callbacks):
        if args == ('help',):
            func('help')
            pressed = True
            break
    if not pressed:
        problems.append('the Ladders page draws no help button')
    else:
        shown = '\n'.join(DRAWN)
        if 'Occupations:' not in shown or 'match occupation and step' not in shown:
            problems.append('the help button does not open the help page')
    # The All view and an opened step of the first ladder.
    def all_view(controller):
        controller.ladder_view = ('all', None)
    shown = page_text(controller, corp, 'large', 'ladders', all_view, problems)
    for want in ('every member', 'All 1'):
        if want not in shown:
            problems.append('the All view does not draw %r' % (want,))
    step_entry = None
    for entry in grid['rows']:
        steps = [cell['step'] for cell in entry['cells'] if cell]
        if steps:
            step_entry = (entry, steps[0])
            break
    if step_entry is None:
        problems.append('the sample has no ladder step to open')
    else:
        entry, step = step_entry
        def open_step(controller):
            controller.ladder_view = (entry['key'], step)
        shown = page_text(controller, corp, 'large', 'ladders', open_step, problems)
        if 'Flying it' not in shown:
            problems.append('an opened ladder step does not draw its step body')
        if 'Nothing stuck on this step.' not in shown and 'Needs' not in shown:
            problems.append('an opened ladder step draws neither advice nor its empty note')
    # A member is told only the CEO can fix the setup problems.
    member = sample_corp()
    member['isCEO'] = False
    def problems_view(controller):
        controller.ladder_view = ('problems', None)
    shown = page_text(controller, member, 'large', 'ladders', problems_view, problems)
    if 'Only the CEO can fix these.' not in shown:
        problems.append('a member is not told only the CEO can fix the setup problems')
    # A server without reference data keeps the page's message (no layout is asked for).
    plain_corp = sample_corp()
    plain_corp['ladderSetup'] = {'available': False}
    shown = page_text(controller, plain_corp, 'large', 'ladders', default_view, problems)
    if 'Ladders need reference data on this server.' not in shown:
        problems.append('a server without reference data does not draw the Ladders message')
    # Layout gone: the page draws its plain read-only list, never a blank page.
    saved = os.environ.get('LU_LAYOUTS_JSON')
    os.environ['LU_LAYOUTS_JSON'] = '{}'
    try:
        plain_scope = base_scope(window_path, path)
        exec(compile(source, path, 'exec'), plain_scope)
    finally:
        if saved is None:
            os.environ.pop('LU_LAYOUTS_JSON', None)
        else:
            os.environ['LU_LAYOUTS_JSON'] = saved
    plain = plain_scope['make_corp_window'](make_kit([], []))
    plain.open()
    shown = page_text(plain, corp, 'large', 'ladders', default_view, problems)
    for want in ('Setup problems', 'what is stuck', 'Fleet Logistics 1 has no fit'):
        if want not in shown:
            problems.append('without the layout the Ladders page does not draw %r' % (want,))
    for gone in ('Fix opens the step with the full advice.', 'Occupations:'):
        if gone in shown:
            problems.append('the plain Ladders fallback draws %r' % (gone,))
    print('ok   ladders layout')
    return problems


def main():
    args = sys.argv[1:]
    path = args[0] if args and args[0].endswith('.py') else DEFAULT_PATH
    payloads = [arg for arg in args if arg.endswith('.json')]
    window_path = os.environ.get('LU_WINDOW_PY')
    install_modules()
    with open(path) as handle:
        source = handle.read()
    corps = [('sample', sample_corp())]
    corps += ops_variants(sample_corp)
    corps += centers_variants(sample_corp)
    corps += miners_variants(sample_corp)
    for payload in payloads:
        with open(payload) as handle:
            corps.append((os.path.basename(payload), json.load(handle)))
    corps.append(('empty', {'members': []}))
    failed = 0
    for problem in check_offices_and_bottleneck(source, path, window_path) + \
            check_pi_planets(source, path, window_path) + \
            check_member_hours(source, path, window_path) + \
            check_industry_centers(source, path, window_path) + \
            check_work_queue(source, path, window_path) + \
            check_copy_goals(source, path, window_path) + \
            check_op_profit_share(source, path, window_path) + \
            check_recruit_wallet(source, path, window_path) + \
            check_market_page(source, path, window_path) + \
            check_finance_page(source, path, window_path) + \
            check_market_page_rows(source, path, window_path) + \
            check_work_queue_rows(source, path, window_path) + \
            check_page_layouts(source, path, window_path) + \
            check_centers_distribution(source, path, window_path) + \
            check_settings_layout(source, path, window_path) + \
            check_ladders_layout(source, path, window_path) + \
            check_open_on_screen(source, path, window_path):
        print('FAIL %s' % problem)
        failed += 1
    for name, corp in corps:
        print('-- %s' % name)
        problems = render_all(source, path, corp, window_path)
        for problem in problems:
            print('FAIL %s' % problem)
        failed += len(problems)
    if TREE_PATH:
        # One line per view: a before/after diff shows the views that changed, not the whole run.
        with open(TREE_PATH, 'w') as handle:
            for entry in TREES:
                handle.write(json.dumps(entry, sort_keys=True, separators=(',', ':')) + '\n')
    text_path = os.environ.get('LU_RENDER_TEXT')
    if text_path:
        # Every string the window asked a label to draw, one per line (a bite checks one).
        with open(text_path, 'w') as handle:
            handle.write('\n'.join(DRAWN))
    if failed:
        print('%d problems' % failed)
        sys.exit(1)
    print('every page drew')


if __name__ == '__main__':
    main()
