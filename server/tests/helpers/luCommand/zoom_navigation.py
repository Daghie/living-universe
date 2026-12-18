# Execute the real navigation methods without starting the EVE UI. Geometry and
# crew inputs are fixtures; lookup, framing and camera-context decisions are not.
import ast
import copy
import json
import math
import sys
from types import SimpleNamespace as Obj


with open(sys.argv[1], encoding='utf-8') as source:
    tree = ast.parse(source.read(), sys.argv[1])
factory = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
               and node.name == 'make_zoom_view')
owner = Obj(crew=lambda serial: crews.get(serial), crews=lambda: list(crews.values()))
layouts = []
namespace = {'math': math, 'owner': owner, 'ZOOM_AXES': (1, 1),
             'layout_children': lambda children, axes: layouts.append(children)}
methods = {'ZLayout': {'cluster', 'node'},
           'ZoomView': {'NodeOf', 'FlyToCrew', 'FlyToNode', 'FlyToBody', 'Context',
                        'FetchGrid', 'GridEntity', 'SelectedShips', 'IssueShips', 'Refuse', 'GridLive',
                        'SelectionSerial', 'RebindFleetSelection', 'ShipCardCrewLabel', 'GridLoop',
                        'Click', 'OrderAt', 'SetShipMode', 'ShipsChanged', 'ClearShips', 'selection_key'}}
for name, selected in methods.items():
    cls = copy.deepcopy(next(node for node in factory.body
                             if isinstance(node, ast.ClassDef) and node.name == name))
    cls.bases = []
    cls.keywords = []
    cls.body = [node for node in cls.body if isinstance(node, ast.FunctionDef)
                and node.name in selected]
    assert {node.name for node in cls.body} == selected, name
    module = ast.Module(body=[cls], type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), sys.argv[1], 'exec'), namespace)

gate = Obj(id=5001, kind='gate', f=0.02)
station = Obj(id=6001, kind='station')
belt = Obj(id=6002, kind='belt')
planet = Obj(id=4001, kind='planet', f=1, laid=False, children=[station, belt])
layout = namespace['ZLayout']()
layout.planets, layout.gates = [planet], [gate]
layout.by_id, layout.gate_by_id = {planet.id: planet}, {gate.id: gate}
layout.planet_of = {station.id: planet.id, belt.id: planet.id}
layout.child_by_id = {station.id: station, belt.id: belt}
system = Obj(id=3001, R=50, outside=False)
outside = Obj(id=3002, R=50, outside=True)
view = namespace['ZoomView']()
view.region = Obj(systems={system.id: system, outside.id: outside},
                  layout=lambda system: layout)
view.ClusterLevel = lambda: False
view.OpenSystem = lambda: system
view.Scale = lambda: 1
view.body_w = lambda system, body: (300, -100) if body is gate else (0, 0)
view.child_w = lambda system, body, kid: (0, 0) if kid is station else (20, 0)
view.grid_r = lambda system, body, kid: 2
frames, shown = [], []


def frame(x, y, span):
    frames.append((x, y, span))
    view.cx, view.cy, view.k = x, y, 800.0 / span


view.FlyTo, view.Show = frame, shown.append
crews = {1: {'systemID': system.id, 'anchorID': gate.id}}
original_crew = dict(crews[1])
checks = []
for deep in (True, False):
    assert view.NodeOf(system.id, gate.id) == (system, gate, gate), 'gate lookup'
    assert view.FlyToCrew(1, deep) is True, 'gate crew framing'
    assert frames[-1] == (300, -100, 3.4 * system.R * gate.f)
    assert view.Context() == ('grid', system, gate, gate), 'framed gate is an interactive grid'
assert crews[1] == original_crew and not layouts
checks.append('gate framing reaches grid context without changing the crew')

for child in (station, belt):
    crews[1]['anchorID'] = child.id
    assert view.NodeOf(system.id, child.id) == (system, planet, child)
    assert view.FlyToCrew(1, True) is True
    assert view.Context() == ('grid', system, planet, child)
assert len(layouts) == 1, 'planet children are laid out once'
assert view.FlyToCrew(1, False) is True
assert frames[-1] == (0, 0, 3.0 * system.R * planet.f)
checks.append('station and belt framing keep the existing child layout')

before = len(frames)
for crew in (None, {'systemID': system.id, 'anchorID': gate.id, 'transit': {'toSystemID': outside.id}},
             {'systemID': system.id, 'anchorID': 999999}, {'systemID': system.id, 'anchorID': 0},
             {'systemID': system.id}, {}):
    crews[1] = crew
    assert view.FlyToCrew(1, True) is False, crew
assert len(frames) == before and not shown
assert view.NodeOf(999999, gate.id) is None
saved_layout = view.region.layout
view.region.layout = lambda system: None
assert view.NodeOf(system.id, gate.id) is None
view.region.layout = saved_layout
checks.append('missing, travelling and unknown anchors do not move the camera')

for system_id in (outside.id, 999999):
    crews[1] = {'systemID': system_id, 'anchorID': gate.id}
    assert view.FlyToCrew(1, True) is True
    assert shown[-1] == system_id
assert len(frames) == before
checks.append('outside-region crews still open their system')

# A selected fleet member becomes a virtual grid marker under its character ID.
dps, logistics = 100123, 100124
character_id, hull_id = 2129000016, 980050000105
op = {'opID': '98000001-12', 'formation': 'doctrine'}
live_hull = {'kind': 'own', 'id': hull_id, 'characterID': character_id}
virtual_hull = dict(live_hull, id=character_id)
live_grid = {'success': True, 'live': True, 'combat': op, 'entities': [live_hull]}
virtual_grid = dict(live_grid, live=False, entities=[virtual_hull])
replies, calls = [], []
namespace.update(time=Obj(time=lambda: 1.0), remote=lambda *_: replies.pop(0), QUEUEABLE=())
owner.formations = {}
owner.call = lambda command, request: calls.append((command, request))
view.layer = Obj(ShowCard=lambda: None)
view.ShipsChanged = lambda: None
view.ship_mode = None
for serial in (dps, logistics):
    view.grid_version = 0
    view.grid_feed = {serial: {'data': live_grid}}
    view.ship_sel = {hull_id: serial}
    replies.append(virtual_grid)
    view.FetchGrid(serial)
    assert view.ship_sel == {character_id: serial}, 'selection survives the fleet going off-grid'
    assert view.IssueShips('home') is True
    assert calls[-1] == ('MemberOrder', {'serial': serial, 'order': 'home', 'characterIDs': [character_id]})
    replies.append(live_grid)
    view.FetchGrid(serial)
    assert view.ship_sel == {hull_id: serial}, 'selection survives the fleet returning on-grid'
    replies.append(dict(virtual_grid, entities=[]))
    view.FetchGrid(serial)
    assert not view.ship_sel, 'departed members leave the selection'

view.ship_sel = {hull_id: logistics}
view.grid_feed[logistics]['data'] = live_grid
replies.append(dict(virtual_grid, combat=dict(op, opID='98000001-13')))
view.FetchGrid(logistics)
assert not view.ship_sel, 'do not carry the selection into a different operation'
checks.append('Home keeps its intended fleet member across live and virtual grids')
del view.ShipsChanged
namespace['crew_label'] = lambda crew: '#%s %s' % (crew['tag'], crew['name'])
crews[10] = dict(opID='other-op', tag='D12', name='different operation')
crews[dps] = dict(op, tag='D12', name='Test: DPS')
crews[logistics] = dict(op, tag='L12', name='Test: Logistics')
assert view.ShipCardCrewLabel(logistics, crews[logistics], dict(live_hull, squadTag='D12')) == '#D12 Test: DPS'
assert view.ShipCardCrewLabel(logistics, crews[logistics], dict(virtual_hull, squadTag='L12')) == '#L12 Test: Logistics'
assert view.ShipCardCrewLabel(logistics, crews[logistics], dict(virtual_hull, squadTag='S12')) == '#S12'
assert view.ShipCardCrewLabel(1, {'name': 'Hired crew'}, live_hull) == '#1 Hired crew'
checks.append('shared fleet grids label each ship with its own operation and squad')

moon = Obj(id=7011)
crews[dps]['systemID'] = system.id
polled, sent, chrome = [], [], []


def fetch_grid(command, request):
    assert command == 'GetGrid'
    polled.append(request['serial'])
    return replies.pop(0)


namespace.update(remote=fetch_grid, GRID_POLL_MS=2000, POLL_MS=4000, CELESTIALS=('moon',),
                 COMBAT_TARGETS={}, GRID_ITEMS=('ship',), say=lambda _: None,
                 is_combat=lambda crew: bool(crew and crew.get('opID')),
                 blue=Obj(pyos=Obj(synchro=Obj(SleepWallclock=lambda _: setattr(view, 'running', False)))))
view.layer.ShowChrome = lambda: chrome.append(view.ship_mode)
view.Shift = lambda: False
view.dragged = view.closing = False
view.PickAt = lambda: (0, 0, 1, ('moon', system.id, moon.id))
owner.ship_order = lambda *args: sent.append(args)


def arm(mode):
    view.grid_want = {}
    view.grid_feed = {serial: {'data': live_grid, 'asked': -10} for serial in (dps, logistics)}
    view.ship_sel = {hull_id: dps}
    view.ship_mode = None
    view.SetShipMode(mode)
    assert view.ship_mode == mode


def tick():
    view.running = True
    view.GridLoop()


for mode in ('warp', 'align'):
    arm(mode)
    past = len(polled)
    replies.append(live_grid)
    tick()
    assert polled[past:] == [dps], 'zoomed-out armed order must still poll only its source'
    assert not replies and set(view.grid_feed) == {dps}
    assert view.SelectedShips() == [(dps, live_hull)]
    assert not view.OrderAt(('moon', outside.id, moon.id), mode), 'cannot order into another system'
    view.Click()
    assert sent[-1] == (dps, [hull_id], mode, moon.id, None, None, False)
    assert view.ship_mode is None
    tick()
    assert not view.grid_feed and polled[past:] == [dps]
assert len(sent) == 2
arm('warp')
view.SetShipMode('warp')
past = len(polled)
tick()
assert not view.grid_feed and polled[past:] == [], 'cancelled warp must not pin its source feed'
checks.append('Warp and Align retain exactly one live source and dispatch the selected hull to its system celestial')

for fresh, retained in ((dict(live_grid, entities=[]), {}), (virtual_grid, {character_id: dps})):
    arm('warp')
    replies.append(fresh)
    tick()
    assert not replies
    assert view.ship_sel == retained and view.ship_mode is None and chrome[-1] is None
    assert not view.OrderAt(('moon', system.id, moon.id), 'warp')
    if retained:
        assert view.IssueShips('home')
        assert calls[-1] == ('MemberOrder', {'serial': dps, 'order': 'home', 'characterIDs': [character_id]})
checks.append('fresh missing or virtual source clears the armed banner, with virtual Home preserved')

arm('align')
gone = crews.pop(dps)
past = len(polled)
tick()
assert not view.ship_sel and view.ship_mode is None and chrome[-1] is None
assert not view.grid_feed and polled[past:] == []
crews[dps] = gone
checks.append('removed source crew clears the armed banner and is never polled')
print(json.dumps(checks))
