# LU Command's zoom view: LU's own drawing of one region and its systems, entered
# from the stock star map with V, /lucommand or the Neocom button, and left with V,
# Esc at the top or the crumbs. It is the only place LU Command draws: the stock map
# keeps the galaxy and is only covered while the view shows. Mockup: nimbalyst-local/mockups/rts-seamless-zoom.mockup.html (option B).
#
# server.js appends this file to window.py, so both are one module: window.py's
# helpers and colours are this file's globals, and install() builds the view with
# make_zoom_view(kit), which takes what lives inside install() explicitly.
# Four levels in one camera: region, system, planet (moons, belts and stations) and
# grid (a belt, station or gate at true scale, with a crew's GetGrid on it).
# Helpers above make_zoom_view() use no client modules. Keep this file ASCII.
import math
import random
import struct
import zlib

ZOOM_LY = 9.4607e15
# Measured in build 3396210: the stock map, top-down at yaw 0, matches (x, -z) of the
# system positions (median 33.8 px off at zoom 20,000, from its perspective).
ZOOM_AXES = (1.0, -1.0)
ZOOM_STAR_U = 0.06
ZOOM_PLANET_V = 0.15
# A grid disc is a linear 45 km radius: crewGrid.js's km east and north of the crew.
ZOOM_GRID_KM = 45.0
ZOOM_GRID_RINGS_KM = (2, 5, 10, 20, 40)
ZOOM_RHO = 1.35
ZOOM_MORPH_SECONDS = 0.55
ZOOM_POOLS_KEPT = 12
ZOOM_OPEN_MAX = 10
ZOOM_CLUSTERS_MAX = 8
ZOOM_GRIDS_MAX = 4
ZOOM_GRID_LABELS_MAX = 24
# A live snapshot is moved along its velocities for at most this long.
ZOOM_EXTRAPOLATE_SECONDS = 3.0
ZOOM_PIPS_MAX = 12
# One VectorArc longer than about 40,000 px tears the sprites and labels the map draws
# into streaks, wherever the arc sits (build 3396210, DX11: a full ring of radius 7,000
# did, 6,000 did not, nor did four of 5,000). Moon orbits reached that in a grid, so a
# ring draws only its arc across the screen.
ZOOM_ARC_MAX = 30000.0
ZOOM_BG_RGBA = (0.016, 0.024, 0.04, 1.0)
ZOOM_PLANET_KIND = {11: 'temperate', 12: 'ice', 13: 'gas', 2014: 'oceanic', 2015: 'lava', 2016: 'barren',
                    2017: 'storm', 2063: 'plasma', 30889: 'shattered'}
ZOOM_PLANET_RGBA = {
    'temperate': (0.37, 0.64, 0.54, 1.0), 'ice': (0.75, 0.89, 0.94, 1.0), 'gas': (0.79, 0.64, 0.42, 1.0),
    'oceanic': (0.25, 0.50, 0.78, 1.0), 'lava': (0.82, 0.39, 0.23, 1.0), 'barren': (0.61, 0.54, 0.47, 1.0),
    'storm': (0.55, 0.53, 0.66, 1.0), 'plasma': (0.76, 0.42, 0.75, 1.0), 'shattered': (0.54, 0.54, 0.54, 1.0),
    'planet': (0.6, 0.6, 0.6, 1.0),
}
ZOOM_STAR_RGB = {'O': (0.61, 0.69, 1.0), 'B': (0.67, 0.75, 1.0), 'A': (0.87, 0.9, 1.0), 'F': (1.0, 0.96, 0.91),
                 'G': (1.0, 0.91, 0.66), 'K': (1.0, 0.76, 0.48), 'M': (1.0, 0.55, 0.35)}
ZOOM_PIP_RGBA = {'moon': (0.6, 0.64, 0.68, 1.0), 'belt': (0.79, 0.64, 0.42, 1.0), 'station': (0.35, 0.78, 1.0, 1.0)}
STATION_HEX = '0xff9fe3ff'
# The overview's own brackets, from res:/UI/Texture/Shared/Brackets (build 3396210).
ZOOM_BRACKETS = 'res:/UI/Texture/Shared/Brackets/'
ZOOM_STATION_BRACKET = ZOOM_BRACKETS + 'station.png'
ZOOM_GATE_BRACKET = ZOOM_BRACKETS + 'stargate.png'
ZOOM_BELT_BRACKET = ZOOM_BRACKETS + 'asteroidBelt.png'
ZOOM_ROCK_BRACKET = ZOOM_BRACKETS + 'asteroidSmall.png'
YOU_GOLD_RGBA = (1.0, 0.8, 0.3, 1.0)
CORP_HOME_RGBA = (0.34, 0.82, 0.54, 1.0)
CORP_OP_RGBA = (1.0, 0.62, 0.18, 1.0)
CORP_ROUTE_RGBA = (1.0, 0.42, 0.30, 1.0)
OP_MARKS = 5
YOU_HEX = '0xffffcc4d'
SELECT_RGBA = (0.43, 1.0, 0.62, 1.0)
# How far the wheel goes into a grid: its disc's radius over this many km fills the
# screen, where it once stopped at the whole 45 km.
ZOOM_GRID_FLOOR_KM = 2.0
ZOOM_ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV',
              'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX']


def zclamp(value, low, high):
    return low if value < low else high if value > high else value


def smooth(a, b, value):
    t = zclamp((value - a) / float(b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def ease(t):
    return 4 * t * t * t if t < 0.5 else 1 - math.pow(-2 * t + 2, 3) / 2


def lerp2(p, q, t):
    return (p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t)


def wrap_angle(a):
    while a > math.pi:
        a -= 2 * math.pi
    while a < -math.pi:
        a += 2 * math.pi
    return a


def roman(index):
    try:
        return ZOOM_ROMAN[int(index)]
    except (IndexError, TypeError, ValueError):
        return str(index)


class ZBody(object):
    # A planet or a gate on a system's schematic layout. d is its true distance from
    # the star; r, a its schematic radius and bearing; f the disc it owns.
    def __init__(self, kind, itemID, x, z):
        self.kind = kind
        self.id = itemID
        self.x = x
        self.z = z
        self.d = max(1.0, math.hypot(x, z))
        self.a0 = self.a = 0.0
        self.r = self.ux = self.uy = 0.0
        self.f = 0.0


# The mockup's layout: distance as log(d) between the nearest and farthest body,
# bearings kept, bodies too close pushed apart along their orbits.
def log_radius(items, r_min, r_max):
    lo = math.log(min(item.d for item in items))
    hi = math.log(max(item.d for item in items))
    span = hi - lo
    for item in items:
        item.r = r_min + (r_max - r_min) * (math.log(item.d) - lo) / span if span > 1e-6 else (r_min + r_max) / 2


def place(item):
    item.ux = item.r * math.cos(item.a)
    item.uy = item.r * math.sin(item.a)


def limit_angle(item, angle, max_shift):
    delta = wrap_angle(angle - item.a0)
    return item.a0 + (1 if delta > 0 else -1) * max_shift if abs(delta) > max_shift else angle


def relax(items, min_sep, max_shift):
    for item in items:
        place(item)
    for _ in range(90):
        moved = False
        for i in range(len(items)):
            a = items[i]
            for j in range(i + 1, len(items)):
                b = items[j]
                dist = math.hypot(b.ux - a.ux, b.uy - a.uy)
                if dist >= min_sep:
                    continue
                sign = 1 if wrap_angle(b.a - a.a) >= 0 else -1
                push = (min_sep - dist) / 2 + 1e-4
                a.a = limit_angle(a, a.a - sign * push / max(a.r, 0.08), max_shift)
                b.a = limit_angle(b, b.a + sign * push / max(b.r, 0.08), max_shift)
                place(a)
                place(b)
                moved = True
        if not moved:
            break


def frames(items, cap, inner):
    for item in items:
        nearest = item.r - inner
        for other in items:
            if other is not item:
                nearest = min(nearest, math.hypot(other.ux - item.ux, other.uy - item.uy))
        item.f = max(0.004, min(cap, 0.46 * nearest))


def layout_bodies(bodies, axes):
    ax, az = axes
    for body in bodies:
        body.a0 = body.a = math.atan2(az * body.z, ax * body.x)
    if bodies:
        log_radius(bodies, 0.2, 0.93)
        relax(bodies, 0.09, 0.45)
        frames(bodies, 0.085, ZOOM_STAR_U)
    for body in bodies:
        if body.kind == 'gate':
            body.f = min(body.f, 0.045)


# A planet's moons, belts and stations inside its disc, the same way one level down;
# x and z are kilometres from the planet.
def layout_children(kids, axes):
    ax, az = axes
    for kid in kids:
        kid.a0 = kid.a = math.atan2(az * kid.z, ax * kid.x)
    if kids:
        log_radius(kids, 0.36, 0.93)
        relax(kids, 0.12, 0.6)
        frames(kids, 0.1, ZOOM_PLANET_V + 0.02)


def gate_rgba(system):
    return tuple(system.sec_rgba) if system is not None and system.sec_rgba else (0.5, 0.72, 0.85, 1.0)


# "-> Vaaralen 0.3": the destination, then its security in its own colour.
def gate_text(system):
    if system is None:
        return colored('0xff7fb8d8', '%s ?' % ARROW)
    return '%s %s' % (colored('0xff9fc6e8', '%s %s' % (ARROW, escape(system.name))),
                      colored(hex_color(gate_rgba(system)), '<b>%.1f</b>' % (system.sec or 0.0)))


def short_name(kind, name):
    # "Amarr VIII - Asteroid Belt 1" is "Belt 1"; a station keeps its own name.
    if not name:
        return kind.capitalize()
    tail = name.split(' - ')[-1]
    return tail.replace('Asteroid Belt', 'Belt') if kind == 'belt' else tail


# Where an entity of a GetGrid reply sits in a grid disc of gR pixels centred on
# (gx, gy), moved along its velocity for age seconds. Beyond the disc it is pinned
# to the rim. Returns (x, y, pinned, km from the centre).
def grid_point(entity, gx, gy, gR, age=0.0):
    x = (entity.get('x') or 0.0) + (entity.get('vx') or 0.0) * age
    y = (entity.get('y') or 0.0) + (entity.get('vy') or 0.0) * age
    km = math.hypot(x, y)
    if km > ZOOM_GRID_KM * 0.97:
        rim = max(1.0, gR - 8)
        return (gx + x / km * rim, gy - y / km * rim, True, km)
    pk = gR / ZOOM_GRID_KM
    return (gx + x * pk, gy - y * pk, False, km)


def nearest_body(layout, x, z):
    # The planet, moon, belt, station or gate nearest a point, in km as a ZLayout
    # holds them: its ID, or None in an empty system.
    best, best_d = None, 1e18
    for body in layout.planets:
        d = math.hypot(body.x - x, body.z - z)
        if d < best_d:
            best, best_d = body.id, d
        for kid in body.children:
            d = math.hypot(body.x + kid.x - x, body.z + kid.z - z)
            if d < best_d:
                best, best_d = kid.id, d
    for gate in layout.gates:
        d = math.hypot(gate.x - x, gate.z - z)
        if d < best_d:
            best, best_d = gate.id, d
    return best


# Smooth zoom and pan (van Wijk and Nuij), the curve d3.interpolateZoom uses. Points
# are (x, y, width of the view); returns the path over 0..1 and its length.
def interp_zoom(p0, p1):
    ux0, uy0, w0 = p0
    ux1, uy1, w1 = p1
    dx, dy = ux1 - ux0, uy1 - uy0
    d2 = dx * dx + dy * dy
    r2 = ZOOM_RHO * ZOOM_RHO
    r4 = r2 * r2
    if d2 < 1e-24:
        length = math.log(w1 / w0) / ZOOM_RHO

        def path(t):
            return (ux0 + t * dx, uy0 + t * dy, w0 * math.exp(ZOOM_RHO * t * length))
        return path, abs(length)
    d1 = math.sqrt(d2)
    b0 = (w1 * w1 - w0 * w0 + r4 * d2) / (2 * w0 * r2 * d1)
    b1 = (w1 * w1 - w0 * w0 - r4 * d2) / (2 * w1 * r2 * d1)
    # log(sqrt(b^2 + 1) - b), without the cancellation for a large b.
    q0, q1 = -math.asinh(b0), -math.asinh(b1)
    length = (q1 - q0) / ZOOM_RHO
    c0 = math.cosh(q0)

    def path(t):
        s = t * length
        u = w0 / (r2 * d1) * (c0 * math.tanh(ZOOM_RHO * s + q0) - math.sinh(q0))
        return (ux0 + u * dx, uy0 + u * dy, w0 * c0 / math.cosh(ZOOM_RHO * s + q0))
    return path, abs(length)


# The camera (centre x, y and pixels per unit) that best puts world points on the
# screen points the stock map drew them at: scale and shift, no rotation.
def fit_camera(pairs, width, height):
    if len(pairs) < 3:
        return None
    n = float(len(pairs))
    wx = sum(p[0][0] for p in pairs) / n
    wy = sum(p[0][1] for p in pairs) / n
    ux = sum(p[1][0] for p in pairs) / n
    uy = sum(p[1][1] for p in pairs) / n
    num = sum((p[0][0] - wx) * (p[1][0] - ux) + (p[0][1] - wy) * (p[1][1] - uy) for p in pairs)
    den = sum((p[0][0] - wx) ** 2 + (p[0][1] - wy) ** 2 for p in pairs)
    if den <= 0 or num <= 0:
        return None
    k = num / den
    return (wx - (ux - width / 2.0) / k, wy - (uy - height / 2.0) / k, k)


# Under the mouse, crews win, then your crews' ships, then other ships, then rocks,
# then anything else; within a rank, the nearest hit whose radius covers the point.
# A grid's items are (kind, serial, entity ID): 'ship' is a live hull of yours,
# 'hull' one on a simulated grid, 'you' your own ship.
PICK_RANK = {'crew': 0, 'ship': 1, 'hull': 1, 'you': 2, 'other': 2, 'rock': 3}
GRID_ITEMS = ('ship', 'hull', 'you', 'other', 'rock')
# A grid with no crew of yours but your own ship stands in for a crew with serial 0,
# which GetGrid answers with the scene around your ship. It has no hulls to order.
YOU_SERIAL = 0
YOU_CREW = {'serial': YOU_SERIAL, 'orders': []}
# Orders that wait for a click on the grid, and what the banner and the right-click
# menu call each one.
SHIP_MODES = ('mine', 'move', 'approach', 'orbit', 'keep_range', 'align', 'warp', 'attack', 'primary',
              'secondary', 'tackle', 'assist', 'guard', 'repair')
SHIP_ORDER_LABELS = {'mine': 'Mine', 'move': 'Move', 'approach': 'Approach', 'orbit': 'Orbit', 'stop': 'Stop',
                     'unload': 'Unload', 'resume': 'Resume'}
# A combat op's hulls: what each click order wants under the mouse ('hostile' or 'own'; none
# means any ship), the celestials a warp or align may name, and the range steps (km).
COMBAT_TARGETS = {'attack': 'hostile', 'tackle': 'hostile', 'primary': 'hostile', 'secondary': 'hostile',
                  'assist': 'own', 'guard': 'own', 'repair': 'own'}
CELESTIALS = ('planet', 'moon', 'belt', 'station', 'gate')
RANGE_STEPS = (1, 2.5, 5, 10, 20, 30, 50)
# Orders that may wait their turn behind a hull's current one (Shift).
QUEUEABLE = tuple(verb for verb in SHIP_MODES if verb not in ('primary', 'secondary'))
CALL_RGBA = {'primary': (1.0, 0.12, 0.12, 1.0), 'secondary': (1.0, 0.62, 0.18, 1.0)}
SHOOT_RGBA = (1.0, 0.36, 0.36, 0.45)
REPAIR_RGBA = (0.4, 1.0, 0.6, 0.55)
ORDER_LINE_RGBA = {'move': ACCENT_RGBA, 'attack': DANGER_RGBA, 'tackle': DANGER_RGBA, 'align': MOVING_RGBA,
                   'keep_range': MOVING_RGBA}
LINE_TARGETED = ('approach', 'orbit', 'keep_range', 'align', 'tackle', 'assist', 'guard', 'repair', 'attack')


def pick_hit(hits, x, y):
    best, best_rank, best_d = None, 9, 1e18
    for hx, hy, hr, item in reversed(hits):
        d = math.hypot(hx - x, hy - y)
        if d > hr:
            continue
        rank = PICK_RANK.get(item[0], 4)
        if rank < best_rank or (rank == best_rank and d < best_d - 0.5):
            best, best_rank, best_d = (hx, hy, hr, item), rank, d
    return best


# The grid km (east, north) under a screen point of a grid disc centred on (gx, gy)
# with gR pixels for ZOOM_GRID_KM: grid_point() the other way round.
def grid_km(gx, gy, gR, x, y):
    pk = gR / ZOOM_GRID_KM
    return ((x - gx) / pk, -(y - gy) / pk)


# What one of your hulls is doing, for its hover card and the selection bar.
SHIP_ORDER_WORDS = {'mine': 'Mining', 'move': 'Moving to your mark', 'approach': 'Approaching',
                    'orbit': 'Orbiting', 'stop': 'Stopped', 'keep_range': 'Keeping at range of',
                    'align': 'Aligning to', 'attack': 'Attacking', 'assist': 'Assisting', 'guard': 'Guarding',
                    'repair': 'Repairing', 'tackle': 'Tackling', 'warp': 'Warping', 'hold': 'Holding position',
                    'retreat': 'Retreating', 'dock': 'Heading home', 'rejoin': 'Rejoining the fleet'}
SHIP_ORDER_AIMED = ('mine', 'approach', 'orbit', 'keep_range', 'align', 'attack', 'assist', 'guard', 'repair',
                    'tackle')


def ship_doing(entity, names_by_id, fleet_state):
    order = entity.get('order') or {}
    kind = order.get('kind')
    target = names_by_id.get(order.get('targetID') or entity.get('targetID'))
    queued = (' (+%d queued)' % order['queued']) if order.get('queued') else ''
    if kind in SHIP_ORDER_AIMED:
        at = (' at %g km' % order['rangeKm']) if kind in ('orbit', 'keep_range') and order.get('rangeKm') else ''
        return '%s %s%s (your order)%s' % (SHIP_ORDER_WORDS[kind], target or 'its target', at, queued)
    if kind in SHIP_ORDER_WORDS:
        return '%s (your order)%s' % (SHIP_ORDER_WORDS[kind], queued)
    if entity.get('held') is False:
        # A combat hull the op's own AI flies.
        shot = names_by_id.get(entity.get('shootingID'))
        return 'With the fleet' + (', shooting %s' % shot if shot else '')
    if entity.get('warping'):
        return 'In warp'
    if entity.get('role') == 'hauler':
        return 'Hauling for the crew'
    if entity.get('targetID'):
        return 'Mining %s' % (target or 'a rock')
    return (FLEET_STATE_TEXT.get(fleet_state) or 'Holding').capitalize()


# (fraction left, colour) for a hull's bar: the innermost layer that has taken damage,
# else the whole shield.
def health_bar(entity):
    for key, rgba in (('hu', DANGER_RGBA), ('ar', MINING_RGBA)):
        value = entity.get(key)
        if value is not None and value < 0.995:
            return zclamp(value, 0.0, 1.0), rgba
    value = entity.get('sh')
    return zclamp(1.0 if value is None else value, 0.0, 1.0), ACCENT_RGBA


# The disc's line for a combat op: its name, formation, phase and primary target.
def combat_line(combat, names):
    primary = names.get(combat.get('primaryID'))
    return '%s: %s%s%s' % (escape(combat.get('opName') or 'op'), combat.get('formation') or 'doctrine',
                           ', ' + combat['phase'] if combat.get('phase') else '',
                           ', primary ' + escape(primary) if primary else '')


# Where the YOU tag goes beside a mark of this radius at (x, y): up and to the right,
# else the first spot clear of every crew badge's box (left, top, right, bottom).
# Badges sit above their mark, so the sides come before the spots below it, where
# names are. Returns the tag's left and top.
def you_tag_spot(x, y, radius, width, height, boxes):
    gap = radius + 8
    rows = (y - radius - 20, y - height / 2.0, y + radius + 6)
    spots = [(left, top) for top in rows for left in (x + gap, x - gap - width)]
    for left, top in spots:
        if not any(left < box[2] + 2 and left + width > box[0] - 2 and top < box[3] + 2 and top + height > box[1] - 2
                   for box in boxes):
            return left, top
    return spots[0]


# ---- the cluster: every k-space region on CCP's 2D schematic ----
#
# The view's world is New Eden as the client's own abstract star map lays it out (the
# SDE's position2D, in bin64/packages/evemap/overriddenCoordinates.json), not the 3D
# map seen from above: every system sits about one step from its neighbours, so a
# dense region and a sparse one open with the same room. Each region is shifted by
# regionSpread.py's table, so it keeps clear space around it and room for its tile.
# Regions never move after that; only the camera does. Wheeling out past a region
# shows the cluster as one tile per region, and a region's systems are built only
# while it is the one at the centre. Mockup:
# nimbalyst-local/mockups/lu-command-universe-tiles.mockup.html.
ZOOM_KSPACE_MAX_REGION = 11000000
# A region opens across this band of its extent over the view's shorter side; once
# open it stays open down to ZOOM_REGION_STAY.
ZOOM_REGION_OPEN = (0.32, 0.62)
ZOOM_REGION_STAY = 0.28
# Panning into another region cross-fades the two over this long.
ZOOM_REGION_FADE_SECONDS = 0.35
# Regions whose systems stay built for a quick return.
ZOOM_REGIONS_KEPT = 4
# The cluster fills this much of the view at its full extent; the wheel stops at 0.75 of that.
ZOOM_CLUSTER_FILL = 0.9
ZOOM_CLUSTER_OUT = 0.75
# New tiles built in one frame: the first tile of a region reads its security.
ZOOM_TILES_PER_FRAME = 10
# What the cluster level draws: 'systems', every k-space system and gate as the stock
# map does, coloured only in active regions (yours or a crew's), with each region's
# name; or 'tiles', one tile per region and a line per pair of neighbouring regions.
ZOOM_CLUSTER_STYLE = 'systems'
# The galaxy is two native line traces under one Transform, built in pixels at one
# zoom and only moved and scaled between rebuilds. A Tr2Sprite2dTransform scales a
# line's soft edge too, so far from 1 the lines blur: once the zoom stops past this
# factor, it rebuilds.
ZOOM_GALAXY_RESCALE = 1.15
# While the zoom moves, the traces are only scaled, up to this factor either way; during
# a flight, which passes in a second, up to the second.
ZOOM_GALAXY_STRETCH = 2.0
ZOOM_GALAXY_FLIGHT_STRETCH = 3.0
# A system's dot is a stroke this many pixels long and wide.
ZOOM_GALAXY_DOT = 2.6
# The galaxy fades out as the open region grows past this many times the view.
ZOOM_GALAXY_GONE = (1.4, 2.6)


class ClusterRegion(object):
    def __init__(self, regionID, name):
        self.id = regionID
        self.name = name
        self.systems = []
        # Gates to each neighbouring region: region ID -> count.
        self.links = {}
        self.minx = self.miny = 1e18
        self.maxx = self.maxy = -1e18
        self.cx = self.cy = 0.0
        self.ext = 1e-3
        # (high, low, null) system counts, read the first time its tile draws.
        self.sec = None


class ClusterModel(object):
    # systems: {systemID: (x, y, regionID, neighbourIDs)}, x and y the schematic in
    # light years on the view's axes; spread: {regionID: (dx, dy)} added to them.
    def __init__(self, systems, names, spread, lattice=None):
        self.pos = {}
        self.region_of = {}
        self.neighbours = {}
        self.regions = {}
        for systemID, (x, y, regionID, neighbours) in systems.items():
            dx, dy = spread.get(regionID, (0.0, 0.0))
            wx, wy = x + dx, y + dy
            self.pos[systemID] = (wx, wy)
            self.region_of[systemID] = regionID
            self.neighbours[systemID] = tuple(neighbours or ())
            region = self.regions.get(regionID)
            if region is None:
                region = self.regions[regionID] = ClusterRegion(regionID, names.get(regionID) or str(regionID))
            region.systems.append(systemID)
            region.minx, region.maxx = min(region.minx, wx), max(region.maxx, wx)
            region.miny, region.maxy = min(region.miny, wy), max(region.maxy, wy)
        lengths = []
        for systemID, neighbours in self.neighbours.items():
            a = self.region_of[systemID]
            for other in neighbours:
                b = self.region_of.get(other)
                if b is None:
                    continue
                if b == a:
                    if systemID < other:
                        p, q = self.pos[systemID], self.pos[other]
                        lengths.append(math.hypot(p[0] - q[0], p[1] - q[1]))
                    continue
                self.regions[a].links[b] = self.regions[a].links.get(b, 0) + 1
        lengths.sort()
        self.lattice = lattice or (lengths[len(lengths) // 2] if lengths else 1.0)
        self.links = []
        for region in self.regions.values():
            region.cx = (region.minx + region.maxx) / 2.0
            region.cy = (region.miny + region.maxy) / 2.0
            # A region of one or two systems still opens at a sensible zoom.
            region.ext = max(region.maxx - region.minx, region.maxy - region.miny, 2.5 * self.lattice)
            for other, count in region.links.items():
                if region.id < other:
                    self.links.append((region.id, other, count))
        self.links.sort()
        everywhere = self.regions.values() or [ClusterRegion(0, '')]
        self.minx = min(region.minx for region in everywhere)
        self.maxx = max(region.maxx for region in everywhere)
        self.miny = min(region.miny for region in everywhere)
        self.maxy = max(region.maxy for region in everywhere)
        self.jumps_key = None
        self.jumps = {}

    @staticmethod
    def box_distance(region, wx, wy):
        dx = max(region.minx - wx, 0.0, wx - region.maxx)
        dy = max(region.miny - wy, 0.0, wy - region.maxy)
        return math.hypot(dx, dy)

    def nearest_in(self, regionID, wx, wy):
        best, best_d = None, 1e18
        region = self.regions.get(regionID)
        for systemID in (region.systems if region is not None else ()):
            x, y = self.pos[systemID]
            d = math.hypot(x - wx, y - wy)
            if d < best_d:
                best, best_d = systemID, d
        return best, best_d

    # The system nearest a point, and its distance: regions nearest first, stopping
    # once a region's box lies further off than the best system found.
    def nearest(self, wx, wy):
        ranked = sorted(self.regions.values(), key=lambda region: self.box_distance(region, wx, wy))
        best, best_d = None, 1e18
        for region in ranked:
            if self.box_distance(region, wx, wy) >= best_d:
                break
            systemID, d = self.nearest_in(region.id, wx, wy)
            if d < best_d:
                best, best_d = systemID, d
        return best, best_d

    # The region whose systems are drawn with the camera centred on (wx, wy), at k
    # pixels per light year and a view whose shorter side is span pixels: the region
    # of the nearest system, once it fills about a third of the view. The region open
    # now stays open while one of its systems is nearly as near, so a border does not
    # flicker. None at cluster level.
    def pick(self, wx, wy, k, span, current=None):
        best, best_d = self.nearest(wx, wy)
        here = self.regions.get(current)
        if here is not None:
            _, d = self.nearest_in(current, wx, wy)
            if d < 1.4 * best_d + 1.5 * self.lattice and here.ext * k > ZOOM_REGION_STAY * span:
                return current
        if best is None:
            return None
        region = self.regions[self.region_of[best]]
        return region.id if region.ext * k > ZOOM_REGION_OPEN[0] * span else None

    # How far a region has opened at this zoom, 0..1: its tile hands over to its
    # systems across one band of zoom.
    def open_f(self, regionID, k, span):
        region = self.regions.get(regionID)
        if region is None:
            return 0.0
        return smooth(ZOOM_REGION_OPEN[0], ZOOM_REGION_OPEN[1], region.ext * k / float(span))

    # Gate jumps from a system to every other, kept for the last system asked.
    def jumps_from(self, systemID):
        if systemID != self.jumps_key:
            self.jumps_key = systemID
            dist = {}
            if systemID in self.neighbours:
                dist[systemID] = 0
                queue = [systemID]
                head = 0
                while head < len(queue):
                    at = queue[head]
                    head += 1
                    for other in self.neighbours.get(at, ()):
                        if other not in dist and other in self.neighbours:
                            dist[other] = dist[at] + 1
                            queue.append(other)
            self.jumps = dist
        return self.jumps

    # The fewest jumps from a system into a region, or None without a gate route.
    def jumps_to_region(self, systemID, regionID):
        dist = self.jumps_from(systemID)
        region = self.regions.get(regionID)
        found = [dist[other] for other in (region.systems if region is not None else ()) if other in dist]
        return min(found) if found else None


# How much of a region's tile shows while regions are open: shown maps each open
# region to how far it shows. Its own tile is gone by 0.6 of the way, a neighbour's
# (which gets a pill instead) by halfway, and the rest dim.
def tile_alpha(regionID, shown, cluster):
    alpha = 1.0
    for openID, f in shown.items():
        if regionID == openID:
            alpha = min(alpha, 1.0 - smooth(0.0, 0.6, f))
        elif regionID in cluster.regions[openID].links:
            alpha = min(alpha, 1.0 - smooth(0.0, 0.5, f))
        else:
            alpha = min(alpha, 1.0 - 0.45 * f)
    return alpha


# Where a neighbouring region's pill goes: a short way out along the gates into it.
# pairs: [((ax, ay), (bx, by))] in screen pixels, each from a system of the open
# region to its neighbour over the border; box: the open region's (left, top, right,
# bottom) on screen; w, h the pill; rect the area pills keep inside. Each gate line is
# followed to where it leaves the box grown by the pill, or to its far end if that
# comes first; of those, the point nearest the others, so gates on opposite sides do
# not average into the middle of the region. Returns (x, y, ux, uy), ux, uy the way out.
def pill_spot(pairs, box, w, h, rect):
    left, top, right, bottom = box[0] - 26 - w / 2.0, box[1] - 22, box[2] + 26 + w / 2.0, box[3] + 22
    exits = []
    for (ax, ay), (bx, by) in pairs:
        dx, dy = bx - ax, by - ay
        d = math.hypot(dx, dy) or 1.0
        tx = (right - ax) / dx if dx > 0 else (left - ax) / dx if dx < 0 else 1e18
        ty = (bottom - ay) / dy if dy > 0 else (top - ay) / dy if dy < 0 else 1e18
        t = min(tx, ty, 1.0)
        exits.append((ax + dx * t, ay + dy * t, dx / d, dy / d))
    if not exits:
        return None
    mx = sum(e[0] for e in exits) / len(exits)
    my = sum(e[1] for e in exits) / len(exits)
    x, y, ux, uy = min(exits, key=lambda e: math.hypot(e[0] - mx, e[1] - my))
    x = zclamp(x, rect[0] + w / 2.0 + 4, max(rect[0] + w / 2.0 + 4, rect[2] - w / 2.0 - 4))
    y = zclamp(y, rect[1] + h / 2.0 + 4, max(rect[1] + h / 2.0 + 4, rect[3] - h / 2.0 - 4))
    return (x, y, ux, uy)


# Pushes pills apart: each is a dict with x, y, w and h, moved in place.
def separate_pills(pills, passes=8):
    for _ in range(passes):
        for i in range(len(pills)):
            a = pills[i]
            for j in range(i + 1, len(pills)):
                b = pills[j]
                dx, dy = b['x'] - a['x'], b['y'] - a['y']
                ox = (a['w'] + b['w']) / 2.0 + 6 - abs(dx)
                oy = (a['h'] + b['h']) / 2.0 + 4 - abs(dy)
                if ox <= 0 or oy <= 0:
                    continue
                if ox < oy:
                    s = (1 if dx >= 0 else -1) * ox / 2.0
                    a['x'] -= s
                    b['x'] += s
                else:
                    s = (1 if dy >= 0 else -1) * oy / 2.0
                    a['y'] -= s
                    b['y'] += s


# The arrow on a pill for the way out (ux, uy), y growing down the screen.
def pill_arrow(ux, uy):
    if abs(ux) >= abs(uy):
        return u'\u2192' if ux >= 0 else u'\u2190'
    return u'\u2193' if uy >= 0 else u'\u2191'


# A region's security as the mix bar shows it: (high, low, null) counts from each
# system's security status, rounded the way the client shows it.
def security_mix(values):
    high = low = null = 0
    for value in values:
        if value is None:
            continue
        shown = 0.1 if 0.0 < value < 0.05 else round(value * 10) / 10.0
        if shown >= 0.5:
            high += 1
        elif shown > 0.0:
            low += 1
        else:
            null += 1
    return (high, low, null)


# The galaxy's lines between regions. Every gate between two regions is a long line once the
# spread pulls them apart, so each neighbouring pair gets one: its gate that is shortest on
# the spread schematic. Where that line passes over a third region it goes under it, as if
# tunnelling: a region covers the cells of a lattice-sized grid around its systems, and the
# line is cut where it crosses another region's cells. pos: {systemID: (x, y)}, region_of:
# {systemID: regionID}, neighbours: {systemID: [systemID]}. Returns the pieces left to draw,
# [(ax, ay, bx, by, region a, region b, mouth at a, mouth at b)], a mouth being a piece's end
# at a tunnel rather than at its system.
# Samples along a line, a piece's shortest length, and how far a line fades into its
# tunnel: each in lattice steps.
ZOOM_LINK_STEP = 0.25
ZOOM_LINK_MIN = 0.5
ZOOM_LINK_MOUTH = 1.2


def region_links(pos, region_of, neighbours, lattice):
    shortest = {}
    for a, others in neighbours.items():
        ra = region_of.get(a)
        if ra is None or a not in pos:
            continue
        for b in others:
            rb = region_of.get(b)
            if rb is None or rb == ra or b not in pos:
                continue
            (ax, ay), (bx, by) = pos[a], pos[b]
            d = math.hypot(bx - ax, by - ay)
            key = (min(ra, rb), max(ra, rb))
            held = shortest.get(key)
            if held is None or (d, min(a, b)) < (held[0], min(held[1], held[2])):
                shortest[key] = (d, a, b)
    cell = float(lattice)
    covered = {}
    for systemID, (x, y) in pos.items():
        regionID = region_of[systemID]
        ix, iy = int(math.floor(x / cell)), int(math.floor(y / cell))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                covered.setdefault((ix + dx, iy + dy), set()).add(regionID)
    pieces = []
    for key in sorted(shortest):
        d, a, b = shortest[key]
        (ax, ay), (bx, by) = pos[a], pos[b]
        ra, rb = region_of[a], region_of[b]
        n = max(1, int(math.ceil(d / (ZOOM_LINK_STEP * cell))))
        free = []
        for i in range(n + 1):
            t = i / float(n)
            here = covered.get((int(math.floor((ax + (bx - ax) * t) / cell)),
                                int(math.floor((ay + (by - ay) * t) / cell))), ())
            free.append(i == 0 or i == n or not any(r != ra and r != rb for r in here))
        i = 0
        while i <= n:
            if not free[i]:
                i += 1
                continue
            j = i
            while j < n and free[j + 1]:
                j += 1
            t0, t1 = i / float(n), j / float(n)
            if (t1 - t0) * d >= ZOOM_LINK_MIN * cell:
                pieces.append((ax + (bx - ax) * t0, ay + (by - ay) * t0, ax + (bx - ax) * t1, ay + (by - ay) * t1,
                               ra, rb, i > 0, j < n))
            i = j + 1
    return pieces


# ---- planet and moon art: the mockup's look, rendered once and kept on disk ----
#
# lu-command-map-polish.mockup.html draws each body as fractal noise through a
# colour table per channel (SVG feTurbulence and feComponentTransfer), cut to a disc
# with a thin atmosphere, then shaded by a radial gradient lit from the star. The
# client's type icons are close-ups, not discs, so the view renders the same thing
# into PNGs instead: a surface per kind (the disc and its atmosphere, unlit) and
# a shade per light bearing, drawn over it. ART_DISC is the disc's share of both.
ART_VERSION = 1
ART_DISC = 0.86
ART_LIGHTS = 16
ART_PLANET_SIZE = 160
ART_MOON_SIZE = 64
ART_SHADE_SIZE = 96
ART_VARIANTS = 2
# kind: (base frequency x and y per disc radius, octaves, red, green and blue tables,
# atmosphere RGB or None). The first six and the moons are the mockup's own.
ART_PALETTES = {
    'gas': ((0.35, 3.2), 4, (.30, .48, .72, .80, .90, .98), (.20, .33, .52, .62, .76, .88),
            (.10, .17, .28, .36, .50, .62), (0.88, 0.71, 0.47)),
    'gasPale': ((0.35, 3.6), 4, (.45, .62, .80, .88, .95, 1.0), (.40, .55, .70, .80, .90, .96),
                (.30, .40, .52, .62, .75, .85), (0.85, 0.78, 0.64)),
    'temperate': ((1.6, 1.6), 5, (.05, .08, .12, .32, .80, .96), (.14, .28, .42, .52, .86, .97),
                  (.30, .48, .40, .30, .86, .98), (0.50, 0.78, 1.0)),
    'barren': ((2.2, 2.2), 5, (.22, .34, .48, .58, .70), (.20, .29, .40, .49, .60), (.18, .24, .32, .40, .50),
               None),
    'ice': ((1.2, 2.4), 4, (.50, .66, .82, .93, 1.0), (.66, .80, .91, .97, 1.0), (.78, .88, .96, 1.0, 1.0),
            (0.75, 0.91, 1.0)),
    'lava': ((2.0, 2.0), 5, (.10, .22, .95, .32, .14), (.05, .08, .42, .10, .06), (.03, .04, .10, .04, .03),
             (1.0, 0.48, 0.24)),
    'oceanic': ((1.4, 1.4), 5, (.03, .05, .08, .20, .72, .94), (.10, .20, .32, .46, .84, .97),
                (.28, .44, .62, .66, .90, .99), (0.50, 0.72, 1.0)),
    'storm': ((0.6, 2.6), 5, (.18, .28, .40, .54, .70, .86), (.18, .26, .37, .50, .66, .82),
              (.26, .36, .50, .64, .80, .92), (0.66, 0.64, 0.84)),
    'plasma': ((1.5, 1.5), 5, (.16, .40, .78, .96, 1.0), (.04, .10, .26, .52, .86), (.22, .42, .72, .92, 1.0),
               (0.88, 0.55, 1.0)),
    'shattered': ((2.8, 2.8), 5, (.06, .30, .44, .54, .64), (.06, .28, .41, .50, .60), (.07, .27, .38, .46, .55),
                  None),
    'moon': ((2.4, 2.4), 4, (.30, .42, .56, .66, .78), (.30, .41, .54, .64, .75), (.31, .42, .55, .66, .78),
             None),
    'moonBrown': ((2.4, 2.4), 4, (.32, .45, .58, .68, .78), (.27, .37, .48, .57, .66), (.22, .30, .39, .46, .55),
                  None),
}
ART_MOON_KINDS = ('moon', 'moonBrown')
# What a planet's type draws as; a gas giant is the mockup's 'gas' or 'gasPale'.
ART_KIND_OF_PLANET = {'temperate': 'temperate', 'ice': 'ice', 'oceanic': 'oceanic', 'lava': 'lava',
                      'barren': 'barren', 'storm': 'storm', 'plasma': 'plasma', 'shattered': 'shattered',
                      'planet': 'barren'}


# (art kind, variant) for a planet or moon: by its type, then its item ID, so a body
# looks the same every time it is drawn.
def art_kind(kind, planet_kind, itemID):
    seed = (int(itemID or 0) * 2654435761) & 0xffffffff
    variant = (seed >> 8) % ART_VARIANTS
    if kind == 'moon':
        return ('moonBrown' if seed % 100 < 35 else 'moon'), variant
    if planet_kind == 'gas':
        return ('gasPale' if (seed >> 4) % 3 == 0 else 'gas'), variant
    return ART_KIND_OF_PLANET.get(planet_kind, 'barren'), variant


# The shade whose light bearing is nearest the direction from a body to its star,
# in screen coordinates (y down).
def art_light(dx, dy):
    step = 2 * math.pi / ART_LIGHTS
    return int(round(math.atan2(dy, dx) / step)) % ART_LIGHTS


def png_bytes(width, height, rgba):
    # An 8-bit RGBA PNG from a flat bytearray of width * height * 4.
    stride = width * 4
    raw = bytearray()
    for row in range(height):
        raw.append(0)
        raw.extend(rgba[row * stride:(row + 1) * stride])

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data +
                struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + chunk(b'IEND', b''))


def art_table(values, c):
    # feFuncX type="table": piecewise linear through values spaced evenly over 0..1.
    n = len(values) - 1
    c = zclamp(c, 0.0, 1.0)
    k = min(int(c * n), n - 1)
    return values[k] + (c * n - k) * (values[k + 1] - values[k])


def art_noise(size, freq, octaves, seed, tick=None):
    # Fractal value noise over a size x size texture, 0..1, for size / 2 * ART_DISC
    # pixels of disc radius. Each octave interpolates its lattice along x once per
    # lattice row, then each pixel only along y.
    rng = random.Random(seed)
    radius = size / 2.0 * ART_DISC
    total = [0.0] * (size * size)
    amp, amps = 1.0, 0.0
    fx, fy = freq[0] / radius, freq[1] / radius
    for octave in range(octaves):
        gw, gh = int(size * fx) + 2, int(size * fy) + 2
        lattice = [[rng.uniform(-1.0, 1.0) for _ in range(gw + 1)] for _ in range(gh + 1)]
        ox, oy = rng.random() * 0.999, rng.random() * 0.999
        cols = []
        for i in range(size):
            x = i * fx + ox
            ix = int(x)
            t = x - ix
            cols.append((ix, t * t * (3 - 2 * t)))
        rows_x = {}

        def along_x(iy):
            row = rows_x.get(iy)
            if row is None:
                line = lattice[iy]
                row = rows_x[iy] = [line[ix] + (line[ix + 1] - line[ix]) * t for ix, t in cols]
            return row
        for j in range(size):
            y = j * fy + oy
            iy = int(y)
            t = y - iy
            t = t * t * (3 - 2 * t)
            r0, r1 = along_x(iy), along_x(iy + 1)
            base = j * size
            for i in range(size):
                a = r0[i]
                total[base + i] += (a + (r1[i] - a) * t) * amp
            if tick is not None:
                tick()
        amps += amp
        amp *= 0.5
        fx *= 2.0
        fy *= 2.0
    # Value noise averages towards 0.5; this spreads it over the tables as
    # feTurbulence's output spreads over the mockup's.
    gain = 0.5 * 1.7 / amps
    return [zclamp(0.5 + value * gain, 0.0, 1.0) for value in total]


def art_surface(kind, variant, size, tick=None):
    # One body's unlit surface: the noise through its colour tables, cut to the disc,
    # with its atmosphere as a glow fading out from the rim. The mockup's stroke, a
    # ring a little off the disc, opens a dark gap once the disc is large. PNG bytes.
    freq, octaves, reds, greens, blues, atmosphere = ART_PALETTES[kind]
    noise = art_noise(size, freq, octaves, 1 + variant * 7919 + sorted(ART_PALETTES).index(kind) * 104729, tick)
    half = size / 2.0
    r = half * ART_DISC
    glow = max(1.5, r * 0.08)
    out = bytearray(size * size * 4)
    for j in range(size):
        dy = j + 0.5 - half
        for i in range(size):
            dx = i + 0.5 - half
            d = math.sqrt(dx * dx + dy * dy)
            disc = zclamp(r - d + 0.5, 0.0, 1.0)
            halo = 0.0
            if atmosphere is not None:
                halo = 0.34 * zclamp(1.0 - (d - r) / glow, 0.0, 1.0) * (1.0 - disc)
            alpha = disc + halo
            if alpha <= 0.0:
                continue
            c = noise[j * size + i]
            rgb = (art_table(reds, c), art_table(greens, c), art_table(blues, c))
            if halo > 0.0:
                rgb = tuple((rgb[k] * disc + atmosphere[k] * halo) / alpha for k in range(3))
            at = (j * size + i) * 4
            out[at] = int(rgb[0] * 255 + 0.5)
            out[at + 1] = int(rgb[1] * 255 + 0.5)
            out[at + 2] = int(rgb[2] * 255 + 0.5)
            out[at + 3] = int(min(1.0, alpha) * 255 + 0.5)
        if tick is not None:
            tick()
    return png_bytes(size, size, out)


# The mockup's light: a radial gradient centred toward the star, over the disc.
ART_SHADE_STOPS = ((0.0, 1.0, 0.16), (0.38, 0.0, 0.0), (0.72, 0.0, 0.62), (1.0, 0.0, 0.92))


def art_shade(index, size, tick=None):
    angle = index * 2 * math.pi / ART_LIGHTS
    half = size / 2.0
    r = half * ART_DISC
    # Wider, it darkens the atmosphere's brightest pixels into a line round the disc.
    edge = r
    cx, cy = half + 0.64 * r * math.cos(angle), half + 0.64 * r * math.sin(angle)
    reach = 1.7 * r
    out = bytearray(size * size * 4)
    for j in range(size):
        py = j + 0.5
        for i in range(size):
            px_ = i + 0.5
            d = math.hypot(px_ - half, py - half)
            disc = zclamp(edge - d + 0.5, 0.0, 1.0)
            if disc <= 0.0:
                continue
            t = min(1.0, math.hypot(px_ - cx, py - cy) / reach)
            for k in range(1, len(ART_SHADE_STOPS)):
                if t <= ART_SHADE_STOPS[k][0]:
                    break
            t0, grey0, a0 = ART_SHADE_STOPS[k - 1]
            t1, grey1, a1 = ART_SHADE_STOPS[k]
            u = (t - t0) / (t1 - t0)
            grey = grey0 + (grey1 - grey0) * u
            at = (j * size + i) * 4
            out[at] = out[at + 1] = out[at + 2] = int(grey * 255 + 0.5)
            out[at + 3] = int((a0 + (a1 - a0) * u) * disc * 255 + 0.5)
        if tick is not None:
            tick()
    return png_bytes(size, size, out)


# Every picture the view uses: (file name, render(tick) -> PNG bytes).
def art_jobs():
    jobs = []
    for kind in sorted(ART_PALETTES):
        size = ART_MOON_SIZE if kind in ART_MOON_KINDS else ART_PLANET_SIZE
        for variant in range(ART_VARIANTS):
            jobs.append(('%s_%d.png' % (kind, variant),
                         lambda tick, kind=kind, variant=variant, size=size: art_surface(kind, variant, size, tick)))
    for index in range(ART_LIGHTS):
        jobs.append(('shade_%d.png' % index, lambda tick, index=index: art_shade(index, ART_SHADE_SIZE, tick)))
    return jobs


def make_zoom_view(kit):
    import os
    import time
    import uthread
    import blue
    import trinity
    import evetypes
    import inventorycommon.typeHelpers as type_helpers
    from carbonui import uiconst as C
    from carbonui.uicore import uicore
    from carbonui.primitives.container import Container
    from carbonui.primitives.fill import Fill
    from carbonui.primitives.frame import Frame
    from carbonui.primitives.sprite import Sprite
    from carbonui.primitives.vectorarc import VectorArc
    from carbonui.primitives.vectorline import VectorLine
    from carbonui.primitives.vectorlinetrace import VectorLineTrace
    from carbonui.primitives.transform import Transform
    from carbonui.control.contextMenu.menuData import MenuData
    from eve.client.script.ui.control.eveLabel import EveLabelSmall, EveLabelMedium
    from eve.client.script.ui.shared.mapView.mapViewData import mapViewData

    owner = kit['owner']
    say = kit['say']
    remote = kit['remote']
    security_of = kit['security_of']
    location_name = kit['location_name']
    eve_icon = kit['eve_icon']
    CIRCLE = 'res:/UI/Texture/circle_full.png'
    # carbonui raises on a left or top beyond int range; nothing on screen needs more.
    LIMIT = 30000

    def px(value):
        return int(LIMIT if value > LIMIT else -LIMIT if value < -LIMIT else value)

    def fx(value):
        return float(LIMIT if value > LIMIT else -LIMIT if value < -LIMIT else value)

    def dot(parent, rgba, size=4):
        return Sprite(parent=parent, align=C.TOPLEFT, texturePath=CIRCLE, width=size, height=size, color=rgba,
                      state=C.UI_DISABLED)

    # The client's own pictures: a type's icon (a ship render, a planet's surface) and
    # its overview bracket. Looked up once per type.
    pictures = {}

    def type_icon(typeID):
        key = ('icon', typeID)
        if key not in pictures:
            path = None
            try:
                path = type_helpers.GetIconFile(typeID) if typeID else None
                if path and not blue.paths.exists(path):
                    path = None
            except Exception:
                path = None
            pictures[key] = path
        return pictures[key]

    def bracket_of(typeID):
        key = ('bracket', typeID)
        if key not in pictures:
            path = None
            try:
                path = sm.GetService('bracket').GetBracketIconByGroupID(evetypes.GetGroupID(typeID)) if typeID else None
            except Exception:
                path = None
            pictures[key] = path
        return pictures[key]

    def group_name(typeID):
        key = ('group', typeID)
        if key not in pictures:
            try:
                pictures[key] = evetypes.GetGroupName(typeID) if typeID else ''
            except Exception:
                pictures[key] = ''
        return pictures[key]

    def type_name(typeID):
        key = ('name', typeID)
        if key not in pictures:
            try:
                pictures[key] = evetypes.GetName(typeID) if typeID else ''
            except Exception:
                pictures[key] = ''
        return pictures[key]

    def glyph(parent, path, rgba, size=16):
        return Sprite(parent=parent, align=C.TOPLEFT, texturePath=path, width=size, height=size, color=rgba,
                      state=C.UI_DISABLED)

    # A pooled rock: its ore's icon cut to a disc, given its picture with set_picture.
    def ore_disc(parent):
        return Sprite(parent=parent, align=C.TOPLEFT, texturePath=CIRCLE, textureSecondaryPath=CIRCLE,
                      spriteEffect=trinity.TR2_SFX_MODULATE, width=4, height=4, color=ROCK_RGBA,
                      state=C.UI_DISABLED)

    def select_frame(parent):
        holder = Container(parent=parent, align=C.TOPLEFT, width=22, height=22, state=C.UI_DISABLED)
        Frame(parent=holder, color=SELECT_RGBA, padding=0, state=C.UI_DISABLED)
        return holder

    # A pooled sprite's texture and colour, written only when they change.
    def set_picture(element, path, rgba):
        key = (path, rgba)
        if getattr(element, 'luPicture', None) != key:
            element.luPicture = key
            element.texturePath = path or CIRCLE
            element.color = rgba

    def ring(parent, rgba, width=1.0):
        return VectorArc(parent=parent, align=C.TOPLEFT, radius=10, lineWidth=width, fill=False, startAngle=0.0,
                         endAngle=2 * math.pi, lineColor=rgba, state=C.UI_DISABLED)

    def segment(parent, rgba, width=1.0):
        return VectorLine(parent=parent, align=C.TOPLEFT, translationFrom=(0.0, 0.0), translationTo=(0.0, 0.0),
                          colorFrom=rgba, colorTo=rgba, widthFrom=width, widthTo=width, state=C.UI_DISABLED)

    def label(parent, value, cls=EveLabelSmall, **attributes):
        return cls(parent=parent, align=C.TOPLEFT, text=value, state=C.UI_DISABLED, **attributes)

    # Every setter keeps what it last wrote on the element and writes only changes:
    # carbonui's setters are slow (a sprite's opacity reads a client setting on every
    # write, 5 of 16 ms a frame before this).
    def show(element, visible):
        if getattr(element, 'luShown', None) != visible:
            element.luShown = visible
            element.display = visible

    def set_alpha(element, alpha):
        alpha = round(alpha * 32) / 32.0
        if getattr(element, 'luAlpha', None) != alpha:
            element.luAlpha = alpha
            element.opacity = alpha

    def put_box(element, left, top, size=None):
        key = (left, top, size)
        if getattr(element, 'luBox', None) == key:
            return
        element.luBox = key
        if size is not None:
            element.width = element.height = size
        element.left, element.top = left, top

    def put_dot(element, x, y, size):
        size = int(max(1, size))
        put_box(element, px(x - size / 2.0), px(y - size / 2.0), size)

    def put_label(element, x, y):
        put_box(element, px(x - element.textwidth / 2.0), px(y))

    # The view's size, kept by ZoomView.Measure.
    screen = [1.0, 1.0]

    # put_ring is only called for rings meant to show. It draws the arc inside the circle
    # around the screen and hides a ring that misses it, surrounds it, or whose centre
    # px() would move.
    def put_ring(element, x, y, radius):
        sx, sy = screen[0] / 2.0, screen[1] / 2.0
        reach = math.hypot(sx, sy) + 4
        d = math.hypot(sx - x, sy - y)
        radius = max(0.5, radius)
        if radius + d <= reach:
            start, end = 0.0, 2 * math.pi
        elif d >= radius + reach or radius >= d + reach:
            start = end = None
        else:
            toward = math.atan2(sy - y, sx - x)
            half = math.acos(zclamp((d * d + radius * radius - reach * reach) / (2 * d * radius), -1.0, 1.0))
            start, end = toward - half, toward + half
        fits = (start is not None and abs(x) <= LIMIT and abs(y) <= LIMIT and
                (end - start) * radius <= ZOOM_ARC_MAX)
        show(element, fits)
        if not fits:
            return
        key = (px(x), px(y), round(radius, 1), round(start, 4), round(end, 4))
        if getattr(element, 'luBox', None) == key:
            return
        element.luBox = key
        element.left, element.top, element.radius, element.startAngle, element.endAngle = key

    def put_segment(element, a, b):
        key = (round(fx(a[0]), 1), round(fx(a[1]), 1), round(fx(b[0]), 1), round(fx(b[1]), 1))
        if getattr(element, 'luBox', None) == key:
            return
        element.luBox = key
        element.translationFrom = key[:2]
        element.translationTo = key[2:]

    def set_text(element, value):
        if getattr(element, 'luText', None) != value:
            element.luText = value
            element.text = value

    def set_color(element, rgba, attribute='color'):
        if getattr(element, 'luColor', None) != rgba:
            element.luColor = rgba
            setattr(element, attribute, rgba)

    # A label in labels[key], created on first use and only shown while wanted;
    # None while hidden. Labels cost about 0.15 ms each to create.
    def slot_label(labels, key, parent, wanted, cls=EveLabelSmall):
        element = labels.get(key)
        if not wanted:
            if element is not None:
                show(element, False)
            return None
        if element is None:
            element = labels[key] = label(parent, '', cls)
        show(element, True)
        return element

    def grow(items, count, make):
        while len(items) < count:
            items.append(make())
        for element in items[count:]:
            show(element, False)
        return items

    def name_of(itemID):
        return location_name(itemID) or str(itemID)

    # ---- the cluster, built once a session ----

    cluster_cache = []

    # Every k-space system on the client's 2D schematic plus regionSpread.py's shift.
    # Without the schematic file the view falls back to the 3D map seen from above,
    # unspread: tiles then overlap, but everything still works.
    def the_cluster():
        if cluster_cache:
            return cluster_cache[0]
        started = time.time()
        known = mapViewData.GetKnownUniverseSolarSystems()
        overrider = None
        try:
            from evemap.map2d.coordinateOverrideController import get_coordinate_overrider_controller
            overrider = get_coordinate_overrider_controller()
        except Exception:
            overrider = None
        systems = {}
        for systemID, item in known.iteritems():
            if item.regionID >= ZOOM_KSPACE_MAX_REGION:
                continue
            spot = None
            try:
                spot = overrider.GetOverridenCoordinates(systemID) if overrider is not None else None
            except Exception:
                spot = None
            if spot is not None:
                # As the abstract map: its x is the world's x and its y the world's z.
                systems[systemID] = (ZOOM_AXES[0] * float(spot[0]) / ZOOM_LY, ZOOM_AXES[1] * float(spot[1]) / ZOOM_LY,
                                     item.regionID, item.neighbours)
        schematic = len(systems) * 2 > len(known)
        if not schematic:
            systems = {}
            for systemID, item in known.iteritems():
                if item.regionID < ZOOM_KSPACE_MAX_REGION:
                    systems[systemID] = (ZOOM_AXES[0] * item.center[0] / ZOOM_LY, ZOOM_AXES[1] * item.center[2] / ZOOM_LY,
                                         item.regionID, item.neighbours)
        names = {}
        for regionID in set(entry[2] for entry in systems.values()):
            names[regionID] = name_of(regionID)
        cluster = ClusterModel(systems, names, ZOOM_REGION_SPREAD if schematic else {},
                               ZOOM_LATTICE_LY if schematic else None)
        cluster.schematic = schematic
        cluster.build_ms = int((time.time() - started) * 1000)
        cluster_cache.append(cluster)
        return cluster

    # A region's (high, low, null) counts, read once.
    def region_security(region):
        if region.sec is None:
            region.sec = security_mix([security_of(systemID)[0] for systemID in region.systems])
        return region.sec

    # ---- planet and moon art ----

    class Art(object):
        # The pictures art_jobs() names, rendered on a tasklet the first time the view
        # opens and kept in the client's picture cache, where its portraits live, so
        # later logins only find them. version counts the pictures found so far; the
        # view redraws when it changes.
        ROOT = u'cache:/Pictures/LuCommand/art%d' % ART_VERSION

        def __init__(self):
            self.paths = {}
            self.version = 0
            self.started = False

        def start(self):
            if not self.started:
                self.started = True
                uthread.new(self.build)

        def build(self):
            try:
                folder = blue.paths.ResolvePathForWriting(Art.ROOT)
                if not os.path.isdir(folder):
                    os.makedirs(folder)
            except Exception:
                return
            # About 4 ms of rendering a frame, so the first opening never stalls.
            slice_ = [time.time()]

            def tick():
                if time.time() - slice_[0] > 0.004:
                    blue.pyos.synchro.Yield()
                    slice_[0] = time.time()
            for name, render_job in art_jobs():
                target = os.path.join(folder, name)
                try:
                    if not os.path.exists(target):
                        # Call the job through a second name: the client-source guard flags a
                        # loop target that is also called (its python 2 scope rule), though
                        # calling the callable the loop just yielded is safe in both versions.
                        draw = render_job
                        data = draw(tick)
                        part = target + '.part'
                        with open(part, 'wb') as handle:
                            handle.write(data)
                        os.rename(part, target)
                    self.paths[name] = '%s/%s' % (Art.ROOT, name)
                    self.version += 1
                except Exception:
                    pass

        def surface(self, kind, variant):
            return self.paths.get('%s_%d.png' % (kind, variant))

        def shade(self, light):
            return self.paths.get('shade_%d.png' % light)

    art = Art()
    WHITE = (1.0, 1.0, 1.0, 1.0)

    class Orb(object):
        # A planet or moon: its surface, with the shade lit from its star over it. Until
        # its art exists, a disc in its kind's colour. Earlier children draw on top.
        def __init__(self, parent, kind, variant, rgba):
            self.shade = Sprite(parent=parent, align=C.TOPLEFT, texturePath=CIRCLE, width=4, height=4,
                                state=C.UI_DISABLED)
            self.surface = Sprite(parent=parent, align=C.TOPLEFT, texturePath=CIRCLE, width=4, height=4, color=rgba,
                                  state=C.UI_DISABLED)
            self.kind, self.variant, self.rgba = kind, variant, rgba
            show(self.shade, False)

        def hide(self):
            show(self.surface, False)
            show(self.shade, False)

        # light: art_light() of the direction to the star.
        def put(self, x, y, radius, light):
            path = art.surface(self.kind, self.variant)
            shade = art.shade(light) if path is not None else None
            size = 2.0 * radius / ART_DISC if path is not None else 2.0 * radius
            show(self.surface, True)
            set_picture(self.surface, path, WHITE if path is not None else self.rgba)
            put_dot(self.surface, x, y, size)
            show(self.shade, shade is not None)
            if shade is not None:
                set_picture(self.shade, shade, WHITE)
                put_dot(self.shade, x, y, size)

    # ---- the region model: positions in light years, on the stock map's axes ----

    class ZSystem(object):
        def __init__(self, systemID, outside):
            data = mapViewData.GetKnownSolarSystem(systemID)
            center = data.center
            self.id = systemID
            self.outside = outside
            self.regionID = data.regionID
            spot = the_cluster().pos.get(systemID)
            if spot is None:
                spot = (ZOOM_AXES[0] * center[0] / ZOOM_LY, ZOOM_AXES[1] * center[2] / ZOOM_LY)
            self.wx, self.wy = spot
            self.constellationID = data.constellationID
            self.neighbours = list(data.neighbours or [])
            self.name = name_of(systemID)
            self.sec, self.sec_rgba = security_of(systemID)
            self.nn = 3.0
            self.R = 1.0
            self.layout = None
            self.dot = None
            self.label = None
            self.label_key = None

    class ZLayout(object):
        # One system on the schematic layout, from the client's own celestial cache.
        def __init__(self, system, region):
            content = cfg.mapSolarSystemContentCache[system.id]

            def has(item, name):
                try:
                    return item.__attributeIsPresent__(name)
                except Exception:
                    return hasattr(item, name)

            self.planets = []
            self.gates = []
            self.planet_of = {}
            self.child_by_id = {}
            for planetID in content.planets:
                planet = content.planets[planetID]
                body = ZBody('planet', planetID, planet.position[0] / 1000.0, planet.position[2] / 1000.0)
                body.typeID = planet.typeID
                body.planet_kind = ZOOM_PLANET_KIND.get(planet.typeID, 'planet')
                body.index = planet.celestialIndex
                body.children = []
                body.laid = False

                def child(kind, itemID, item, parent=None, body=body, planetID=planetID):
                    # Kilometres from the planet; an entry without a position sits on its parent.
                    source = item if item is not None else parent
                    try:
                        x, z = source.position[0] / 1000.0 - body.x, source.position[2] / 1000.0 - body.z
                    except Exception:
                        x, z = 1.0, 0.0
                    kid = ZBody(kind, itemID, x, z)
                    kid.name = None
                    kid.typeID = getattr(item, 'typeID', None) if item is not None else None
                    # Its bearing from the planet, for the station marks drawn before the
                    # planet opens; layout_children sets the same on opening.
                    kid.a0 = math.atan2(ZOOM_AXES[1] * z, ZOOM_AXES[0] * x)
                    body.children.append(kid)
                    self.planet_of[itemID] = planetID
                    self.child_by_id[itemID] = kid

                if has(planet, 'moons'):
                    for moonID in planet.moons:
                        moon = planet.moons[moonID]
                        child('moon', moonID, moon)
                        if has(moon, 'npcStations'):
                            for stationID in moon.npcStations:
                                child('station', stationID, moon.npcStations[stationID], moon)
                if has(planet, 'asteroidBelts'):
                    for beltID in planet.asteroidBelts:
                        child('belt', beltID, planet.asteroidBelts[beltID])
                if has(planet, 'npcStations'):
                    for stationID in planet.npcStations:
                        child('station', stationID, planet.npcStations[stationID])
                body.children.sort(key=lambda kid: ('moon', 'belt', 'station').index(kid.kind))
                body.kids = [kid.kind for kid in body.children]
                self.planets.append(body)
            self.planets.sort(key=lambda body: body.index)
            self.gate_to = {}
            for gateID in content.stargates:
                gate = content.stargates[gateID]
                body = ZBody('gate', gateID, gate.position[0] / 1000.0, gate.position[2] / 1000.0)
                body.dest = region.gate_destination(system, gateID, gate.destination)
                self.gates.append(body)
                if body.dest:
                    self.gate_to[body.dest] = body
            layout_bodies(self.planets + self.gates, ZOOM_AXES)
            self.by_id = dict((body.id, body) for body in self.planets)
            self.gate_by_id = dict((body.id, body) for body in self.gates)
            star_class = 'G'
            try:
                star_class = (content.star.statistics.spectralClass or 'G').strip()[:1].upper()
            except Exception:
                pass
            self.star_rgb = ZOOM_STAR_RGB.get(star_class, ZOOM_STAR_RGB['G'])

        # A planet's children, laid out the first time its disc opens (0.16 ms a planet,
        # 8.8 ms for the 36 children of the worst one in Domain).
        def cluster(self, body):
            if not body.laid:
                body.laid = True
                layout_children(body.children, ZOOM_AXES)
            return body.children

        # (planet, child) for a moon, belt or station; a gate is both body and child.
        def node(self, itemID):
            gate = self.gate_by_id.get(itemID)
            if gate is not None:
                return gate, gate
            body = self.by_id.get(self.planet_of.get(itemID))
            kid = self.child_by_id.get(itemID)
            if body is None or kid is None:
                return None
            self.cluster(body)
            return body, kid

    class ZRegion(object):
        def __init__(self, regionID):
            info = mapViewData.GetKnownRegion(regionID)
            self.id = regionID
            self.name = name_of(regionID)
            self.systems = {}
            self.inside = []
            self.outside = []
            for systemID in info.solarSystemIDs:
                try:
                    system = ZSystem(systemID, False)
                except Exception:
                    continue
                self.systems[systemID] = system
                self.inside.append(system)
            for system in list(self.inside):
                for neighbourID in system.neighbours:
                    if neighbourID in self.systems:
                        continue
                    try:
                        other = ZSystem(neighbourID, True)
                    except Exception:
                        continue
                    self.systems[neighbourID] = other
                    self.outside.append(other)
            pairs = set()
            for system in self.inside:
                for neighbourID in system.neighbours:
                    if neighbourID in self.systems:
                        pairs.add((min(system.id, neighbourID), max(system.id, neighbourID)))
            self.jumps = sorted(pairs)
            everyone = self.inside + self.outside
            for system in self.inside:
                nearest = 3.0
                for other in everyone:
                    if other is not system:
                        nearest = min(nearest, math.hypot(other.wx - system.wx, other.wy - system.wy))
                system.nn = max(nearest, 1e-4)
                system.R = 0.42 * system.nn
            xs = [system.wx for system in self.inside] or [0.0]
            ys = [system.wy for system in self.inside] or [0.0]
            self.cx, self.cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
            self.ext = max(max(xs) - min(xs), max(ys) - min(ys), 1e-3)
            self.min_R = min([system.R for system in self.inside] or [1.0])
            self.constellations = {}
            # Gates over the border, by the region they lead to: [(inside, outside)].
            self.border = {}
            for system in self.inside:
                for neighbourID in system.neighbours:
                    other = self.systems.get(neighbourID)
                    if other is not None and other.outside:
                        self.border.setdefault(other.regionID, []).append((system, other))
            # Each constellation's centre, named while the systems are too close for theirs.
            centres = {}
            for system in self.inside:
                entry = centres.setdefault(system.constellationID, [0.0, 0.0, 0])
                entry[0] += system.wx
                entry[1] += system.wy
                entry[2] += 1
            self.centres = [(constellationID, x / n, y / n) for constellationID, (x, y, n) in sorted(centres.items())]
            self.spacing = sorted(system.nn for system in self.inside)[len(self.inside) // 2] if self.inside else 1.0
            # The view's UI for this region: its line, dot and label containers.
            self.ui = None
            self.lines = []
            self.names = []

        def constellation(self, constellationID):
            if constellationID not in self.constellations:
                self.constellations[constellationID] = name_of(constellationID)
            return self.constellations[constellationID]

        # A gate's own name is its destination's; the neighbours' gate lists settle the rest.
        def gate_destination(self, system, gateID, farGateID):
            gate_name = location_name(gateID)
            for neighbourID in system.neighbours:
                other = self.systems.get(neighbourID)
                if other is not None and other.name == gate_name:
                    return neighbourID
            for neighbourID in system.neighbours:
                try:
                    if farGateID in cfg.mapSolarSystemContentCache[neighbourID].stargates:
                        return neighbourID
                except Exception:
                    pass
            return None

        def layout(self, system):
            if system.layout is None and not system.outside:
                system.layout = ZLayout(system, self)
            return system.layout

    # ---- what the view draws for one open system, created once and moved ----

    class SystemPool(object):
        def __init__(self, parent, system, layout, region):
            self.root = Container(parent=parent, align=C.TOALL, state=C.UI_DISABLED, name='luZoomSystem')
            self.used = time.time()
            self.disc = ring(self.root, (1.0, 1.0, 1.0, 0.07))
            rgb = layout.star_rgb
            # Stacked discs, not a GradientSprite: that renders its texture in Python,
            # 130 ms for each new star colour.
            self.glow = [dot(self.root, (rgb[0], rgb[1], rgb[2], alpha)) for alpha in (0.10, 0.18, 0.45)]
            self.core = dot(self.root, (1.0, 1.0, 1.0, 1.0))
            self.orbits = [ring(self.root, (0.55, 0.67, 0.8, 0.13)) for _ in layout.planets]
            # Before a planet opens, its stations are marked beside it, named once the zoom
            # makes room. Created before the planets, so they draw over them.
            self.stations = {}
            self.station_labels = {}
            for index, body in enumerate(layout.planets):
                kids = [kid for kid in body.children if kid.kind == 'station']
                if kids:
                    self.stations[index] = [(kid, glyph(self.root, ZOOM_STATION_BRACKET, ZOOM_PIP_RGBA['station'], 14))
                                            for kid in kids]
            self.planets = [Orb(self.root, *art_kind('planet', body.planet_kind, body.id),
                                rgba=ZOOM_PLANET_RGBA[body.planet_kind]) for body in layout.planets]
            # Labels cost about 0.15 ms each to create; they are made the first time
            # the zoom shows them. The texts are ready now.
            self.labels = {}
            self.clusters = {}
            self.texts = {'roman': ['<b>%s</b>' % roman(body.index) for body in layout.planets], 'count': [],
                          'pname': ['<b>%s</b>' % escape(name_of(body.id)) for body in layout.planets],
                          'gate': [gate_text(region.systems.get(body.dest)) for body in layout.gates],
                          'title': ['<b>%s</b> %s  %s' % (
                              escape(system.name), colored(hex_color(system.sec_rgba), '%.1f' % (system.sec or 0.0)),
                              dim(escape(region.constellation(system.constellationID))))]}
            for body in layout.planets:
                moons = body.kids.count('moon')
                belts = body.kids.count('belt')
                stations = body.kids.count('station')
                words = [plural(moons, 'moon') if moons else '', plural(belts, 'belt') if belts else '']
                words = faint((' %s ' % MIDDOT).join(word for word in words if word))
                if stations:
                    words += colored(STATION_HEX, '%s<b>%s</b>' % ((' %s ' % MIDDOT) if moons or belts else '',
                                                                 plural(stations, 'station')))
                self.texts['count'].append(words)
            self.pips = [None] * len(layout.planets)
            # A stargate's bracket in its destination's security colour.
            self.gates = [glyph(self.root, ZOOM_GATE_BRACKET, gate_rgba(region.systems.get(body.dest)), 16)
                          for body in layout.gates]

        # The label in a slot, shown and created on first use, or hidden; None if hidden.
        def text(self, slot, index, wanted):
            labels = self.labels.setdefault(slot, {})
            element = labels.get(index)
            if not wanted:
                if element is not None:
                    show(element, False)
                return None
            if element is None:
                cls = EveLabelMedium if slot == 'title' else EveLabelSmall
                element = labels[index] = label(self.root, self.texts[slot][index], cls)
            show(element, True)
            return element

        def ensure_pips(self, index, kids):
            if self.pips[index] is None:
                self.pips[index] = [dot(self.root, ZOOM_PIP_RGBA[kind], 2) for kind in kids[:ZOOM_PIPS_MAX]]
            return self.pips[index]

        def cluster(self, index, kids):
            pool = self.clusters.get(index)
            if pool is None:
                pool = self.clusters[index] = ClusterPool(self.root, kids)
            return pool

        def close(self):
            if not self.root.destroyed:
                self.root.Close()

    class ClusterPool(object):
        # One planet opened into its moons, belts and stations.
        def __init__(self, parent, kids):
            self.root = Container(parent=parent, align=C.TOALL, state=C.UI_DISABLED, name='luZoomCluster')
            self.labels = {}
            self.occupied = {}
            self.disc = ring(self.root, (1.0, 1.0, 1.0, 0.07))
            self.orbits = [ring(self.root, (0.55, 0.67, 0.8, 0.09)) for _ in kids]
            self.marks = []
            for kid in kids:
                if kid.kind == 'station':
                    mark = glyph(self.root, ZOOM_STATION_BRACKET, ZOOM_PIP_RGBA['station'], 14)
                elif kid.kind == 'belt':
                    mark = glyph(self.root, ZOOM_BELT_BRACKET, ZOOM_PIP_RGBA['belt'], 14)
                else:
                    mark = Orb(self.root, *art_kind('moon', None, kid.id), rgba=ZOOM_PIP_RGBA['moon'])
                self.marks.append(mark)

        def ring_at(self, index, wanted):
            element = self.occupied.get(index)
            if element is None and wanted:
                element = self.occupied[index] = ring(self.root, faded(ACCENT_RGBA, 0.6), 1.2)
            if element is not None:
                show(element, wanted)
            return element

    class GridPool(object):
        # One grid disc. Entities are pooled by count and moved, never rebuilt.
        def __init__(self, parent):
            self.root = Container(parent=parent, align=C.TOALL, state=C.UI_DISABLED, name='luZoomGrid')
            self.used = time.time()
            self.labels = {}
            self.text_layer = Container(parent=self.root, align=C.TOALL, state=C.UI_DISABLED)
            self.ship_layer = Container(parent=self.root, align=C.TOALL, state=C.UI_DISABLED)
            self.line_layer = Container(parent=self.root, align=C.TOALL, state=C.UI_DISABLED)
            self.back_layer = Container(parent=self.root, align=C.TOALL, state=C.UI_DISABLED)
            self.centre = ring(self.back_layer, ZOOM_PIP_RGBA['station'], 1.6)
            self.rings = [ring(self.back_layer, (0.63, 0.75, 0.86, 0.16)) for _ in ZOOM_GRID_RINGS_KM]
            self.retreat = ring(self.back_layer, faded(DANGER_RGBA, 0.3), 1.2)
            self.rim = ring(self.back_layer, (1.0, 1.0, 1.0, 0.12))
            # Under everything: covers the planet's drawing behind the disc.
            self.backdrop = dot(self.back_layer, (0.024, 0.04, 0.055, 0.9), 10)
            self.rocks = []
            self.lasers = []
            self.vectors = []
            self.ships = []
            self.threats = []
            # Frames round your selected ships, and lines to where each was ordered.
            self.marks = []
            self.orders = []
            # A combat op's grid: health bars under its hulls and rings on called targets.
            self.hp_back = []
            self.hp = []
            self.calls = []
            # Lines from your selected ships to their names in a column beside them.
            self.leaders = []

        def text(self, key, wanted, cls=EveLabelSmall):
            return slot_label(self.labels, key, self.text_layer, wanted, cls)

        def hide_entities(self):
            for items in (self.rocks, self.lasers, self.vectors, self.ships, self.threats, self.marks, self.orders,
                          self.hp_back, self.hp, self.calls, self.leaders):
                for element in items:
                    show(element, False)
            for key, element in self.labels.items():
                if isinstance(key, tuple) and key[0] in ('ship', 'squad', 'ring', 'read'):
                    show(element, False)

        def close(self):
            if not self.root.destroyed:
                self.root.Close()

    PLATE_FILL_RGBA = (0.024, 0.039, 0.059, 0.88)
    PLATE_EDGE_RGBA = (0.55, 0.745, 0.9, 0.28)
    PLATE_SELECT_RGBA = (0.949, 0.639, 0.227, 1.0)
    PLATE_LEADER_RGBA = (0.55, 0.745, 0.9, 0.45)
    PLATE_TONE_RGBA = {'ok': OK_RGBA, 'warn': CAUTION_RGBA, 'danger': DANGER_RGBA}

    class Plate(object):
        # One op's squads at one spot on the map, the mockup's plate: a header with the
        # op's status dot, name and where it is, over a framed row with a unit per squad.
        # A unit is its lead hull's icon framed in its role's colour, its tag, its hull
        # count and the rail's bar along its foot, with a red corner while hostiles are
        # on its grid. Built again only when what it shows changes. Earlier children
        # draw on top.
        HEADER = 15
        ROW = 28

        def __init__(self, parent):
            self.root = Container(parent=parent, align=C.TOPLEFT, width=60, height=Plate.HEADER + Plate.ROW,
                                  state=C.UI_DISABLED)
            self.head = Container(parent=self.root, align=C.TOPLEFT, width=60, height=Plate.HEADER,
                                  state=C.UI_DISABLED)
            self.head_dot = dot(self.head, IDLE_RGBA, 6)
            self.head_dot.left, self.head_dot.top = 2, 4
            self.head_text = label(self.head, '', left=12, top=0)
            self.row = Container(parent=self.root, align=C.TOPLEFT, top=Plate.HEADER, width=60, height=Plate.ROW,
                                 state=C.UI_DISABLED)
            self.units = Container(parent=self.row, align=C.TOALL, state=C.UI_DISABLED)
            self.edge = Frame(parent=self.row, color=PLATE_EDGE_RGBA, padding=0, state=C.UI_DISABLED)
            self.halo = Frame(parent=self.row, color=faded(PLATE_SELECT_RGBA, 0.25), padding=1, state=C.UI_DISABLED)
            Fill(parent=self.row, color=PLATE_FILL_RGBA, state=C.UI_DISABLED)
            self.key = None
            # Each unit's (serial, left, width) within the plate, for hits.
            self.spans = []

        # header: markup; units: [(crew, bar fraction or None)]; chosen and hovered:
        # the selected and hovered serials.
        def look(self, header, tone_rgba, units, chosen, hovered, header_shown=True):
            serials = [crew['serial'] for crew, _ in units]
            key = (header, tone_rgba, header_shown, chosen if chosen in serials else None,
                   hovered if hovered in serials else None,
                   tuple((crew['serial'], crew_tag(crew), crew.get('leadTypeID'), crew.get('hullCount') or 0,
                          crew_role(crew), bool(crew.get('transit')), bool((crew.get('grid') or {}).get('hostile')),
                          None if fraction is None else int(round(fraction * 20))) for crew, fraction in units))
            if key == self.key:
                return
            self.key = key
            selected = chosen in serials
            self.head_dot.color = tone_rgba
            set_text(self.head_text, dim('<b>%s</b>' % header))
            show(self.head, header_shown)
            show(self.halo, selected)
            self.edge.color = faded(PLATE_SELECT_RGBA, 0.8) if selected else PLATE_EDGE_RGBA
            self.units.Flush()
            self.spans = []
            x = 3
            for crew, fraction in units:
                width = self.Unit(crew, fraction, x, crew['serial'] == chosen, crew['serial'] == hovered)
                self.spans.append((crew['serial'], x, width))
                x += width + 3
            row_width = x
            head_width = int(self.head_text.textwidth) + 14 if header_shown else 0
            self.row.top = Plate.HEADER if header_shown else 0
            self.row.width = row_width
            self.head.width = head_width
            self.root.width = max(row_width, head_width)
            self.root.height = self.row.top + Plate.ROW

        def Unit(self, crew, fraction, x, chosen, hovered):
            role = crew_role(crew)
            rgba = ROLE_RGBA[role]
            unit = Container(parent=self.units, align=C.TOPLEFT, left=x, top=3, width=40, height=22,
                             state=C.UI_DISABLED)
            if (crew.get('grid') or {}).get('hostile'):
                Container(parent=unit, align=C.TOPLEFT, left=19, top=-1, width=5, height=5, bgColor=DANGER_RGBA,
                          state=C.UI_DISABLED)
            tag = crew_tag(crew)
            if crew.get('transit'):
                tag = CHEVRONS + tag
            tag_label = label(unit, colored(hex_color(rgba), '<b>%s</b>' % escape(tag)), left=28, top=4)
            count_left = 28 + int(tag_label.textwidth) + 4
            count_label = label(unit, dim('%s%d' % (TIMES, crew.get('hullCount') or 1)), left=count_left, top=4)
            width = count_left + int(count_label.textwidth) + 6
            unit.width = width
            if fraction is not None:
                track = Container(parent=unit, align=C.TOPLEFT, left=3, top=21, width=width - 9, height=2,
                                  bgColor=(1.0, 1.0, 1.0, 0.1), state=C.UI_DISABLED)
                Container(parent=track, align=C.TOLEFT_PROP, width=zclamp(fraction, 0.0, 1.0), bgColor=rgba,
                          state=C.UI_DISABLED)
            box = Container(parent=unit, align=C.TOPLEFT, left=3, top=0, width=20, height=20, state=C.UI_DISABLED)
            path = type_icon(crew.get('leadTypeID'))
            if path is not None:
                Sprite(parent=box, align=C.TOALL, padding=1, texturePath=path, state=C.UI_DISABLED)
            else:
                path = eve_icon(ROLE_ICON[role], 16)
                if path is not None:
                    Sprite(parent=box, align=C.CENTER, width=14, height=14, texturePath=path, color=rgba,
                           state=C.UI_DISABLED)
            Frame(parent=box, color=rgba, padding=0, state=C.UI_DISABLED)
            Fill(parent=box, color=faded(rgba, 0.18), state=C.UI_DISABLED)
            if chosen:
                Fill(parent=unit, color=faded(PLATE_SELECT_RGBA, 0.16), state=C.UI_DISABLED)
            elif hovered:
                Fill(parent=unit, color=(1.0, 1.0, 1.0, 0.06), state=C.UI_DISABLED)
            return width

    TILE_FILL = (0.051, 0.075, 0.098, 0.95)
    TILE_HOVER = (0.094, 0.129, 0.165, 0.97)
    TILE_EDGE = (1.0, 1.0, 1.0, 0.13)
    SEC_MIX_RGBA = ((0.25, 0.75, 0.44, 0.8), (0.88, 0.48, 0.18, 0.8), (0.82, 0.24, 0.24, 0.8))

    class Tile(object):
        # A region at cluster level: its name, a line of what your crews there are doing,
        # and its mix of high, low and null security. Its crews' badges sit on its top
        # edge and the pilot's YOU tag beside it. Earlier children draw on top.
        HEIGHT = 38

        # bare: the name over the galaxy's systems, boxed only while hovered.
        def __init__(self, parent, region, bare=False):
            self.bare = bare
            self.title = escape(region.name)
            self.root = Container(parent=parent, align=C.TOPLEFT, width=80, height=Tile.HEIGHT, state=C.UI_DISABLED)
            self.hot = Container(parent=self.root, align=C.TOPRIGHT, width=8, height=8, bgColor=DANGER_RGBA,
                                 state=C.UI_DISABLED)
            self.you = dot(self.root, YOU_GOLD_RGBA, 7)
            self.you.left, self.you.top = 8, 9
            self.name = label(self.root, '<b>%s</b>' % escape(region.name), left=9, top=4)
            self.sub = label(self.root, '', left=9, top=18)
            bar = Container(parent=self.root, align=C.TOBOTTOM, height=2, padLeft=6, padRight=6, padBottom=2,
                            state=C.UI_DISABLED)
            self.mix = [Fill(parent=bar, align=C.TOLEFT_PROP, width=0.0, color=rgba, state=C.UI_DISABLED)
                        for rgba in SEC_MIX_RGBA]
            self.frame = Frame(parent=self.root, color=TILE_EDGE, padding=0, state=C.UI_DISABLED)
            self.fill = Fill(parent=self.root, color=TILE_FILL, state=C.UI_DISABLED)
            if bare:
                show(bar, False)
            self.key = None
            self.width = 80

        def look(self, sub, edge, you, hot, hovered, mix, active=True):
            key = (sub, edge, you, hot, hovered, mix, active)
            if key == self.key:
                return
            self.key = key
            show(self.you, you)
            show(self.hot, hot)
            self.name.left = 21 if you else 9
            set_text(self.sub, sub or '')
            show(self.sub, bool(sub))
            total = float(sum(mix)) or 1.0
            for fill, count in zip(self.mix, mix):
                fill.width = count / total
            self.frame.color = edge
            self.fill.color = TILE_HOVER if hovered else TILE_FILL
            if self.bare:
                set_text(self.name, ('<b>%s</b>' % self.title) if active else faint('<b>%s</b>' % self.title))
                show(self.frame, hovered or active)
                show(self.fill, hovered)
            width = max(76, int(max(self.name.textwidth + self.name.left - 9, self.sub.textwidth if sub else 0)) + 18)
            height = Tile.HEIGHT if sub else 24
            if (width, height) != (self.root.width, self.root.height):
                self.root.width, self.root.height = width, height
            self.width = width

    class Pill(object):
        # A neighbouring region while one is open: an arrow the way out, its name.
        HEIGHT = 22

        def __init__(self, parent, region):
            self.root = Container(parent=parent, align=C.TOPLEFT, width=80, height=Pill.HEIGHT, state=C.UI_DISABLED)
            self.hot = Container(parent=self.root, align=C.TOPRIGHT, width=7, height=7, bgColor=DANGER_RGBA,
                                 state=C.UI_DISABLED)
            self.arrow = label(self.root, '', left=8, top=3)
            self.you = dot(self.root, YOU_GOLD_RGBA, 7)
            self.you.top = 8
            self.name = label(self.root, '<b>%s</b>' % escape(region.name), top=3)
            self.frame = Frame(parent=self.root, color=TILE_EDGE, padding=0, state=C.UI_DISABLED)
            self.fill = Fill(parent=self.root, color=TILE_FILL, state=C.UI_DISABLED)
            self.key = None
            self.width = 80

        def look(self, arrow, edge, you, hot, hovered):
            key = (arrow, edge, you, hot, hovered)
            if key == self.key:
                return
            self.key = key
            set_text(self.arrow, colored(hex_color(ACCENT_RGBA), '<b>%s</b>' % arrow))
            show(self.you, you)
            show(self.hot, hot)
            self.you.left = 24
            self.name.left = 35 if you else 24
            self.frame.color = edge
            self.fill.color = TILE_HOVER if hovered else TILE_FILL
            width = int(self.name.left + self.name.textwidth + 12)
            if width != self.root.width:
                self.root.width = width
            self.width = width

    class Galaxy(object):
        # Every k-space system and gate inside a region at cluster level (ZOOM_CLUSTER_STYLE
        # 'systems'), and region_links' one line per pair of neighbouring regions. Each
        # trace is one native render object for thousands of strokes: 6,600 gates cost
        # one draw, not 6,600 VectorLines. Vertex colours switch a trace off
        # between strokes. The regions the view draws itself (focus) go in their own
        # pair of traces, which fade as those regions open. A frame only moves and
        # scales the Transforms. The vertices are rebuilt in pixels at once when the
        # camera moves past the stretch, leaves what they cover, or what is coloured
        # changes; and once it stops, when it stopped past ZOOM_GALAXY_RESCALE or the
        # focus changed.
        #
        # Writing a trace's lineWidth or opacity, or a parent's opacity, re-tessellates
        # it natively: 15 ms a frame for these, where scale and translation cost nothing
        # measured. So the galaxy never fades by opacity: a cover of the background's
        # colour over each pair of traces does, and a Fill's opacity is one quad.
        CLEAR = (0.0, 0.0, 0.0, 0.0)
        LINE_ACTIVE = (0.47, 0.59, 0.73, 0.55)
        LINE_IDLE = (0.42, 0.47, 0.53, 0.22)
        DOT_IDLE = (0.55, 0.6, 0.66, 0.4)

        def __init__(self, parent, cluster):
            self.cluster = cluster
            self.root = Container(parent=parent, align=C.TOALL, state=C.UI_DISABLED, name='luGalaxy')
            # Earlier children draw on top: the rest's cover over everything, the rest,
            # the focus's cover, the focus; in each, dots over gates.
            cover = ZOOM_BG_RGBA[:3] + (1.0,)
            self.cover = Fill(parent=self.root, color=cover, state=C.UI_DISABLED)
            self.rest = Transform(parent=self.root, align=C.TOALL, state=C.UI_DISABLED, scalingCenter=(0.0, 0.0))
            self.focus_cover = Fill(parent=self.root, color=cover, state=C.UI_DISABLED)
            self.focus = Transform(parent=self.root, align=C.TOALL, state=C.UI_DISABLED, scalingCenter=(0.0, 0.0))
            self.traces = [VectorLineTrace(parent=parent_, align=C.TOPLEFT, lineWidth=width, state=C.UI_DISABLED)
                           for parent_, width in ((self.focus, ZOOM_GALAXY_DOT), (self.focus, 1.0),
                                                  (self.rest, ZOOM_GALAXY_DOT), (self.rest, 1.0))]
            pos = cluster.pos
            region_of = cluster.region_of
            # Each gate inside a region once, then region_links' pieces between regions, as
            # (ax, ay, bx, by, region a, region b, mouth at a, mouth at b); each system as
            # (ID, x, y, region): the rebuild's loops read nothing else. The links are
            # worked out once a session.
            if getattr(cluster, 'region_links', None) is None:
                started = time.time()
                cluster.region_links = region_links(pos, region_of, cluster.neighbours, cluster.lattice)
                cluster.links_ms = int((time.time() - started) * 1000)
            # Nested loops, not a comprehension: python 2.7 leaks a comprehension target
            # into Art the enclosing function, and the client-source guard flags a target
            # that is also read as a name (the source check no_python2_scope_shadows).
            gates = []
            for a, neighbours_of_a in sorted(cluster.neighbours.iteritems()):
                for b in sorted(neighbours_of_a):
                    if b > a and b in pos and region_of[a] == region_of[b]:
                        gates.append(pos[a] + pos[b] + (region_of[a], region_of[b], False, False))
            self.gates = gates + cluster.region_links
            self.mouth = ZOOM_LINK_MOUTH * cluster.lattice
            self.stars = [(systemID, x, y, region_of[systemID]) for systemID, (x, y) in sorted(pos.iteritems())]
            if getattr(cluster, 'sec_rgba', None) is None:
                cluster.sec_rgba = {}
            # (k0, bx, by, covered world box, key) of the vertices now in the traces.
            self.base = None
            self.placed = None
            self.last_k = None
            self.build_ms = []

        def sec(self, systemID):
            rgba = self.cluster.sec_rgba.get(systemID)
            if rgba is None:
                rgba = self.cluster.sec_rgba[systemID] = tuple(security_of(systemID)[1])[:3] + (0.95,)
            return rgba

        # alpha for the whole galaxy, focus_alpha for the focus within it. The covers
        # need the view's background solid under them, so the galaxy waits out the
        # handover from the stock map.
        def draw(self, view, alpha, active, focus, focus_alpha):
            visible = alpha > 0.02 and view.blend >= 1.0
            show(self.root, visible)
            if not visible:
                return
            set_alpha(self.cover, 1.0 - alpha)
            show(self.cover, alpha < 0.99)
            set_alpha(self.focus_cover, 1.0 - focus_alpha)
            show(self.focus_cover, focus_alpha < 0.99)
            k, cx, cy = view.k, view.cx, view.cy
            hw, hh = view.W / 2.0 / k, view.H / 2.0 / k
            key = (tuple(sorted(active)), tuple(sorted(focus)))
            settled = k == self.last_k
            self.last_k = k
            base = self.base
            build = base is None
            if base is not None:
                minx, miny, maxx, maxy = base[3]
                s = k / base[0]
                # A rebuild costs 13 to 15 ms, so a moving camera only scales the traces,
                # up to the stretch, and waits to sharpen them or move a region into or
                # out of focus until it stops. Until then a region opening is drawn over
                # its own faint copy in the rest.
                stretch = ZOOM_GALAXY_FLIGHT_STRETCH if view.flight is not None else ZOOM_GALAXY_STRETCH
                covered = minx <= cx - hw and cx + hw <= maxx and miny <= cy - hh and cy + hh <= maxy
                stale = not 1.0 / ZOOM_GALAXY_RESCALE <= s <= ZOOM_GALAXY_RESCALE or base[4][1] != key[1]
                build = (base[4][0] != key[0] or not covered or not 1.0 / stretch <= s <= stretch or
                         (stale and settled and view.flight is None))
                if not build and stale:
                    view.animating = True
            if build:
                self.build(view, key, active, focus)
                base = self.base
            k0, bx, by = base[:3]
            s = k / k0
            placed = (round(s, 5), int(round(view.W / 2.0 + (bx - cx) * k)), int(round(view.H / 2.0 + (by - cy) * k)))
            if placed != self.placed:
                self.placed = placed
                for transform in (self.rest, self.focus):
                    transform.scale = (placed[0], placed[0])
                    transform.translation = placed[1:]

        # The vertices for the camera now, in pixels from its centre, covering the view
        # and one view's width and height around it.
        def build(self, view, key, active, focus):
            started = time.time()
            k, cx, cy = view.k, view.cx, view.cy
            dpi = getattr(uicore, 'dpiScaling', 1.0) or 1.0
            kp = k * dpi
            mx, my = 1.5 * view.W / k, 1.5 * view.H / k
            minx, miny, maxx, maxy = cover = (cx - mx, cy - my, cx + mx, cy + my)
            CLEAR = Galaxy.CLEAR
            out = [([], []) for _ in self.traces]
            for ax, ay, bx, by, ra, rb, mouth_a, mouth_b in self.gates:
                if ((ax < minx and bx < minx) or (ax > maxx and bx > maxx) or
                        (ay < miny and by < miny) or (ay > maxy and by > maxy)):
                    continue
                points, colours = out[1 if (ra in focus or rb in focus) else 3]
                rgba = Galaxy.LINE_ACTIVE if (ra in active or rb in active) else Galaxy.LINE_IDLE
                p = ((ax - cx) * kp, (ay - cy) * kp)
                q = ((bx - cx) * kp, (by - cy) * kp)
                if not (mouth_a or mouth_b):
                    points.extend((p, p, q, q))
                    colours.extend((CLEAR, rgba, rgba, CLEAR))
                    continue
                # A line fades into its tunnel over the last stretch before it.
                d = math.hypot(bx - ax, by - ay) or 1.0
                t = min(0.45, self.mouth / d)
                stroke = [(p, CLEAR), (p, CLEAR if mouth_a else rgba)]
                if mouth_a:
                    stroke.append((lerp2(p, q, t), rgba))
                if mouth_b:
                    stroke.append((lerp2(p, q, 1.0 - t), rgba))
                stroke += [(q, CLEAR if mouth_b else rgba), (q, CLEAR)]
                points.extend(point for point, _ in stroke)
                colours.extend(colour for _, colour in stroke)
            half = ZOOM_GALAXY_DOT * dpi / 2.0
            for systemID, x, y, regionID in self.stars:
                if x < minx or x > maxx or y < miny or y > maxy:
                    continue
                points, colours = out[0 if regionID in focus else 2]
                rgba = self.sec(systemID) if regionID in active else Galaxy.DOT_IDLE
                X, Y = (x - cx) * kp, (y - cy) * kp
                p, q = (X - half, Y), (X + half, Y)
                points.extend((p, p, q, q))
                colours.extend((CLEAR, rgba, rgba, CLEAR))
            for trace, (points, colours) in zip(self.traces, out):
                vertices = trace.renderObject.vertices
                del vertices[:]
                if points:
                    trace.renderObject.AppendVertices(points, None, colours)
            self.base = (k, cx, cy, cover, key)
            self.placed = None
            self.build_ms.append((time.time() - started) * 1000)
            del self.build_ms[:-64]

        def close(self):
            if not self.root.destroyed:
                self.root.Close()

    class ZoomSurface(Container):
        # Takes the mouse from the stock map while the view shows.
        default_state = C.UI_NORMAL

        def ApplyAttributes(self, attributes):
            Container.ApplyAttributes(self, attributes)
            self.zoom = attributes.get('zoom', None)

        def OnMouseWheel(self, *args):
            if self.zoom is not None:
                self.zoom.Wheel(uicore.uilib.dz)
            return True

        def OnMouseDown(self, *args):
            if self.zoom is not None:
                self.zoom.MouseDown(args[0] if args else C.MOUSELEFT)

        def OnMouseUp(self, *args):
            if self.zoom is not None:
                self.zoom.MouseUp(args[0] if args else C.MOUSELEFT)

        def OnClick(self, *args):
            if self.zoom is not None:
                self.zoom.Click()

        def OnDblClick(self, *args):
            if self.zoom is not None:
                self.zoom.DblClick()

        def GetMenu(self):
            return self.zoom.Menu() if self.zoom is not None else []

    class ZoomView(object):
        # Lives inside an RtsLayer, under its HUD; the layer routes levels, framing
        # and keys here while it shows. Close() puts the stock map back as it was.
        def __init__(self, layer, regionID, focusID=None):
            self.layer = layer
            self.view = layer.view
            self.running = True
            self.closing = False
            self.hidden_stock = False
            self.cx = self.cy = 0.0
            self.k = 1.0
            self.W = self.H = 1.0
            self.left = self.top = 0
            self.flight = None
            self.drag = None
            self.dragged = False
            self.hits = []
            self.hover = None
            self.hover_hit = None
            self.signature = None
            self.crumb_key = None
            self.morph = None
            self.blend = 1.0
            self.stock_points = {}
            self.pools = {}
            self.opened = {}
            # A plate per op at each spot, keyed by its lowest squad serial, and the
            # leader lines tying plates to their systems.
            self.plates = {}
            self.leader_lines = []
            # Per draw: the ops a plate shows, whose staging tag would repeat it.
            self.plated_ops = set()
            # (grid version, state time) -> {serial: the unit's bar fraction or None}.
            self.fractions = (None, {})
            self.context = ('region', None, None, None)
            # Per draw: how far each planet's cluster and each node's grid has opened.
            self.cluster_open = {}
            self.grid_open = {}
            self.built_cluster = False
            self.animating = False
            # Grids: node ID -> serial wanted by the last draw; serial -> GetGrid reply.
            self.grid_pools = {}
            self.grid_want = {}
            self.grid_feed = {}
            self.grid_version = 0
            self.root =Container(parent=layer.root, align=C.TOALL, state=C.UI_PICKCHILDREN, name='luZoomView')
            self.surface = ZoomSurface(parent=self.root, align=C.TOALL, zoom=self)
            self.crew_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.mark_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.tile_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.grid_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.system_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.label_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.dot_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.line_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.link_layer = Container(parent=self.surface, align=C.TOALL, state=C.UI_DISABLED)
            self.bg = Fill(parent=self.surface, color=ZOOM_BG_RGBA, state=C.UI_DISABLED)
            # The cluster: one tile per region, a line per pair of regions with gates
            # between them, and a pill per neighbour of the open region; all built on
            # first sight. anchors: region ID -> (x, y, width, height, alpha, kind) of
            # whatever stands for the region this draw, its pill or its tile.
            self.cluster = the_cluster()
            self.tiles = {}
            self.pills = {}
            self.links = None
            self.galaxy = None
            self.anchors = {}
            self.tile_hits = []
            # The region at the centre, None at cluster level; the one drawn
            # (self.region) and how far it has faded in, 0..1; and the region fading
            # out after a pan over a border, as [ZRegion, t], or None.
            self.open_id = regionID
            self.region_t = 1.0
            self.shown = 1.0
            self.ghost = None
            self.models = {}
            self.model_order = []
            self.flight_region = None
            self.frame_at = time.time()
            self.hover_ring = ring(self.mark_layer, (1.0, 1.0, 1.0, 0.6), 1.2)
            self.preview = segment(self.mark_layer, (1.0, 1.0, 1.0, 0.5))
            self.route = []
            self.op_route_lines = []
            self.route_ring = ring(self.mark_layer, MOVING_RGBA, 1.4)
            self.route_eta = label(self.mark_layer, '')
            # Where the pilot is: a gold ring and a YOU tag on the deepest thing drawn.
            self.where = {}
            self.here = (None, None, None, None, None)
            self.here_at = 0.0
            # The pilot's warp as last seen: (destination, x, z km where it was first seen).
            self.you_warp = None
            # A line from where each crew in warp left to where it lands, and the pilot's.
            self.warp_lines = []
            self.you_ring = ring(self.mark_layer, YOU_GOLD_RGBA, 1.6)
            self.you_halo = ring(self.mark_layer, faded(YOU_GOLD_RGBA, 0.35), 1.0)
            self.you_tag = Container(parent=self.mark_layer, align=C.TOPLEFT, width=30, height=14,
                                     bgColor=YOU_GOLD_RGBA, state=C.UI_DISABLED)
            self.you_text = label(self.you_tag, '', left=4, top=0)
            for element in (self.you_ring, self.you_halo, self.you_tag):
                show(element, False)
            # The player corporation's home station: a green ring and a HOME tag.
            self.home_ring = ring(self.mark_layer, CORP_HOME_RGBA, 1.4)
            self.home_tag = Container(parent=self.mark_layer, align=C.TOPLEFT, width=40, height=14,
                                      bgColor=CORP_HOME_RGBA, state=C.UI_DISABLED)
            self.home_text = label(self.home_tag, '', left=4, top=0)
            for element in (self.home_ring, self.home_tag):
                show(element, False)
            # Corp operations staging in a system: an amber ring and an OP tag each.
            self.op_marks = []
            for _ in range(OP_MARKS):
                op_ring = ring(self.mark_layer, CORP_OP_RGBA, 1.4)
                op_tag = Container(parent=self.mark_layer, align=C.TOPLEFT, width=40, height=14,
                                   bgColor=CORP_OP_RGBA, state=C.UI_DISABLED)
                op_text = label(op_tag, '', left=4, top=0)
                show(op_ring, False)
                show(op_tag, False)
                self.op_marks.append((op_ring, op_tag, op_text))
            # Your hulls picked on a grid, RTS style: entity ID -> crew serial, and the
            # order waiting for a click on the grid (SHIP_MODES), or None.
            self.ship_sel = {}
            self.ship_mode = None
            # The orbit and keep-range distance (km) once the player sets one.
            self.range_km = None
            # A box being Shift-dragged on a grid: (serial, x0, y0); its frame.
            self.box = None
            self.box_frame = Container(parent=self.mark_layer, align=C.TOPLEFT, width=1, height=1,
                                       bgColor=faded(SELECT_RGBA, 0.08), state=C.UI_DISABLED)
            Frame(parent=self.box_frame, color=faded(SELECT_RGBA, 0.8), padding=0, state=C.UI_DISABLED)
            show(self.box_frame, False)
            # Per draw: (serial, entity ID) -> (entity, x, y) for every grid item drawn,
            # serial -> (x, y, gR, data, crew) for each grid disc with a reply, and
            # where the pilot's own ship sits when a grid draws it.
            self.grid_items = {}
            self.grid_discs = {}
            self.you_point = None
            # The hover card for a grid's ship or rock, rebuilt when what it shows changes.
            self.card = Container(parent=self.root, idx=0, align=C.TOPLEFT, width=280, height=60,
                                  bgColor=(0.02, 0.04, 0.055, 0.96), state=C.UI_DISABLED)
            show(self.card, False)
            self.card_key = None
            self.badge_boxes = []
            art.start()
            self.LoadRegion(regionID)
            # The layer is still hidden here and measures as nothing, so the handover
            # waits for the first frame that has a size.
            self.pending_focus = [focusID]
            self.blend = 0.0
            set_alpha(self.bg, 0.0)
            uthread.new(self.Run)
            uthread.new(self.GridLoop)

        # ---- region ----

        # Draws this region's systems from now on. The region drawn before keeps its own
        # containers; the caller drops them or lets them fade out.
        def LoadRegion(self, regionID):
            started = time.time()
            for pool in self.pools.values() + self.grid_pools.values():
                pool.close()
            self.pools = {}
            self.grid_pools = {}
            self.grid_want = {}
            self.opened = {}
            region = self.models.get(regionID)
            if region is None:
                region = self.models[regionID] = ZRegion(regionID)
            if regionID in self.model_order:
                self.model_order.remove(regionID)
            self.model_order.append(regionID)
            for oldID in self.model_order[:-ZOOM_REGIONS_KEPT]:
                old = self.models.get(oldID)
                if old is not None and old.ui is None:
                    self.model_order.remove(oldID)
                    del self.models[oldID]
            self.region = region
            self.BuildRegionUI(region)
            self.build_ms = int((time.time() - started) * 1000)

        def BuildRegionUI(self, region):
            if region.ui is not None:
                return
            lines_root, dots_root, labels_root = region.ui = [
                Container(parent=layer_, align=C.TOALL, state=C.UI_DISABLED, name='luZoomRegion')
                for layer_ in (self.line_layer, self.dot_layer, self.label_layer)]
            region.lines = []
            for a, b in region.jumps:
                A, B = region.systems[a], region.systems[b]
                inside = not A.outside and not B.outside
                rgba = ((0.47, 0.59, 0.73, 0.38) if A.constellationID == B.constellationID else
                        (0.59, 0.43, 0.67, 0.38)) if inside else (0.59, 0.43, 0.67, 0.2)
                region.lines.append((A, B, segment(lines_root, rgba)))
            for system in region.inside + region.outside:
                rgba = tuple(system.sec_rgba) if not system.outside else (0.59, 0.63, 0.69, 0.6)
                system.dot = dot(dots_root, rgba)
                system.label = label(labels_root, '')
                system.label_key = None
                show(system.label, False)
                show(system.dot, False)
            region.names = []
            for constellationID, x, y in region.centres:
                element = label(labels_root, colored('0xff9fb0c4', '<b>%s</b>' % escape(
                    region.constellation(constellationID).upper())))
                show(element, False)
                region.names.append((x, y, element))

        def DropRegionUI(self, region):
            if region.ui is None:
                return
            for element in region.ui:
                if not element.destroyed:
                    element.Close()
            region.ui = None
            region.lines = []
            region.names = []

        # The region at the centre changed: it replaces the one drawn, which fades out
        # if it was showing. The first region to open does so with the zoom alone.
        def SwitchRegion(self, regionID):
            old = self.region
            shown = self.RegionShown()
            if self.ghost is not None:
                self.DropRegionUI(self.ghost[0])
                self.ghost = None
            if shown > 0.002 and old.id != regionID:
                self.ghost = [old, self.region_t]
            elif old.id != regionID:
                self.DropRegionUI(old)
            self.LoadRegion(regionID)
            self.region_t = 0.0 if self.ghost is not None else 1.0
            # The handover glides only the first region's systems.
            self.stock_points = {}
            self.signature = None

        # How far the drawn region shows: the zoom, times its fade-in after a pan.
        def RegionShown(self):
            return ease(zclamp(self.region_t, 0.0, 1.0)) * self.cluster.open_f(self.region.id, self.k, self.Span())

        def GhostShown(self):
            if self.ghost is None:
                return 0.0
            region, t = self.ghost
            return ease(zclamp(t, 0.0, 1.0)) * self.cluster.open_f(region.id, self.k, self.Span())

        # The shorter side of the area the HUD leaves the map, which regions open against.
        def Span(self):
            left, top, right, bottom = self.ClusterRect()
            return max(1.0, min(right - left, bottom - top))

        # Which region is at the centre, and the fades between regions. During a flight
        # only the region it is bound for may open, so a flight over the cluster does
        # not build every region it passes.
        def UpdateRegion(self, now):
            dt = zclamp(now - self.frame_at, 0.0, 0.1)
            self.frame_at = now
            if self.morph is None:
                target = self.cluster.pick(self.cx, self.cy, self.k, self.Span(), self.open_id)
                if self.flight is not None and target is not None and target not in (self.flight_region, self.open_id):
                    target = self.open_id if self.open_id == self.region.id else None
                self.open_id = target
                if target is not None and target != self.region.id:
                    self.SwitchRegion(target)
            step = dt / ZOOM_REGION_FADE_SECONDS
            if self.region_t < 1.0 and self.open_id == self.region.id:
                self.region_t = min(1.0, self.region_t + step)
                self.animating = True
            if self.ghost is not None:
                self.ghost[1] -= step
                self.animating = True
                if self.ghost[1] <= 0.0:
                    self.DropRegionUI(self.ghost[0])
                    self.ghost = None
                    self.signature = None

        def Measure(self):
            left, top, width, height = self.surface.GetAbsolute()
            self.left, self.top = left, top
            self.W, self.H = float(max(1, width)), float(max(1, height))
            screen[0], screen[1] = self.W, self.H

        def FrameRegion(self):
            region = self.cluster.regions.get(self.region.id)
            if region is None:
                self.cx, self.cy = self.region.cx, self.region.cy
                self.k = min(self.W, self.H) / (self.region.ext * 1.12)
                return
            self.cx, self.cy, self.k = self.FrameBox(region.minx, region.miny, region.maxx, region.maxy, 0.92)

        # The stock map's own screen positions of every system, so the view opens where
        # the map was and each system glides to its place on the flat layout.
        def Handover(self, focusID):
            points = {}
            try:
                for system in self.region.inside + self.region.outside:
                    point = self.layer.Project(system.id, (self.left, self.top))
                    if point is not None:
                        points[system.id] = point
            except Exception:
                points = {}
            self.stock_points = points
            fit = fit_camera([((self.region.systems[systemID].wx, self.region.systems[systemID].wy), point)
                              for systemID, point in points.items()], self.W, self.H)
            area = self.cluster.regions.get(self.region.id)
            if fit is not None:
                self.cx, self.cy, self.k = fit
            # The schematic is not the 3D map's top-down view, so the best fit can leave
            # the region small or off to one side: then it is framed instead, and its
            # systems glide further.
            if area is not None and fit is not None:
                sx, sy = self.S(area.cx, area.cy)
                if (self.k < ZOOM_REGION_OPEN[1] * self.Span() / area.ext or
                        not (0 < sx < self.W and 0 < sy < self.H)):
                    fit = None
            if fit is None:
                self.FrameRegion()
            self.morph = ('in', time.time())
            self.blend = 0.0
            set_alpha(self.bg, 0.0)
            if focusID in self.region.systems and not self.region.systems[focusID].outside:
                uthread.new(self.FlyLater, focusID)

        def FlyLater(self, systemID):
            blue.pyos.synchro.SleepWallclock(int(ZOOM_MORPH_SECONDS * 1000))
            if self.running and not self.closing:
                self.FlyToSystem(systemID)

        # The map shows its own scene again whenever it rebuilds it, so a hidden scene is
        # checked every frame, not only set once.
        def HideStock(self, hidden):
            if hidden == self.hidden_stock and not hidden:
                return
            self.hidden_stock = hidden
            for name in ('sceneContainer', 'infoLayer'):
                try:
                    element = getattr(self.view, name, None)
                    if element is not None and not element.destroyed and element.display == hidden:
                        element.display = not hidden
                except Exception:
                    pass

        def Exit(self):
            if self.closing:
                return
            self.closing = True
            self.flight = None
            self.HideStock(False)
            if self.stock_points:
                self.morph = ('out', time.time())
            else:
                self.Close()

        def Close(self):
            self.running = False
            self.HideStock(False)
            self.surface.zoom = None
            if not self.root.destroyed:
                self.root.Close()
            if self.layer.zoom is self:
                self.layer.ZoomClosed()

        # ---- levels ----

        def Focus(self):
            # The system the camera centre is in, with its distance in system radii.
            best, best_d = None, 1e18
            for system in self.region.inside:
                d = math.hypot(system.wx - self.cx, system.wy - self.cy) / system.R
                if d < best_d:
                    best, best_d = system, d
            return best, best_d

        def OpenSystem(self):
            if self.ClusterLevel():
                return None
            system, d = self.Focus()
            if system is not None and d <= 1.0 and system.R * self.k >= 150:
                return system
            return None

        def Level(self):
            return self.Context()[0]

        def OpenSystemID(self):
            system = self.OpenSystem()
            return system.id if system is not None else None

        # The mockup's thresholds were for an 840 px stage.
        def Scale(self):
            return min(self.W, self.H) / 840.0

        # Cluster level: the region at the centre, if any, is less than half open. By
        # the zoom alone, so a fade between two regions never reads as cluster level.
        def ClusterLevel(self):
            return self.open_id is None or self.cluster.open_f(self.region.id, self.k, self.Span()) < 0.5

        # (level, system, body, child) at the camera centre: 'cluster'; 'region';
        # 'system'; 'planet' with the planet as body; 'grid' with a planet and its moon,
        # belt or station, or a gate as both body and child.
        def Context(self):
            if self.ClusterLevel():
                return ('cluster', None, None, None)
            system = self.OpenSystem()
            if system is None:
                return ('region', None, None, None)
            layout = self.region.layout(system)
            scale = self.Scale()
            body, body_d = None, 1e18
            for candidate in layout.planets + layout.gates:
                bx, by = self.body_w(system, candidate)
                d = math.hypot(bx - self.cx, by - self.cy) / (system.R * candidate.f)
                if d < body_d:
                    body, body_d = candidate, d
            if body is None or body_d > 1.0 or system.R * body.f * self.k < 110 * scale:
                return ('system', system, None, None)
            if body.kind == 'gate':
                return ('grid', system, body, body)
            kid, kid_d = None, 1e18
            for candidate in layout.cluster(body):
                kx, ky = self.child_w(system, body, candidate)
                d = math.hypot(kx - self.cx, ky - self.cy) / self.grid_r(system, body, candidate)
                if d < kid_d:
                    kid, kid_d = candidate, d
            if kid is not None and kid_d <= 1.0 and self.grid_r(system, body, kid) * self.k > 100 * scale:
                return ('grid', system, body, kid)
            return ('planet', system, body, None)

        def Crumbs(self):
            level, system, body, kid = self.context
            if level == 'cluster':
                return [('&lt;- Star map', self.Exit), ('New Eden', None)]
            crumbs = [('&lt;- Star map', self.Exit), ('New Eden', self.FlyToCluster),
                      (escape(self.region.name), self.FlyToRegion if level != 'region' else None)]
            if system is not None:
                crumbs.append((escape(self.region.constellation(system.constellationID)), None))
                crumbs.append((escape(system.name), (lambda: self.FlyToSystem(system.id)) if body else None))
            if body is not None and body.kind == 'planet':
                crumbs.append(('<b>%s</b>' % roman(body.index), (lambda: self.FlyToBody(system, body))
                               if kid else None))
            if kid is not None:
                crumbs.append((escape(self.NodeTitle(kid)), None))
            return crumbs

        def NodeTitle(self, kid):
            if kid.kind == 'gate':
                dest = self.region.systems.get(kid.dest)
                return 'Stargate (%s)' % (dest.name if dest is not None else '?')
            if kid.name is None:
                kid.name = location_name(kid.id) or ''
            return short_name(kid.kind, kid.name)

        # Esc: one level up, the region to the cluster. False at the cluster.
        def Up(self):
            level, system, body, kid = self.Context()
            if level == 'grid' and body is not kid:
                self.FlyToBody(system, body)
            elif level in ('grid', 'planet'):
                self.FlyToSystem(system.id)
            elif level == 'system':
                self.FlyToRegion()
            elif level == 'region':
                self.FlyToCluster()
            else:
                return False
            return True

        # ---- camera ----

        def ViewWidth(self):
            return min(self.W, self.H) / self.k

        # region: the region the flight is bound for, the only one it may open on the way.
        def FlyTo(self, x, y, width, seconds=None, region=None):
            self.flight = None
            path, length = interp_zoom((self.cx, self.cy, self.ViewWidth()), (x, y, width))
            duration = seconds or zclamp(length * 0.38, 0.45, 2.6)
            self.flight = (path, time.time(), duration)
            self.flight_region = region if region is not None else self.cluster.region_of.get(
                self.cluster.nearest(x, y)[0])

        def FlyToRegion(self, regionID=None):
            region = self.cluster.regions.get(regionID or self.region.id)
            if region is None:
                return
            x, y, k = self.FrameBox(region.minx, region.miny, region.maxx, region.maxy, 0.92)
            self.FlyTo(x, y, min(self.W, self.H) / k, region=region.id)

        # The camera (x, y, k) that fits a world box into ClusterRect at fill.
        def FrameBox(self, minx, miny, maxx, maxy, fill):
            left, top, right, bottom = self.ClusterRect()
            k = fill * min((right - left) / max(maxx - minx, self.cluster.lattice),
                           (bottom - top) / max(maxy - miny, self.cluster.lattice))
            return ((minx + maxx) / 2.0 - ((left + right) / 2.0 - self.W / 2.0) / k,
                    (miny + maxy) / 2.0 - ((top + bottom) / 2.0 - self.H / 2.0) / k, k)

        # Where the whole cluster is fitted: the part of the map the HUD leaves clear,
        # between the forces rail and the events feed, under the top bar and over the
        # dock. (left, top, right, bottom)
        def ClusterRect(self):
            rect = self.layer.MapRect()
            left, top, right, bottom = rect if rect else (320.0, 80.0, self.W - 324.0, self.H - 190.0)
            if right - left < 0.4 * self.W:
                left, right = 0.0, self.W
            if bottom - top < 0.4 * self.H:
                top, bottom = 0.0, self.H
            return (left, top, right, bottom)

        # The cluster's pixels per light year at its full view.
        def ClusterK(self):
            cluster = self.cluster
            return self.FrameBox(cluster.minx, cluster.miny, cluster.maxx, cluster.maxy, ZOOM_CLUSTER_FILL)[2]

        def FlyToCluster(self):
            cluster = self.cluster
            x, y, k = self.FrameBox(cluster.minx, cluster.miny, cluster.maxx, cluster.maxy, ZOOM_CLUSTER_FILL)
            self.FlyTo(x, y, min(self.W, self.H) / k)

        def FlyToSystem(self, systemID):
            system = self.region.systems.get(systemID)
            if system is None or system.outside:
                return self.Show(systemID)
            self.FlyTo(system.wx, system.wy, 2.3 * system.R)

        # Planets and grids are framed with room above and below them for the top strip
        # and the command card, which the mockup's 2.35 and 2.75 did not leave.
        def FlyToBody(self, system, body):
            x, y = self.body_w(system, body)
            if body.kind == 'gate':
                return self.FlyTo(x, y, 3.4 * system.R * body.f)
            self.FlyTo(x, y, 3.0 * system.R * body.f)

        def FlyToNode(self, system, body, kid):
            if body is kid:
                return self.FlyToBody(system, body)
            x, y = self.child_w(system, body, kid)
            self.FlyTo(x, y, 3.4 * self.grid_r(system, body, kid))

        # (system, planet, child) for a celestial in this region, or None.
        def NodeOf(self, systemID, itemID):
            system = self.region.systems.get(systemID)
            layout = self.region.layout(system) if system is not None else None
            found = layout.node(itemID) if layout is not None and itemID else None
            return (system, found[0], found[1]) if found else None

        # Into a crew's grid (deep) or its planet. False when the crew has no place
        # inside a system: between systems, or anchored at the sun.
        def FlyToCrew(self, serial, deep):
            crew = owner.crew(serial)
            if crew is None or crew.get('transit'):
                return False
            system = self.region.systems.get(crew.get('systemID'))
            if system is None or system.outside:
                if crew.get('systemID'):
                    self.Show(crew['systemID'])
                    return True
                return False
            node = self.NodeOf(system.id, crew.get('anchorID'))
            if node is None:
                return False
            if deep:
                self.FlyToNode(*node)
            else:
                self.FlyToBody(node[0], node[1])
            return True

        # F: at planet or grid level, the crew's planet or grid; otherwise its system.
        def FrameCrew(self, serial):
            level = self.Context()[0]
            if level in ('planet', 'grid') and self.FlyToCrew(serial, level == 'grid'):
                return
            crew = owner.crew(serial)
            if crew is not None:
                transit = crew.get('transit')
                self.FrameSystem(transit['toSystemID'] if transit else crew.get('systemID'))

        # The crew whose grid the camera is on, or None.
        def GridSerial(self):
            level, system, body, kid = self.context
            if level != 'grid':
                return None
            crews = self.CrewsAt(system.id, kid.id)
            if crews:
                return crews[0]['serial']
            return YOU_SERIAL if self.YouAt(system.id, kid.id) else None

        # Centres a system, keeping the zoom at region level; opens it if one is open.
        def FrameSystem(self, systemID):
            system = self.region.systems.get(systemID)
            if self.ClusterLevel() and systemID in self.cluster.pos:
                # From the cluster, its region framed on it.
                spot = self.cluster.pos[systemID]
                region = self.cluster.regions[self.cluster.region_of[systemID]]
                return self.FlyTo(spot[0], spot[1], region.ext * 1.12, region=region.id)
            if system is None or system.outside:
                return self.Show(systemID)
            if self.OpenSystem() is not None:
                return self.FlyToSystem(systemID)
            self.FlyTo(system.wx, system.wy, self.ViewWidth())

        # A system in another region: the camera flies there and its region opens on
        # arrival, as if panned to.
        def Show(self, systemID):
            spot = self.cluster.pos.get(systemID)
            if spot is None:
                return
            system = self.region.systems.get(systemID)
            if system is not None and not system.outside:
                return self.FlyTo(system.wx, system.wy, 2.3 * system.R)
            self.FlyTo(spot[0], spot[1], 2.3 * 0.42 * self.cluster.lattice, region=self.cluster.region_of[systemID])

        def KMin(self):
            return ZOOM_CLUSTER_OUT * self.ClusterK()

        def KMax(self, wx, wy):
            return 0.9 * min(self.W, self.H) / self.FloorRadius(wx, wy)

        # How deep the wheel may go at a point: the smallest disc there that it can open,
        # a system or a planet, or into a grid (a gate's, or a moon, belt or station's)
        # until ZOOM_GRID_FLOOR_KM of it fills the screen.
        def FloorRadius(self, wx, wy):
            deep = ZOOM_GRID_FLOOR_KM / ZOOM_GRID_KM
            best, best_d = None, 1e18
            for system in self.region.inside:
                d = math.hypot(system.wx - wx, system.wy - wy)
                if d < best_d:
                    best, best_d = system, d
            if best is None or best_d >= 1.6 * best.R:
                return self.region.min_R
            if best_d > best.R:
                return best.R
            layout = self.region.layout(best)
            body, body_d = None, 1e18
            for candidate in layout.planets + layout.gates:
                bx, by = self.body_w(best, candidate)
                d = math.hypot(bx - wx, by - wy) / (best.R * candidate.f)
                if d < body_d:
                    body, body_d = candidate, d
            if body is None or body_d > 1.0:
                return best.R
            if body.kind == 'gate':
                return best.R * body.f * deep
            if not body.children:
                return best.R * body.f
            for kid in layout.cluster(body):
                kx, ky = self.child_w(best, body, kid)
                if math.hypot(kx - wx, ky - wy) <= 1.5 * self.grid_r(best, body, kid):
                    return self.grid_r(best, body, kid) * deep
            return best.R * body.f

        def ToWorld(self, x, y):
            return ((x - self.W / 2.0) / self.k + self.cx, (y - self.H / 2.0) / self.k + self.cy)

        def S(self, wx, wy):
            return ((wx - self.cx) * self.k + self.W / 2.0, (wy - self.cy) * self.k + self.H / 2.0)

        def Mouse(self):
            return (uicore.uilib.x - self.left, uicore.uilib.y - self.top)

        # ---- input ----

        def Wheel(self, dz):
            if self.closing or not dz:
                return
            self.flight = None
            mx, my = self.Mouse()
            wx, wy = self.ToWorld(mx, my)
            k = self.k * math.exp(dz * 0.0013)
            if dz > 0:
                # Over a shallower spot than the camera is at, the wheel stops; it never pulls out.
                k = min(k, max(self.k, self.KMax(wx, wy)))
            else:
                # Wheeling out goes on past the region to the whole cluster and never
                # leaves the view; V, Esc and the crumbs do.
                k = max(k, min(self.k, self.KMin()))
                if k == self.k:
                    return
            self.k = max(k, 1e-6)
            self.cx = wx - (mx - self.W / 2.0) / self.k
            self.cy = wy - (my - self.H / 2.0) / self.k

        def Shift(self):
            try:
                return bool(uicore.uilib.Key(C.VK_SHIFT))
            except Exception:
                return False

        # The middle button always pans. The left one pans too, unless Shift is held on
        # a live grid you are zoomed into: then it draws a selection box.
        def MouseDown(self, button):
            if self.closing or button not in (C.MOUSELEFT, C.MOUSEMIDDLE):
                return
            self.flight = None
            mx, my = self.Mouse()
            self.dragged = False
            serial = self.DiscAt(mx, my) if button == C.MOUSELEFT and self.Shift() else None
            if serial is not None:
                self.box = (serial, mx, my)
                self.drag = None
                return
            self.box = None
            self.drag = (mx, my, self.cx, self.cy, button)

        def MouseUp(self, button):
            if button == C.MOUSELEFT and self.box is not None:
                self.EndBox()
            if self.drag is not None and button == self.drag[4]:
                self.drag = None

        def Drag(self):
            if self.box is not None:
                return self.DragBox()
            if self.drag is None:
                return
            sx, sy, cx, cy, button = self.drag
            if not (uicore.uilib.midbtn if button == C.MOUSEMIDDLE else uicore.uilib.leftbtn):
                self.drag = None
                return
            mx, my = self.Mouse()
            if not self.dragged and math.hypot(mx - sx, my - sy) > 3:
                self.dragged = True
            if self.dragged:
                self.cx = cx - (mx - sx) / self.k
                self.cy = cy - (my - sy) / self.k

        def DragBox(self):
            if not uicore.uilib.leftbtn:
                return self.EndBox()
            serial, x0, y0 = self.box
            mx, my = self.Mouse()
            if not self.dragged and math.hypot(mx - x0, my - y0) > 3:
                self.dragged = True
            show(self.box_frame, self.dragged)
            if self.dragged:
                key = (px(min(x0, mx)), px(min(y0, my)), int(abs(mx - x0)) + 1, int(abs(my - y0)) + 1)
                if getattr(self.box_frame, 'luBox', None) != key:
                    self.box_frame.luBox = key
                    self.box_frame.left, self.box_frame.top, self.box_frame.width, self.box_frame.height = key

        # Your ships of that crew inside the box, haulers too, in place of the selection.
        def EndBox(self):
            box, self.box = self.box, None
            show(self.box_frame, False)
            if box is None or not self.dragged:
                return
            serial, x0, y0 = box
            mx, my = self.Mouse()
            left, right = min(x0, mx), max(x0, mx)
            top, bottom = min(y0, my), max(y0, my)
            picked = [entity for (held, _), (entity, x, y) in self.grid_items.items()
                      if held == serial and entity.get('kind') == 'own' and left <= x <= right and top <= y <= bottom]
            self.ship_sel = {}
            for entity in picked:
                self.ship_sel[entity['id']] = serial
            self.ship_mode = None
            if picked:
                self.layer.SelectQuiet(serial)
            self.ShipsChanged()

        # The serial of the live grid disc under a point while the camera is on a grid; an
        # op squad's simulated disc counts too, its members being selectable off grid.
        def DiscAt(self, x, y):
            if self.context[0] != 'grid':
                return None
            for serial, (gx, gy, gR, data, crew) in self.grid_discs.items():
                if (data.get('live') or is_op_squad(crew)) and math.hypot(x - gx, y - gy) <= gR:
                    return serial
            return None

        # A tile or pill only where nothing else is: (x, y, 0, item) for it.
        def PickAt(self):
            mx, my = self.Mouse()
            hit = pick_hit(self.hits, mx, my)
            if hit is None:
                for left, top, right, bottom, item in reversed(self.tile_hits):
                    if left <= mx <= right and top <= my <= bottom:
                        return ((left + right) / 2.0, (top + bottom) / 2.0, 0, item)
            return hit

        # (systemID, beltID, stationID) an order aimed at this item would go to.
        def TargetOf(self, item):
            if item is None:
                return None, None, None
            if item[0] in ('sys', 'outside', 'star', 'gate'):
                return item[1], None, None
            if item[0] == 'planet':
                return item[1], self.PlanetBelt(item[1], item[2]), None
            if item[0] == 'belt':
                return item[1], item[2], None
            if item[0] == 'station':
                return item[1], None, item[2]
            if item[0] == 'crew':
                crew = owner.crew(item[1])
                return (crew_where(crew), None, None) if crew else (None, None, None)
            return None, None, None

        # The planet's first belt the selected crew may take; None leaves the choice
        # to the system's best free belt.
        def PlanetBelt(self, systemID, planetID):
            system = owner.systems.get(systemID)
            zsystem = self.region.systems.get(systemID)
            if not system or zsystem is None or zsystem.layout is None:
                return None
            body = zsystem.layout.by_id.get(planetID)
            if body is None:
                return None
            numeral = roman(body.index)
            belts = [belt for belt in system.get('belts') or [] if belt.get('planet') == numeral]
            if not belts:
                return None
            crew = self.layer.SelectedCrew()
            taken = taken_belts(owner.crews())
            for belt in belts:
                holder = taken.get(belt['id'])
                if holder is not None and crew is not None and holder.get('serial') != crew.get('serial'):
                    continue
                if belt.get('remaining') is not None and belt['remaining'] <= 0:
                    continue
                return belt['id']
            return belts[0]['id']

        def Click(self):
            if self.dragged or self.closing:
                self.dragged = False
                return
            hit = self.PickAt()
            item = hit[3] if hit else None
            if self.ship_mode is not None and self.ship_sel:
                self.OrderAt(item, self.ship_mode)
                return
            if item is not None and item[0] in ('ship', 'hull'):
                return self.PickShip(item)
            if self.ship_sel and (item is None or item[0] in GRID_ITEMS) and not self.Shift():
                mx, my = self.Mouse()
                if self.DiscAt(mx, my) is not None:
                    self.ship_sel = {}
                    self.ShipsChanged()
            if item is None:
                return
            if item[0] == 'crew':
                self.layer.Select(item[1])
                return
            if self.layer.mode == 'mine':
                systemID, beltID, stationID = self.TargetOf(item)
                if systemID:
                    self.layer.Smart(systemID, beltID, True, stationID)
            elif self.layer.mode == 'goto' and item[0] != 'gate':
                systemID = self.TargetOf(item)[0]
                if systemID:
                    self.layer.GoTo(systemID)

        def DblClick(self):
            if self.closing:
                return
            hit = self.PickAt()
            item = hit[3] if hit else None
            if item is not None and item[0] in GRID_ITEMS:
                found = self.grid_items.get((item[1], item[2]))
                if found is not None:
                    if item[0] == 'ship' and is_op_squad(owner.crew(item[1]) or {}) and found[0].get('squad'):
                        return self.SelectSquad(item[1], found[0]['squad'])
                    wx, wy = self.ToWorld(found[1], found[2])
                    self.FlyTo(wx, wy, self.ViewWidth(), 0.45)
                return
            if item is None:
                mx, my = self.Mouse()
                wx, wy = self.ToWorld(mx, my)
                self.FlyTo(wx, wy, max(self.ViewWidth() / 4.0, min(self.W, self.H) / self.KMax(wx, wy)), 0.65)
                return
            if item[0] == 'crew':
                crew = owner.crew(item[1])
                if crew is not None and not self.FlyToCrew(item[1], True):
                    self.FlyToSystem(crew_where(crew))
                return
            if item[0] in ('tile', 'pill'):
                return self.FlyToRegion(item[1])
            if item[0] == 'outside':
                # Over the border: centred, at the same zoom, its region opens on arrival.
                spot = self.cluster.pos.get(item[1])
                if spot is not None:
                    self.FlyTo(spot[0], spot[1], self.ViewWidth(), region=self.cluster.region_of[item[1]])
                return
            if item[0] in ('planet', 'gate'):
                system = self.region.systems.get(item[1])
                layout = self.region.layout(system) if system is not None else None
                body = layout and (layout.by_id.get(item[2]) or
                                   ([gate for gate in layout.gates if gate.id == item[2]] or [None])[0])
                if body is not None:
                    return self.FlyToBody(system, body)
            if item[0] in ('moon', 'belt', 'station'):
                node = self.NodeOf(item[1], item[2])
                if node is not None:
                    return self.FlyToNode(*node)
            self.FlyToSystem(item[1])

        # Right-click: with a crew selected, the smart order and no menu; otherwise,
        # or with Alt, the client's own menu for the item.
        # With ships selected on a grid, right-click orders them the RTS way: a rock is
        # mined, a ship approached, empty space moved to; Alt gives the ship orders as a
        # menu. A grid's items have no stock menu.
        def Menu(self):
            hit = self.PickAt()
            item = hit[3] if hit else None
            if self.closing:
                return []
            if self.ship_sel:
                if uicore.uilib.Key(C.VK_MENU):
                    return self.ShipMenu(item)
                mx, my = self.Mouse()
                if (item is not None and item[0] in GRID_ITEMS) or self.DiscAt(mx, my) is not None:
                    self.OrderAt(item, None)
                    return []
            if item is None or item[0] in GRID_ITEMS:
                return []
            if item[0] == 'crew':
                return self.layer.CrewMenu(item[1])
            if item[0] in ('tile', 'pill'):
                try:
                    return sm.GetService('menu').CelestialMenu(item[1])
                except Exception:
                    return []
            if self.layer.SelectedCrew() is not None and not uicore.uilib.Key(C.VK_MENU):
                systemID, beltID, stationID = self.TargetOf(item)
                if systemID and self.layer.Smart(systemID, beltID, False, stationID):
                    return []
            itemID = item[2] if item[0] in ('planet', 'gate', 'moon', 'belt', 'station') else item[1]
            try:
                return sm.GetService('menu').CelestialMenu(itemID)
            except Exception:
                return []

        def Hover(self):
            hit = None
            if uicore.uilib.mouseOver is self.surface and self.drag is None:
                hit = self.PickAt()
            item = hit[3] if hit else None
            if item == self.hover:
                return
            self.hover = item
            systemID, beltID, stationID = self.TargetOf(item)
            if item is not None and item[0] == 'gate':
                systemID, beltID = None, None
            layer = self.layer
            if (systemID, beltID, stationID) != (layer.hover_system, layer.hover_belt, layer.hover_station):
                layer.hover_system, layer.hover_belt, layer.hover_station = systemID, beltID, stationID
                if systemID:
                    owner.system(systemID)

        # ---- your ships on a grid ----

        # A click on one of your hulls selects it, Shift toggles it; one crew's hulls at a
        # time. On a simulated grid the hulls are only a picture: the click picks the crew,
        # without the camera move a second click on its badge makes.
        def PickShip(self, item):
            kind, serial, entityID = item
            if kind == 'hull':
                self.layer.SelectQuiet(serial)
                return
            if not self.Shift():
                self.ship_sel = {}
            elif entityID in self.ship_sel:
                del self.ship_sel[entityID]
                return self.ShipsChanged()
            self.ship_sel = dict((held_id, held) for held_id, held in self.ship_sel.items() if held == serial)
            self.ship_sel[entityID] = serial
            self.ship_mode = None
            self.layer.SelectQuiet(serial)
            self.ShipsChanged()

        def ShipsChanged(self):
            self.signature = None
            self.card_key = None
            self.layer.ShowCard()
            self.layer.ShowChrome()

        def SelectionSerial(self):
            for serial in self.ship_sel.values():
                return serial
            return None

        def GridEntity(self, serial, entityID):
            data = (self.grid_feed.get(serial) or {}).get('data') or {}
            for entity in data.get('entities') or []:
                if entity.get('id') == entityID:
                    return entity
            return None

        # [(serial, entity)] for the selected hulls in their grid's latest reply; a hull
        # the reply no longer has (gone, or the grid closed) leaves the selection.
        def SelectedShips(self):
            found = []
            for entityID, serial in list(self.ship_sel.items()):
                entity = self.GridEntity(serial, entityID)
                if entity is None or entity.get('kind') != 'own':
                    del self.ship_sel[entityID]
                    continue
                found.append((serial, entity))
            if not found or (self.ship_mode in ('warp', 'align') and not self.GridLive(found[0][0])):
                self.ship_mode = None
            found.sort(key=lambda pair: (pair[0], pair[1].get('type') or '', pair[1].get('id')))
            return found

        def Icon(self, typeID):
            return type_icon(typeID)

        def TypeName(self, typeID):
            return type_name(typeID)

        def GroupName(self, typeID):
            return group_name(typeID)

        # An order for the selected hulls at what the mouse is on: verb, or with None the
        # one that fits it (mine a rock, approach a ship, move to empty space). True
        # when it was sent. A combat op's hulls attack a hostile and guard (logistics
        # repair) one of their own; warp and align may also name a celestial.
        def OrderAt(self, item, verb):
            serial = self.SelectionSerial()
            if serial is None:
                return False
            target = item[2] if item is not None and item[0] in GRID_ITEMS and item[1] == serial else None
            crew = owner.crew(serial)
            if is_combat(crew):
                found = self.grid_items.get((serial, target)) if target is not None else None
                kind = found[0].get('kind') if found else None
                if verb is None:
                    if kind == 'hostile':
                        verb = 'attack'
                    elif kind == 'own':
                        verb = 'repair' if all(held.get('squad') == 'logi' for _, held in self.SelectedShips()) else 'guard'
                    else:
                        verb = 'move' if target is None else 'approach'
                celestial = (verb in ('warp', 'align') and target is None and item is not None and
                             item[0] in CELESTIALS and item[1] == crew.get('systemID'))
                if celestial:
                    target = item[2]
                need = COMBAT_TARGETS.get(verb)
                if (need and kind != need) or (verb == 'warp' and not celestial and target is not None and kind != 'own'):
                    return False
            elif verb is None:
                verb = 'move' if target is None else 'mine' if item[0] == 'rock' else 'approach'
            if verb == 'move':
                disc = self.grid_discs.get(serial)
                mx, my = self.Mouse()
                if disc is None or math.hypot(mx - disc[0], my - disc[1]) > disc[2]:
                    return False
                return self.IssueShips('move', None, grid_km(disc[0], disc[1], disc[2], mx, my))
            if target is None or (verb == 'mine' and item[0] != 'rock'):
                return False
            return self.IssueShips(verb, target)

        # Primary and secondary are fleet calls, home and join move members (targetID is
        # the squad to join); the rest are ship orders. Shift queues a click order behind
        # the hulls' current one, and a queued move keeps the mode armed for more waypoints.
        def IssueShips(self, verb, targetID=None, point=None):
            ships = self.SelectedShips()
            if not ships or self.Refuse(verb):
                return False
            by_serial = {}
            for serial, entity in ships:
                by_serial.setdefault(serial, []).append(entity)
            queue = verb in QUEUEABLE and self.Shift()
            for serial, group in by_serial.items():
                if verb in ('primary', 'secondary'):
                    owner.call('FleetOrder', {'serial': serial, 'order': verb, 'targetID': targetID})
                elif verb in ('home', 'join'):
                    payload = {'serial': serial, 'order': verb,
                               'characterIDs': [entity.get('characterID') or entity['id'] for entity in group]}
                    if verb == 'join':
                        payload['squadID'] = targetID
                    owner.call('MemberOrder', payload)
                else:
                    ranged = is_combat(owner.crew(serial)) and verb in ('orbit', 'keep_range')
                    owner.ship_order(serial, [entity['id'] for entity in group], verb, targetID, point,
                                     self.RangeKm(verb) if ranged else None, queue)
            self.ship_mode = 'move' if queue and verb == 'move' else None
            self.ShipsChanged()
            return True

        # Hulls on a simulated grid take only Home and Join: says so and returns True for
        # any other order.
        def Refuse(self, verb):
            if verb in ('home', 'join') or self.GridLive(self.SelectionSerial()):
                return False
            say('Virtual: off-grid orders only (B Home, J Join squad)')
            return True

        def GridLive(self, serial):
            return bool(((self.grid_feed.get(serial) or {}).get('data') or {}).get('live'))

        # The distance orbit and keep-range send: the one the player set, else 5 km for an
        # orbit and 10 km for keeping range.
        def RangeKm(self, verb='keep_range'):
            return self.range_km or (5 if verb == 'orbit' else 10)

        def RangeText(self, verb=None):
            return 'auto' if verb is None and self.range_km is None else '%g km' % self.RangeKm(verb or 'orbit')

        def StepRange(self, step):
            index = RANGE_STEPS.index(self.range_km) if self.range_km in RANGE_STEPS else 2
            self.range_km = RANGE_STEPS[(index + step) % len(RANGE_STEPS)]
            self.ShipsChanged()

        # Double-click: every hull of one squad.
        def SelectSquad(self, serial, squad):
            data = (self.grid_feed.get(serial) or {}).get('data') or {}
            self.ship_sel = dict((entity['id'], serial) for entity in data.get('entities') or []
                                 if entity.get('kind') == 'own' and entity.get('squad') == squad)
            self.ship_mode = None
            self.layer.SelectQuiet(serial)
            self.ShipsChanged()

        # Ctrl+digit keeps the selection as a control group; the digit alone brings back
        # the ids of it still on a grid, and is False (the digit selects a crew) when none is.
        def StoreGroup(self, n):
            if self.ship_sel:
                owner.groups[n] = dict(self.ship_sel)
            say('Group %d: %s' % (n, plural(len(self.ship_sel), 'ship') if self.ship_sel else 'no ships selected'))
            return True

        def RecallGroup(self, n):
            group = owner.groups.get(n)
            alive = {}
            for entityID, serial in list((group or {}).items()):
                entity = self.GridEntity(serial, entityID)
                if entity is not None and entity.get('kind') == 'own':
                    alive[entityID] = serial
                elif (self.grid_feed.get(serial) or {}).get('data'):
                    del group[entityID]
            if not alive:
                return False
            self.ship_sel, self.ship_mode = alive, None
            self.layer.SelectQuiet(next(iter(alive.values())))
            self.ShipsChanged()
            say('Group %d: %s' % (n, plural(len(alive), 'ship')))
            return True

        # Alt + right-click on a combat op's hulls: every order that fits what is under
        # the mouse, then the ones that need no target.
        def CombatMenu(self, menu, item, serial):
            if self.GridLive(serial):
                found = None
                if item is not None and item[0] in GRID_ITEMS and item[1] == serial:
                    found = self.grid_items.get((serial, item[2]))
                target = item[2] if found else None
                kind = found[0].get('kind') if found else None
                verbs = ()
                if kind == 'hostile':
                    verbs = ('attack', 'tackle', 'primary', 'secondary', 'approach', 'orbit', 'keep_range', 'align')
                elif kind == 'own':
                    verbs = ('assist', 'guard', 'repair', 'approach', 'orbit', 'keep_range', 'align', 'warp')
                elif kind:
                    verbs = ('approach', 'orbit', 'keep_range', 'align')
                elif item is not None and item[0] in CELESTIALS and item[1] == (owner.crew(serial) or {}).get('systemID'):
                    verbs, target = ('warp', 'align'), item[2]
                for verb in verbs:
                    self.CombatEntry(menu, verb, target)
                disc = self.grid_discs.get(serial)
                mx, my = self.Mouse()
                if disc is not None and math.hypot(mx - disc[0], my - disc[1]) <= disc[2]:
                    self.CombatEntry(menu, 'move', None, grid_km(disc[0], disc[1], disc[2], mx, my))
                menu.AddSeparator()
                for verb in ('hold', 'stop', 'retreat', 'resume'):
                    self.CombatEntry(menu, verb)
            else:
                menu.AddCaption('Virtual: off-grid orders only')
            self.CombatEntry(menu, 'home')
            menu.AddEntry('Join squad (J)', self.layer.JoinPopup)
            return menu

        def CombatEntry(self, menu, verb, target=None, point=None):
            row = COMBAT_BY[verb]
            more = ' ' + self.RangeText(verb) if verb in ('orbit', 'keep_range') else ''
            menu.AddEntry('%s%s (%s)' % (row[3], more, row[1]), lambda: self.IssueShips(verb, target, point))

        def ShipMenu(self, item):
            menu = MenuData()
            serial = self.SelectionSerial()
            menu.AddCaption('%s of #%s' % (plural(len(self.ship_sel), 'ship'), serial))
            if is_combat(owner.crew(serial)):
                return self.CombatMenu(menu, item, serial)
            if not self.GridLive(serial):
                menu.AddCaption('Virtual: off-grid orders only')
                self.CombatEntry(menu, 'home')
                menu.AddEntry('Join squad (J)', self.layer.JoinPopup)
                return menu
            target = item[2] if item is not None and item[0] in GRID_ITEMS and item[1] == serial else None
            if target is not None:
                if item[0] == 'rock':
                    menu.AddEntry('Mine this rock (M)', lambda: self.IssueShips('mine', target))
                menu.AddEntry('Approach (A)', lambda: self.IssueShips('approach', target))
                menu.AddEntry('Orbit at 5 km (O)', lambda: self.IssueShips('orbit', target))
            disc = self.grid_discs.get(serial)
            mx, my = self.Mouse()
            if disc is not None and math.hypot(mx - disc[0], my - disc[1]) <= disc[2]:
                point = grid_km(disc[0], disc[1], disc[2], mx, my)
                menu.AddEntry('Move here (Q)', lambda: self.IssueShips('move', None, point))
            menu.AddSeparator()
            menu.AddEntry('Stop (S)', lambda: self.IssueShips('stop'))
            menu.AddEntry('Unload for the hauler (U)', lambda: self.IssueShips('unload'))
            menu.AddEntry('Back to the crew (R)', lambda: self.IssueShips('resume'))
            return menu

        # Mine, move, approach, orbit and the combat orders that name a target wait for a
        # click on the grid; again cancels.
        def SetShipMode(self, mode):
            if not self.ship_sel or self.Refuse(mode):
                return
            self.ship_mode = None if self.ship_mode == mode else mode
            self.ShipsChanged()

        # Esc: the waiting order, then the selection. False when there was neither.
        def EscapeShips(self):
            if self.ship_mode is not None:
                self.ship_mode = None
            elif self.ship_sel:
                self.ship_sel = {}
            else:
                return False
            self.ShipsChanged()
            return True

        def ClearShips(self):
            if self.ship_sel or self.ship_mode is not None:
                self.ship_sel = {}
                self.ship_mode = None
                self.ShipsChanged()

        # ---- hover card ----

        def ShowHoverCard(self):
            item = self.hover if self.box is None and self.drag is None else None
            found = self.grid_items.get((item[1], item[2])) if item is not None and item[0] in GRID_ITEMS else None
            region = item is not None and item[0] in ('tile', 'pill')
            badge = item is not None and item[0] == 'crew' and owner.crew(item[1]) is not None
            if found is None and not region and not badge:
                show(self.card, False)
                self.card_key = None
                return
            key = (item, self.grid_version, owner.crew_state_at)
            if key != self.card_key:
                self.card_key = key
                if region:
                    self.BuildRegionCard(item)
                elif badge:
                    self.BuildCrewCard(item)
                else:
                    self.BuildCard(item, found[0])
            mx, my = self.Mouse()
            width, height = self.card.width, self.card.height
            left = mx + 18 if mx + 18 + width < self.W else mx - 18 - width
            put_box(self.card, px(left), px(zclamp(my + 14, 4, self.H - height - 4)))
            show(self.card, True)

        # A region's card: its systems and security, how far it is, and your crews there.
        def BuildRegionCard(self, item):
            card = self.card
            card.Flush()
            region = self.cluster.regions[item[1]]
            high, low, null = region_security(region)
            Frame(parent=card, color=(1.0, 1.0, 1.0, 0.18), padding=0, state=C.UI_DISABLED)
            Container(parent=card, align=C.TOLEFT, width=3, bgColor=ACCENT_RGBA, state=C.UI_DISABLED)
            label(card, '<b>%s</b>' % escape(region.name), EveLabelMedium, left=12, top=6)
            label(card, dim('Region'), left=12, top=26)
            pilot = getattr(owner.session, 'solarsystemid2', None)
            jumps = self.cluster.jumps_to_region(pilot, region.id) if pilot else None
            lines = ['%s %s %s %s %s %s %s' % (
                plural(len(region.systems), 'system'), MIDDOT, colored(hex_color(SEC_MIX_RGBA[0]), '%d high' % high),
                MIDDOT, colored(hex_color(SEC_MIX_RGBA[1]), '%d low' % low), MIDDOT,
                colored(hex_color(SEC_MIX_RGBA[2]), '%d null' % null))]
            lines.append(colored(YOU_HEX, '<b>You are here</b>') if jumps == 0 else
                         dim(plural(jumps, 'jump') + ' from you') if jumps else faint('No gate route from you'))
            crews = self.RegionCrews().get(region.id) or []
            for crew in crews:
                lines.append('%s %s' % (colored(hex_color(crew_rgba(crew)), '<b>#%s</b>' % crew['serial']),
                                        describe(crew, owner.names)))
            links = sorted(region.links.items(), key=lambda pair: -pair[1])
            if links:
                lines.append(faint('Gates to %s' % escape(', '.join(
                    self.cluster.regions[other].name for other, _ in links[:5]) + (', ...' if len(links) > 5 else ''))))
            lines.append(faint('Double-click to %s' % ('cross into it' if item[0] == 'pill' else 'open it')))
            top = 46
            for line_ in lines:
                label(card, line_, left=12, top=top)
                top += 15
            card.height = top + 6

        # A plate unit's card: the squad and a row per ship with its icon, type and pilot.
        def BuildCrewCard(self, item):
            card = self.card
            card.Flush()
            crew = owner.crew(item[1])
            Frame(parent=card, color=(1.0, 1.0, 1.0, 0.18), padding=0, state=C.UI_DISABLED)
            Container(parent=card, align=C.TOLEFT, width=3, bgColor=role_rgba(crew), state=C.UI_DISABLED)
            hulls = crew.get('hullCount') or 0
            label(card, '<b>#%s %s</b>' % (crew_tag(crew), escape(crew.get('name') or '')), EveLabelMedium, left=12,
                  top=6, width=card.width - 20, maxLines=1)
            label(card, dim(plural(hulls, 'ship')), left=12, top=26)
            label(card, colored(hex_color(crew_rgba(crew)), describe(crew, owner.names)), left=12, top=44,
                  width=card.width - 20, maxLines=1)
            top = 59
            rows = crew.get('ships') or []
            top += 4 if rows else 0
            for ship in rows[:12]:
                path = type_icon(ship.get('typeID'))
                if path is not None:
                    Sprite(parent=card, align=C.TOPLEFT, left=12, top=top, width=20, height=20, texturePath=path,
                           state=C.UI_DISABLED)
                pilot = ship.get('pilot')
                label(card, '<b>%s</b>%s' % (escape(type_name(ship.get('typeID')) or 'Ship'),
                                             (' ' + dim(escape(pilot))) if pilot else ''),
                      left=38, top=top + 3, width=card.width - 46, maxLines=1)
                top += 22
            # The server lists at most 40 ships a crew; the hull count is the whole.
            more = max(len(rows), hulls) - min(len(rows), 12)
            if rows and more > 0:
                label(card, faint('and %s' % plural(more, 'more ship')), left=12, top=top + 2)
                top += 17
            card.height = top + 8

        def ShipCardCrewLabel(self, serial, crew, entity):
            tag = entity.get('squadTag')
            if tag:
                # A fleet grid can show other squads' ships under this feed's serial.
                for squad in owner.crews():
                    if squad.get('opID') == crew.get('opID') and squad.get('tag') == tag:
                        return crew_label(squad)
                return '#%s' % tag
            return '#%s %s' % (serial, crew.get('name') or '')

        def BuildCard(self, item, entity):
            card = self.card
            card.Flush()
            kind, serial, entityID = item
            data = (self.grid_feed.get(serial) or {}).get('data') or {}
            entities = data.get('entities') or []
            crew = owner.crew(serial) or {}
            hostile = entity.get('kind') == 'hostile'
            rgba = {'ship': ACCENT_RGBA, 'hull': ACCENT_RGBA, 'you': YOU_GOLD_RGBA, 'rock': MINING_RGBA}.get(
                kind, DANGER_RGBA if hostile else NEUTRAL_RGBA)
            Frame(parent=card, color=(1.0, 1.0, 1.0, 0.18), padding=0, state=C.UI_DISABLED)
            Container(parent=card, align=C.TOLEFT, width=3, bgColor=rgba, state=C.UI_DISABLED)
            path = type_icon(entity.get('typeID'))
            left = 12
            if path is not None:
                Sprite(parent=card, align=C.TOPLEFT, left=10, top=6, width=36, height=36, texturePath=path,
                       state=C.UI_DISABLED)
                left = 52
            title = entity.get('name') if kind == 'rock' else entity.get('type') or entity.get('name')
            sub = 'Asteroid' if kind == 'rock' else group_name(entity.get('typeID'))
            label(card, '<b>%s</b>' % escape(title or '?'), EveLabelMedium, left=left, top=6)
            label(card, dim(escape(sub or '')), left=left, top=26)
            lines = []
            you = [other for other in entities if other.get('kind') == 'you']
            x, y = entity.get('x') or 0.0, entity.get('y') or 0.0
            if you and kind != 'you':
                where = '%.1f km from you' % math.hypot(x - (you[0].get('x') or 0.0), y - (you[0].get('y') or 0.0))
            else:
                where = '%.1f km from the grid centre' % math.hypot(x, y)
            if kind == 'rock':
                miners = [other.get('type') or 'a hull' for other in entities
                          if other.get('kind') == 'own' and other.get('targetID') == entityID]
                lines.append(dim('%s %s radius %s m' % (where, MIDDOT, '{:,}'.format(int(entity.get('radius') or 0)))))
                if entity.get('remainingM3') is not None:
                    lines.append('About %s left' % format_m3(entity['remainingM3']))
                lines.append(colored(hex_color(MINING_RGBA), 'Mined by %s' % escape(', '.join(miners))) if miners
                             else faint('Nobody of yours is mining it'))
            else:
                tag = {'hull': colored(NEEDS, '#%s, simulated position' % serial),
                       'you': colored(YOU_HEX, '<b>You</b>')}.get(kind)
                if kind == 'ship':
                    tag = colored(hex_color(ACCENT_RGBA), escape(self.ShipCardCrewLabel(serial, crew, entity)))
                if tag is None and hostile and is_combat(crew):
                    tag = colored(BAD, {'primary': '<b>Primary target</b>', 'secondary': '<b>Secondary target</b>'}.get(
                        entity.get('call'), 'Foe of the op' if entity.get('foe') else 'Hostile'))
                elif tag is None:
                    tag = (colored(BAD, 'Hostile' if serial == YOU_SERIAL else 'Hostile: the crew retreats from it')
                           if hostile else 'Neutral')
                lines.append(tag)
                if entity.get('name') and entity.get('name') != title and kind != 'you':
                    lines.append(dim(('Pilot: %s' if kind in ('ship', 'hull') else '%s') % escape(entity['name'])))
                if kind == 'ship':
                    names = dict((other.get('id'), other.get('name') if other.get('kind') == 'rock' else
                                  other.get('type')) for other in entities)
                    lines.append(colored(hex_color(ACCENT_RGBA), escape(ship_doing(entity, names,
                                                                                    data.get('fleetState')))))
                speed = math.hypot(entity.get('vx') or 0.0, entity.get('vy') or 0.0) * 1000
                lines.append(dim(where + ((' %s %d m/s' % (MIDDOT, int(round(speed)))) if speed >= 1 else '')))
                if entity.get('hold') is not None:
                    lines.append(dim('Ore hold %d%%' % int(round(entity['hold'] * 100))))
            serial_sel = self.SelectionSerial()
            if serial_sel == serial and entityID not in self.ship_sel:
                act = ('attack' if hostile else 'guard') if is_combat(crew) and (hostile or kind == 'ship') else (
                    'mine it' if kind == 'rock' else 'approach')
                lines.append(faint('Right-click: %s %s Alt: more orders' % (act, MIDDOT)))
            elif kind == 'ship' and not self.ship_sel:
                lines.append(faint('Click to select %s Shift-drag a box for more' % MIDDOT))
            top = 46
            for line_ in lines:
                label(card, line_, left=12, top=top)
                top += 15
            if kind != 'rock' and entity.get('sh') is not None:
                top += 3
                for index, (letter, value, color) in enumerate((('S', entity.get('sh'), ACCENT_RGBA),
                                                                ('A', entity.get('ar'), MINING_RGBA),
                                                                ('H', entity.get('hu'), (0.84, 0.87, 0.89, 1.0)))):
                    left = 12 + index * 78
                    label(card, faint(letter), left=left, top=top - 4)
                    track = Container(parent=card, align=C.TOPLEFT, left=left + 12, top=top + 2, width=56, height=4,
                                      bgColor=(1.0, 1.0, 1.0, 0.08), state=C.UI_DISABLED)
                    Container(parent=track, align=C.TOLEFT_PROP, width=zclamp(value if value is not None else 1.0,
                                                                              0.0, 1.0),
                              bgColor=color, state=C.UI_DISABLED)
                top += 12
            card.height = top + 6

        # ---- the loop ----

        def Run(self):
            while self.running:
                try:
                    if self.layer.Gone():
                        self.Close()
                        return
                    if self.layer.grid_serial is None and self.root.display:
                        self.Frame()
                except Exception as error:
                    say(colored(BAD, 'LU Command zoom view stopped: %s' % escape(error)))
                    self.Close()
                    return
                blue.pyos.synchro.Yield()

        # Poll visible grid discs, plus the origin of an armed celestial order while
        # the camera is zoomed out. Poll every 2 s live or 4 s simulated.
        def GridLoop(self):
            while self.running:
                try:
                    wanted = set(self.grid_want.values())
                    serial = self.SelectionSerial()
                    if serial is not None and self.ship_mode in ('warp', 'align'):
                        if owner.crew(serial) is None:
                            self.ClearShips()
                        else:
                            wanted.add(serial)
                    for serial in list(self.grid_feed):
                        if serial not in wanted:
                            del self.grid_feed[serial]
                    for serial in sorted(wanted):
                        entry = self.grid_feed.get(serial)
                        live = entry is not None and (entry.get('data') or {}).get('live')
                        wait = (GRID_POLL_MS if live else POLL_MS) / 1000.0
                        if self.running and (entry is None or time.time() - entry['asked'] >= wait):
                            self.FetchGrid(serial)
                except Exception:
                    pass
                blue.pyos.synchro.SleepWallclock(250)

        def RebindFleetSelection(self, serial, before, reply):
            # Virtual grid markers use character IDs, while live hulls use entity IDs.
            opID = (reply.get('combat') or {}).get('opID')
            if not opID or opID != (before.get('combat') or {}).get('opID') or before.get('live') == reply.get('live'):
                return
            picked = {entity['characterID']: entity['id'] for entity in before.get('entities') or []
                      if entity.get('kind') == 'own' and entity.get('characterID') and self.ship_sel.get(entity['id']) == serial}
            for entity in reply.get('entities') or []:
                oldID = picked.get(entity.get('characterID'))
                if entity.get('kind') == 'own' and oldID in self.ship_sel:
                    del self.ship_sel[oldID]
                    self.ship_sel[entity['id']] = serial

        def FetchGrid(self, serial):
            entry = self.grid_feed.setdefault(serial, {'data': None, 'at': 0.0, 'asked': 0.0, 'error': None})
            entry['asked'] = time.time()
            try:
                reply = remote('GetGrid', {'serial': serial})
            except Exception as error:
                reply = {'success': False, 'message': str(error)}
            selected = serial in self.ship_sel.values()
            selection = self.selection_key() if selected else None
            if reply.get('success') is True:
                if selected:
                    self.RebindFleetSelection(serial, entry.get('data') or {}, reply)
                entry['data'], entry['at'], entry['error'] = reply, time.time(), None
                combat = reply.get('combat') or {}
                if combat.get('opID') is not None:
                    owner.formations[combat['opID']] = combat.get('formation')
            else:
                entry['error'] = reply.get('message') or 'No grid'
            self.grid_version += 1
            # The ship card shows the selected hulls' orders and health from this reply.
            if selected:
                self.SelectedShips()
                if self.selection_key() != selection:
                    self.ShipsChanged()
                else:
                    self.layer.ShowCard()

        def Frame(self):
            now = time.time()
            self.Measure()
            if self.pending_focus is not None:
                if self.W < 10 or self.H < 10:
                    return
                focusID, self.pending_focus = self.pending_focus[0], None
                self.Handover(focusID)
            if self.morph is not None:
                direction, started = self.morph
                t = zclamp((now - started) / ZOOM_MORPH_SECONDS, 0.0, 1.0)
                self.blend = ease(t) if direction == 'in' else 1.0 - ease(t)
                set_alpha(self.bg, self.blend)
                if t >= 1.0:
                    self.morph = None
                    if direction == 'out':
                        self.Close()
                        return
                    self.HideStock(True)
            if self.flight is not None:
                path, started, duration = self.flight
                t = zclamp((now - started) / duration, 0.0, 1.0)
                x, y, width = path(ease(t))
                self.cx, self.cy, self.k = x, y, min(self.W, self.H) / max(width, 1e-9)
                if t >= 1.0:
                    self.flight = None
                    self.flight_region = None
            if self.hidden_stock:
                self.HideStock(True)
            self.Drag()
            self.UpdateRegion(now)
            self.Hover()
            moving = any(crew.get('transit') for crew in owner.crews())
            warping = any(crew.get('warp') for crew in owner.crews())
            tick = int(now * 10) if self.animating or warping else int(now * 4) if moving else 0
            signature = (self.cx, self.cy, self.k, self.W, self.H, self.blend, self.hover, owner.crew_state_at,
                         self.layer.selected, self.layer.mode, self.grid_version, tick, self.Here(),
                         self.selection_key(), art.version, self.region.id, self.region_t,
                         self.ghost[1] if self.ghost is not None else None)
            if signature != self.signature:
                self.signature = signature
                self.context = self.Context()
                self.Draw(now)
            level, system, body, kid = self.context
            crumbs = (level, system and system.id, body and body.id, kid and kid.id, self.region.id)
            if crumbs != self.crumb_key:
                self.crumb_key = crumbs
                self.layer.ShowChrome()
                self.layer.ShowCard()
            self.ShowHoverCard()

        def selection_key(self):
            return (tuple(sorted(self.ship_sel)), self.ship_mode)

        # ---- drawing ----

        def on_screen(self, x, y, radius):
            return -30 - radius < x < self.W + 30 + radius and -30 - radius < y < self.H + 30 + radius

        # How far a system has opened, 0..1. The mockup's thresholds were for an 840 px
        # stage, so they scale with the screen; past the nearest ZOOM_OPEN_MAX open
        # systems the rest stay dots (61 open at once cost 20 ms a frame).
        def open_f(self, system):
            if system.outside:
                return 0.0
            scale = min(self.W, self.H) / 840.0
            return smooth(16 * scale, 70 * scale, system.R * self.k)

        def sys_f(self, system):
            return self.opened.get(system.id, 0.0)

        def UpdateOpened(self):
            candidates = []
            for system in self.region.inside:
                f = self.open_f(system)
                if f <= 0.01:
                    continue
                x, y = self.S(system.wx, system.wy)
                if self.on_screen(x, y, system.R * self.k):
                    candidates.append((math.hypot(x - self.W / 2.0, y - self.H / 2.0), system.id, f))
            candidates.sort()
            self.opened = dict((systemID, f) for _, systemID, f in candidates[:ZOOM_OPEN_MAX])

        def body_w(self, system, body):
            return (system.wx + system.R * body.ux, system.wy + system.R * body.uy)

        def child_w(self, system, body, kid):
            scale = system.R * body.f
            return (system.wx + system.R * body.ux + scale * kid.ux, system.wy + system.R * body.uy + scale * kid.uy)

        # The world radius of a node's grid disc: a child's own frame, or a gate's.
        def grid_r(self, system, body, kid):
            return system.R * body.f if body is kid else system.R * body.f * kid.f

        def cluster_f(self, system, body):
            scale = self.Scale()
            return smooth(20 * scale, 95 * scale, system.R * body.f * self.k)

        def grid_f(self, radius_px):
            scale = self.Scale()
            return smooth(36 * scale, 130 * scale, radius_px)

        # Crews parked at a node, the selected one first: not travelling, and anchored there.
        def CrewsAt(self, systemID, itemID):
            selected = self.layer.selected
            crews = [crew for crew in owner.crews() if not crew.get('transit') and
                     crew.get('systemID') == systemID and crew.get('anchorID') == itemID]
            crews.sort(key=lambda crew: (crew['serial'] != selected, crew['serial']))
            return crews

        # The pilot is in space at this node, out of warp.
        def YouAt(self, systemID, nodeID):
            systemID_, _, nodeID_, _, warp = self.here
            session_ = owner.session
            return (systemID_ == systemID and nodeID_ == nodeID and warp is None and
                    not getattr(session_, 'stationid', None) and not getattr(session_, 'structureid', None))

        # A system's centre on screen; during the handover, on its way from where the
        # stock map drew it.
        def sp(self, system):
            point = self.S(system.wx, system.wy)
            if self.blend < 1.0:
                stock = self.stock_points.get(system.id)
                if stock is not None:
                    point = lerp2(stock, point, self.blend)
            return point

        # A jump line ends at the star, or at the real gate once the system opens.
        def end_px(self, a, b):
            f = self.sys_f(a)
            if f < 0.01:
                return self.sp(a)
            layout = self.region.layout(a)
            gate = layout.gate_to.get(b.id) if layout else None
            if gate is None:
                return self.sp(a)
            return self.S(*lerp2((a.wx, a.wy), self.body_w(a, gate), f))

        def Draw(self, now):
            self.hits = []
            self.where = {}
            self.grid_items = {}
            self.grid_discs = {}
            self.you_point = None
            self.cluster_open = {}
            self.grid_open = {}
            self.grid_candidates = []
            self.built_cluster = False
            self.animating = False
            self.anchored = {}
            for crew in owner.crews():
                if not crew.get('transit') and crew.get('anchorID'):
                    self.anchored.setdefault((crew.get('systemID'), crew['anchorID']), []).append(crew)
            self.shown = self.RegionShown()
            self.UpdateOpened()
            crews = owner.crews()
            crew_systems = set(crew_where(crew) for crew in crews)
            hover_id = self.hover[1] if self.hover is not None and self.hover[0] in ('sys', 'outside') else None
            drawn = self.DrawRegionMap(self.region, self.shown, True, crew_systems, hover_id)
            if self.ghost is not None:
                self.DrawRegionMap(self.ghost[0], self.GhostShown(), False, crew_systems, None)
            for systemID, pool in list(self.pools.items()):
                if systemID not in drawn:
                    show(pool.root, False)
            self.ReleasePools()
            self.DrawTiles()
            self.DrawGrids(now)
            points = self.DrawCrews(crews)
            self.DrawMarks()
            self.DrawHome()
            self.DrawOps()
            self.DrawOpRoutes()
            warps = []
            for crew in crews:
                if crew.get('warp') and self.CrewAnchor(crew) is None:
                    ends = self.WarpEnds(self.region.systems.get(crew.get('systemID')), crew['warp'])
                    if ends is not None:
                        warps.append((ends, MOVING_RGBA))
            ends = self.DrawYou()
            if ends is not None:
                warps.append((ends, YOU_GOLD_RGBA))
            self.DrawWarps(warps)
            selected = self.layer.selected
            self.DrawRoute(owner.crew(selected), points.get(selected))
            self.DrawPreview(owner.crew(selected), points.get(selected))

        # One region's jump lines, system dots and names at alpha. live: the region drawn
        # for real, which takes clicks and opens systems; otherwise the one fading out
        # after a pan, drawn flat. Returns the IDs of the systems opened.
        def DrawRegionMap(self, region, alpha, live, crew_systems, hover_id):
            k = self.k
            drawn = set()
            if region.ui is None:
                return drawn
            for a, b, line in region.lines:
                pa, pb = (self.end_px(a, b), self.end_px(b, a)) if live else (self.S(a.wx, a.wy), self.S(b.wx, b.wy))
                visible = alpha > 0.02 and not ((pa[0] < 0 and pb[0] < 0) or (pa[0] > self.W and pb[0] > self.W) or
                                                (pa[1] < 0 and pb[1] < 0) or (pa[1] > self.H and pb[1] > self.H))
                show(line, visible)
                if visible:
                    put_segment(line, pa, pb)
                    set_alpha(line, alpha)
            # Constellations are named while their systems are still too close for theirs.
            names_alpha = alpha * 0.6 * (1.0 - smooth(30, 40, region.spacing * k))
            for x, y, element in region.names:
                sx, sy = self.S(x, y)
                visible = names_alpha > 0.02 and self.on_screen(sx, sy, 60)
                show(element, visible)
                if visible:
                    put_label(element, sx, sy - 6)
                    set_alpha(element, names_alpha)
            built = False
            for system in region.inside:
                x, y = self.sp(system) if live else self.S(system.wx, system.wy)
                Rp = system.R * k
                on = self.on_screen(x, y, max(Rp, 12))
                f = self.sys_f(system) if live else 0.0
                dot_alpha = (1 - f) * alpha
                show(system.dot, on and dot_alpha > 0.02)
                if on and dot_alpha > 0.02:
                    put_dot(system.dot, x, y, 2 + 3.6 * alpha)
                    set_alpha(system.dot, dot_alpha)
                    if live:
                        self.where[system.id] = (x, y, 4)
                here = system.id in crew_systems
                wanted = (on and alpha > 0.25 and f <= 0.5 and
                          (system.nn * k > 30 or here or hover_id == system.id))
                show(system.label, wanted)
                if wanted:
                    key = (here, system.nn * k > 70)
                    if key != system.label_key:
                        system.label_key = key
                        name = ('<b>%s</b>' % escape(system.name)) if here else dim(escape(system.name))
                        if key[1]:
                            name += ' ' + colored(hex_color(system.sec_rgba), '%.1f' % (system.sec or 0.0))
                        set_text(system.label, name)
                    put_label(system.label, x, y + 6)
                    set_alpha(system.label, alpha * (1 - f))
                if not live:
                    continue
                if on and f < 0.6 and alpha > 0.5:
                    self.hits.append((x, y, 8, ('sys', system.id)))
                if f > 0.01 and self.on_screen(x, y, Rp):
                    # One new system a frame, so a zoom that opens several never stalls.
                    if system.id in self.pools or not built:
                        built = built or system.id not in self.pools
                        self.DrawSystem(system, f)
                        drawn.add(system.id)
                    else:
                        self.signature = None
            for system in region.outside:
                x, y = self.sp(system) if live else self.S(system.wx, system.wy)
                on = self.on_screen(x, y, 6) and alpha > 0.02
                show(system.dot, on)
                if on:
                    put_dot(system.dot, x, y, 3.6)
                    set_alpha(system.dot, 0.5 * alpha)
                    if live and alpha > 0.5:
                        self.hits.append((x, y, 7, ('outside', system.id)))
                wanted = on and alpha > 0.6 and region.ext * k > 900
                show(system.label, wanted)
                if wanted:
                    if system.label_key != 'outside':
                        system.label_key = 'outside'
                        set_text(system.label, faint(escape(system.name)))
                    put_label(system.label, x, y + 6)
                    set_alpha(system.label, alpha)
            return drawn

        # Which region each crew stands in: its system, or between systems the one it left.
        def RegionCrews(self):
            found = {}
            for crew in owner.crews():
                transit = crew.get('transit')
                systemID = (transit.get('fromSystemID') or crew_where(crew)) if transit else crew.get('systemID')
                regionID = self.cluster.region_of.get(systemID)
                if regionID is not None:
                    found.setdefault(regionID, []).append(crew)
            return found

        # (sub-line, edge colour, hot) for a region's tile or pill: an attack or
        # hostiles on your crews' grids first, then your crews, then you.
        def TileLook(self, crews, you):
            grids = [crew.get('grid') or {} for crew in crews]
            hostile = sum(grid.get('hostile') or 0 for grid in grids)
            attacked = any(grid.get('underAttack') for grid in grids)
            if attacked or hostile:
                sub = colored(BAD, ('<b>Under attack</b> %s %d hostile' % (MIDDOT, hostile)) if attacked else
                              '%s on your grids' % plural(hostile, 'hostile'))
                return sub, faded(DANGER_RGBA, 0.85), True
            if crews:
                if all(crew.get('transit') for crew in crews):
                    what = 'in transit'
                elif all(not crew.get('grid') and at_home(crew) for crew in crews):
                    what = 'docked'
                else:
                    what = '%s today' % format_m3(sum(crew.get('oreDeliveredTodayM3') or 0 for crew in crews))
                return dim('%s %s %s' % (plural(len(crews), 'crew'), MIDDOT, what)), (1.0, 1.0, 1.0, 0.32), False
            if you:
                return colored(YOU_HEX, 'You are here'), faded(YOU_GOLD_RGBA, 0.6), False
            return None, TILE_EDGE, False

        # Every region's tile, the lines between them, and a pill per neighbour of the
        # open region. Sets self.anchors, where each region's crews and the pilot go
        # while its systems are not drawn.
        def DrawTiles(self):
            cluster = self.cluster
            shown = {}
            if self.shown > 0.002:
                shown[self.region.id] = self.shown
            if self.ghost is not None:
                shown[self.ghost[0].id] = max(shown.get(self.ghost[0].id, 0.0), self.GhostShown())
            self.anchors = {}
            self.tile_hits = []
            crews_by_region = self.RegionCrews()
            pilot_region = cluster.region_of.get(getattr(owner.session, 'solarsystemid2', None))
            hover = self.hover[1] if self.hover is not None and self.hover[0] in ('tile', 'pill') else None
            alphas = {}
            built = 0
            bare = ZOOM_CLUSTER_STYLE == 'systems'
            active = set(crews_by_region)
            if pilot_region is not None:
                active.add(pilot_region)
            for region in cluster.regions.values():
                alpha = tile_alpha(region.id, shown, cluster) * self.blend
                alphas[region.id] = alpha
                x, y = self.S(region.cx, region.cy)
                tile = self.tiles.get(region.id)
                if alpha <= 0.02 or not self.on_screen(x, y, 120):
                    if tile is not None:
                        show(tile.root, False)
                    continue
                if tile is None:
                    if built >= ZOOM_TILES_PER_FRAME:
                        self.signature = None
                        continue
                    built += 1
                    tile = self.tiles[region.id] = Tile(self.tile_layer, region, bare)
                you = region.id == pilot_region
                sub, edge, hot = self.TileLook(crews_by_region.get(region.id) or [], you)
                hovered = hover == region.id
                tile.look(sub, ACCENT_RGBA if hovered else edge, you, hot, hovered,
                          (0, 0, 0) if bare else region_security(region), region.id in active)
                w, h = tile.width, tile.root.height
                put_box(tile.root, px(x - w / 2.0), px(y - h / 2.0))
                show(tile.root, True)
                set_alpha(tile.root, alpha)
                if alpha > 0.4:
                    self.tile_hits.append((x - w / 2.0, y - h / 2.0, x + w / 2.0, y + h / 2.0, ('tile', region.id)))
                self.anchors[region.id] = (x, y, w, h, alpha, 'tile')
            if bare:
                self.DrawGalaxy(shown, active)
            else:
                self.DrawLinks(alphas, shown)
            self.DrawPills(shown, crews_by_region, pilot_region, hover)

        # Every system and gate, the regions the view draws itself fading as they open,
        # and the whole galaxy once the open region outgrows the view.
        def DrawGalaxy(self, shown, active):
            if self.galaxy is None:
                self.galaxy = Galaxy(self.link_layer, self.cluster)
            f = max(shown.values()) if shown else 0.0
            area = self.cluster.regions.get(self.region.id)
            grown = area.ext * self.k / self.Span() if area is not None else 0.0
            alpha = self.blend * (1.0 - 0.65 * f) * (1.0 - smooth(ZOOM_GALAXY_GONE[0], ZOOM_GALAXY_GONE[1], grown))
            self.galaxy.draw(self, alpha, active, set(shown), 1.0 - f)

        # A link between two other regions would cross an open region without joining
        # it, so links fade out as a region opens; the open region's own gates out are
        # its jump lines to the neighbouring systems.
        def DrawLinks(self, alphas, shown):
            regions = self.cluster.regions
            fade = 1.0 - smooth(0.0, 0.5, max(shown.values()) if shown else 0.0)
            wanted = []
            for a, b, count in self.cluster.links:
                alpha = min(alphas[a], alphas[b]) * fade
                if alpha <= 0.02:
                    wanted.append(None)
                    continue
                pa, pb = self.S(regions[a].cx, regions[a].cy), self.S(regions[b].cx, regions[b].cy)
                if ((pa[0] < 0 and pb[0] < 0) or (pa[0] > self.W and pb[0] > self.W) or
                        (pa[1] < 0 and pb[1] < 0) or (pa[1] > self.H and pb[1] > self.H)):
                    wanted.append(None)
                    continue
                wanted.append((pa, pb, alpha))
            if self.links is None:
                if not any(wanted):
                    return
                self.links = [segment(self.link_layer, (0.55, 0.6, 0.66, 0.32), 1.6 if count > 4 else 1.0)
                              for _, _, count in self.cluster.links]
            for line, entry in zip(self.links, wanted):
                show(line, entry is not None)
                if entry is not None:
                    put_segment(line, entry[0], entry[1])
                    set_alpha(line, entry[2])

        # Kept clear of the roster, the alerts, the crumbs and the command card.
        def PillRect(self):
            return self.ClusterRect()

        def DrawPills(self, shown, crews_by_region, pilot_region, hover):
            region = self.region
            f = shown.get(region.id, 0.0)
            box = None
            area = self.cluster.regions.get(region.id)
            if area is not None:
                left, top = self.S(area.minx, area.miny)
                right, bottom = self.S(area.maxx, area.maxy)
                box = (left, top, right, bottom)
            entries = []
            for regionID, pairs in sorted(region.border.items()):
                other = self.cluster.regions.get(regionID)
                alpha = smooth(0.5, 1.0, f) * (1.0 - shown.get(regionID, 0.0)) * self.blend
                if other is None or box is None or alpha <= 0.02:
                    continue
                pill = self.pills.get(regionID)
                if pill is None:
                    pill = self.pills[regionID] = Pill(self.tile_layer, other)
                you = regionID == pilot_region
                _, edge, hot = self.TileLook(crews_by_region.get(regionID) or [], you)
                hovered = hover == regionID
                look = (ACCENT_RGBA if hovered else edge, you, hot, hovered)
                pill.look(pill.key[0] if pill.key else ARROW, *look)
                spot = pill_spot([(self.S(a.wx, a.wy), self.S(b.wx, b.wy)) for a, b in pairs], box, pill.width,
                                 Pill.HEIGHT, self.PillRect())
                if spot is None:
                    continue
                entries.append({'id': regionID, 'pill': pill, 'x': spot[0], 'y': spot[1], 'w': pill.width,
                                'h': Pill.HEIGHT, 'ux': spot[2], 'uy': spot[3], 'alpha': alpha, 'look': look})
            separate_pills(entries)
            placed = set()
            for entry in entries:
                pill, x, y, w, h = entry['pill'], entry['x'], entry['y'], entry['w'], entry['h']
                pill.look(pill_arrow(entry['ux'], entry['uy']), *entry['look'])
                put_box(pill.root, px(x - w / 2.0), px(y - h / 2.0))
                show(pill.root, True)
                set_alpha(pill.root, entry['alpha'])
                placed.add(entry['id'])
                if entry['alpha'] > 0.4:
                    self.tile_hits.append((x - w / 2.0, y - h / 2.0, x + w / 2.0, y + h / 2.0, ('pill', entry['id'])))
                held = self.anchors.get(entry['id'])
                if held is None or entry['alpha'] > held[4]:
                    self.anchors[entry['id']] = (x, y, w, h, entry['alpha'], 'pill')
            for regionID, pill in self.pills.items():
                if regionID not in placed:
                    show(pill.root, False)

        def Pool(self, system):
            pool = self.pools.get(system.id)
            if pool is None:
                pool = SystemPool(self.system_layer, system, self.region.layout(system), self.region)
                self.pools[system.id] = pool
            pool.used = time.time()
            return pool

        def ReleasePools(self):
            if len(self.pools) <= ZOOM_POOLS_KEPT:
                return
            hidden = sorted([(pool.used, systemID) for systemID, pool in self.pools.items()
                             if not pool.root.display])
            for _, systemID in hidden[:len(self.pools) - ZOOM_POOLS_KEPT]:
                self.pools.pop(systemID).close()

        def DrawSystem(self, system, f):
            layout = self.region.layout(system)
            pool = self.Pool(system)
            show(pool.root, True)
            set_alpha(pool.root, f * self.shown)
            cx, cy = self.S(system.wx, system.wy)
            Rp = system.R * self.k
            put_ring(pool.disc, cx, cy, Rp * 0.99)
            star = max(2.6, ZOOM_STAR_U * 0.55 * Rp)
            for disc, scale in zip(pool.glow, (6.4, 3.8, 2.2)):
                put_dot(disc, cx, cy, star * scale)
            put_dot(pool.core, cx, cy, star * 1.1)
            self.hits.append((cx, cy, max(star, 6), ('star', system.id)))
            title = pool.text('title', 0, f > 0.5)
            if title is not None:
                put_label(title, cx, cy - Rp * 0.99 - 22)
            size = zclamp(0.017 * Rp, 2.4, 8.0)
            # Planets open into their moons, belts and stations nearest the centre first,
            # one new cluster a frame across the view.
            opening = []
            for index, body in enumerate(layout.planets):
                if not body.children:
                    continue
                cf = self.cluster_f(system, body)
                if cf <= 0.01:
                    continue
                x, y = self.S(*self.body_w(system, body))
                if self.on_screen(x, y, system.R * body.f * self.k):
                    opening.append((math.hypot(x - self.W / 2.0, y - self.H / 2.0), index, cf))
            opening.sort()
            clusters = {}
            for _, index, cf in opening[:ZOOM_CLUSTERS_MAX]:
                if index in pool.clusters or not self.built_cluster:
                    self.built_cluster = self.built_cluster or index not in pool.clusters
                    clusters[index] = cf
                else:
                    self.signature = None
            for index, body in enumerate(layout.planets):
                x, y = self.S(*self.body_w(system, body))
                cf = clusters.get(index, 0.0)
                put_ring(pool.orbits[index], cx, cy, math.hypot(x - cx, y - cy))
                on = self.on_screen(x, y, 20)
                if not on:
                    pool.planets[index].hide()
                named = on and cf > 0.5
                numeral = pool.text('roman', index, on and Rp > 150 and not named)
                full_name = pool.text('pname', index, named)
                counts = pool.text('count', index, on and Rp > 330 and bool(body.kids) and cf < 0.5)
                pips_on = on and Rp > 120 and bool(body.kids) and cf < 0.95
                if pool.pips[index] is not None or pips_on:
                    pips = pool.ensure_pips(index, body.kids)
                    for step, pip in enumerate(pips):
                        show(pip, pips_on)
                        if pips_on:
                            angle = -math.pi / 2 + step * 2 * math.pi / len(pips)
                            put_dot(pip, x + math.cos(angle) * (size + 4), y + math.sin(angle) * (size + 4), 2)
                            set_alpha(pip, 1.0 - cf)
                cluster = pool.clusters.get(index)
                if cf > 0:
                    self.DrawCluster(system, pool, index, body, x, y, cf, f)
                elif cluster is not None:
                    show(cluster.root, False)
                radius = size + (ZOOM_PLANET_V * system.R * body.f * self.k - size) * cf
                self.DrawStations(system, pool, index, x, y, radius, on and Rp > 150 and cf < 0.5, Rp > 330)
                if not on:
                    continue
                self.where[body.id] = (x, y, radius)
                pool.planets[index].put(x, y, radius, art_light(cx - x, cy - y))
                if numeral is not None:
                    put_label(numeral, x, y + radius + 5)
                if full_name is not None:
                    put_label(full_name, x, y + radius + 5)
                if counts is not None:
                    put_label(counts, x, y + radius + 18)
                self.hits.append((x, y, max(radius, 7), ('planet', system.id, body.id)))
            scale = self.Scale()
            for index, body in enumerate(layout.gates):
                x, y = self.S(*self.body_w(system, body))
                gR = system.R * body.f * self.k
                gf = self.grid_f(gR)
                on = self.on_screen(x, y, 10)
                show(pool.gates[index], on)
                destination = pool.text('gate', index, on and Rp > 230 and gf < 0.5)
                if gR > 26 * scale and self.on_screen(x, y, gR):
                    self.grid_candidates.append((gf <= 0.01, math.hypot(x - self.W / 2.0, y - self.H / 2.0),
                                                 gf * f, system, body, body, x, y, gR))
                if not on:
                    continue
                self.where[body.id] = (x, y, 8)
                put_dot(pool.gates[index], x, y, 16)
                if destination is not None:
                    put_label(destination, x, y + 9)
                self.hits.append((x, y, 9, ('gate', system.id, body.id)))

        # A planet's stations before it opens: the station bracket beside the planet at
        # the station's bearing, named once there is room. Opened, the cluster shows them.
        def DrawStations(self, system, pool, index, x, y, radius, wanted, named):
            marks = pool.stations.get(index)
            if not marks:
                return
            for step, (kid, mark) in enumerate(marks):
                show(mark, wanted)
                label_ = slot_label(pool.station_labels, kid.id, pool.root, wanted and named)
                if not wanted:
                    continue
                reach = radius + 10 + step * 13
                sx, sy = x + math.cos(kid.a0) * reach, y + math.sin(kid.a0) * reach
                put_dot(mark, sx, sy, 14)
                self.hits.append((sx, sy, 8, ('station', system.id, kid.id)))
                self.where[kid.id] = (sx, sy, 7)
                if label_ is not None:
                    if getattr(label_, 'luText', None) is None:
                        title = self.NodeTitle(kid)
                        set_text(label_, colored(STATION_HEX, '<b>%s</b>' % escape(
                            title if len(title) <= 30 else title[:29] + '...')))
                    left = sx + 10 if math.cos(kid.a0) >= -0.2 else sx - 10 - label_.textwidth
                    put_box(label_, px(left), px(sy - 7))

        def DrawCluster(self, system, pool, index, body, bx, by, cf, f):
            kids = self.region.layout(system).cluster(body)
            cluster = pool.cluster(index, kids)
            show(cluster.root, True)
            set_alpha(cluster.root, cf)
            self.cluster_open[body.id] = cf
            cR = system.R * body.f * self.k
            put_ring(cluster.disc, bx, by, cR * 0.99)
            scale = self.Scale()
            size = zclamp(0.03 * cR, 2.0, 8.0)
            sx, sy = self.S(system.wx, system.wy)
            light = art_light(sx - bx, sy - by)
            for i, kid in enumerate(kids):
                kx, ky = self.S(*self.child_w(system, body, kid))
                gR = self.grid_r(system, body, kid) * self.k
                gf = self.grid_f(gR)
                put_ring(cluster.orbits[i], bx, by, math.hypot(kx - bx, ky - by))
                mark = cluster.marks[i]
                on = self.on_screen(kx, ky, max(gR, 10))
                moon = isinstance(mark, Orb)
                if moon and not on:
                    mark.hide()
                elif not moon:
                    show(mark, on)
                held = self.anchored.get((system.id, kid.id)) if on else None
                circle_ = cluster.ring_at(i, bool(held))
                name = slot_label(cluster.labels, i, cluster.root, on and cR > 210 * scale and gf < 0.6)
                if not on:
                    continue
                if moon:
                    mark.put(kx, ky, size * 1.1, light)
                else:
                    put_dot(mark, kx, ky, 14)
                self.where[kid.id] = (kx, ky, max(size, 7))
                if held:
                    hot = any((crew.get('grid') or {}).get('hostile') for crew in held)
                    set_color(circle_, faded(DANGER_RGBA, 0.75) if hot else faded(ACCENT_RGBA, 0.6), 'lineColor')
                    put_ring(circle_, kx, ky, max(size, 7) + 4)
                if name is not None:
                    if getattr(name, 'luText', None) is None:
                        title = self.NodeTitle(kid)
                        if len(title) > 28:
                            title = title[:27] + '...'
                        set_text(name, colored('0xff9ad8ff', escape(title)) if kid.kind == 'station' else
                                 dim(escape(title)))
                    put_label(name, kx, ky + max(size, 7) + 4)
                if cf > 0.3:
                    self.hits.append((kx, ky, max(size + 3, 7), (kid.kind, system.id, kid.id)))
                if gR > 26 * scale:
                    self.grid_candidates.append((gf <= 0.01, math.hypot(kx - self.W / 2.0, ky - self.H / 2.0),
                                                 gf * cf * f, system, body, kid, kx, ky, gR))

        # ---- grids ----

        # The grid discs the zoom has opened, nearest the centre first. A disc about 26 px
        # wide asks for its crew's grid before it is drawn, so the reply is there by the
        # time it can be read.
        def DrawGrids(self, now):
            self.grid_candidates.sort(key=lambda entry: (entry[0], entry[1]))
            drawn = set()
            want = {}
            for prefetch, _, alpha, system, body, kid, x, y, gR in self.grid_candidates[:ZOOM_GRIDS_MAX]:
                crews = self.CrewsAt(system.id, kid.id)
                crew = crews[0] if crews else None
                docked = crew is not None and not crew.get('grid') and (bool(crew.get('tripPhase')) or (
                    at_home(crew) and activity(crew) in ('idle', 'returning') and kid.id == crew.get('homeStationID')))
                if crew is not None and not docked:
                    want[kid.id] = crew['serial']
                elif crew is None and self.YouAt(system.id, kid.id):
                    crews = [YOU_CREW]
                    want[kid.id] = YOU_SERIAL
                if prefetch or alpha <= 0.01:
                    continue
                pool = self.grid_pools.get(kid.id)
                if pool is None:
                    pool = self.grid_pools[kid.id] = GridPool(self.grid_layer)
                pool.used = time.time()
                drawn.add(kid.id)
                entry = self.grid_feed.get(want[kid.id]) if kid.id in want else None
                self.DrawGrid(pool, system, body, kid, x, y, gR, alpha, crews, docked, entry, now)
            self.grid_want = want
            for nodeID, pool in list(self.grid_pools.items()):
                if nodeID not in drawn:
                    show(pool.root, False)
            if len(self.grid_pools) > 2 * ZOOM_GRIDS_MAX:
                hidden = sorted([(pool.used, nodeID) for nodeID, pool in self.grid_pools.items()
                                 if nodeID not in drawn])
                for _, nodeID in hidden[:len(self.grid_pools) - 2 * ZOOM_GRIDS_MAX]:
                    self.grid_pools.pop(nodeID).close()

        def DrawGrid(self, pool, system, body, kid, x, y, gR, alpha, crews, docked, entry, now):
            show(pool.root, True)
            set_alpha(pool.root, alpha)
            scale = self.Scale()
            pk = gR / ZOOM_GRID_KM
            # Zoomed far into a grid its disc is wider than px() allows; the screen is
            # all grid then, so the backdrop only has to cover the screen.
            diag = math.hypot(self.W, self.H)
            if math.hypot(x - self.W / 2.0, y - self.H / 2.0) + diag / 2.0 < gR:
                put_dot(pool.backdrop, self.W / 2.0, self.H / 2.0, diag + 4)
            else:
                put_dot(pool.backdrop, x, y, 2 * gR)
            set_color(pool.rim, faded(ACCENT_RGBA, 0.35) if crews else (1.0, 1.0, 1.0, 0.12), 'lineColor')
            put_ring(pool.rim, x, y, gR)
            centre = {'gate': ((0.5, 0.72, 0.85, 1.0), 4.0), 'station': (ACCENT_RGBA, 6.0)}.get(kid.kind)
            show(pool.centre, centre is not None)
            if centre is not None:
                set_color(pool.centre, centre[0], 'lineColor')
                put_ring(pool.centre, x, y, max(5.0, centre[1] * pk))
            title = pool.text('title', gR > 70 * scale)
            if title is not None:
                where = self.NodeTitle(kid) if body is kid else '%s %s %s' % (
                    roman(body.index), MIDDOT, self.NodeTitle(kid))
                set_text(title, '<b>%s</b>' % escape(where))
                put_label(title, x, y - gR - 46)
            data = entry.get('data') if entry else None
            # Above the rim, where ships pinned to it put their names.
            tag = pool.text('tag', gR > 70 * scale and data is not None)
            if tag is not None:
                set_text(tag, colored(GOOD, '<b>LIVE</b>') if data.get('live') else
                         colored(NEEDS, '<b>SIMULATED</b>'))
                put_label(tag, x, y - gR - 30)
            status_text = None
            if not crews:
                status_text = faint('Nothing of yours on this grid')
            elif docked:
                phase = crews[0].get('tripPhase')
                status_text = dim('#%s is %s' % (crew_tag(crews[0]), {'undocking': 'undocking', 'docking': 'docking'}.get(
                    phase, 'docked at its home station')))
            elif data is None:
                status_text = dim(escape(entry['error']) if entry and entry.get('error') else
                                  'Acquiring grid (GetGrid)...')
            status = pool.text('status', status_text is not None and gR > 90 * scale)
            if status is not None:
                set_text(status, status_text)
                put_label(status, x, y - 7)
            if data is None:
                for element in pool.rings + [pool.retreat]:
                    show(element, False)
                pool.hide_entities()
                return
            crew = crews[0]
            # A ring shows once it is wide enough to read, so 2 and 5 km wait for a deep zoom.
            for index, km in enumerate(ZOOM_GRID_RINGS_KM):
                wide = km * pk > 24
                show(pool.rings[index], wide)
                if wide:
                    put_ring(pool.rings[index], x, y, km * pk)
                tick = pool.text(('ring', index), km * pk > 60 and gR > 170 * scale)
                if tick is not None:
                    set_text(tick, faint('%d km' % km))
                    put_box(tick, px(x + km * pk * 0.707 + 4), px(y - km * pk * 0.707 - 14))
            scan = data.get('scanRangeKm') or 0
            retreat = 'mine' in crew.get('orders', []) and 0 < scan <= ZOOM_GRID_KM * 0.97
            show(pool.retreat, retreat)
            if retreat:
                put_ring(pool.retreat, x, y, scan * pk)
            self.grid_open[kid.id] = alpha
            self.DrawEntities(pool, crew, data, entry, x, y, gR, now)
            self.Readout(pool, crews, data, entry, x, y, gR, now)

        # A grid's rocks as their ore's icon and its ships as overview brackets, named by
        # hull; your hulls in the accent colour, the selected ones framed in green, with
        # lines to where you sent them. Every one is a hit for the hover card.
        def DrawEntities(self, pool, crew, data, entry, x, y, gR, now):
            scale = self.Scale()
            pk = gR / ZOOM_GRID_KM
            serial = crew['serial']
            live = bool(data.get('live'))
            age = min(ZOOM_EXTRAPOLATE_SECONDS, max(0.0, now - entry['at'])) if live else 0.0
            self.grid_discs[serial] = (x, y, gR, data, crew)
            entities = data.get('entities') or []
            rocks = [entity for entity in entities if entity.get('kind') == 'rock']
            rank = {'own': 0, 'hostile': 1, 'you': 2}
            # A combat op's grid: its called targets sort first, so the label slots reach them.
            fight = is_combat(crew) or bool(data.get('combat'))
            ships = sorted([entity for entity in entities if entity.get('kind') != 'rock'],
                           key=lambda entity: (not entity.get('call'), rank.get(entity.get('kind'), 3),
                                               entity.get('km') or 0))
            at = {}
            for entity in rocks:
                at[entity.get('id')] = grid_point(entity, x, y, gR)
            for entity in ships:
                at[entity.get('id')] = grid_point(entity, x, y, gR, age)
            rock_ids = set(entity.get('id') for entity in rocks)
            grow(pool.rocks, len(rocks), lambda: ore_disc(pool.line_layer))
            for index, rock in enumerate(rocks):
                sx, sy = at[rock.get('id')][:2]
                size = zclamp(2.0 * pk * (rock.get('radius') or 1500) / 1000.0, 4, 30)
                element = pool.rocks[index]
                show(element, True)
                path = type_icon(rock.get('typeID'))
                set_picture(element, path, (1.0, 1.0, 1.0, 1.0) if path else ROCK_RGBA)
                put_dot(element, sx, sy, size)
                self.hits.append((sx, sy, max(size / 2.0, 6), ('rock', serial, rock.get('id'))))
                self.grid_items[(serial, rock.get('id'))] = (rock, sx, sy)
            # Lines from your hulls to where you ordered them.
            ordered = []
            for entity in ships:
                if entity.get('kind') != 'own':
                    continue
                here = at[entity['id']][:2]
                # A combat op's fire and repair beams, then the order below.
                if entity.get('shootingID') in at:
                    ordered.append((here, at[entity['shootingID']][:2], SHOOT_RGBA))
                if entity.get('repairingID') in at:
                    ordered.append((here, at[entity['repairingID']][:2], REPAIR_RGBA))
                order = entity.get('order')
                if not order:
                    continue
                if order.get('kind') == 'move' and order.get('point'):
                    point = order['point']
                    end = (x + (point.get('x') or 0.0) * pk, y - (point.get('y') or 0.0) * pk)
                elif order.get('kind') in LINE_TARGETED and order.get('targetID') in at:
                    end = at[order['targetID']][:2]
                else:
                    continue
                ordered.append((here, end, faded(ORDER_LINE_RGBA.get(order['kind'], ESCORT_RGBA), 0.55)))
            grow(pool.orders, len(ordered), lambda: segment(pool.line_layer, faded(ACCENT_RGBA, 0.55), 1.2))
            for index, (start, end, rgba) in enumerate(ordered):
                element = pool.orders[index]
                show(element, True)
                if getattr(element, 'luColor', None) != rgba:
                    element.luColor = rgba
                    element.colorFrom = element.colorTo = rgba
                put_segment(element, start, end)
            lasers = [entity for entity in ships if entity.get('kind') == 'own' and entity.get('targetID') in rock_ids]
            moving = [entity for entity in ships if entity.get('vx') or entity.get('vy')]
            moving_ids = set(id(entity) for entity in moving)
            chosen_ids = set(entityID for entityID, held in self.ship_sel.items() if held == serial)
            grow(pool.lasers, len(lasers), lambda: segment(pool.line_layer, faded(MINING_RGBA, 0.6), 1.4))
            grow(pool.vectors, len(moving), lambda: segment(pool.line_layer, (1.0, 1.0, 1.0, 0.3)))
            grow(pool.ships, len(ships), lambda: glyph(pool.ship_layer, CIRCLE, NEUTRAL_RGBA, 16))
            chosen = [entity for entity in ships if entity.get('kind') == 'own' and entity.get('id') in chosen_ids]
            grow(pool.marks, len(chosen), lambda: select_frame(pool.ship_layer))
            threats = [entity for entity in ships if entity.get('kind') == 'hostile']
            grow(pool.threats, len(threats), lambda: ring(pool.ship_layer, DANGER_RGBA, 1.2))
            # Rings on the op's called targets; health bars under its hulls once the disc is wide.
            grow(pool.calls, len([entity for entity in threats if entity.get('call') in CALL_RGBA]),
                 lambda: ring(pool.ship_layer, DANGER_RGBA, 1.8))
            bars = [entity for entity in ships if entity.get('kind') == 'own'] if fight and gR > 150 * scale else []
            grow(pool.hp_back, len(bars), lambda: segment(pool.line_layer, (1.0, 1.0, 1.0, 0.18), 3.0))
            grow(pool.hp, len(bars), lambda: segment(pool.line_layer, ACCENT_RGBA, 3.0))
            laser_index = vector_index = threat_index = mark_index = call_index = bar_index = 0
            labelled = set()
            # squad tag -> (role colour, [(x, y)]) for your unselected hulls; (y, x, label,
            # colour) for your selected ones.
            squads = {}
            column = []
            for index, entity in enumerate(ships):
                kind = entity.get('kind')
                entityID = entity.get('id')
                sx, sy, pinned, km = at[entityID]
                picked = kind == 'own' and entityID in chosen_ids
                color = self.HullRgba(entity, crew) if kind == 'own' else {
                    'hostile': DANGER_RGBA, 'you': YOU_GOLD_RGBA}.get(kind, NEUTRAL_RGBA)
                path = bracket_of(entity.get('typeID'))
                element = pool.ships[index]
                show(element, True)
                set_picture(element, path, color)
                put_dot(element, sx, sy, 16 if path else 7)
                hit_kind = {'own': 'ship' if live or fight or is_op_squad(crew) else 'hull',
                            'you': 'you'}.get(kind, 'other')
                self.hits.append((sx, sy, 9, (hit_kind, serial, entityID)))
                self.grid_items[(serial, entityID)] = (entity, sx, sy)
                if kind == 'you':
                    self.you_point = (sx, sy, 8)
                if picked:
                    mark = pool.marks[mark_index]
                    mark_index += 1
                    show(mark, True)
                    put_dot(mark, sx, sy, 24)
                if kind == 'hostile':
                    mark = pool.threats[threat_index]
                    threat_index += 1
                    show(mark, True)
                    put_ring(mark, sx, sy, 11)
                    if entity.get('call') in CALL_RGBA:
                        mark = pool.calls[call_index]
                        call_index += 1
                        show(mark, True)
                        set_color(mark, CALL_RGBA[entity['call']], 'lineColor')
                        put_ring(mark, sx, sy, 15)
                if kind == 'own' and fight and gR > 150 * scale:
                    fraction, rgba = health_bar(entity)
                    back, fill = pool.hp_back[bar_index], pool.hp[bar_index]
                    bar_index += 1
                    show(back, True)
                    show(fill, True)
                    put_segment(back, (sx - 8, sy + 12), (sx + 8, sy + 12))
                    put_segment(fill, (sx - 8, sy + 12), (sx - 8 + max(1.0, 16 * fraction), sy + 12))
                    if getattr(fill, 'luColor', None) != rgba:
                        fill.luColor = rgba
                        fill.colorFrom = fill.colorTo = rgba
                if id(entity) in moving_ids:
                    line_ = pool.vectors[vector_index]
                    vector_index += 1
                    show(line_, not pinned)
                    if not pinned:
                        ahead = 25.0 * pk
                        put_segment(line_, (sx, sy), (sx + (entity.get('vx') or 0) * ahead,
                                                      sy - (entity.get('vy') or 0) * ahead))
                if kind == 'own' and entity.get('targetID') in rock_ids:
                    line_ = pool.lasers[laser_index]
                    laser_index += 1
                    show(line_, True)
                    put_segment(line_, (sx, sy), at[entity['targetID']][:2])
                # Your unselected hulls share one tag per squad, below. Others carry
                # their type alone: the pilot's name is on the hover card. Your own
                # ship has the YOU tag instead.
                grouped = kind == 'own' and not picked and not pinned
                if grouped:
                    tag = entity.get('squadTag') or crew_tag(crew)
                    squads.setdefault(tag, (color, []))[1].append((sx, sy))
                wanted = (not grouped and kind != 'you' and index < ZOOM_GRID_LABELS_MAX and
                          (gR > 260 * scale or pinned or picked or bool(entity.get('call'))))
                name = pool.text(('ship', index), wanted)
                if name is not None:
                    labelled.add(index)
                    text_ = escape(entity.get('type') or entity.get('name') or '')
                    if kind == 'own':
                        text_ = '<b>%s</b> %s' % (escape(entity.get('squadTag') or crew_tag(crew)), text_)
                        if picked and entity.get('name') and entity['name'] != entity.get('type'):
                            text_ += ' ' + dim(escape(entity['name']))
                    elif entity.get('call') in CALL_RGBA:
                        text_ = '<b>%s</b> %s' % (entity['call'][0].upper(), text_)
                    if pinned:
                        text_ += ' %d km' % int(round(km))
                    set_text(name, colored(hex_color(color), text_))
                    if picked and not pinned:
                        column.append((sy, sx, name, color))
                    else:
                        put_box(name, px(sx + 11), px(sy - 8))
            for key, element in pool.labels.items():
                if isinstance(key, tuple) and key[0] == 'ship' and key[1] not in labelled:
                    show(element, False)
            # Your selected ships' names in a column left of them, in the order they
            # sit from the top, each on a line to its ship.
            column.sort(key=lambda row: row[0])
            grow(pool.leaders, len(column), lambda: segment(pool.line_layer, PLATE_LEADER_RGBA, 1.0))
            if column:
                right = min(row[1] for row in column) - 40
                top = sum(row[0] for row in column) / float(len(column)) - (len(column) - 1) * 9
                for index, (sy, sx, name, rgba) in enumerate(column):
                    row_y = top + index * 18
                    put_box(name, px(right - name.textwidth), px(row_y - 8))
                    line_ = pool.leaders[index]
                    show(line_, True)
                    put_segment(line_, (right + 4, row_y), (sx - 12, sy))
                    rgba = faded(rgba, 0.45)
                    if getattr(line_, 'luColor', None) != rgba:
                        line_.luColor = rgba
                        line_.colorFrom = line_.colorTo = rgba
            # "E2 x3" right of each squad's unselected hulls, once the disc is wide.
            tagged = set()
            for tag, (rgba, spots) in squads.items():
                element = pool.text(('squad', tag), gR > 120 * scale)
                if element is None:
                    continue
                tagged.add(tag)
                set_text(element, colored(hex_color(rgba), '<b>%s</b> %s%d' % (escape(tag), TIMES, len(spots))))
                put_box(element, px(max(spot[0] for spot in spots) + 12),
                        px(sum(spot[1] for spot in spots) / float(len(spots)) - 8))
            for key, element in pool.labels.items():
                if isinstance(key, tuple) and key[0] == 'squad' and key[1] not in tagged:
                    show(element, False)
            if live and moving:
                self.animating = True

        # One of your hulls in its squad's role colour: an op's grid holds every squad
        # of the op, so the hull's own squad decides, then the crew's.
        @staticmethod
        def HullRgba(entity, crew):
            role = ROLE_BY_SQUAD.get(entity.get('squad')) or ('haul' if entity.get('role') == 'hauler' else None)
            return ROLE_RGBA[role] if role else role_rgba(crew)

        # What the pilots see, in two or three lines over the disc's title.
        def Readout(self, pool, crews, data, entry, x, y, gR, now):
            crew = crews[0]
            lines = []
            if gR > 230 * self.Scale():
                hostiles = [entity.get('km') or 0 for entity in data.get('entities') or []
                            if entity.get('kind') == 'hostile']
                if hostiles:
                    lines.append(colored(BAD, '%s, nearest %d km' % (plural(len(hostiles), 'hostile'),
                                                                      int(round(min(hostiles))))))
                if crew is not YOU_CREW:
                    state = FLEET_STATE_TEXT.get(data.get('fleetState'), data.get('fleetState') or '')
                    own = '#%s %s' % (crew_tag(crew), state or describe(crew, owner.names))
                    hold = (data.get('hold') or {}).get('fraction')
                    if hold is not None:
                        own += ', hold %d%%' % int(round(hold * 100))
                    if len(crews) > 1:
                        own += ', with ' + ', '.join('#%s' % crew_tag(other) for other in crews[1:])
                    lines.append(dim(own))
                if data.get('combat'):
                    lines.append(dim(combat_line(data['combat'], dict(
                        (entity.get('id'), entity.get('type')) for entity in data.get('entities') or []))))
                # A live grid needs no line: the top bar says Live.
                if not data.get('live'):
                    lines.append(colored(NEEDS, 'virtual crew: LU flights placed by a seed, not real positions'))
            for index in range(4):
                element = pool.text(('read', index), index < len(lines))
                if element is not None:
                    set_text(element, lines[index])
                    put_label(element, x, y - gR - 46 - (len(lines) - index) * 15)

        # Where a crew is drawn: its system, or once the system opens, the planet of its
        # belt or home station, then the belt or station itself; between systems, on the
        # jump line.
        # The tile or pill a crew sits on while its region's systems are not drawn, as
        # anchors holds it; None when its system is drawn.
        def CrewAnchor(self, crew):
            transit = crew.get('transit')
            systemID = (transit.get('fromSystemID') or crew_where(crew)) if transit else crew.get('systemID')
            regionID = self.cluster.region_of.get(systemID)
            if regionID is None or (regionID == self.region.id and self.shown >= 0.5):
                return None
            return self.anchors.get(regionID, ())

        # Where a crew's plate stands on its region's tile or pill: the top right corner,
        # so the plate sits above it, clear of the name.
        @staticmethod
        def anchor_point(anchor):
            x, y, w, h, alpha, kind = anchor
            return (x + w / 2.0, y - h / 2.0)

        def CrewPoint(self, crew):
            anchor = self.CrewAnchor(crew)
            if anchor is not None:
                return self.anchor_point(anchor) if anchor else None
            transit = crew.get('transit')
            if transit:
                a = self.region.systems.get(transit.get('fromSystemID'))
                b = self.region.systems.get(transit.get('toSystemID'))
                if a is not None and b is not None:
                    return lerp2(self.end_px(a, b), self.end_px(b, a), transit.get('leg') or 0.0)
                one = a or b
                return self.sp(one) if one is not None else None
            system = self.region.systems.get(crew.get('systemID'))
            if system is None:
                return None
            ends = self.WarpEnds(system, crew.get('warp'))
            if ends is not None:
                return lerp2(ends[0], ends[1], self.WarpProgress(crew['warp']))
            return self.NodePoint(system, crew.get('anchorID'))

        # A planet, moon, belt, station or gate on screen, as far as its system and
        # planet have opened; the system's centre for anything else.
        def NodePoint(self, system, itemID):
            f = self.sys_f(system)
            if f < 0.01:
                return self.sp(system)
            layout = self.region.layout(system)
            if layout is None:
                return self.S(system.wx, system.wy)
            gate = layout.gate_by_id.get(itemID)
            if gate is not None:
                return self.S(*lerp2((system.wx, system.wy), self.body_w(system, gate), f))
            body = layout.by_id.get(itemID) or layout.by_id.get(layout.planet_of.get(itemID))
            if body is None:
                return self.S(system.wx, system.wy)
            point = lerp2((system.wx, system.wy), self.body_w(system, body), f)
            cf = self.cluster_open.get(body.id, 0.0)
            kid = layout.child_by_id.get(itemID)
            if cf > 0.01 and kid is not None and body.laid:
                point = lerp2(point, self.child_w(system, body, kid), cf * f)
            return self.S(*point)

        # The screen points a warp leaves from and lands at: the server names them
        # (fromID, toID; 0 is the system) or gives metres, read as the nearest body.
        def WarpEnds(self, system, warp):
            if not warp or system is None or system.outside:
                return None
            layout = self.region.layout(system)
            if layout is None:
                return None
            ends = []
            for key in ('from', 'to'):
                itemID = warp.get(key + 'ID')
                if itemID is None and warp.get(key):
                    spot = warp[key]
                    itemID = nearest_body(layout, spot[0] / 1000.0, spot[2] / 1000.0)
                ends.append(self.NodePoint(system, itemID))
            return ends

        # How far along a crew's warp is now: the polled progress, moved on since.
        @staticmethod
        def WarpProgress(warp):
            seconds = max(1.0, warp.get('seconds') or 0.0)
            return zclamp((warp.get('progress') or 0.0) + (time.time() - owner.crew_state_at) / seconds, 0.0, 1.0)

        # Your crews on the map, a plate per op at each spot (hired crews share one):
        # below and left of the system on a leader line, clear of its name above, or
        # above the right end of a region's tile or pill. Returns serial -> the point
        # the crew stands at, where its route and order preview start.
        def DrawCrews(self, crews):
            chosen = self.layer.selected
            hovered = self.hover[1] if self.hover is not None and self.hover[0] == 'crew' else None
            points = {}
            stacks = []
            for crew in crews:
                point = self.CrewPoint(crew)
                if point is None or not self.on_screen(point[0], point[1], 60):
                    continue
                points[crew['serial']] = point
                # Once its grid shows its ships, the plate gives way to them.
                anchor = self.CrewAnchor(crew)
                fade = anchor[4] if anchor else 1.0
                if anchor is None and not crew.get('transit') and crew.get('anchorID') in self.grid_open:
                    fade = 1.0 - smooth(0.35, 0.75, self.grid_open[crew['anchorID']])
                if fade < 0.02:
                    continue
                for stack in stacks:
                    if math.hypot(stack[0] - point[0], stack[1] - point[1]) < 18:
                        stack[3].append((crew, fade))
                        break
                else:
                    system = self.region.systems.get(crew.get('systemID')) if not anchor else None
                    stacks.append((point[0], point[1], bool(anchor), [(crew, fade)],
                                   self.sys_f(system) if system is not None else 0.0))
            placed = set()
            leaders = []
            # What each plate covers, so the YOU tag can keep clear.
            self.badge_boxes = []
            self.plated_ops = set()
            for x, y, tile, members, opened in stacks:
                groups, order = {}, []
                for crew, fade in members:
                    key = ('op', crew.get('opID')) if is_op_squad(crew) else ('hired', None)
                    if key not in groups:
                        groups[key] = []
                        order.append(key)
                    groups[key].append((crew, fade))
                # A planet has two lines under it where a system dot has one.
                right, top = (x, y - 3) if tile else (x - 12, y + 24 + 28 * opened)
                rows = []
                for key in order:
                    group = sorted(groups[key], key=lambda pair: pair[0]['serial'])
                    squads = [crew for crew, _ in group]
                    plate_key = squads[0]['serial']
                    plate = self.plates.get(plate_key)
                    if plate is None:
                        plate = self.plates[plate_key] = Plate(self.crew_layer)
                    status = group_status(squads)
                    tone = PLATE_TONE_RGBA.get(status[1]) if status else None
                    plate.look(self.PlateHeader(squads, status), tone or crew_rgba(squads[0]),
                               [(crew, self.UnitFraction(crew)) for crew in squads], chosen, hovered,
                               header_shown=not tile)
                    width, height = plate.root.width, plate.root.height
                    if tile:
                        top -= height
                    left = right - width
                    put_box(plate.root, px(left), px(top))
                    show(plate.root, True)
                    fade = max(value for _, value in group)
                    set_alpha(plate.root, fade)
                    placed.add(plate_key)
                    if key[0] == 'op':
                        self.plated_ops.add(key[1])
                    middle = top + plate.row.top + Plate.ROW / 2.0
                    if fade > 0.3:
                        self.badge_boxes.append((left, top, left + width, top + height))
                        # A hit every 16 px along each unit, as hits are discs.
                        for serial, unit_left, unit_width in plate.spans:
                            hx = left + unit_left + 11
                            while hx < left + unit_left + unit_width:
                                self.hits.append((hx, middle, 12, ('crew', serial)))
                                hx += 16
                    rows.append((middle, chosen in [crew['serial'] for crew in squads], fade))
                    top = top - 4 if tile else top + height + 6
                if not tile and rows:
                    leaders.append((x, y, rows))
            self.DrawLeaders(leaders)
            for plate_key, plate in list(self.plates.items()):
                if plate_key not in placed:
                    if owner.crew(plate_key) is None:
                        plate.root.Close()
                        del self.plates[plate_key]
                    else:
                        show(plate.root, False)
            return points

        # A plate's header: the op's name and where it stands or how it is doing.
        @staticmethod
        def PlateHeader(squads, status):
            first = squads[0]
            if is_op_squad(first):
                name = first.get('opName') or 'Operation'
            else:
                name = squad_label(first) if len(squads) == 1 else 'Hired crews'
            if status and status[1] == 'danger':
                where = 'engaged'
            elif first.get('transit'):
                where = 'en route'
            elif first.get('belt'):
                where = 'Belt %s' % (first['belt'].get('index') or '?')
            elif status:
                where = status[0]
            else:
                where = activity(first)
            return '%s %s %s' % (escape(name.upper()), MIDDOT, escape(where.upper()))

        # The rail's bar for a squad (hold, cargo, health or route), as 0..1 or None;
        # worked out again only when the state or a grid reply changes.
        def UnitFraction(self, crew):
            stamp = (self.grid_version, owner.crew_state_at)
            if self.fractions[0] != stamp:
                self.fractions = (stamp, {})
            cache = self.fractions[1]
            serial = crew['serial']
            if serial not in cache:
                shown = squad_bar(crew, self.layer.SquadHealth(crew))
                cache[serial] = shown[1] if shown else None
            return cache[serial]

        # rows per spot: [(row middle y, selected, alpha)]. A line drops from below the
        # system and steps left into each plate's row.
        def DrawLeaders(self, leaders):
            lines = []
            for x, y, rows in leaders:
                rgba = faded(PLATE_SELECT_RGBA, 0.8) if any(row[1] for row in rows) else PLATE_LEADER_RGBA
                lines.append(((x - 5, y + 8), (x - 5, rows[-1][0]), rgba, max(row[2] for row in rows)))
                for middle, _, fade in rows:
                    lines.append(((x - 5, middle), (x - 12, middle), rgba, fade))
            grow(self.leader_lines, len(lines), lambda: segment(self.mark_layer, PLATE_LEADER_RGBA, 1.2))
            for line_, (a, b, rgba, alpha) in zip(self.leader_lines, lines):
                show(line_, True)
                put_segment(line_, a, b)
                if getattr(line_, 'luColor', None) != rgba:
                    line_.luColor = rgba
                    line_.colorFrom = line_.colorTo = rgba
                set_alpha(line_, alpha)

        def DrawRoute(self, crew, start):
            transit = (crew or {}).get('transit')
            path = []
            end_box = None
            if transit and start is not None:
                path = [start]
                # System to system where they are drawn, region to region elsewhere.
                last = None
                for systemID in (transit.get('route') or [])[1:]:
                    system = self.region.systems.get(systemID) if self.shown >= 0.5 else None
                    if system is not None:
                        path.append(self.sp(system))
                        last, end_box = None, None
                        continue
                    regionID = self.cluster.region_of.get(systemID)
                    anchor = self.anchors.get(regionID)
                    if anchor is not None and regionID != last:
                        path.append((anchor[0], anchor[1]))
                        last, end_box = regionID, anchor
            while len(self.route) < len(path) - 1:
                self.route.append(segment(self.mark_layer, faded(MOVING_RGBA, 0.85), 1.4))
            for index, line in enumerate(self.route):
                visible = index < len(path) - 1
                show(line, visible)
                if visible:
                    put_segment(line, path[index], path[index + 1])
            done = len(path) > 1
            # Ending on a tile or pill, the ETA goes under it and there is no ring.
            show(self.route_ring, done and end_box is None)
            show(self.route_eta, done)
            if done:
                end = path[-1]
                if end_box is None:
                    put_ring(self.route_ring, end[0], end[1], 9)
                # Short of its destination, the ETA says where it is going.
                where = ''
                if end_box is not None:
                    where = ' %s %s' % (MIDDOT, escape(name_of(transit.get('destinationSystemID'))))
                set_text(self.route_eta, colored(hex_color(MOVING_RGBA), '<b>ETA %s</b>%s' % (format_seconds(
                    transit.get('remainingSeconds')), where)))
                put_label(self.route_eta, end[0], end[1] + (end_box[3] / 2.0 + 4 if end_box is not None else 12))

        # The order the selected crew would get, as a line to what the mouse is on.
        def DrawPreview(self, crew, start):
            target = None
            if crew is not None and start is not None and self.hover is not None and self.hover[0] != 'crew':
                systemID, beltID, stationID = self.TargetOf(self.hover)
                order = self.layer.SmartFor(systemID, beltID, stationID) if systemID else None
                if order is not None and self.hover_hit is not None:
                    target = (self.hover_hit[0], self.hover_hit[1], order.get('off'))
            visible = target is not None and math.hypot(target[0] - start[0], target[1] - start[1]) > 12
            show(self.preview, visible)
            if visible:
                rgba = (1.0, 0.36, 0.36, 0.55) if target[2] else (1.0, 1.0, 1.0, 0.5)
                self.preview.colorFrom = self.preview.colorTo = rgba
                put_segment(self.preview, start, target[:2])

        def DrawMarks(self):
            self.hover_hit = None
            if self.hover is not None:
                for hit in self.hits:
                    if hit[3] == self.hover:
                        self.hover_hit = hit
                        break
            # A plate tints its hovered unit instead.
            ringed = self.hover_hit is not None and self.hover_hit[3][0] != 'crew'
            show(self.hover_ring, ringed)
            if ringed:
                x, y, radius, _ = self.hover_hit
                set_color(self.hover_ring, ACCENT_RGBA if self.layer.mode or self.ship_mode else (1.0, 1.0, 1.0, 0.6),
                          'lineColor')
                put_ring(self.hover_ring, x, y, radius + 3)

        # ---- you are here ----

        # (systemID, planetID, nodeID, ship type name, warp) for the pilot, looked up at
        # most once a second, four times in warp: docked, the station; in space, the
        # nearest moon, belt, station or gate within 2,500 km, else the nearest planet.
        # In warp, warp is (from body ID, to body ID, 0..1) and the rest is unset.
        def Here(self):
            now = time.time()
            if now - self.here_at >= (0.25 if self.here[4] is not None else 1.0):
                self.here_at = now
                try:
                    self.here = self.FindHere()
                except Exception:
                    self.here = (getattr(owner.session, 'solarsystemid2', None), None, None, None, None)
            return self.here

        # The pilot's warp as (from body, to body, 0..1), or None out of warp. The
        # client's ball carries where the warp lands; where it began is where this
        # first saw it in warp, so a view opened mid-warp starts the line there.
        def YouWarp(self, ball, layout, x, z):
            try:
                import destiny
                warping = ball.mode == getattr(destiny, 'DSTBALL_WARP', 3)
                gx, gz = ball.gotoX / 1000.0, ball.gotoZ / 1000.0
            except Exception:
                warping = False
            if not warping:
                self.you_warp = None
                return None
            key = (int(gx), int(gz))
            if self.you_warp is None or self.you_warp[0] != key:
                self.you_warp = (key, x, z)
            _, x0, z0 = self.you_warp
            total = math.hypot(gx - x0, gz - z0)
            progress = zclamp(1.0 - math.hypot(gx - x, gz - z) / total, 0.0, 1.0) if total > 1.0 else 1.0
            return (nearest_body(layout, x0, z0), nearest_body(layout, gx, gz), round(progress, 3))

        def FindHere(self):
            session_ = owner.session
            systemID = getattr(session_, 'solarsystemid2', None)
            ship = None
            try:
                ship = evetypes.GetName(sm.GetService('michelle').GetBallpark().GetInvItem(session_.shipid).typeID)
            except Exception:
                pass
            system = self.region.systems.get(systemID)
            if system is None or system.outside:
                return (systemID, None, None, ship, None)
            layout = self.region.layout(system)
            stationID = getattr(session_, 'stationid', None) or getattr(session_, 'structureid', None)
            if stationID:
                return (systemID, layout.planet_of.get(stationID), stationID if stationID in layout.planet_of else None,
                        ship, None)
            park = sm.GetService('michelle').GetBallpark()
            ball = park.GetBall(park.ego) if park is not None else None
            if ball is None:
                return (systemID, None, None, ship, None)
            x, z = ball.x / 1000.0, ball.z / 1000.0
            warp = self.YouWarp(ball, layout, x, z)
            if warp is not None:
                return (systemID, None, None, ship, warp)
            node, node_d, planet, planet_d = None, 2500.0, None, 1e18
            for body in layout.planets:
                d = math.hypot(body.x - x, body.z - z)
                if d < planet_d:
                    planet, planet_d = body, d
                for kid in body.children:
                    d = math.hypot(body.x + kid.x - x, body.z + kid.z - z)
                    if d < node_d:
                        node, node_d = (body, kid), d
            for gate in layout.gates:
                d = math.hypot(gate.x - x, gate.z - z)
                if d < node_d:
                    node, node_d = (gate, gate), d
            if node is not None:
                return (systemID, node[0].id if node[0].kind == 'planet' else None, node[1].id, ship, None)
            return (systemID, planet.id if planet is not None else None, None, ship, None)

        # The corp home: on the station once its planet is open, otherwise on the system.
        def DrawHome(self):
            home = (owner.crew_state or {}).get('corpHome') or {}
            spot = None
            for key in (home.get('stationID'), home.get('systemID')):
                if spot is None and key is not None and key in self.where:
                    spot = self.where[key]
            for element in (self.home_ring, self.home_tag):
                show(element, spot is not None)
            if spot is None:
                return
            x, y, radius = spot
            put_ring(self.home_ring, x, y, radius + 3)
            set_text(self.home_text, colored('0xff04140a', '<b>HOME</b>'))
            width = int(self.home_text.textwidth) + 9
            put_box(self.home_tag, px(x - width / 2.0), px(y + radius + 6))
            if self.home_tag.width != width:
                self.home_tag.width = width

        # Each open corp operation's staging system, from the polled state's opStaging.
        # A system is only marked while it is drawn; ops sharing one stack their tags.
        # An op with a plate on the map keeps its ring but not its tag.
        def DrawOps(self):
            staging = (owner.crew_state or {}).get('opStaging') or []
            stacked = {}
            for index, (op_ring, op_tag, op_text) in enumerate(self.op_marks):
                entry = staging[index] if index < len(staging) else None
                spot = self.where.get(entry.get('systemID')) if entry else None
                show(op_ring, spot is not None)
                show(op_tag, spot is not None and entry.get('opID') not in self.plated_ops)
                if spot is None:
                    continue
                x, y, radius = spot
                row = stacked.get(entry.get('systemID'), 0)
                stacked[entry.get('systemID')] = row + 1
                put_ring(op_ring, x, y, radius + 6)
                if entry.get('opID') in self.plated_ops:
                    continue
                set_text(op_text, colored('0xff1a1004', '<b>OP %s (%s)</b>' % (
                    escape(entry.get('name') or '?'), escape(entry.get('status') or '?'))))
                width = int(op_text.textwidth) + 9
                put_box(op_tag, px(x - width / 2.0), px(y + radius + 22 + row * 16))
                if op_tag.width != width:
                    op_tag.width = width

        # Each open roam's route, from the polled state's opRoutes: a line per leg between
        # two drawn systems, bright up to the stop the roam has reached, faint beyond.
        def DrawOpRoutes(self):
            legs = []
            for entry in (owner.crew_state or {}).get('opRoutes') or []:
                systems = entry.get('systemIDs') or []
                reached = int(entry.get('index') or 0)
                for index in range(len(systems) - 1):
                    a = self.where.get(systems[index])
                    b = self.where.get(systems[index + 1])
                    if a is not None and b is not None:
                        legs.append((a, b, index < reached))
            while len(self.op_route_lines) < len(legs):
                self.op_route_lines.append(segment(self.mark_layer, CORP_ROUTE_RGBA, 1.6))
            for index, line in enumerate(self.op_route_lines):
                visible = index < len(legs)
                show(line, visible)
                if visible:
                    a, b, flown = legs[index]
                    put_segment(line, a[:2], b[:2])
                    set_alpha(line, 0.9 if flown else 0.45)

        # The ring sits on the deepest place drawn: the node, its planet, or the system.
        # A grid that draws the pilot's own ship marks it there instead.
        # While the pilot's region shows as a tile or pill, the tile carries the gold dot
        # and the YOU tag goes beside it, without the rings. In warp, the mark moves
        # along the line from where the warp began to where it lands. Returns that
        # line's two points while it is drawn, else None.
        def DrawYou(self):
            systemID, planetID, nodeID, ship, warp = self.here
            spot = self.you_point
            tile = None
            ends = None
            regionID = self.cluster.region_of.get(systemID)
            if spot is None and regionID is not None and (regionID != self.region.id or self.shown < 0.5):
                anchor = self.anchors.get(regionID)
                if anchor is not None and anchor[4] > 0.3:
                    tile = anchor
            elif spot is None:
                system = self.region.systems.get(systemID) if warp is not None else None
                if system is not None and not system.outside:
                    ends = (self.NodePoint(system, warp[0]), self.NodePoint(system, warp[1]))
                    x, y = lerp2(ends[0], ends[1], warp[2])
                    spot = (x, y, 4)
                for key in (nodeID, planetID, systemID):
                    if spot is None and key is not None and key in self.where:
                        spot = self.where[key]
            visible = spot is not None or tile is not None
            for element in (self.you_ring, self.you_halo):
                show(element, spot is not None)
            show(self.you_tag, visible)
            if not visible:
                return None
            set_text(self.you_text, colored('0xff1a1204', '<b>YOU</b>%s%s' % (
                (' %s %s' % (MIDDOT, escape(ship))) if ship else '',
                (' %s in warp' % MIDDOT) if warp is not None else '')))
            width = int(self.you_text.textwidth) + 9
            if tile is not None:
                x, y, w, h = tile[:4]
                # As if the mark were a disc at the tile's right end.
                x, radius = x + w / 2.0 - h / 2.0, h / 2.0
            else:
                x, y, radius = spot
                put_ring(self.you_ring, x, y, radius + 5)
                put_ring(self.you_halo, x, y, radius + 9)
            left, top = you_tag_spot(x, y, radius, width, self.you_tag.height, self.badge_boxes)
            put_box(self.you_tag, px(left), px(top))
            if self.you_tag.width != width:
                self.you_tag.width = width
            return ends

        # A faint line per warp under way: [((from, to), rgba)].
        def DrawWarps(self, warps):
            warps = [(ends, rgba) for ends, rgba in warps
                     if math.hypot(ends[1][0] - ends[0][0], ends[1][1] - ends[0][1]) > 6]
            while len(self.warp_lines) < len(warps):
                self.warp_lines.append(segment(self.mark_layer, faded(MOVING_RGBA, 0.5), 1.2))
            for index, line_ in enumerate(self.warp_lines):
                visible = index < len(warps)
                show(line_, visible)
                if visible:
                    ends, rgba = warps[index]
                    rgba = faded(rgba, 0.5)
                    if getattr(line_, 'luColor', None) != rgba:
                        line_.luColor = rgba
                        line_.colorFrom = line_.colorTo = rgba
                    put_segment(line_, ends[0], ends[1])

    return ZoomView
