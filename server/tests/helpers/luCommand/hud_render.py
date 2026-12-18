# Draws the LU Command RTS HUD (window.py's RtsLayer) against stand-in carbonui widgets, without a
# client, and presses every control a part drew. Per scenario and part it prints the drawn text
# (tags stripped, in draw order) and, per pressed control, the luCommand RPCs it sent
# (method + payload). Run it on the base client folder and on a head to compare:
#
#   python3 -I hud_render.py <client dir> [scenario ...]      -> JSON on stdout
#
# The module is joined from the client files in the order server.js joins them (lu_ui.py, window.py,
# regionSpread.py, zoomView.py, corpLoader.py) and evaluated in one namespace, as the client does.
# Optional LU_HUD_LAYOUTS=<json file>: replaces the delivered layouts (LU_UI_COMMAND_LAYOUTS_JSON)
# for a run, so a row can swap blocks or damage a layout. ASCII only.

import copy
import json
import os
import re
import sys
import time
import traceback
import types

TAGS = re.compile(r'<[^>]+>')
TASKS = []
CALLS = []
SAID = []
DESKTOP = (1600, 900)
FILES = ('lu_ui.py', 'window.py', 'regionSpread.py', 'zoomView.py', 'corpLoader.py')


class Widget(object):
    # Any carbonui widget: keeps what it was given, has sizes, lets every other method be called.
    default_state = None

    def __init__(self, *args, **attributes):
        self.width = 10
        self.height = 10
        self.left = 0
        self.top = 0
        self.textwidth = 40
        self.destroyed = False
        self.display = True
        self.children = []
        self.parent = attributes.get('parent')
        for key, value in attributes.items():
            setattr(self, key, value)
        if isinstance(self.parent, Widget):
            self.parent.children.append(self)
        text = attributes.get('text')
        if isinstance(text, str):
            self.textwidth = 6 * len(TAGS.sub('', text))
        self.ApplyAttributes(attributes)

    def ApplyAttributes(self, attributes):
        pass

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return lambda *args, **kwargs: None

    def Flush(self):
        self.children = []

    def Close(self):
        # A closed widget leaves its parent's children, as in the client.
        self.destroyed = True
        parent = self.__dict__.get('parent')
        if isinstance(parent, Widget) and self in parent.children:
            parent.children.remove(self)

    def GetAbsolute(self):
        return (0, 0, self.width, self.height)


class Names(types.ModuleType):
    # A client module: every attribute is a widget class made on first use (uiconst: its own name).
    def __init__(self, name, plain=False):
        types.ModuleType.__init__(self, name)
        self._plain = plain
        self._made = {}

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        if self._plain:
            return name
        if name == 'uiconst':
            import importlib
            return importlib.import_module('carbonui.uiconst')
        if name not in self._made:
            if name.startswith('Get') and self.__name__.split('.')[0] in ('evetypes', 'inventorycommon'):
                self._made[name] = lambda *args, **kwargs: 'Type%s' % (args[0] if args else '')
            else:
                self._made[name] = type(name, (Widget,), {})
        return self._made[name]


class Finder(object):
    PREFIXES = ('carbonui', 'eve', 'eveicon', 'cfg', 'trinity', 'evetypes', 'inventorycommon', 'destiny')

    def find_spec(self, name, path=None, target=None):
        if name.split('.')[0] not in self.PREFIXES:
            return None
        import importlib.machinery
        return importlib.machinery.ModuleSpec(name, self)

    def create_module(self, spec):
        return Names(spec.name, plain=spec.name == 'carbonui.uiconst')

    def exec_module(self, module):
        module.__path__ = []


class FakeService(object):
    def __getattr__(self, method):
        def call(payload=None):
            CALLS.append((method, json.loads(payload) if payload else None))
            if method == 'GetState':
                return json.dumps(STATE['reply'])
            return json.dumps({'success': True, 'ok': True, 'message': 'ok'})
        return call


STATE = {'reply': {'success': True, 'crews': []}}


def install_modules():
    sys.meta_path.insert(0, Finder())
    uthread = types.ModuleType('uthread')
    uthread.new = lambda func, *args, **kwargs: TASKS.append((func, args))
    uthread.sleep = lambda *args: None
    sys.modules['uthread'] = uthread
    sleeps = {'count': 0}

    def sleep(ms):
        sleeps['count'] += 1
        if sleeps['count'] > 1:
            raise SystemExit('watch stops')

    blue = types.ModuleType('blue')
    blue.pyos = types.SimpleNamespace(synchro=types.SimpleNamespace(SleepWallclock=sleep))
    blue.paths = types.SimpleNamespace(exists=lambda path: False)
    sys.modules['blue'] = blue
    from carbonui.uicore import uicore
    uicore.registry = types.SimpleNamespace(SetFocus=lambda *a: None, GetFocus=lambda: None)
    uicore.uilib = types.SimpleNamespace(dz=0, Key=lambda *a: False, x=0, y=0)
    uicore.layer = types.SimpleNamespace(shipui=types.SimpleNamespace(children=[]),
                                         sidepanels=types.SimpleNamespace(children=[]))
    uicore.desktop = types.SimpleNamespace(width=DESKTOP[0], height=DESKTOP[1])


def strip_text(value):
    return re.sub(r'\s+', ' ', TAGS.sub('', str(value).replace('&lt;', '<').replace('&gt;', '>'))).strip()


def texts(widget, out=None):
    # The drawn text in draw order; a hidden subtree draws nothing.
    out = [] if out is None else out
    if not getattr(widget, 'display', True):
        return out
    value = getattr(widget, 'text', None)
    if isinstance(value, str) and strip_text(value):
        out.append(strip_text(value))
    for child in widget.children:
        texts(child, out)
    return out


def controls(widget, out=None):
    # Every pressable the part drew: (hint, callable) in draw order.
    out = [] if out is None else out
    if not getattr(widget, 'display', True):
        return out
    for attr in ('on_click', 'on_done'):
        action = widget.__dict__.get(attr)
        if callable(action):
            out.append((strip_text(widget.__dict__.get('hint') or ''), action, attr))
    for child in widget.children:
        controls(child, out)
    return out


def run_tasks(problems, label):
    guard = 0
    while TASKS and guard < 200:
        guard += 1
        func, args = TASKS.pop(0)
        if getattr(func, '__name__', '') in ('Track', 'Poll', 'watch', 'Run', 'GridPoll'):
            continue
        try:
            func(*args)
        except Exception:
            problems.append('%s task %s: %s' % (label, getattr(func, '__name__', func), traceback.format_exc()))


def load(client_dir):
    install_modules()
    parts = []
    for name in FILES:
        with open(os.path.join(client_dir, name), encoding='utf-8') as source:
            parts.append(source.read())
    namespace = {'__name__': 'lu_command_client', 'cfg': types.SimpleNamespace(
        evelocations=types.SimpleNamespace(Get=lambda itemID: types.SimpleNamespace(name='Sys%s' % itemID)))}
    layouts = os.environ.get('LU_HUD_LAYOUTS')
    if layouts:
        with open(layouts, encoding='utf-8') as handle:
            namespace['LU_UI_COMMAND_LAYOUTS_JSON'] = handle.read()
    else:
        # What server.js sends: the client folder's layouts/command.*.json keyed '<page>.<tab>'.
        shipped = {}
        folder = os.path.join(client_dir, 'layouts')
        for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            if name.startswith('command.') and name.endswith('.json'):
                with open(os.path.join(folder, name), encoding='utf-8') as handle:
                    layout = json.load(handle)
                shipped['%s.%s' % (layout['page'], layout['tab'])] = layout
        namespace['LU_UI_COMMAND_LAYOUTS_JSON'] = json.dumps(shipped)
    namespace['LU_CORP_WINDOW_MODE'] = 'tokeiito'
    exec(compile('\n'.join(parts), 'luCommandModule', 'exec'), namespace)
    return namespace


def attach(namespace):
    # install() then one pass of the watch loop: the RtsLayer attaches to a stand-in star map.
    import eve.client.script.ui.shared.mapView.mapViewPanel as map_module
    view = Widget(markersHandler=object(), layoutHandler=object(), mapNavigation=Widget())
    panel = Widget(mapView=view)
    map_module.MapViewPanel = type('MapViewPanel', (Widget,), {'GetIfOpen': staticmethod(lambda: panel),
                                                                'OnShortcutKeyDown': lambda *a: False})
    # sm.RemoteSvc('luCommand') is the fake; every other service is a permissive widget.
    sm = Widget()
    sm.RemoteSvc = lambda name: FakeService()
    sm.GetService = lambda name: Widget()
    session = types.SimpleNamespace(charid=90000001, solarsystemid2=30000142, solarsystemid=None)
    namespace['make_lazy_corp_window'] = lambda kit: types.SimpleNamespace(
        install_neocom=lambda: None, dispose=lambda: None, ensure_neocom=lambda: None, open=lambda: None)
    owner = namespace['install'](sm, session, lambda: True)
    for func, args in list(TASKS):
        if getattr(func, '__name__', '') == 'watch':
            try:
                func(*args)
            except SystemExit:
                pass
    TASKS[:] = []
    if owner.layer is None:
        raise RuntimeError('the RTS layer did not attach')
    return owner, owner.layer


class StubZoom(object):
    # What the HUD asks the zoom view for. The map canvas itself is legacy and not drawn here.
    def __init__(self):
        self.ship_sel = []
        self.ship_mode = None
        self.grid_feed = {}
        self.selection = None
        self.level = 'system'
        self.gserial = None

    def Crumbs(self):
        return [('New Eden', lambda: None), ('Sys30000142', None)]

    def Context(self):
        return (self.level, types.SimpleNamespace(id=30000142), None, None)

    def GridSerial(self):
        return self.gserial

    def RangeText(self, mode):
        return '5 km'

    def SelectedShips(self):
        return []

    def SelectionSerial(self):
        return self.selection

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return lambda *args, **kwargs: None


def crew(serial, **fields):
    base = {'contractID': 'c%s' % serial, 'serial': serial, 'name': 'Crew %s' % serial, 'kind': 'venture_crew',
            'role': 'miner', 'tier': 'Standard', 'crewTypeID': 'venture_crew', 'resourceFamilies': ['ore'],
            'state': 'active', 'order': 'mine', 'hullCount': 2, 'present': 2, 'systemID': 30000142,
            'homeStationID': 60003760, 'homeSystemID': 30000142, 'assignedSystemID': 30000142,
            'assignedSiteID': None, 'assignedSiteName': None, 'belt': None, 'expiresInSeconds': 3600,
            'payrollISKPerHour': 1200000, 'oreDeliveredTodayM3': 4200.0, 'transit': None, 'grid': None,
            'orders': ['mine', 'escort', 'standby', 'home', 'withdraw'], 'leadTypeID': 32880,
            'ships': [{'typeID': 32880, 'pilot': 'Pilot A'}, {'typeID': 32880, 'pilot': 'Pilot B'}]}
    base.update(fields)
    return base


def op_squad(serial, **fields):
    base = crew(serial, kind='op_squad', role='miner', opID='op1', squadID='miner', opName='Rock Op',
                opStatus='running', opType='mining', combat=False, waitingForOrder=False, tag='M1',
                orders=['mine', 'standby', 'home'], members=[], name='Rock Op: Miners')
    base.update(fields)
    return base


SCENARIOS = {}


def scenario(name):
    def register(func):
        SCENARIOS[name] = func
        return func
    return register


FEATURES = {'hirelings': True, 'crews': True, 'remoteSites': True, 'corp': True, 'recruitment': True,
            'treasury': True, 'programs': True, 'ops': True, 'rts': True}


def state(crews, docked=False, catalog=None):
    return {'success': True, 'features': dict(FEATURES), 'pilot': {'characterID': 90000001, 'systemID': 30000142,
            'docked': docked, 'dockedAt': 60003760 if docked else 0},
            'totals': {'crews': len(crews), 'crewLimit': 6, 'payrollISKPerHour': 0, 'oreDeliveredTodayM3': 0},
            'crews': crews, 'catalog': catalog if catalog is not None else [
                {'crewTypeID': 'venture_crew', 'name': 'Venture crew', 'tier': 'Standard', 'kind': 'mining',
                 'composition': '2 x Venture', 'hullCount': 2, 'upfrontISK': 5000000,
                 'payrollISKPerHour': 1200000}]}


def prepare(layer, owner, crews, selected=None, docked=False, drawer=False, alerts=0, catalog=None):
    STATE['reply'] = state(crews, docked, catalog)
    owner.store_state(STATE['reply'])
    tones = ('idle', 'danger', 'good', 'warn')
    owner.alerts[:] = [{'serial': 1, 'title': 'Alert %d' % (index % 7), 'sub': 'sub %d' % index,
                        'tone': tones[(index % 7) % 4], 'at': time.time() - 5 * (index % 7) * (index % 7)}
                       for index in range(alerts)]
    owner.selected_crew = selected
    layer.selected = selected
    layer.mode = None
    layer.grid_serial = None
    layer.grid_data = None
    layer.grid_loading = False
    owner.groups.clear()
    owner.formations.clear()
    layer.drawer_open = drawer
    layer.zoom = StubZoom()
    layer.zoom.selection = selected
    layer.root.width, layer.root.height = DESKTOP
    layer.size = None


PARTS = (('banner', 'ShowBanner', 'banner'), ('topbar', 'ShowTopBar', 'topbar'), ('roster', 'ShowRoster', 'roster'),
         ('card', 'ShowCard', 'card'), ('feed', 'ShowFeed', 'feed'), ('drawer', 'ShowDrawer', 'drawer'))


def draw_part(layer, method, container, problems, label):
    try:
        if callable(method):
            method(layer)
        else:
            getattr(layer, method)()
    except Exception:
        problems.append('%s %s: %s' % (label, method, traceback.format_exc()))
        return None
    run_tasks(problems, label)
    return getattr(layer, container)


# The grid view's two text panels (GridReadout / GridOverview): the scenarios below set grid_serial and grid_data,
# BuildGrid makes the containers, and the panels are drawn with the fixture's data like DrawGrid does.
GRID_PARTS = (('grid_readout', lambda layer: layer.GridReadout(layer.owner_crew(), layer.grid_data), 'grid_readout'),
              ('grid_overview', lambda layer: layer.GridOverview(layer.owner_crew(), layer.grid_data), 'grid_side'))
GRID_SCENARIOS = set()


def entity(id, kind, name, km, **fields):
    base = {'id': id, 'kind': kind, 'name': name, 'km': km, 'x': float(km), 'y': 2.0, 'vx': 0.0, 'vy': 0.0,
            'type': kind.title(), 'radius': 2500}
    base.update(fields)
    return base


def grid_scenario(name, data):
    @scenario(name)
    def draw(layer, owner):
        prepare(layer, owner, [crew(1)], selected=1)
        layer.grid_serial = 1
        layer.grid_data = data
        layer.BuildGrid()
        layer.owner_crew = lambda: owner.crew(1)
    GRID_SCENARIOS.add(name)


grid_scenario('grid_hostile', {'live': True, 'scanRangeKm': 100, 'fleetState': 'mining', 'entities': [
    entity(11, 'hostile', 'Guristas Raider', 12.5, vx=0.5, type='Frigate'),
    entity(12, 'hostile', 'Guristas Thug', 48.0, type='Cruiser'),
    entity(13, 'neutral', 'Stray Pilot', 30.0, type='Venture'),
    entity(14, 'you', 'You', 5.0, type='Capsule'),
    entity(15, 'rock', 'Veldspar', 3.0),
    entity(16, 'own', 'Miner Alpha 1', 2.0, targetID=15, sh=0.9, ar=0.5, hu=1.0),
    entity(17, 'own', 'Miner Alpha 2', 2.5, sh=None)]})
grid_scenario('grid_clear', {'live': True, 'scanRangeKm': 60, 'fleetState': 'mining', 'hold': {'fraction': 0.42},
                             'entities': [entity(15, 'rock', 'Veldspar', 3.0), entity(16, 'own', 'Miner Alpha 1', 2.0)]})
grid_scenario('grid_simulated', {'live': False, 'scanRangeKm': 100, 'flightsInSystem': 3,
                                 'entities': [entity(21, 'neutral', 'Flight 7', 20.0)]})
grid_scenario('grid_empty', {'live': True, 'scanRangeKm': 100, 'entities': []})

LAYER_STATE = ('selected', 'mode', 'drawer_open', 'grid_serial', 'grid_data', 'grid_loading', 'pending',
               'hover_system', 'hover_belt', 'hover_station')


def snapshot(layer, owner):
    zoom = layer.zoom
    return ({key: copy.copy(getattr(layer, key, None)) for key in LAYER_STATE},
            {'selected_crew': owner.selected_crew, 'alerts': copy.deepcopy(owner.alerts),
             'groups': copy.deepcopy(owner.groups), 'formations': copy.deepcopy(owner.formations)},
            {'ship_sel': list(zoom.ship_sel), 'ship_mode': zoom.ship_mode})


def restore(layer, owner, saved):
    for key, value in saved[0].items():
        setattr(layer, key, copy.copy(value))
    owner.selected_crew = saved[1]['selected_crew']
    owner.alerts[:] = saved[1]['alerts']
    owner.groups.clear()
    owner.groups.update(saved[1]['groups'])
    owner.formations.clear()
    owner.formations.update(saved[1]['formations'])
    layer.zoom.ship_sel = list(saved[2]['ship_sel'])
    layer.zoom.ship_mode = saved[2]['ship_mode']
    del TASKS[:]


def press_all(layer, owner, method, container, problems, label):
    # Draws the part again before each press (a press can redraw it), presses control N, records its calls.
    widget = draw_part(layer, method, container, problems, label)
    rows = []
    count = len(controls(widget)) if widget is not None else 0
    for index in range(count):
        widget = draw_part(layer, method, container, problems, label)
        found = controls(widget)
        if index >= len(found):
            break
        hint, action, attr = found[index]
        saved = snapshot(layer, owner)
        del CALLS[:]
        try:
            action()
        except Exception:
            problems.append('%s %s press %d: %s' % (label, method, index, traceback.format_exc()))
        run_tasks(problems, label)
        rows.append({'hint': hint, 'press': attr, 'calls': [[m, p] for m, p in CALLS]})
        restore(layer, owner, saved)
    return rows


@scenario('empty')
def empty(layer, owner):
    prepare(layer, owner, [])


@scenario('one_miner')
def one_miner(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1, alerts=1)


@scenario('many')
def many(layer, owner):
    prepare(layer, owner, [crew(1), crew(2, order='standby', orders=['mine', 'standby', 'home']),
                           op_squad(3001), crew(3, role='hauler', kind='hauler_crew', orders=['standby', 'home'])],
            selected=1, alerts=8, docked=True, drawer=True)


@scenario('op_squad')
def op_squad_selected(layer, owner):
    prepare(layer, owner, [op_squad(3001), op_squad(3002, squadID='hauler', role='hauler', tag='H1',
                                                    name='Rock Op: Haulers')], selected=3001, alerts=2)


@scenario('armed_mine')
def armed_mine(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1)
    layer.mode = 'mine'


@scenario('armed_goto')
def armed_goto(layer, owner):
    prepare(layer, owner, [op_squad(3011, role='combat', combat=True, opType='fleet', squadID='dps',
                                    orders=['engage', 'standby', 'home'], name='War Op: DPS')], selected=3011)
    layer.mode = 'goto'


@scenario('armed_ship')
def armed_ship(layer, owner):
    prepare(layer, owner, [op_squad(3011, role='combat', combat=True, opType='fleet', squadID='dps',
                                    orders=['engage', 'standby', 'home'], name='War Op: DPS')], selected=3011)
    layer.zoom.ship_mode = 'orbit'
    layer.zoom.ship_sel = [7001, 7002]


@scenario('combat_op')
def combat_op(layer, owner):
    prepare(layer, owner, [op_squad(3011, role='combat', combat=True, opType='fleet', squadID='dps',
                                    orders=['engage', 'standby', 'home'], name='War Op: DPS')], selected=3011)


def hostile(km, call, name):
    return {'kind': 'hostile', 'type': name, 'typeID': 1000 + int(km), 'km': km, 'call': call}


@scenario('combat_hostiles')
def combat_hostiles(layer, owner):
    prepare(layer, owner, [op_squad(3011, role='combat', combat=True, opType='fleet', squadID='dps',
                                    orders=['engage', 'standby', 'home'], name='War Op: DPS',
                                    grid={'hostile': 2, 'present': 2, 'hold': None})], selected=3011)
    layer.zoom.grid_feed[3011] = {'data': {'live': True, 'entities': [
        hostile(30.5, None, 'Thug'), hostile(8.2, 'primary', 'Raider'), hostile(12.0, 'secondary', 'Cruiser'),
        {'kind': 'own', 'name': 'Pilot A', 'sh': 0.5, 'ar': 0.9, 'hu': 1.0, 'squad': 'dps', 'typeID': 600}]}}


def hire_entry(type_id, name, **fields):
    entry = {'crewTypeID': type_id, 'name': name, 'tier': 'Standard', 'kind': 'mining', 'composition': '2 x Venture',
             'hullCount': 2, 'upfrontISK': 5000000, 'payrollISKPerHour': 1200000}
    entry.update(fields)
    return entry


@scenario('drawer_undocked')
def drawer_undocked(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1, drawer=True)


@scenario('drawer_docked_many')
def drawer_docked_many(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1, docked=True, drawer=True,
            catalog=[hire_entry('venture_crew', 'Venture crew'), hire_entry('escort_crew', 'Escort wing', kind='escort'),
                     hire_entry('hauler_crew', 'Hauler crew', tier='Premium', upfrontISK=9000000)])


@scenario('drawer_docked_none')
def drawer_docked_none(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1, docked=True, drawer=True, catalog=[])


@scenario('grid_level')
def grid_level(layer, owner):
    prepare(layer, owner, [crew(1)], selected=1)
    layer.zoom.level = 'grid'
    layer.zoom.gserial = 1
    layer.zoom.grid_feed[1] = {'data': {'live': False, 'entities': []}}


def run(client_dir, names):
    namespace = load(client_dir)
    owner, layer = attach(namespace)
    out = {}
    for name in names or sorted(SCENARIOS):
        problems = []
        SCENARIOS[name](layer, owner)
        parts = {}
        layer.Layout()
        for part, method, container in (GRID_PARTS if name in GRID_SCENARIOS else PARTS):
            widget = draw_part(layer, method, container, problems, name)
            parts[part] = {'text': texts(widget) if widget is not None else None,
                           'presses': press_all(layer, owner, method, container, problems, name)}
        out[name] = {'parts': parts, 'problems': problems}
    return out


if __name__ == '__main__':
    result = run(sys.argv[1], sys.argv[2:])
    print(json.dumps(result, indent=1, sort_keys=True))
    sys.exit(1 if any(item['problems'] for item in result.values()) else 0)
