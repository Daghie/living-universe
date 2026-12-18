# LU Command: an RTS view over the client's own star map, shown only while LU's
# zoom view is open; the stock map itself is left as it is. Python 2.7: it runs
# inside the EVE client (build 3396210). server/src/_secondary/clientDelivery
# sends it at login and calls install().
# Helpers above install() use no client modules, so plain Python can test them.
# Keep this file ASCII: it travels as base64 inside the login expression.
import json

POLL_MS = 4000
GRID_POLL_MS = 2000
TRACK_MS = 40
NEOCOM_BUTTON_ID = 'LuCommand'
WINDOW_ICON = 'res:/ui/texture/windowicons/fleet.png'
MENU_TITLE = 'LU Command'
# Stock EveJS loads its Server Health window (services/serverHealth) into staff clients at
# login as this module, with no Neocom button: only /health opens it. LU adds the button.
SERVER_HEALTH_MODULE = 'evejs_server_health'
SERVER_HEALTH_BUTTON_ID = 'EvejsServerHealth'
SERVER_HEALTH_TITLE = 'Server Health'
SERVER_HEALTH_ICON = 'res:/ui/texture/windowicons/settings.png'
MAX_ALERTS = 30
ALERT_FRESH_SECONDS = 9
HOLD_FULL = 0.85
DISMISS_HOLD_SECONDS = 1.1

ORDER_LABELS = {
    'mine': 'Mine',
    'haul': 'Haul',
    'escort': 'Escort me',
    'standby': 'Stand by',
    'home': 'Go home',
    'withdraw': 'Withdraw',
}
# The command card: a fixed grid, so an order sits in the same place for every crew.
CARD_ORDERS = [('mine', 'M'), ('escort', 'E'), ('standby', 'S'), ('home', 'H'), ('withdraw', 'W')]
ORDER_KEYS = {'M': 'mine', 'E': 'escort', 'S': 'standby', 'H': 'home', 'W': 'withdraw'}
# The ship card, while hulls are selected on a grid; their letters win over the crew's.
SHIP_CARD_ORDERS = [('mine', 'M'), ('move', 'Q'), ('approach', 'A'), ('orbit', 'O'), ('stop', 'S'),
                    ('unload', 'U'), ('resume', 'R')]
SHIP_ORDER_KEYS = dict((key, verb) for verb, key in SHIP_CARD_ORDERS)
SHIP_ORDER_HINTS = {
    'mine': 'Mine (M), then click a rock. Right-clicking a rock does it in one go.',
    'move': 'Move (Q), then click a point on the grid. Right-clicking empty space does it in one go.',
    'approach': 'Approach (A), then click a ship or a rock. Right-clicking a ship does it in one go.',
    'orbit': 'Orbit at 5 km (O), then click a ship or a rock',
    'stop': 'Stop where they are (S)',
    'unload': 'Jettison their ore for the hauler to collect (U)',
    'resume': 'Hand them back to the crew (R)',
}
SHIP_MODE_TEXT = {'mine': 'click a rock', 'move': 'click a point on the grid', 'approach': 'click a ship or a rock',
                  'orbit': 'click a ship or a rock to orbit'}
# A combat op squad's ship card: (verb, key, tile label, menu text, banner text while it waits
# for a click, hint). Their letters win over the crew card's while hulls are selected.
COMBAT_ORDERS = [
    ('move', 'Q', 'Move', 'Move here', 'click a point (Shift queues)',
     'Move (Q), then click a point. Right-clicking empty space does it in one go; Shift queues waypoints.'),
    ('approach', 'A', 'Approach', 'Approach', 'click a ship or a rock', 'Approach (A), then click a ship.'),
    ('orbit', 'O', 'Orbit', 'Orbit', 'click a ship or a rock to orbit',
     'Orbit (O) at the range tile\'s distance, then click a ship.'),
    ('keep_range', 'K', 'Keep', 'Keep at range', 'click a ship to keep at range',
     'Keep at range (K), at the range tile\'s distance: click a ship.'),
    ('align', 'L', 'Align', 'Align to', 'click a ship or a celestial', 'Align (L) to a ship, a planet, a moon, a belt, a station or a gate.'),
    ('warp', 'W', 'Warp', 'Warp to', 'click a celestial or one of your ships',
     'Warp to (W): click a planet, moon, belt, station or gate on the map, or one of your ships.'),
    ('hold', 'H', 'Hold', 'Hold position', None, 'Hold position (H): stay put and keep fighting.'),
    ('stop', 'S', 'Stop', 'Stop', None, 'Stop where they are (S)'),
    ('attack', 'F', 'Attack', 'Attack', 'click a hostile ship',
     'Attack (F), then click a hostile. Right-clicking one does it in one go.'),
    ('primary', 'P', 'Primary', 'Call primary', 'click a hostile to call it primary',
     'Primary target (P): click a hostile, and the whole fleet focuses it.'),
    ('secondary', 'Y', 'Second', 'Call secondary', 'click a hostile to call it secondary',
     'Secondary target (Y): click a hostile for the fleet to shoot after the primary.'),
    ('tackle', 'T', 'Tackle', 'Tackle', 'click a hostile ship', 'Tackle (T): click a hostile to point and scramble it.'),
    ('assist', 'D', 'Assist', 'Assist', 'click one of your ships', 'Assist (D): click one of your ships to shoot what it shoots.'),
    ('guard', 'G', 'Guard', 'Guard', 'click one of your ships',
     'Guard (G): click one of your ships. Right-clicking one does it in one go.'),
    ('repair', 'E', 'Repair', 'Repair', 'click one of your ships',
     'Repair (E): click one of your ships. Right-clicking one with only logistics selected does it in one go.'),
    ('retreat', 'X', 'Retreat', 'Retreat', None, 'Retreat (X): warp out now.'),
    ('home', 'B', 'Home', 'Home (dock)', None, 'Home (B): these pilots leave the op and fly home.'),
    ('join', 'J', 'Join', 'Join squad', None, 'Join squad (J): move these pilots into another squad of the op.'),
    ('resume', 'R', 'Resume', 'Resume (op AI)', None, 'Resume (R): hand the hulls back to the op AI.'),
]
COMBAT_BY = dict((row[0], row) for row in COMBAT_ORDERS)
COMBAT_KEYS = dict((row[1], row[0]) for row in COMBAT_ORDERS)
OFF_GRID_KEYS = dict((key, verb) for key, verb in COMBAT_KEYS.items() if verb in ('home', 'join'))
SHIP_MODE_TEXT.update((row[0], row[4]) for row in COMBAT_ORDERS if row[4] and row[0] not in SHIP_MODE_TEXT)
# The crew card of a combat op squad: Z cycles the formation, C clears the calls, N (fleet
# ops) sends the op to the system you click.
COMBAT_CREW_KEYS = {'Z': 'formation', 'C': 'clear', 'N': 'goto'}
FORMATIONS = ('doctrine', 'line', 'brawl')
ACTIVITY_BY_ORDER = {
    'support_mining': 'mining',
    'haul_operation': 'mining',
    'follow_owner': 'escort',
    'return_home': 'returning',
    'emergency_withdraw': 'withdrawing',
    # An op squad's order is its squad order kind (standby falls through to idle).
    'mine': 'mining',
    'haul': 'mining',
    'escort': 'escort',
    'home': 'returning',
}
VERB_BY_ACTIVITY = {
    'mining': 'mine',
    'escort': 'escort',
    'idle': 'standby',
    'returning': 'home',
    'withdrawing': 'withdraw',
}
FLEET_STATE_TEXT = {
    'mining': 'mining',
    'defending': 'defending with drones',
    'aggressed': 'retreating from an attack',
    'panic': 'retreating from an attack',
    'retreating': 'retreating',
    'returning_to_site': 'returning to the belt',
    'hauling': 'hauling ore home',
    'haulereturn': 'hauler returning',
    'depleted': 'belt mined out',
    'escorting': 'escorting',
}

# Colours: the mockup's palette, as carbonui RGBA.
MINING_RGBA = (0.91, 0.70, 0.22, 1.0)
MOVING_RGBA = (0.31, 0.70, 1.0, 1.0)
IDLE_RGBA = (0.79, 0.82, 0.85, 1.0)
ESCORT_RGBA = (0.34, 0.82, 0.54, 1.0)
DANGER_RGBA = (1.0, 0.36, 0.36, 1.0)
WARN_RGBA = (1.0, 0.70, 0.42, 1.0)
ACCENT_RGBA = (0.35, 0.78, 1.0, 1.0)
PANEL_RGBA = (0.047, 0.067, 0.086, 0.9)
PANEL_SOLID_RGBA = (0.047, 0.067, 0.086, 0.98)
HOVER_RGBA = (0.086, 0.118, 0.149, 0.95)
SELECTED_RGBA = (0.118, 0.165, 0.212, 0.95)
LINE_RGBA = (1.0, 1.0, 1.0, 0.08)
LINE_STRONG_RGBA = (1.0, 1.0, 1.0, 0.18)
TILE_RGBA = (0.08, 0.11, 0.14, 1.0)
GRID_BG_RGBA = (0.012, 0.018, 0.024, 0.99)
ROCK_RGBA = (0.42, 0.46, 0.51, 1.0)
NEUTRAL_RGBA = (0.90, 0.91, 0.93, 1.0)
YOU_RGBA = (0.50, 0.88, 0.65, 1.0)
ACTIVITY_RGBA = {
    'mining': MINING_RGBA,
    'moving': MOVING_RGBA,
    'returning': MOVING_RGBA,
    'idle': IDLE_RGBA,
    'escort': ESCORT_RGBA,
    'withdrawing': DANGER_RGBA,
    'paused': WARN_RGBA,
}
TEXT = '0xffdbe5ee'
DIM = '0xff8fa0b1'
FAINT = '0xff5d6b7b'
GOOD = '0xff7fe0a6'
WARN = '0xffffb36b'
BAD = '0xffff8a80'
NEEDS = '0xffc58cff'

# Glyphs the client's font draws.
TRIANGLE = u'\u25b2'
DOT = u'\u25cf'
DIAMOND = u'\u25c6'
MIDDOT = u'\u00b7'
ARROW = u'\u2192'
CHEVRONS = u'\u00bb'
TIMES = u'\u00d7'


# The stock Server Health module when this client has it (a staff account, the window
# setting on), else None.
def server_health_module(modules):
    health = modules.get(SERVER_HEALTH_MODULE)
    if health is None or not callable(getattr(health, 'open_window', None)):
        return None
    return health


def escape(value):
    text = value if isinstance(value, type(u'')) else str(value)
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def colored(color, text):
    return '<color=%s>%s</color>' % (color, text)


def faint(text):
    return colored(FAINT, text)


def dim(text):
    return colored(DIM, text)


def hex_color(rgba):
    return '0x%02x%02x%02x%02x' % tuple(int(max(0.0, min(1.0, part)) * 255) for part in
                                        (rgba[3] if len(rgba) > 3 else 1.0, rgba[0], rgba[1], rgba[2]))


def faded(rgba, alpha):
    return (rgba[0], rgba[1], rgba[2], alpha)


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


def short_count(value):
    # A stack count the way an inventory cell shows it: 950, 12k, 1.2M.
    value = int(value or 0)
    if value >= 1000000:
        return '%.1fM' % (value / 1000000.0)
    if value >= 10000:
        return '%dk' % (value // 1000)
    if value >= 1000:
        return '%.1fk' % (value / 1000.0)
    return str(value)


def plural(count, word):
    return '%d %s%s' % (count, word, '' if count == 1 else 's')


def system_name(names, systemID):
    return escape(names.get(systemID) or ('system %s' % systemID)) if systemID else 'unknown'


def is_solar_system(itemID):
    try:
        return 30000000 <= int(itemID) < 33000000
    except (TypeError, ValueError):
        return False


def crew_tag(crew):
    # An op squad's serial is a six-digit key; the server sends a short tag to show.
    return crew.get('tag') or str(crew.get('serial'))


def crew_label(crew):
    # Plain text, for menu captions.
    return '#%s %s' % (crew_tag(crew), crew.get('name') or 'crew')


def is_op_squad(crew):
    # A squad of a corp operation: listed with the crews, but not hired or dismissable.
    return crew.get('kind') == 'op_squad'


def is_combat(crew):
    # A squad of a combat operation (not a mining op's escort): the only crews with the
    # combat ship card and calls, matching the server's routing on the same flag.
    return bool(crew) and crew.get('kind') == 'op_squad' and crew.get('combat') is True


def work_verb(crew, verb):
    # The Mine tile is a hauler op squad's Haul: the card keeps one fixed grid.
    orders = crew.get('orders') or []
    if verb == 'mine' and is_op_squad(crew) and 'mine' not in orders and 'haul' in orders:
        return 'haul'
    return verb


GAS_CREW_TYPES = ('gas_venture_crew', 'gas_barge_crew')


def is_gas_crew(crew):
    # A hired crew that mines gas only: the crew view's resourceFamilies is ['gas'];
    # a view without it falls back on the two gas crew types. Never an op squad.
    if is_op_squad(crew):
        return False
    families = crew.get('resourceFamilies')
    if families is not None:
        return list(families) == ['gas']
    return crew.get('crewTypeID') in GAS_CREW_TYPES


def gas_search_text(crew):
    # What a gas crew's card says while it searches for gas, or None: scanning at a system
    # (seconds left by the server's clock), or flying to the next system to scan. Reads the
    # view's gasSearch, null for other crews.
    search = crew.get('gasSearch')
    if not search:
        return None
    total = search.get('total')
    count = (' %s %d of %d searched' % (MIDDOT, search.get('searched') or 0, total)) if total else ''
    where = escape(search.get('targetName') or '')
    if search.get('scanning') or search.get('atTarget'):
        left = search.get('scanSecondsLeft') if search.get('scanning') else None
        head = ('Scanning %s' % where) if where else 'Scanning for gas'
        if left:
            return '%s %s %s left%s' % (head, MIDDOT, format_seconds(left), count)
        return '%s%s' % (head, count)
    if search.get('targetName'):
        return 'To %s to scan%s' % (escape(search['targetName']), count)
    return None


def gas_smart_order(crew, systemID, where, beltID=None):
    # smart_order for a gas crew's right-click on a system or a belt. Gas sites are not on
    # the map, so a system click starts the crew's own search (home first, then systems up
    # to 5 jumps out); a belt is not something it mines.
    if beltID:
        return {'off': True, 'label': 'A gas crew mines gas only', 'detail': 'Right-click a system to search for gas'}
    return {'verb': 'mine', 'siteID': None, 'label': 'Search for gas',
            'detail': 'Searches home, then systems up to 5 jumps out'}


def order_label(crew, verb):
    if is_op_squad(crew):
        if verb == 'home':
            return 'Recall op'
        verb = work_verb(crew, verb)
    return ORDER_LABELS[verb]


def find_crew(crews, serial):
    for crew in crews or []:
        if crew.get('serial') == serial:
            return crew
    return None


def activity(crew):
    # What a crew is doing, in the words the layer colours by.
    if crew.get('state') == 'paused':
        return 'paused'
    if crew.get('transit') or crew.get('warp') or crew.get('tripPhase'):
        homeward = crew.get('order') in ('return_home', 'emergency_withdraw') or crew.get('opStatus') == 'returning'
        return 'returning' if homeward else 'moving'
    if op_members_travelling(crew):
        return 'moving'
    if crew.get('waitingForOrder'):
        return 'idle'
    return ACTIVITY_BY_ORDER.get(crew.get('order'), 'idle')


def op_members_travelling(crew):
    # An op squad whose members are all still on the way to its belt.
    members = (crew.get('members') or []) if is_op_squad(crew) else []
    return bool(members) and all(member.get('state') == 'travelling' for member in members)


def crew_rgba(crew):
    return ACTIVITY_RGBA.get(activity(crew), IDLE_RGBA)


def at_home(crew):
    return bool(crew.get('homeSystemID')) and crew.get('systemID') == crew.get('homeSystemID')


def crew_where(crew):
    # The system a crew is in, or heading to while between systems.
    transit = crew.get('transit')
    return transit['destinationSystemID'] if transit else crew.get('systemID')


def belt_text(belt, system=None):
    if not belt:
        return 'a belt'
    prefix = (system + ' ') if system else ''
    return '%s%s - Belt %s' % (prefix, belt.get('planet') or '?', belt.get('index') or '?')


def describe(crew, names):
    act = activity(crew)
    transit = crew.get('transit')
    if act == 'paused':
        return 'Paused'
    # A gas crew searching: what its search is doing, from the server's view (as its card),
    # rather than 'Mining in' or a bare route.
    searching = gas_search_text(crew)
    if searching:
        return 'Searching for gas %s %s' % (MIDDOT, searching)
    if transit:
        dest = system_name(names, transit.get('destinationSystemID'))
        lead = 'Returning to' if act == 'returning' else 'To'
        return '%s %s %s %s, %s' % (lead, dest, MIDDOT, plural(transit.get('remainingJumps') or 0, 'jump'),
                                    format_seconds(transit.get('remainingSeconds')))
    where = system_name(names, crew.get('systemID'))
    left = crew.get('remainingSeconds') or (crew.get('warp') or {}).get('remainingSeconds')
    eta = (', %s' % format_seconds(left)) if left else ''
    if crew.get('tripPhase'):
        return '%s in %s%s' % ('Undocking' if crew['tripPhase'] == 'undocking' else 'Docking', where, eta)
    if crew.get('warp'):
        return 'In warp in %s%s' % (where, eta)
    if act == 'moving' and is_op_squad(crew):
        return 'On the way to %s' % (belt_text(crew['belt'], where) if crew.get('belt') else where)
    if crew.get('waitingForOrder'):
        return 'Waiting for your order: right-click a belt to send the squad'
    if act == 'mining':
        if crew.get('belt'):
            return 'Mining %s' % belt_text(crew['belt'], where)
        return 'Mining in %s' % where
    if act == 'escort':
        return 'Escorting you'
    if act == 'returning':
        return 'Returning home'
    if act == 'withdrawing':
        return 'Withdrawing'
    return 'Standing by in %s' % where


def aware_chips(crew):
    # One line of what a crew's grid holds, for its card and badge:
    # (text, tone) with tone 'hot', 'neutral' or 'quiet'.
    if crew.get('transit'):
        return [('%s between systems' % CHEVRONS, 'quiet')]
    if crew.get('warp'):
        return [('%s in warp' % CHEVRONS, 'quiet')]
    if crew.get('tripPhase'):
        return [(crew['tripPhase'], 'quiet')]
    grid = crew.get('grid')
    if not grid:
        if at_home(crew) and activity(crew) in ('idle', 'returning'):
            return [('docked', 'quiet')]
        return [('virtual, no grid', 'quiet')]
    if grid.get('inWarp'):
        return [('%s in warp' % CHEVRONS, 'quiet')]
    chips = []
    if grid.get('hostile'):
        near = grid.get('nearestHostileKm')
        chips.append(('%s%d %s %s km' % (TRIANGLE, grid['hostile'], MIDDOT, int(round(near or 0))), 'hot'))
    if grid.get('neutral'):
        chips.append(('%s%d' % (DOT, grid['neutral']), 'neutral'))
    if not grid.get('hostile') and not grid.get('neutral'):
        chips.append(('grid clear', 'quiet'))
    if 'mine' in crew.get('orders', []):
        chips.append(('%s%d rocks' % (DIAMOND, grid.get('rocks') or 0), 'quiet'))
    return chips


def crew_progress(crew):
    # 0..1 for the bar under a card: the route while travelling, the hold while mining.
    transit = crew.get('transit')
    if transit:
        route = transit.get('route') or []
        legs = max(1, len(route) - 1)
        return min(1.0, (transit.get('leg') or 0.0) / legs)
    hold = (crew.get('grid') or {}).get('hold')
    if hold and activity(crew) == 'mining':
        return min(1.0, hold.get('fraction') or 0.0)
    return 0.0


def order_state(crew, verb, features=None):
    # (enabled, why not) for one command card slot.
    act = activity(crew)
    orders = crew.get('orders') or []
    verb = work_verb(crew, verb)
    if verb not in orders:
        return False, {
            'mine': 'Escort wings do not mine',
            'escort': 'Mining crews cannot escort',
        }.get(verb, 'Not an order for this crew')
    if act == 'paused':
        return False, 'The contract is paused'
    if verb == 'mine' and features is not None and not features.get('remoteSites'):
        return False, 'Remote mining sites are off on this server'
    if verb == 'escort' and act == 'escort':
        return False, 'Already escorting you'
    if verb == 'standby' and act == 'idle':
        return False, 'Already standing by'
    if verb == 'home':
        if is_op_squad(crew):
            if crew.get('recallPending'):
                return False, 'Recall pending'
            if crew.get('opStatus') in ('rallying', 'running'):
                return True, ''
            return False, 'Already returning'
        if act == 'returning':
            return False, 'Already returning'
        if act == 'idle' and at_home(crew):
            return False, 'Already home'
    if verb == 'withdraw' and act == 'idle' and at_home(crew):
        return False, 'Already safe at home'
    return True, ''


def current_verb(crew):
    act = activity(crew)
    if act == 'moving':
        return 'mine' if crew.get('order') == 'support_mining' else None
    return VERB_BY_ACTIVITY.get(act)


def taken_belts(crews):
    # Belts a mining crew works or is heading to: beltID -> crew.
    taken = {}
    for crew in crews or []:
        if crew.get('assignedSiteID') and crew.get('order') in ('support_mining', 'mine'):
            taken[crew['assignedSiteID']] = crew
    return taken


def best_free_belt(system, crews, crew):
    taken = taken_belts(crews)
    for belt in (system or {}).get('belts') or []:
        holder = taken.get(belt['id'])
        if holder is not None and holder.get('serial') != crew.get('serial'):
            continue
        if belt.get('remaining') is not None and belt['remaining'] <= 0:
            continue
        return belt
    return None


def smart_order(crew, systemID, system, crews, pilot_systemID, features, beltID=None, names=None,
                stationID=None):
    # The obvious order for a right-click on a system, a belt or a station. Returns a
    # dict with verb, siteID, label and detail; 'off' carries why there is none. A
    # station other than the crew's home has none, so the stock menu opens there.
    names = names or {}
    if crew is None:
        return None
    where = escape((system or {}).get('name') or names.get(systemID) or 'that system')
    orders = crew.get('orders') or []
    if stationID:
        if stationID != crew.get('homeStationID'):
            return None
    if crew.get('state') == 'paused':
        return {'off': True, 'label': 'The contract is paused', 'detail': ''}
    op = is_op_squad(crew)
    if stationID:
        enabled, why = order_state(crew, 'home', features)
        if not enabled:
            return {'off': True, 'label': why, 'detail': ''}
        if op:
            return {'verb': 'home', 'siteID': None, 'label': 'Recall the op', 'detail': 'Everyone docks at home'}
        return {'verb': 'home', 'siteID': None, 'label': 'Go home', 'detail': 'Dock at the home station'}
    if op and 'mine' not in orders:
        return {'off': True, 'label': 'The op goes where its miners go', 'detail': 'Select the miners to pick a belt'}
    if 'mine' in orders:
        # Remote sites gate hired crews only; an op squad mines any belt in its range.
        if not op and not (features or {}).get('remoteSites'):
            return {'off': True, 'label': 'Remote mining sites are off on this server', 'detail': ''}
        if is_gas_crew(crew):
            return gas_smart_order(crew, systemID, where, beltID)
        if system is None:
            return {'off': True, 'label': 'Loading the belts in %s' % where, 'detail': ''}
        belt = None
        if beltID:
            belt = [entry for entry in system.get('belts') or [] if entry['id'] == beltID]
            belt = belt[0] if belt else None
            if belt is None:
                return {'off': True, 'label': 'Not an asteroid belt', 'detail': ''}
            holder = taken_belts(crews).get(beltID)
            if holder is not None and holder.get('serial') != crew.get('serial'):
                return {'off': True, 'label': '%s is taken by #%s' % (belt_text(belt), holder.get('serial')),
                        'detail': 'Pick another belt'}
        else:
            belt = best_free_belt(system, crews, crew)
            if belt is None:
                if systemID == crew.get('homeSystemID'):
                    return {'verb': 'home', 'siteID': None, 'label': 'Go home',
                            'detail': 'No free belt here; dock at the home station'}
                if not system.get('belts'):
                    return {'off': True, 'label': 'No asteroid belts in %s' % where, 'detail': ''}
                return {'off': True, 'label': 'No free belt in %s' % where, 'detail': 'Every belt has a crew'}
        if crew.get('assignedSiteID') == belt['id'] and activity(crew) in ('mining', 'moving'):
            return {'off': True, 'label': 'Already on %s' % belt_text(belt, where), 'detail': ''}
        detail = 'Best free belt' if not beltID else ''
        if belt.get('remaining') is not None:
            detail = (detail + ', ' if detail else '') + '%d%% left' % int(round(belt['remaining'] * 100))
        if op and crew.get('waitingForOrder'):
            detail = (detail + '; ' if detail else '') + 'this is the order the squad waits for'
        elif op and systemID != crew.get('systemID'):
            detail = (detail + '; ' if detail else '') + 'the op flies there'
        return {'verb': 'mine', 'siteID': belt['id'], 'systemID': systemID,
                'label': 'Mine %s' % belt_text(belt, where), 'detail': detail}
    if 'escort' in orders and systemID == pilot_systemID:
        return {'verb': 'escort', 'siteID': None, 'label': 'Escort me', 'detail': 'The wing undocks and follows you'}
    if systemID == crew.get('homeSystemID'):
        return {'verb': 'home', 'siteID': None, 'label': 'Go home', 'detail': 'Dock at the home station'}
    return {'off': True, 'label': 'Escort wings cannot be sent to a system yet',
            'detail': 'They escort you or go home'}


def diff_alerts(old_crews, new_crews, names):
    # What changed between two polls, as feed entries: (serial, title, sub, tone).
    alerts = []
    old = dict((crew['serial'], crew) for crew in old_crews or [])
    for crew in new_crews or []:
        serial = crew['serial']
        tag = crew_tag(crew)
        before = old.pop(serial, None)
        if before is None:
            if is_op_squad(crew):
                alerts.append((serial, '%s formed' % escape(crew.get('name') or '#%s' % tag), '', 'info'))
                continue
            alerts.append((serial, 'Hired #%s' % tag, escape(crew.get('composition') or crew.get('name') or ''),
                           'info'))
            continue
        was, now = activity(before), activity(crew)
        if before.get('transit') and not crew.get('transit'):
            alerts.append((serial, '#%s arrived at %s' % (tag, system_name(names, crew.get('systemID'))),
                           describe(crew, names), 'info'))
        elif now == 'idle' and was != 'idle':
            alerts.append((serial, '#%s is idle' % tag, describe(crew, names), 'idle'))
        old_grid, new_grid = before.get('grid') or {}, crew.get('grid') or {}
        if new_grid.get('hostile') and not old_grid.get('hostile'):
            alerts.append((serial, '#%s: hostiles on grid' % tag, '%s, nearest %s km' % (
                plural(new_grid['hostile'], 'hostile'), int(round(new_grid.get('nearestHostileKm') or 0))), 'danger'))
        if new_grid.get('underAttack') and not old_grid.get('underAttack'):
            alerts.append((serial, '#%s is under attack' % tag,
                           'The crew is %s' % FLEET_STATE_TEXT.get(new_grid.get('fleetState'), 'fighting'), 'danger'))
        old_hold = (old_grid.get('hold') or {}).get('fraction') or 0.0
        new_hold = (new_grid.get('hold') or {}).get('fraction') or 0.0
        if new_hold >= HOLD_FULL > old_hold:
            alerts.append((serial, '#%s ore hold full' % tag, 'The hauler takes it home', 'warn'))
        delivered = (crew.get('oreDeliveredTodayM3') or 0) - (before.get('oreDeliveredTodayM3') or 0)
        if delivered > 0:
            alerts.append((serial, '#%s delivered %s' % (tag, format_m3(delivered)),
                           'On the op' if is_op_squad(crew) else 'At its home station', 'good'))
    for serial, crew in old.items():
        tag = crew_tag(crew)
        if is_op_squad(crew):
            alerts.append((serial, '%s stood down' % escape(crew.get('name') or '#%s' % tag),
                           'The operation ended', 'info'))
            continue
        alerts.append((serial, '#%s left your service' % tag, 'Dismissed or the contract ended', 'danger'))
    return alerts


# ---- the HUD: nimbalyst-local/mockups/lu-command-rts-redesign.mockup.html ----
# A forces rail on the left, an events feed on the right, a top bar for the camera
# between them and a command dock along the bottom.

RTS_PANEL_RGBA = (0.035, 0.055, 0.082, 0.92)
RTS_DOCK_RGBA = (0.063, 0.094, 0.133, 0.95)
RTS_LINE_RGBA = (0.55, 0.745, 0.9, 0.13)
RTS_LINE2_RGBA = (0.55, 0.745, 0.9, 0.28)
RTS_ACCENT_RGBA = (0.298, 0.765, 1.0, 1.0)
OK_RGBA = (0.345, 0.839, 0.553, 1.0)
CAUTION_RGBA = (1.0, 0.71, 0.278, 1.0)
HULL_RGBA = (0.81, 0.85, 0.87, 1.0)
ROLE_RGBA = {
    'mine': (0.949, 0.639, 0.227, 1.0),
    'haul': (0.706, 0.549, 1.0, 1.0),
    'escort': (0.31, 0.82, 0.545, 1.0),
    'combat': (0.353, 0.663, 1.0, 1.0),
    'logi': (0.435, 0.941, 0.776, 1.0),
}
ROLE_BY_SQUAD = {'miner': 'mine', 'hauler': 'haul', 'escort': 'escort', 'dps': 'combat', 'logi': 'logi',
                 'tackle': 'combat', 'scout': 'combat'}
ROLE_BY_CREW = {'miner': 'mine', 'hauler': 'haul', 'combat': 'escort'}
ROLE_ICON = {'mine': 'mining', 'haul': 'hauling', 'escort': 'fleet_support', 'combat': 'combat',
             'logi': 'heal_first_aid'}
# The client's own eveicon names, for order buttons and camera controls.
ORDER_ICON = {
    'mine': 'mining', 'haul': 'hauling', 'escort': 'fleet_support', 'standby': 'pause', 'home': 'house',
    'withdraw': 'navigate_back', 'move': 'navigation', 'approach': 'approach', 'orbit': 'orbit',
    'keep_range': 'keep_at_distance', 'align': 'align_to', 'warp': 'warp_to', 'stop': 'block_ban',
    'hold': 'broadcast_hold_position', 'attack': 'attack', 'primary': 'target', 'secondary': 'targeting',
    'tackle': 'warp_prevention', 'assist': 'link', 'guard': 'shield_plus', 'repair': 'armor_plus',
    'retreat': 'navigate_back', 'join': 'user_plus', 'resume': 'arrow_rotate_left', 'unload': 'deposit',
    'frame': 'focus_viewfinder', 'system': 'solar_system', 'grid': 'grid_view', 'universe': 'universe_layout',
    'region': 'region', 'formation': 'spread_probe_formation', 'clear': 'close', 'goto': 'jump_to',
    'search': 'search', 'add': 'add', 'corp': 'open_window', 'reserve': 'house',
}
OP_STATUS_TONE = {'running': ('Running', 'ok'), 'rallying': ('Rallying', 'warn'), 'returning': ('Returning', 'warn')}
# A combat op's ship orders in the dock's four groups, each in rows of `cols`.
COMBAT_GROUPS = [('Move', ('move', 'approach', 'orbit', 'keep_range', 'align', 'warp'), 3),
                 ('Engage', ('attack', 'primary', 'secondary', 'tackle'), 2),
                 ('Support', ('assist', 'guard', 'repair'), 2),
                 ('Fleet', ('hold', 'stop', 'join', 'resume', 'retreat', 'home'), 3)]
DANGER_VERBS = ('retreat', 'home')
FEED_ROWS = 6
# Layout, in the layer's pixels: the top bar sits under the map window's own title bar;
# the rail starts lower when the client's info panel (location, route) overlaps it.
HUD_TOP = 36
HUD_LEFT = 320
RAIL_W = 296
FEED_W = 300
DOCK_H = 168
NOT_YET = 'Not available yet'


def crew_role(crew):
    # What a crew or squad is for, which colours it everywhere: mine, haul, escort,
    # combat or logi.
    if is_op_squad(crew):
        return ROLE_BY_SQUAD.get(crew.get('squadID'), 'combat' if crew.get('combat') else 'mine')
    return ROLE_BY_CREW.get(crew.get('role'), 'mine')


def role_rgba(crew):
    return ROLE_RGBA[crew_role(crew)]


def squad_label(crew):
    # "Mining op 2: Miners" is "Miners" under its op's heading.
    name = crew.get('name') or 'crew'
    if is_op_squad(crew) and ': ' in name:
        return name.split(': ', 1)[1]
    return name


def force_groups(crews):
    # The rail's groups, in order: each op's squads under the op, then hired crews.
    # [(title, crews)]
    groups, order = {}, []
    for crew in crews or []:
        key = ('op', crew.get('opID')) if is_op_squad(crew) else ('hired', None)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(crew)
    order.sort(key=lambda key: key[0] == 'hired')
    return [((groups[key][0].get('opName') or 'Operation') if key[0] == 'op' else 'Hired crews', groups[key])
            for key in order]


def group_status(members):
    # (text, tone) for a group's chip: Engaged while any of it has hostiles on grid,
    # else the op's status; None for hired crews at peace.
    if any((crew.get('grid') or {}).get('hostile') for crew in members):
        return 'Engaged', 'danger'
    if not is_op_squad(members[0]):
        return None
    status = members[0].get('opStatus') or ''
    if members[0].get('recallPending'):
        return ('Heading home' if members[0].get('recallHeadingHome') else 'Recall pending'), 'warn'
    return OP_STATUS_TONE.get(status, (status.capitalize(), None))


def squad_bar(crew, health=None):
    # (label, 0..1) for the one number that matters for a squad's role, or None.
    role = crew_role(crew)
    hold = (crew.get('grid') or {}).get('hold')
    if crew.get('transit') and not gas_search_text(crew):
        return 'Route', crew_progress(crew)
    if role in ('mine', 'haul') and hold:
        return ('Hold' if role == 'mine' else 'Cargo'), min(1.0, max(0.0, hold.get('fraction') or 0.0))
    if health is not None:
        return 'Health', health
    return None


def ago(seconds):
    seconds = int(max(0, seconds))
    if seconds < 10:
        return 'now'
    if seconds < 60:
        return '%ds' % seconds
    if seconds < 3600:
        return '%dm' % (seconds // 60)
    return '%dh' % (seconds // 3600)


def feed_rows(alerts, limit):
    # The feed's rows: repeats of one title merged with a count, fights pinned first,
    # otherwise newest first. Returns (rows, how many more there are).
    rows, by_key = [], {}
    for alert in alerts or []:
        key = (alert['title'], alert['tone'])
        if key in by_key:
            by_key[key]['count'] += 1
            continue
        row = dict(alert, count=1)
        by_key[key] = row
        rows.append(row)
    rows.sort(key=lambda row: row['tone'] != 'danger')
    return rows[:limit], max(0, len(rows) - limit)


# The HUD's parts are drawn from layouts/command.<part>.json (P5b of the UI framework request;
# luCommand/server.js sends them as LU_UI_COMMAND_LAYOUTS_JSON). A layout lists block types;
# the layer registers one builder per type. A missing, damaged or unknown-typed layout draws the
# built-in order below (today's order), so the HUD and its controls never disappear.
HUD_PART_BLOCKS = {
    'banner': ('banner_mode', 'banner_what', 'banner_keys'),
    'feed': ('feed_head', 'feed_rows', 'feed_more'),
    'readout': ('readout_head', 'readout_line'),
    'topbar': ('topbar_crumbs', 'topbar_zoom', 'topbar_search'),
    'roster': ('roster_head', 'roster_filters', 'roster_foot', 'roster_reserve', 'roster_list', 'roster_hostiles'),
    'card': ('card_head', 'card_meter', 'card_hulls', 'card_orders', 'card_side'),
    'drawer': ('drawer_head', 'drawer_list'),
    'overview': ('overview_head', 'overview_others', 'overview_rocks', 'overview_ships', 'overview_note'),
}
HUD_LAYOUTS = []


def hud_layouts():
    if not HUD_LAYOUTS:
        HUD_LAYOUTS.append(lu_ui_layouts(globals().get('LU_UI_COMMAND_LAYOUTS_JSON') or ''))
    return HUD_LAYOUTS[0]


def hud_repeats(blocks):
    # True when a block list, or one nested in it, holds a repeat block.
    for block in blocks:
        if isinstance(block, dict) and (block.get('type') == 'repeat' or hud_repeats(
                block['blocks'] if isinstance(block.get('blocks'), list) else [])):
            return True
    return False


def hud_blocks(part, use_layout=True):
    # The blocks to draw for a part: its layout when it names only this part's block types. No HUD
    # block needs repeat, and repeat could rebind a scope value a builder gates its controls on
    # (docked, the selected crew), so a layout with one draws the built-in order.
    layout = hud_layouts().get('command.%s' % part) if use_layout else None
    known = dict((kind, True) for kind in HUD_PART_BLOCKS[part])
    if layout is not None and lu_ui_layout_problem(layout, known) is None and not hud_repeats(layout['blocks']):
        return layout['blocks']
    return [{'type': kind} for kind in HUD_PART_BLOCKS[part]]


def open_corp_window(owner):
    # Every Corp window entry the LU Command window has (the /lucommand corp notify event, the
    # Corp button in the window, the Neocom button) goes through corpLoader's handle: the Corp
    # page chunk is fetched on the first open. Nothing is drawn here, so a failed fetch leaves
    # LU Command itself working.
    import uthread
    if owner is None or getattr(owner, 'corp', None) is None or not owner.usable():
        return
    uthread.new(owner.corp.open)


# The star map's own 2D -> 3D switches, tried in this order (the map class has one of them).
MAP_3D_SWITCHES = (('SetAbstractMode', (False,)), ('SetAbstractModeActive', (False,)), ('ToggleAbstractMode', ()))
ZOOM_NEEDS_3D = ('The zoom view opens from the 3D star map, and the map is in 2D. Press the 2D/3D switch at the '
                 'bottom right of the star map to turn it to 3D, then press V (or Show in LU Command) again.')


def install(sm, session, is_ready):
    import time
    import uthread
    import blue
    from carbonui import uiconst as C
    from carbonui.uicore import uicore
    from carbonui.util.dpi import ReverseScaleDpi
    from carbonui.control.contextMenu.menuData import MenuData
    from carbonui.primitives.container import Container
    from carbonui.primitives.fill import Fill
    from carbonui.primitives.frame import Frame
    from carbonui.primitives.sprite import Sprite
    from carbonui.primitives.vectorline import VectorLine
    from carbonui.primitives.vectorlinetrace import VectorLineTrace
    from eve.client.script.ui.control.eveLabel import EveLabelSmall, EveLabelMedium, EveLabelLarge

    def remote(method, payload=None):
        service = sm.RemoteSvc('luCommand')
        if payload is None:
            return json.loads(getattr(service, method)())
        return json.loads(getattr(service, method)(json.dumps(payload)))

    def say(text):
        try:
            sm.GetService('logger').SayMessage(text, 'notify')
        except Exception:
            pass

    # The same line on screen: a game-log notify alone is easy to miss. The stock client's message box;
    # the log line stays for the record.
    def say_on_screen(text):
        say(text)
        try:
            eve.Message('CustomInfo', {'info': text})
        except Exception:
            pass

    # Client errors: tracebacks go to the server's lu-client.log, the short line shows on screen.
    lu_error_sink(remote, say_on_screen)

    def location_name(itemID):
        try:
            return cfg.evelocations.Get(itemID).name
        except Exception:
            return None

    def jumps_between(fromID, toID):
        if not fromID or not toID or fromID == toID:
            return 0
        try:
            count = sm.GetService('clientPathfinderService').GetJumpCount(fromID, toID)
            return count if count is not None and count >= 0 else None
        except Exception:
            return None

    def security_of(systemID):
        try:
            value, rgba = sm.GetService('map').GetSecurityStatus(systemID, True)
            return value, rgba
        except Exception:
            return None, IDLE_RGBA

    def map_panel():
        try:
            from eve.client.script.ui.shared.mapView.mapViewPanel import MapViewPanel
            return MapViewPanel.GetIfOpen()
        except Exception:
            return None

    class Controller(object):
        __notifyevents__ = ['OnLuCommandOpen', 'OnLuCommandOpenView', 'OnLuCommandOpenCorp', 'OnSessionChanged']

        def __init__(self):
            self.active = True
            self.session = session
            self.neocom = None
            # The staff Server Health button; None without the stock module.
            self.health_neocom = None
            # corpWindow.py's controller for the Corp window.
            self.corp = None
            self.star_map = None
            self.layer = None
            # The last GetState reply.
            self.crew_state = None
            self.crew_state_at = 0.0
            self.selected_crew = None
            self.systems = {}
            self.system_requests = set()
            self.alerts = []
            self.names = {}
            self.fetching = False
            # Control groups, number -> {hull entity ID: crew serial}; the formation each
            # combat op last reported (or was sent), by opID.
            self.groups = {}
            self.formations = {}
            self.activate_on_attach = False
            self.view_pending = False

        def usable(self):
            return self.active and is_ready() and bool(getattr(self.session, 'charid', None))

        def store_state(self, state):
            previous = self.crews() if self.crew_state is not None else None
            self.crew_state = state
            self.crew_state_at = time.time()
            for crew in self.crews():
                for systemID in (crew.get('systemID'), crew.get('homeSystemID'),
                                 (crew.get('transit') or {}).get('destinationSystemID')):
                    self.name_of(systemID)
            if previous is not None:
                for serial, title, sub, tone in diff_alerts(previous, self.crews(), self.names):
                    self.add_alert(serial, title, sub, tone)

        def add_alert(self, serial, title, sub, tone):
            self.alerts.insert(0, {'serial': serial, 'title': title, 'sub': sub, 'tone': tone, 'at': time.time()})
            del self.alerts[MAX_ALERTS:]
            if self.layer is not None:
                self.layer.ShowFeed()

        def fetch_state(self):
            if self.fetching:
                return self.crew_state
            self.fetching = True
            try:
                state = remote('GetState')
                if state.get('success') is True and self.usable():
                    self.store_state(state)
                return state
            finally:
                self.fetching = False

        def crews(self):
            return (self.crew_state or {}).get('crews') or []

        def crew(self, serial):
            return find_crew(self.crews(), serial)

        def name_of(self, systemID):
            if systemID and systemID not in self.names:
                self.names[systemID] = location_name(systemID)
            return self.names.get(systemID)

        # A system's belts, fetched once and kept; None until the reply arrives.
        def system(self, systemID, refresh=False):
            if not systemID:
                return None
            if (systemID not in self.systems or refresh) and systemID not in self.system_requests:
                self.system_requests.add(systemID)
                uthread.new(self.load_system, systemID)
            return self.systems.get(systemID)

        def load_system(self, systemID):
            try:
                reply = remote('GetSystem', {'systemID': systemID})
                if reply.get('success') is True:
                    self.systems[systemID] = reply
                    self.names[systemID] = reply.get('name')
                    if self.layer is not None:
                        self.layer.SystemLoaded(systemID)
            except Exception:
                pass
            finally:
                self.system_requests.discard(systemID)

        def order(self, serial, verb, siteID=None, quiet=False, systemID=None):
            uthread.new(self.do_order, serial, verb, siteID, quiet, systemID)

        def do_order(self, serial, verb, siteID, quiet, systemID=None):
            payload = {'serial': serial, 'order': verb}
            if siteID:
                payload['siteID'] = siteID
                # An op squad's belt may be in another system: the op flies there.
                if systemID and is_op_squad(self.crew(serial) or {}):
                    payload['systemID'] = systemID
            try:
                reply = remote('Order', payload)
            except Exception as error:
                reply = {'success': False, 'message': 'The order failed: %s' % error}
            self.report(serial, reply, quiet)
            self.refresh()

        # An order for some hulls of a crew on its grid; point is grid km (east, north).
        def ship_order(self, serial, ships, verb, targetID=None, point=None, rangeKm=None, queue=False):
            payload = {'serial': serial, 'ships': list(ships), 'order': verb}
            if targetID:
                payload['targetID'] = targetID
            if point is not None:
                payload['x'], payload['y'] = round(point[0], 3), round(point[1], 3)
            if rangeKm:
                payload['rangeKm'] = rangeKm
            if queue:
                payload['queue'] = True
            self.call('ShipOrder', payload)

        # ShipOrder, FleetOrder, MemberOrder or MoveOp: one call on a tasklet; a refusal
        # (the rate limit too) is shown like any order failure, then the grid is asked again.
        def call(self, method, payload):
            uthread.new(self.do_call, method, payload)

        def do_call(self, method, payload):
            serial = payload['serial']
            try:
                reply = remote(method, payload)
            except Exception as error:
                reply = {'success': False, 'message': 'The order failed: %s' % error}
            self.report(serial, reply, False)
            layer = self.layer
            if layer is not None and layer.zoom is not None and serial in layer.zoom.grid_feed:
                layer.zoom.FetchGrid(serial)

        def hire(self, crewTypeID):
            uthread.new(self.do_simple, 'Hire', {'crewTypeID': crewTypeID}, None)

        def dismiss(self, serial):
            uthread.new(self.do_simple, 'Dismiss', {'serial': serial}, serial)

        def do_simple(self, method, payload, serial):
            try:
                reply = remote(method, payload)
            except Exception as error:
                reply = {'success': False, 'message': 'The request failed: %s' % error}
            self.report(serial, reply, False)
            self.refresh()

        def report(self, serial, reply, quiet):
            ok = reply.get('success') is True and reply.get('ok')
            message = escape(reply.get('message') or ('Done.' if ok else 'Refused.'))
            if not ok or not quiet:
                self.add_alert(serial, 'Order: #%s' % serial if serial else 'LU Command', message,
                               'info' if ok else 'danger')
            if not ok:
                say(colored(BAD, message))

        def refresh(self):
            try:
                if self.usable():
                    self.fetch_state()
                    if self.layer is not None:
                        self.layer.Refresh()
            except Exception:
                lu_report_error('LU Command', 'refresh')

        def select(self, serial):
            self.selected_crew = serial
            if self.layer is not None:
                self.layer.Select(serial)

        # /lucommand, /lucommand view and the Neocom button: the star map, then LU's
        # zoom view over it.
        def OnLuCommandOpen(self, *args):
            lu_run('LU Command', 'open', self.open_command)

        OnLuCommandOpenView = OnLuCommandOpen

        def OnLuCommandOpenCorp(self, *args):
            open_corp_window(self)

        def open_command(self):
            if not self.usable():
                return
            # A map that has just opened leaves the desktop active; LU Command's keys
            # need the map to be the active window.
            self.activate_on_attach = True
            if self.layer is not None and not self.layer.Gone():
                try:
                    self.layer.Activate()
                    self.layer.EnterZoom()
                    return
                except Exception as error:
                    # A stale layer (it still looks alive but its view is not): log it, drop it
                    # and take the fresh open below, so the next press works instead of
                    # failing on the same layer for good.
                    lu_report_error('LU Command', 'stale', False)
                    self.layer, stale = None, self.layer
                    lu_run('LU Command', 'stale', stale.Detach)
            self.view_pending = True
            open_star_map(getattr(self.session, 'solarsystemid2', None))


        def OnSessionChanged(self, *args):
            if len(args) > 1 and hasattr(args[1], 'charid'):
                self.session = args[1]
            if self.layer is not None:
                self.layer.Refresh()
            if self.neocom is not None:
                self.neocom.ensure()
            if self.corp is not None:
                self.corp.ensure_neocom()
            if self.health_neocom is not None:
                self.health_neocom.ensure()

        # Attaches the layer, hidden until the zoom view opens, to the star map whenever
        # it is open; one tasklet, twice a second.
        def watch(self):
            while self.active:
                blue.pyos.synchro.SleepWallclock(500)
                if not self.usable():
                    continue
                try:
                    panel = map_panel()
                    view = panel.mapView if panel is not None and not panel.destroyed else None
                    if self.layer is not None and (self.layer.Gone() or self.layer.view is not view):
                        self.layer.Detach()
                        self.layer = None
                    if (self.layer is None and view is not None
                            and view.markersHandler is not None and view.layoutHandler is not None):
                        self.layer = RtsLayer(panel, view)
                        if self.activate_on_attach:
                            self.activate_on_attach = False
                            self.layer.Activate()
                        if self.view_pending:
                            self.view_pending = False
                            self.layer.EnterZoom()
                except Exception as error:
                    say(colored(BAD, 'LU Command could not attach to the star map: %s' % escape(error)))
                    lu_report_error('LU Command', 'attach')
                    self.layer = None
                    blue.pyos.synchro.SleepWallclock(5000)

        def dispose(self):
            self.active = False
            if self.layer is not None:
                self.layer.Detach()
                self.layer = None
            if self.star_map is not None:
                self.star_map.dispose()
                self.star_map = None
            if self.neocom is not None:
                self.neocom.remove()
                self.neocom = None
            if self.health_neocom is not None:
                self.health_neocom.remove()
                self.health_neocom = None
            if self.corp is not None:
                self.corp.dispose()
                self.corp = None
            for event in self.__notifyevents__:
                try:
                    sm.UnregisterForNotifyEvent(self, event)
                except Exception:
                    pass

    owner = Controller()

    # ---- small building blocks -------------------------------------------------

    def text(parent, value, cls=EveLabelSmall, **attributes):
        attributes.setdefault('state', C.UI_DISABLED)
        return cls(parent=parent, text=value, **attributes)

    def box(parent, rgba=PANEL_RGBA, border=LINE_RGBA, **attributes):
        attributes.setdefault('state', C.UI_PICKCHILDREN)
        cont = Container(parent=parent, bgColor=rgba, **attributes)
        if border is not None:
            Frame(parent=cont, color=border, padding=0, state=C.UI_DISABLED)
        return cont

    def accent(parent, rgba, side=C.TOLEFT, size=3):
        if side in (C.TOLEFT, C.TORIGHT):
            return Container(parent=parent, align=side, width=size, bgColor=rgba, state=C.UI_DISABLED)
        return Container(parent=parent, align=side, height=size, bgColor=rgba, state=C.UI_DISABLED)

    def circle(parent, x, y, radius, rgba, width=1.0, points=28, squash=1.0):
        import math
        trace = VectorLineTrace(parent=parent, lineWidth=width, isLoop=True, state=C.UI_DISABLED)
        trace.AddPoints([(x + math.cos(step * 2 * math.pi / points) * radius,
                          y + math.sin(step * 2 * math.pi / points) * radius * squash) for step in range(points)],
                        rgba)
        return trace

    def line(parent, a, b, rgba, width=1.0):
        return VectorLine(parent=parent, align=C.TOPLEFT, translationFrom=a, translationTo=b, colorFrom=rgba,
                          colorTo=rgba, widthFrom=width, widthTo=width, state=C.UI_DISABLED)

    def bar(parent, fraction, rgba, height=3, **attributes):
        track = Container(parent=parent, height=height, bgColor=(1.0, 1.0, 1.0, 0.06), state=C.UI_DISABLED,
                          **attributes)
        Container(parent=track, align=C.TOLEFT_PROP, width=max(0.0, min(1.0, fraction)), bgColor=rgba,
                  state=C.UI_DISABLED)
        return track

    # The client's own UI icons (eveicon), by name; None where this build has none.
    icon_paths = {}

    def eve_icon(name, size=16):
        key = (name, size)
        if key not in icon_paths:
            path = None
            try:
                import eveicon
                data = getattr(eveicon, ORDER_ICON.get(name, name), None)
                path = data.resolve(size) if data is not None else None
                if path and not blue.paths.exists(path):
                    path = None
            except Exception:
                path = None
            icon_paths[key] = path
        return icon_paths[key]

    def icon(parent, name, rgba, size=16, **attributes):
        path = eve_icon(name, 32 if size > 16 else 16)
        if path is None:
            return None
        attributes.setdefault('align', C.TOPLEFT)
        return Sprite(parent=parent, texturePath=path, width=size, height=size, color=rgba, state=C.UI_DISABLED,
                      **attributes)

    def dot_mark(parent, rgba, size=6, **attributes):
        attributes.setdefault('align', C.TOPLEFT)
        return Sprite(parent=parent, texturePath='res:/UI/Texture/circle_full.png', width=size, height=size,
                      color=rgba, state=C.UI_DISABLED, **attributes)

    CHIP_TONES = {'ok': OK_RGBA, 'danger': DANGER_RGBA, 'warn': CAUTION_RGBA, 'accent': RTS_ACCENT_RGBA}

    # A rounded-looking pill of text: tone colours its border, fill and text.
    def chip(parent, value, tone=None, dot=False, **attributes):
        rgba = CHIP_TONES.get(tone)
        attributes.setdefault('height', 16)
        attributes.setdefault('state', C.UI_DISABLED)
        if rgba is not None:
            attributes['bgColor'] = faded(rgba, 0.1)
        holder = Container(parent=parent, **attributes)
        Frame(parent=holder, color=faded(rgba, 0.45) if rgba else RTS_LINE2_RGBA, padding=0, state=C.UI_DISABLED)
        left = 7
        if dot and rgba is not None:
            dot_mark(holder, rgba, align=C.CENTERLEFT, left=6)
            left = 16
        label_ = text(holder, colored(hex_color(rgba) if rgba else DIM, value), align=C.CENTERLEFT, left=left)
        holder.width = left + label_.textwidth + 7
        return holder

    # A key cap: [G].
    def kbd(parent, key, **attributes):
        attributes.setdefault('height', 14)
        holder = Container(parent=parent, bgColor=(1.0, 1.0, 1.0, 0.03), state=C.UI_DISABLED, **attributes)
        Frame(parent=holder, color=RTS_LINE2_RGBA, padding=0, state=C.UI_DISABLED)
        label_ = text(holder, dim(key), align=C.CENTER)
        holder.width = label_.textwidth + 8
        return holder

    # A small framed button: an icon, a caption and maybe its key. on_click None draws
    # it as a placeholder, its hint saying so.
    def icon_button(parent, name, caption, key, on_click, hint, tone=None, **attributes):
        attributes.setdefault('height', 24)
        rgba = {'danger': DANGER_RGBA, 'primary': RTS_ACCENT_RGBA}.get(tone)
        rest = faded(rgba, 0.12) if rgba is not None else (1.0, 1.0, 1.0, 0.04)
        button = Clickable(parent=parent, bgColor=rest, hoverColor=faded(rgba or RTS_ACCENT_RGBA, 0.2),
                           onClick=on_click, hint=hint or (None if on_click else NOT_YET), **attributes)
        Frame(parent=button, color=faded(rgba, 0.5) if rgba is not None else RTS_LINE2_RGBA, padding=0,
              state=C.UI_DISABLED)
        x = 7
        color = (1.0, 0.7, 0.7, 1.0) if tone == 'danger' else (0.86, 0.9, 0.93, 1.0)
        if name and icon(button, name, color, 12, align=C.CENTERLEFT, left=x) is not None:
            x += 17
        label_ = text(button, colored(hex_color(color), caption), align=C.CENTERLEFT, left=x)
        x += label_.textwidth + 6
        if key:
            cap = kbd(button, key, align=C.CENTERLEFT, left=x)
            x += cap.width + 6
        button.width = x + 1
        if on_click is None:
            button.opacity = 0.75
        return button

    # An order button. look: 'normal', 'current' (what the squad is doing: tinted and
    # tagged CURRENT), 'armed' (waits for a click on the map) or 'off' (greyed).
    def order_button(parent, verb, key, caption, look, hint, on_click, left, top, width, height, tint=None,
                     danger=False, menu=None):
        tint = tint or ROLE_RGBA['mine']
        off = look == 'off'
        base = tint if look == 'current' else RTS_ACCENT_RGBA if look == 'armed' else None
        rest = faded(base, 0.14 if look == 'current' else 0.2) if base else (1.0, 1.0, 1.0, 0.03)
        tile = Clickable(parent=parent, align=C.TOPLEFT, left=left, top=top, width=width, height=height,
                         bgColor=rest, hoverColor=None if off else faded(base or RTS_ACCENT_RGBA, 0.22),
                         hint=hint, onClick=None if off else on_click, onMenu=menu)
        if look == 'current':
            tag = Container(parent=tile, idx=0, align=C.CENTERBOTTOM, top=-8, width=50, height=12, bgColor=tint,
                            state=C.UI_DISABLED)
            text(tag, colored('0xff1b1203', '<b>CURRENT</b>'), align=C.CENTER)
        border = faded(base, 0.8) if base else faded(DANGER_RGBA, 0.45) if danger else RTS_LINE2_RGBA
        Frame(parent=tile, color=border, padding=0, state=C.UI_DISABLED)
        if look == 'armed':
            Frame(parent=tile, color=faded(RTS_ACCENT_RGBA, 0.3), padding=-3, state=C.UI_DISABLED)
        color = (FAINT if off else '0xffffb3b3' if danger else '0xffffe2b8' if look == 'current'
                 else '0xffffffff' if look == 'armed' else '0xffcfe0ee')
        rgba = (0.36, 0.42, 0.48, 1.0) if off else (1.0, 0.7, 0.7, 1.0) if danger else \
            (1.0, 0.89, 0.72, 1.0) if look == 'current' else (0.81, 0.88, 0.93, 1.0)
        text(tile, faint(key), align=C.TOPRIGHT, left=4, top=2)
        size = 22 if height >= 60 else 18
        drawn = icon(tile, verb, rgba, size, align=C.CENTERTOP, top=max(4, (height - size - 16) // 2))
        if drawn is None:
            text(tile, colored(color, '<b>%s</b>' % key), EveLabelMedium, align=C.CENTERTOP,
                 top=max(4, (height - size - 16) // 2))
        text(tile, colored(color, caption), align=C.CENTERBOTTOM, top=(4 if height < 60 else 7) + (5 if look == 'current' else 0),
             maxLines=1)
        if off:
            tile.opacity = 0.45
        return tile

    # A section label: SQUAD ORDERS, with optional text pushed to the right.
    def section_label(parent, caption, right=None):
        row = Container(parent=parent, align=C.TOTOP, height=16, padBottom=6, state=C.UI_PICKCHILDREN)
        text(row, faint(caption.upper()), align=C.CENTERLEFT)
        if right:
            text(row, faint(right), align=C.CENTERRIGHT)
        return row

    class Clickable(Container):
        # A container that reports clicks, double clicks and its menu to callbacks.
        default_state = C.UI_NORMAL

        def ApplyAttributes(self, attributes):
            Container.ApplyAttributes(self, attributes)
            self.on_click = attributes.get('onClick', None)
            self.on_dbl = attributes.get('onDblClick', None)
            self.on_menu = attributes.get('onMenu', None)
            self.hover_rgba = attributes.get('hoverColor', None)
            self.rest_rgba = attributes.get('bgColor', None)

        def OnClick(self, *args):
            if self.on_click:
                self.on_click()

        def OnDblClick(self, *args):
            if self.on_dbl:
                self.on_dbl()

        def GetMenu(self):
            return self.on_menu() if self.on_menu else None

        def OnMouseEnter(self, *args):
            if self.hover_rgba is not None:
                self.SetBgColor(self.hover_rgba)

        def OnMouseExit(self, *args):
            if self.hover_rgba is not None:
                self.SetBgColor(self.rest_rgba or (0.0, 0.0, 0.0, 0.0))

        def SetBgColor(self, rgba):
            try:
                self.bgFill.color = rgba
            except Exception:
                pass

    class Popup(object):
        # Something ShowMenu can open a menu for, when a key or a left click asks for one.
        def __init__(self, build):
            self.build = build

        def GetMenu(self):
            return self.build()

    class HoldButton(Container):
        # Dismiss: hold the mouse for a second; letting go early cancels.
        default_state = C.UI_NORMAL

        def ApplyAttributes(self, attributes):
            Container.ApplyAttributes(self, attributes)
            self.on_done = attributes.get('onDone', None)
            self.holding = False
            self.fill = Container(parent=self, align=C.TOLEFT_PROP, width=0.0, bgColor=faded(DANGER_RGBA, 0.3),
                                  state=C.UI_DISABLED)

        def OnMouseDown(self, *args):
            if self.holding:
                return
            self.holding = True
            uthread.new(self.Run)

        def Run(self):
            started = time.time()
            while self.holding and not self.destroyed:
                elapsed = time.time() - started
                self.fill.width = min(1.0, elapsed / DISMISS_HOLD_SECONDS)
                if elapsed >= DISMISS_HOLD_SECONDS:
                    self.holding = False
                    self.on_done()
                    return
                blue.pyos.synchro.SleepWallclock(30)

        def Cancel(self):
            self.holding = False
            if not self.destroyed:
                self.fill.width = 0.0

        def OnMouseUp(self, *args):
            self.Cancel()

        def OnMouseExit(self, *args):
            self.Cancel()

    class GridSurface(Container):
        # The grid view's backdrop: takes the mouse from the map, wheel out to leave.
        default_state = C.UI_NORMAL

        def ApplyAttributes(self, attributes):
            Container.ApplyAttributes(self, attributes)
            self.on_out = attributes.get('onOut', None)

        def OnMouseWheel(self, *args):
            if uicore.uilib.dz < 0 and self.on_out:
                self.on_out()

    # zoomView.py, joined to this file at login.
    ZoomView = make_zoom_view({'owner': owner, 'say': say, 'remote': remote, 'security_of': security_of,
                               'location_name': location_name, 'eve_icon': eve_icon})

    # ---- the layer ---------------------------------------------------------------

    class RtsLayer(object):
        # The RTS layer on one open star map: hidden, and adding nothing to the stock
        # map, until the zoom view opens in it. It owns every container it adds, and
        # Detach() removes them.
        def __init__(self, panel, view):
            self.panel = panel
            self.view = view
            self.selected = owner.selected_crew
            self.mode = None
            self.hover_system = None
            self.hover_belt = None
            # Set by the zoom view only, over a station.
            self.hover_station = None
            self.grid_serial = None
            self.grid_data = None
            self.grid_loading = False
            self.drawer_open = False
            self.size = None
            self.pending = None
            self.running = True
            # LU's zoom view (zoomView.py) while it shows; None on the stock map.
            self.zoom = None
            self.zoom_entering = False
            # The block builders layouts/command.<part>.json may name, by type.
            self.blocks = {
                'banner_mode': self.BannerMode, 'banner_what': self.BannerWhat, 'banner_keys': self.BannerKeys,
                'feed_head': self.FeedHead, 'feed_rows': self.FeedRows, 'feed_more': self.FeedMore,
                'readout_head': self.ReadoutHead, 'readout_line': self.ReadoutLine,
                'overview_head': self.OverviewHead, 'overview_others': self.OverviewOthers,
                'overview_rocks': self.OverviewRocks, 'overview_ships': self.OverviewShips,
                'overview_note': self.OverviewNote,
                'card_head': self.CardHead, 'card_meter': self.CardMeter, 'card_hulls': self.CardHulls,
                'card_orders': self.CardOrders, 'card_side': self.CardSide,
                'drawer_head': self.DrawerHead, 'drawer_list': self.DrawerList,
                'topbar_crumbs': self.TopbarCrumbs, 'topbar_zoom': self.TopbarZoom, 'topbar_search': self.TopbarSearch,
                'roster_head': self.RosterHead, 'roster_filters': self.RosterFilters, 'roster_foot': self.RosterFoot,
                'roster_reserve': self.RosterReserve, 'roster_list': self.RosterList,
                'roster_hostiles': self.RosterHostiles,
            }
            self.root = Container(parent=view, idx=0, align=C.TOALL, state=C.UI_PICKCHILDREN, name='LuCommandLayer')
            self.root.display = False
            self.hud = Container(parent=self.root, idx=0, align=C.TOALL, state=C.UI_PICKCHILDREN, name='luHud')
            self.BuildHud()
            uthread.new(self.Track)
            uthread.new(self.Poll)

        def Gone(self):
            return (not self.running or self.root.destroyed or self.view.destroyed
                    or self.view.markersHandler is None)

        def Activate(self):
            try:
                self.panel.SetActive()
                uicore.registry.SetFocus(self.view.mapNavigation)
            except Exception:
                pass

        def Detach(self):
            self.running = False
            if self.zoom is not None:
                self.zoom.Close()
            if not self.root.destroyed:
                self.root.Close()

        # ---- the zoom view ----

        def ToggleZoom(self):
            if self.zoom is not None:
                self.zoom.Exit()
            else:
                self.EnterZoom()

        def EnterZoom(self):
            if self.zoom is not None or self.zoom_entering or self.Gone():
                return
            self.zoom_entering = True
            uthread.new(self.DoEnterZoom)

        # The region the stock map is on: what the mouse is over, what it has selected,
        # the selected crew's system, or the pilot's. The view dives into a system only
        # when the mouse was over it; otherwise it opens where the map was.
        def ZoomTarget(self):
            from eve.client.script.ui.shared.mapView.mapViewData import mapViewData
            crew = self.SelectedCrew()
            candidates = [getattr(self.view, 'hilightID', None)]
            try:
                candidates.append(self.view.GetSelectedItemID())
            except Exception:
                pass
            candidates += [crew_where(crew) if crew else None, getattr(owner.session, 'solarsystemid2', None)]
            for index, itemID in enumerate(candidates):
                try:
                    itemID = int(itemID)
                except (TypeError, ValueError):
                    continue
                if is_solar_system(itemID):
                    return mapViewData.GetKnownSolarSystem(itemID).regionID, itemID if index == 0 else None
                if 20000000 <= itemID < 21000000:
                    return mapViewData.GetKnownConstellation(itemID).regionID, None
                if 10000000 <= itemID < 11000000:
                    return itemID, None
            return None, None

        # A map that has just opened (or just changed mode) is still building its scene (it shows the
        # scene when done, over a view that hid it) and placing its camera.
        def WaitForMap(self):
            for _ in range(80):
                camera = self.view.camera
                if self.Gone() or (getattr(self.view, 'constructSceneThread', None) is None and
                                   camera is not None and not camera.IsInTransit()):
                    break
                blue.pyos.synchro.SleepWallclock(100)
            blue.pyos.synchro.SleepWallclock(200)

        # Owner 15 Dec (1.0 blocker): the zoom view opens from the 3D star map. When the map is the 2D
        # (abstract) one, switch it to 3D by itself through the map's own switch (the first of these the
        # map has), then wait for the map to rebuild. True when the map is 3D afterwards.
        def MapTo3D(self):
            for name, args in MAP_3D_SWITCHES:
                switch = getattr(self.view, name, None)
                if not callable(switch):
                    continue
                try:
                    switch(*args)
                except Exception:
                    continue
                self.WaitForMap()
                try:
                    if not self.view.IsAbstractModeActive():
                        return True
                except Exception:
                    return False
            return False

        def DoEnterZoom(self):
            try:
                self.WaitForMap()
                if self.Gone():
                    return
                if self.view.IsAbstractModeActive():
                    if not self.MapTo3D():
                        # The refusal is shown ON SCREEN (a game-log line alone was missed), naming the button.
                        say_on_screen(ZOOM_NEEDS_3D)
                        return
                    if self.Gone():
                        return
                regionID, focusID = self.ZoomTarget()
                if not regionID:
                    return
                if self.grid_serial is not None:
                    self.CloseGrid()
                self.mode = None
                self.hover_system = self.hover_belt = self.hover_station = None
                self.zoom = ZoomView(self, regionID, focusID)
                self.root.display = True
                self.Activate()
                self.Refresh()
                uthread.new(owner.refresh)
            except Exception as error:
                self.zoom = None
                self.root.display = False
                say(colored(BAD, 'LU Command could not open the zoom view: %s' % escape(error)))
            finally:
                self.zoom_entering = False

        def ZoomClosed(self):
            self.zoom = None
            self.root.display = False
            if self.grid_serial is not None:
                self.CloseGrid()
            self.mode = None
            self.drawer_open = False
            self.hover_system = self.hover_belt = self.hover_station = None
            self.Refresh()

        def ExitZoom(self):
            if self.zoom is not None:
                self.zoom.Exit()

        # ---- state ----

        def Poll(self):
            while self.running:
                if self.Gone():
                    self.running = False
                    return
                minimized = getattr(self.panel, 'IsMinimized', None)
                if self.zoom is not None and not (minimized and minimized()) and owner.usable():
                    if time.time() - owner.crew_state_at >= POLL_MS / 1000.0 - 0.5:
                        try:
                            owner.fetch_state()
                        except Exception:
                            pass
                    self.Refresh()
                blue.pyos.synchro.SleepWallclock(POLL_MS)

        def Refresh(self):
            if self.Gone():
                return
            if owner.crew(self.selected) is None:
                self.selected = None
            if self.grid_serial is not None and owner.crew(self.grid_serial) is None:
                self.CloseGrid()
            self.ShowRoster()
            self.ShowCard()
            self.ShowFeed()
            self.ShowDrawer()
            self.ShowChrome()

        def Select(self, serial):
            if serial is not None and owner.crew(serial) is None:
                return
            if self.selected == serial and serial is not None:
                self.FrameCrew(serial)
                return
            self.selected = serial
            owner.selected_crew = serial
            self.mode = None
            if self.zoom is not None and self.zoom.SelectionSerial() not in (None, serial):
                self.zoom.ClearShips()
            self.Refresh()

        # A crew picked through one of its ships: selected, never framed, so a click on a
        # hull keeps the camera where it is.
        def SelectQuiet(self, serial):
            if owner.crew(serial) is None or self.selected == serial:
                return
            self.selected = serial
            owner.selected_crew = serial
            self.mode = None
            self.Refresh()

        def OnlyShip(self, serial, entityID):
            if self.zoom is not None:
                self.zoom.ship_sel = {entityID: serial}
                self.zoom.ship_mode = None
                self.zoom.ShipsChanged()

        def SelectedCrew(self):
            return owner.crew(self.selected)

        def SystemLoaded(self, systemID):
            pending, self.pending = self.pending, None
            if pending and pending[1] == systemID and pending[0] == self.selected:
                self.Smart(systemID, pending[2], True)

        # ---- HUD layout ----

        def BuildHud(self):
            self.topbar = Container(parent=self.hud, align=C.TOPLEFT, left=HUD_LEFT, top=HUD_TOP, width=600, height=32,
                                    state=C.UI_PICKCHILDREN)
            self.roster = Container(parent=self.hud, align=C.TOPLEFT, left=12, top=HUD_TOP, width=RAIL_W, height=400,
                                    state=C.UI_PICKCHILDREN)
            self.feed = Container(parent=self.hud, align=C.TOPRIGHT, left=12, top=HUD_TOP, width=FEED_W, height=400,
                                  state=C.UI_PICKCHILDREN)
            self.card = Container(parent=self.hud, align=C.BOTTOMLEFT, left=12, top=12, width=900, height=DOCK_H,
                                  state=C.UI_PICKCHILDREN)
            self.drawer = Container(parent=self.hud, idx=0, align=C.TOPLEFT, left=HUD_LEFT, top=HUD_TOP + 44, width=470,
                                    height=380, state=C.UI_PICKCHILDREN)
            self.banner = Container(parent=self.hud, align=C.CENTERTOP, top=HUD_TOP + 42, width=400, height=28,
                                    state=C.UI_DISABLED)
            self.tip = box(self.hud, idx=0, align=C.TOPLEFT, width=290, height=60, rgba=(0.02, 0.04, 0.055, 0.96),
                           border=LINE_STRONG_RGBA, state=C.UI_DISABLED)
            self.tip.display = False
            self.gridview = None
            # The part of the map clear of the HUD, for the zoom view's framing:
            # (left, top, right, bottom) in the layer's pixels; None until laid out.
            self.rect = None
            self.info_panel = (0.0, None)

        # In space the flight HUD draws over the bottom of a full-screen map, so the
        # dock sits above it; the rail starts under the client's info panel.
        def Layout(self):
            left, top, width, height = self.root.GetAbsolute()
            bottom = 12
            try:
                hud = [child for child in uicore.layer.shipui.children if child.name == 'hudContainer']
                if hud and hud[0].display and getattr(owner.session, 'solarsystemid', None):
                    _, hud_top, _, hud_height = hud[0].GetAbsolute()
                    if hud_height > 0:
                        bottom = max(bottom, top + height - hud_top + 8)
            except Exception:
                pass
            now = time.time()
            if now - self.info_panel[0] > 1.0:
                self.info_panel = (now, self.InfoPanelBottom())
            rail_top = HUD_TOP
            info = self.info_panel[1]
            if info is not None and info[0] < left + 12 + RAIL_W and info[1] > top:
                rail_top = max(rail_top, int(info[1] - top) + 8)
            size = (width, height, bottom, rail_top)
            if size == self.size:
                return
            self.size = size
            dock_top = height - bottom - DOCK_H
            self.card.top = bottom
            self.card.width = max(400, width - 24)
            self.roster.top = rail_top
            self.roster.height = max(120, dock_top - 10 - rail_top)
            self.feed.height = max(100, dock_top - 10 - HUD_TOP)
            self.topbar.width = max(200, width - HUD_LEFT - FEED_W - 24)
            self.rect = (float(HUD_LEFT), HUD_TOP + 44.0, float(width - FEED_W - 24), float(dock_top - 8))
            self.ShowChrome()
            self.ShowRoster()
            self.ShowCard()

        def InfoPanelBottom(self):
            # (left, bottom) of the client's location and route panel, absolute; None
            # when it is not shown.
            try:
                for side in uicore.layer.sidepanels.children:
                    if side.name != 'sidePanel' or not side.display:
                        continue
                    for child in side.children:
                        if child.name == 'InfoPanelContainer' and child.display:
                            x, y, _, h = child.GetAbsolute()
                            return (x, y + h) if h > 0 else None
            except Exception:
                pass
            return None

        def MapRect(self):
            return self.rect

        # ---- top bar: crumbs, zoom level, search; and the armed order's banner ----

        def ShowChrome(self):
            self.ShowBanner()
            self.ShowTopBar()

        # One part's blocks, drawn into parent from its layout; a layout that fails while drawing
        # leaves nothing half-drawn: what it added is closed and the part is drawn again from the built-in order.
        # Returns the context: 'used' is the height the blocks took, 'x' where the next one starts.
        # setup(parent, scope), when given, makes the part's containers before each attempt.
        def Compose(self, part, parent, scope, x=0, setup=None):
            components = dict((kind, self.blocks[kind]) for kind in HUD_PART_BLOCKS[part])
            before = list(parent.children)
            for use_layout in (True, False):
                context = {'components': components, 'functions': {}, 'used': 0, 'x': x}
                if setup is not None:
                    setup(parent, scope)
                try:
                    lu_ui_render(hud_blocks(part, use_layout), parent, scope, context)
                    break
                except Exception:
                    # A layout can pass the check and still fail while drawing (a bad expression): the
                    # built-in order is drawn instead. The built-in attempt raises as it always did.
                    if not use_layout:
                        raise
                    for child in list(parent.children):
                        if child not in before:
                            child.Close()
            return context

        def ShowBanner(self):
            banner = self.banner
            banner.Flush()
            zoom = self.zoom
            ship_mode = zoom.ship_mode if zoom is not None else None
            banner.display = bool(ship_mode or self.mode) and self.grid_serial is None
            if not banner.display:
                return
            if ship_mode:
                head = ship_mode.upper().replace('_', ' ')
                what = SHIP_MODE_TEXT[ship_mode]
                if ship_mode in ('orbit', 'keep_range') and is_combat(owner.crew(zoom.SelectionSerial())):
                    what += ' (%s)' % zoom.RangeText(ship_mode)
                what = '%s%s for %s' % (what[0].upper(), what[1:], plural(len(zoom.ship_sel), 'ship'))
                verb, queue = ship_mode, ship_mode in QUEUEABLE
            elif self.mode == 'goto':
                head, what, verb, queue = 'GO TO', 'Click a system to send the op there', 'goto', False
            else:
                head, what, verb, queue = 'MINE', 'Click a system or a belt', 'mine', False
            body = box(banner, rgba=(0.035, 0.086, 0.13, 0.95), border=faded(RTS_ACCENT_RGBA, 0.6), align=C.TOALL)
            scope = {'head': head, 'what': what, 'verb': verb, 'queue': queue}
            context = self.Compose('banner', body, scope, 8)
            banner.width = context['x'] + 4

        def BannerMode(self, parent, block, scope, context):
            mode = Container(parent=parent, align=C.TOPLEFT, left=4, top=4, height=20, bgColor=RTS_ACCENT_RGBA,
                             state=C.UI_DISABLED)
            x = 6
            if icon(mode, scope['verb'], (0.016, 0.07, 0.11, 1.0), 14, align=C.CENTERLEFT, left=x) is not None:
                x += 18
            label_ = text(mode, colored('0xff04121c', '<b>%s</b>' % scope['head']), align=C.CENTERLEFT, left=x)
            mode.width = x + label_.textwidth + 8
            context['x'] = mode.width + 14

        def BannerWhat(self, parent, block, scope, context):
            label_ = text(parent, colored(TEXT, scope['what']), align=C.CENTERLEFT, left=context['x'])
            context['x'] += label_.textwidth + 8

        def BannerKeys(self, parent, block, scope, context):
            x = context['x']
            for key, word in ((('Shift', 'queue'),) if scope['queue'] else ()) + (('Esc', 'cancel'),):
                sep = text(parent, faint(MIDDOT), align=C.CENTERLEFT, left=x)
                x += sep.textwidth + 6
                cap = kbd(parent, key, align=C.CENTERLEFT, left=x)
                x += cap.width + 4
                label_ = text(parent, dim(word), align=C.CENTERLEFT, left=x)
                x += label_.textwidth + 8
            context['x'] = x

        def ShowTopBar(self):
            bar = self.topbar
            bar.Flush()
            zoom = self.zoom
            if zoom is None:
                return
            self.Compose('topbar', bar, {'zoom': zoom})

        def TopbarCrumbs(self, bar, block, scope, context):
            zoom = scope['zoom']
            crumbs = box(bar, rgba=RTS_PANEL_RGBA, border=RTS_LINE_RGBA, align=C.TOLEFT, width=100, padRight=10)
            entries = [('&lt;- System', self.Back)] if self.grid_serial is not None else zoom.Crumbs()
            x = 8
            for index, (caption, callback) in enumerate(entries):
                if index:
                    sep = text(crumbs, faint(u'\u203a'), align=C.CENTERLEFT, left=x)
                    x += sep.textwidth + 5
                if callback is None:
                    shown = caption if caption.startswith('<b>') else '<b>%s</b>' % caption
                    label_ = text(crumbs, colored('0xffffffff', shown), align=C.CENTERLEFT, left=x)
                else:
                    cell = Clickable(parent=crumbs, align=C.CENTERLEFT, left=x - 3, height=22, onClick=callback,
                                     hint='Esc' if index == 0 else None, bgColor=(0.0, 0.0, 0.0, 0.0),
                                     hoverColor=(1.0, 1.0, 1.0, 0.06))
                    label_ = text(cell, colored(hex_color(RTS_ACCENT_RGBA), caption), align=C.CENTERLEFT, left=3)
                    cell.width = label_.textwidth + 6
                x += label_.textwidth + 5
            level = zoom.Context()[0]
            serial = zoom.GridSerial() if level == 'grid' else None
            data = (zoom.grid_feed.get(serial) or {}).get('data') if serial is not None else None
            if data:
                live = bool(data.get('live'))
                tag = chip(crumbs, 'Live' if live else 'Simulated', 'ok' if live else 'warn', dot=True,
                           align=C.CENTERLEFT, left=x + 4)
                tag.hint = ('The server feeds this grid' if live else
                            'Virtual: nobody is in the system, so LU flights are placed by a seed')
                tag.state = C.UI_NORMAL
                x += tag.width + 8
            crumbs.width = x + 6
            context['used'] += crumbs.width

        def TopbarZoom(self, bar, block, scope, context):
            level = scope['zoom'].Context()[0]
            seg = box(bar, rgba=RTS_PANEL_RGBA, border=RTS_LINE_RGBA, align=C.TOLEFT, width=100, padRight=10)
            current = {'cluster': 'universe', 'region': 'region', 'system': 'system', 'planet': 'system',
                       'grid': 'grid'}.get(level)
            x = 3
            for key, caption, cap, func, hint in self.ZoomSteps():
                on = key == current
                cell = Clickable(parent=seg, align=C.TOPLEFT, left=x, top=3, height=26, onClick=func, hint=hint,
                                 bgColor=faded(RTS_ACCENT_RGBA, 0.16) if on else (0.0, 0.0, 0.0, 0.0),
                                 hoverColor=None if on or func is None else (1.0, 1.0, 1.0, 0.05))
                if on:
                    Frame(parent=cell, color=faded(RTS_ACCENT_RGBA, 0.45), padding=0, state=C.UI_DISABLED)
                label_ = text(cell, colored('0xffffffff' if on else DIM if func else FAINT, caption),
                              align=C.CENTERLEFT, left=10)
                width = 10 + label_.textwidth + 10
                if cap:
                    cap_ = kbd(cell, cap, align=C.CENTERLEFT, left=width - 4)
                    width += cap_.width + 2
                cell.width = width
                x += width + 2
            seg.width = x + 1
            context['used'] += seg.width

        def TopbarSearch(self, bar, block, scope, context):
            if bar.width - context['used'] > 230:
                search = Clickable(parent=bar, align=C.TORIGHT, width=190, bgColor=RTS_PANEL_RGBA,
                                   hint='%s: search for a system, squad or pilot' % NOT_YET)
                Frame(parent=search, color=RTS_LINE_RGBA, padding=0, state=C.UI_DISABLED)
                icon(search, 'search', (0.36, 0.42, 0.48, 1.0), 14, align=C.CENTERLEFT, left=10)
                text(search, faint('System, squad or pilot'), align=C.CENTERLEFT, left=30)
                kbd(search, '/', align=C.CENTERRIGHT, left=8)

        # The zoom switch's steps: (key, caption, key cap, callback or None, hint).
        def ZoomSteps(self):
            zoom = self.zoom
            crew = self.SelectedCrew()
            system = zoom.Context()[1]
            if crew is not None and crew_where(crew):
                system_go, system_hint = (lambda: self.OpenSystem(crew_where(crew))), "The squad's system (Enter)"
            elif system is not None:
                system_go, system_hint = (lambda: zoom.FlyToSystem(system.id)), 'The whole system'
            else:
                system_go, system_hint = None, 'Select a squad, or zoom into a system'
            grid_ok = crew is not None and not crew.get('transit')
            return [('universe', 'Universe', None, zoom.FlyToCluster, 'All of New Eden'),
                    ('region', 'Region', None, zoom.FlyToRegion, 'The whole region'),
                    ('system', 'System', u'\u21b5', system_go, system_hint),
                    ('grid', 'Grid', 'G', (lambda: self.Tile('grid')) if grid_ok else None,
                     "What the squad's pilots see (G)" if grid_ok else
                     'Select a squad that is in a system')]

        # ---- forces rail: every op and its squads, then hired crews ----

        def ShowRoster(self):
            roster = self.roster
            roster.Flush()
            state = owner.crew_state or {}
            panel = box(roster, rgba=RTS_PANEL_RGBA, border=RTS_LINE_RGBA, align=C.TOALL)
            self.Compose('roster', panel, {'state': state, 'features': state.get('features') or {},
                                           'crews': owner.crews()})

        def RosterHead(self, panel, block, scope, context):
            crews = scope['crews']
            head = Container(parent=panel, align=C.TOTOP, height=28, state=C.UI_DISABLED)
            text(head, dim('FORCES'), align=C.CENTERLEFT, left=10)
            ops = len(set(crew.get('opID') for crew in crews if is_op_squad(crew)))
            hired = len([crew for crew in crews if not is_op_squad(crew)])
            parts = []
            if ops:
                parts += [plural(ops, 'op'), plural(len(crews) - hired, 'squad')]
            if hired:
                parts.append(plural(hired, 'crew'))
            parts.append(plural(sum(crew.get('hullCount') or 0 for crew in crews), 'ship'))
            text(head, faint((' %s ' % MIDDOT).join(parts)), align=C.CENTERRIGHT, left=10)

        def RosterFilters(self, panel, block, scope, context):
            filters = Container(parent=panel, align=C.TOTOP, height=20, padLeft=10, padBottom=6,
                                state=C.UI_PICKCHILDREN)
            for index, caption in enumerate(('All', 'Mining', 'Combat', 'Idle')):
                on = index == 0
                cell = Clickable(parent=filters, align=C.TOLEFT, width=40, padRight=4,
                                 bgColor=(1.0, 1.0, 1.0, 0.06) if on else (0.0, 0.0, 0.0, 0.0),
                                 hint=None if on else '%s: show only %s squads' % (NOT_YET, caption.lower()))
                Frame(parent=cell, color=RTS_LINE2_RGBA if on else RTS_LINE_RGBA, padding=0, state=C.UI_DISABLED)
                label_ = text(cell, colored('0xffffffff' if on else DIM, caption), align=C.CENTER)
                cell.width = label_.textwidth + 16

        def RosterFoot(self, panel, block, scope, context):
            foot = Container(parent=panel, align=C.TOBOTTOM, height=24, state=C.UI_DISABLED)
            Container(parent=foot, align=C.TOTOP, height=1, bgColor=RTS_LINE_RGBA, state=C.UI_DISABLED)
            x = 10
            for key, word in (('1-9', 'select'), ('2x', 'frame'), ('Ctrl+#', 'group'), ('Tab', 'cycle')):
                cap = kbd(foot, key, align=C.CENTERLEFT, left=x)
                x += cap.width + 4
                label_ = text(foot, faint(word), align=C.CENTERLEFT, left=x)
                x += label_.textwidth + 10

        def RosterReserve(self, panel, block, scope, context):
            self.Reserve(panel, scope['features'], scope['state'])

        # The list blocks draw into one body that takes what the rail's other blocks leave: put
        # roster_list and roster_hostiles after the head, filters, foot and reserve blocks.
        def RosterBody(self, panel, context):
            if 'body' not in context:
                context['body'] = Container(parent=panel, align=C.TOALL, padLeft=6, padRight=6,
                                            state=C.UI_PICKCHILDREN, clipChildren=True)
            return context['body']

        def RosterList(self, panel, block, scope, context):
            body = self.RosterBody(panel, context)
            state, features, crews = scope['state'], scope['features'], scope['crews']
            warning = ''
            # Op squads list whatever the hiring switches say; only the hire drawer follows them.
            if state and any(is_op_squad(crew) for crew in crews):
                pass
            elif state and not features.get('hirelings'):
                warning = 'Hired crews are off on this server (industrialHirelingsEnabled).'
            elif state and not features.get('crews'):
                warning = 'Crew packages are off on this server (industrialMiningCrewsEnabled).'
            if warning:
                text(body, colored(WARN, warning), align=C.TOTOP, padLeft=4, padBottom=4)
            if not crews:
                text(body, faint('No crews or op squads yet. Call an op in LU Corp, or hire a crew.'), align=C.TOTOP,
                     padLeft=4)
            for title, members in force_groups(crews):
                self.OpHead(body, title, members)
                for crew in members:
                    self.SquadRow(body, crew)

        def RosterHostiles(self, panel, block, scope, context):
            self.HostileList(self.RosterBody(panel, context))

        def Reserve(self, panel, features, state):
            if not features.get('hirelings') and not features.get('ops'):
                return
            row = Container(parent=panel, align=C.TOBOTTOM, height=34, padLeft=8, padRight=8, padBottom=8,
                            state=C.UI_PICKCHILDREN)
            Frame(parent=row, color=RTS_LINE2_RGBA, padding=0, state=C.UI_DISABLED)
            icon(row, 'reserve', (0.56, 0.63, 0.69, 1.0), 14, align=C.CENTERLEFT, left=8)
            x = 4
            if features.get('ops'):
                button = icon_button(row, 'add', 'Draft op', None, None, '%s: draft ops in LU Corp' % NOT_YET,
                                     align=C.CENTERRIGHT, left=x, height=22)
                x += button.width + 4
            if features.get('hirelings'):
                button = icon_button(row, None, 'Hire crew', None, self.ToggleDrawer,
                                     'Hire a crew. You must be docked; that station becomes its home.',
                                     align=C.CENTERRIGHT, left=x, height=22)
                x += button.width + 4
            home = (state.get('corpHome') or {}).get('name')
            docked = bool((state.get('pilot') or {}).get('docked'))
            words = ('Home: %s' % escape(home)) if home else ('Docked' if docked else 'Reserve')
            text(row, dim(words), align=C.CENTERLEFT, left=28, width=max(30, RAIL_W - 16 - 28 - x - 8), maxLines=1)

        def OpHead(self, body, title, members):
            row = Container(parent=body, align=C.TOTOP, height=24, padTop=6, state=C.UI_DISABLED)
            text(row, faint(u'\u25bc'), align=C.CENTERLEFT, left=4)
            name = text(row, '<b>%s</b>' % escape(title), EveLabelMedium, align=C.CENTERLEFT, left=16)
            x = 16 + name.textwidth + 8
            status = group_status(members)
            if status:
                tag = chip(row, status[0], status[1], align=C.CENTERLEFT, left=x)
                x += tag.width + 6
            if is_op_squad(members[0]):
                ore = sum(crew.get('oreDeliveredTodayM3') or 0 for crew in members)
                meta = ('%s m3' % short_count(ore)) if ore else system_name(owner.names, crew_where(members[0]))
            else:
                meta = plural(len(members), 'crew')
            text(row, faint(meta), align=C.CENTERRIGHT, left=6, width=max(20, RAIL_W - 12 - x - 10), maxLines=1)

        def SquadRow(self, body, crew):
            serial = crew['serial']
            rgba = role_rgba(crew)
            selected = serial == self.selected
            shown_bar = squad_bar(crew, self.SquadHealth(crew))
            height = 52 if shown_bar else 40
            row = Clickable(parent=body, align=C.TOTOP, height=height, padTop=2, padLeft=10,
                            bgColor=faded(rgba, 0.09) if selected else (0.0, 0.0, 0.0, 0.0),
                            hoverColor=None if selected else (1.0, 1.0, 1.0, 0.03),
                            onClick=lambda: self.Select(serial), onDblClick=lambda: self.OpenGrid(serial),
                            onMenu=lambda: self.CrewMenu(serial))
            if selected:
                Frame(parent=row, color=faded(rgba, 0.55), padding=0, state=C.UI_DISABLED)
                accent(row, rgba)
            digit = self.GroupDigit(serial)
            if digit:
                text(row, faint('<b>%s</b>' % digit), align=C.TOPLEFT, left=7, top=13)
            glyph = Container(parent=row, align=C.TOPLEFT, left=20, top=6, width=30, height=30,
                              bgColor=faded(rgba, 0.14), state=C.UI_DISABLED)
            Frame(parent=glyph, color=rgba, padding=0, state=C.UI_DISABLED)
            icon(glyph, ROLE_ICON[crew_role(crew)], rgba, 16, align=C.CENTER)
            inner = RAIL_W - 12 - 10
            grid = crew.get('grid')
            count = ('%d/%d' % (crew.get('present') or 0, crew.get('hullCount') or 0)) if grid else \
                plural(crew.get('hullCount') or 0, 'ship')
            cnt = text(row, dim(count), align=C.TOPRIGHT, left=8, top=5)
            text(row, '%s %s' % (colored(hex_color(rgba), '<b>%s</b>' % escape(crew_tag(crew))),
                                 '<b>%s</b>' % escape(squad_label(crew))),
                 align=C.TOPLEFT, left=58, top=5, width=max(30, inner - 58 - cnt.textwidth - 14), maxLines=1)
            hot = bool((grid or {}).get('hostile'))
            dot_mark(row, DANGER_RGBA if hot else crew_rgba(crew), left=58, top=26)
            status = describe(crew, owner.names)
            if hot:
                status = '%s %s %s' % (plural(grid['hostile'], 'hostile'), MIDDOT, status)
            text(row, dim(status), align=C.TOPLEFT, left=69, top=21, width=inner - 69 - 8, maxLines=1)
            if shown_bar:
                caption, fraction = shown_bar
                label_ = text(row, faint(caption), align=C.TOPLEFT, left=58, top=35)
                pct = text(row, faint('%d%%' % int(round(fraction * 100))), align=C.TOPRIGHT, left=8, top=35)
                fill = CAUTION_RGBA if caption == 'Health' and fraction < 0.8 else rgba
                track_left = 58 + label_.textwidth + 6
                bar(row, fraction, fill, height=4, align=C.TOPLEFT, left=track_left, top=41,
                    width=max(20, inner - track_left - pct.textwidth - 14))

        # The digit that picks a squad: its number for a hired crew, else a control
        # group holding its hulls.
        def GroupDigit(self, serial):
            if serial <= 9:
                return str(serial)
            for number in sorted(owner.groups):
                if serial in (owner.groups[number] or {}).values():
                    return str(number)
            return None

        # A squad's average shield, armour and hull from its latest grid reply, or None.
        def SquadHealth(self, crew):
            if self.zoom is None:
                return None
            data = (self.zoom.grid_feed.get(crew['serial']) or {}).get('data') or {}
            values = []
            for entity in data.get('entities') or []:
                if entity.get('kind') != 'own':
                    continue
                if is_op_squad(crew) and entity.get('squad') not in (None, crew.get('squadID')):
                    continue
                parts = [entity.get(key) for key in ('sh', 'ar', 'hu') if entity.get(key) is not None]
                if parts:
                    values.append(sum(parts) / float(len(parts)))
            return sum(values) / len(values) if values else None

        # The selected combat squad's grid: its hostiles with the fleet's calls on them.
        def HostileList(self, body):
            crew = self.SelectedCrew()
            if crew is None or not is_combat(crew) or self.zoom is None:
                return
            data = (self.zoom.grid_feed.get(crew['serial']) or {}).get('data') or {}
            hostiles = sorted([entity for entity in data.get('entities') or [] if entity.get('kind') == 'hostile'],
                              key=lambda entity: (not entity.get('call'), entity.get('km') or 0))
            if not hostiles:
                return
            head = Container(parent=body, align=C.TOTOP, height=26, padTop=8, state=C.UI_DISABLED)
            text(head, dim('HOSTILES'), align=C.CENTERLEFT, left=4)
            text(head, faint(str(len(hostiles))), align=C.CENTERRIGHT, left=4)
            for entity in hostiles[:8]:
                call = entity.get('call')
                rgba = {'primary': DANGER_RGBA, 'secondary': CAUTION_RGBA}.get(call, (0.56, 0.63, 0.69, 1.0))
                row = Container(parent=body, align=C.TOTOP, height=18, padLeft=4, padRight=4, state=C.UI_DISABLED)
                icon(row, call if call in ('primary', 'secondary') else 'attack', rgba, 14, align=C.CENTERLEFT)
                name = text(row, colored(TEXT if call else DIM, '<b>%s</b>' % escape(entity.get('type') or 'Ship')),
                            align=C.CENTERLEFT, left=20)
                kind = self.zoom.GroupName(entity.get('typeID'))
                text(row, faint('%s%s km' % (('%s %s ' % (escape(kind), MIDDOT)) if kind else '',
                                            entity.get('km'))), align=C.CENTERLEFT, left=26 + name.textwidth)
                if call in ('primary', 'secondary'):
                    text(row, colored(hex_color(rgba), '<b>%s</b>' % call[0].upper()), align=C.CENTERRIGHT)

        def CrewMenu(self, serial):
            crew = owner.crew(serial)
            menu = MenuData()
            if crew is None:
                return menu
            menu.AddCaption(escape(crew_label(crew)))
            features = (owner.crew_state or {}).get('features')
            for verb, key in CARD_ORDERS:
                enabled, why = order_state(crew, verb, features)
                if verb in crew.get('orders', []) and enabled:
                    menu.AddEntry('%s (%s)' % (order_label(crew, verb), key), self.MenuVerb(serial, verb))
            menu.AddSeparator()
            menu.AddEntry('Focus (F)', lambda: self.FrameCrew(serial))
            menu.AddEntry('Open its system (Enter)', lambda: self.OpenSystem(crew_where(crew)))
            menu.AddEntry('Grid view (G)', lambda: self.OpenGrid(serial))
            return menu

        def MenuVerb(self, serial, verb):
            return lambda: self.Verb(serial, verb)

        # ---- command dock: the selection, its orders, and its op ----

        def ShowCard(self):
            card = self.card
            card.Flush()
            ships = self.zoom.SelectedShips() if self.zoom is not None and self.zoom.ship_sel else []
            crew = None if ships else self.SelectedCrew()
            dock = box(card, rgba=RTS_DOCK_RGBA, border=RTS_LINE2_RGBA, align=C.TOALL)
            if ships:
                return self.ShipDock(dock, ships)
            if crew is None:
                body = Container(parent=dock, align=C.TOALL, padLeft=16, padTop=14, padRight=16,
                                 state=C.UI_DISABLED)
                text(body, '<b>Nothing selected</b>', EveLabelMedium, align=C.TOTOP)
                text(body, dim('Click a squad in the forces rail, press 1-9, or . for the next idle crew. Then '
                               'right-click a system or a belt to order it.'), align=C.TOTOP, padTop=4)
                return
            width = self.card.width

            def sections(parent, scope):
                # The three columns are made first and in this order whatever the layout lists.
                scope['right'] = self.Section(parent, C.TORIGHT, min(330, int(width * 0.25)))
                scope['left'] = self.Section(parent, C.TOLEFT, min(430, int(width * 0.32)))
                scope['middle'] = self.Section(parent, None, 0)

            self.Compose('card', dock, {'crew': crew, 'inner': min(430, int(width * 0.32)) - 28}, setup=sections)

        def CardHead(self, dock, block, scope, context):
            self.CrewHead(scope['left'], scope['crew'])

        def CardMeter(self, dock, block, scope, context):
            self.Meter(scope['left'], scope['crew'])

        def CardHulls(self, dock, block, scope, context):
            self.CrewHulls(scope['left'], scope['crew'], scope['inner'])

        def CardOrders(self, dock, block, scope, context):
            self.CrewOrders(scope['middle'], scope['crew'])

        def CardSide(self, dock, block, scope, context):
            if is_op_squad(scope['crew']):
                self.OpColumn(scope['right'], scope['crew'])
            else:
                self.ContractColumn(scope['right'], scope['crew'])

        # One of the dock's columns; align None fills what the others leave.
        def Section(self, dock, align, width):
            if align is None:
                return Container(parent=dock, align=C.TOALL, padding=(14, 10, 14, 10), state=C.UI_PICKCHILDREN,
                                 clipChildren=True)
            section = Container(parent=dock, align=align, width=width, padding=(14, 10, 14, 10),
                                state=C.UI_PICKCHILDREN, clipChildren=True)
            Container(parent=dock, align=align, width=1, bgColor=RTS_LINE_RGBA, state=C.UI_DISABLED)
            return section

        # The glyph, the name and what it belongs to, with the camera buttons on the right.
        def SelectionHead(self, parent, rgba, picture, title, sub, cams):
            head = Container(parent=parent, align=C.TOTOP, height=44, state=C.UI_PICKCHILDREN)
            glyph = Container(parent=head, align=C.TOPLEFT, width=44, height=44, bgColor=faded(rgba, 0.14),
                              state=C.UI_DISABLED)
            Frame(parent=glyph, color=rgba, padding=0, state=C.UI_DISABLED)
            if picture[0] == 'type':
                path = self.zoom.Icon(picture[1]) if self.zoom is not None else None
                if path is not None:
                    Sprite(parent=glyph, align=C.TOALL, padding=2, texturePath=path, state=C.UI_DISABLED)
            else:
                icon(glyph, picture[1], rgba, 24, align=C.CENTER)
            x = 0
            for name, caption, key, func, hint in cams:
                button = icon_button(head, name, caption, key, func, hint, align=C.TOPRIGHT, left=x, top=0)
                x += button.width + 4
            names = Container(parent=head, align=C.TOALL, padLeft=55, padRight=x + 4, state=C.UI_DISABLED,
                              clipChildren=True)
            text(names, title, EveLabelLarge, align=C.TOTOP, maxLines=1)
            text(names, dim(sub), align=C.TOTOP, maxLines=1)

        def CrewHead(self, parent, crew):
            serial = crew['serial']
            rgba = role_rgba(crew)
            where = system_name(owner.names, crew_where(crew))
            if crew.get('belt') and activity(crew) in ('mining', 'moving'):
                where = belt_text(crew['belt'], where)
            first = crew.get('opName') if is_op_squad(crew) else (crew.get('composition') or crew.get('tier'))
            sub = (' %s ' % MIDDOT).join(escape(part) for part in (first, plural(crew.get('hullCount') or 0, 'ship'),
                                                                    where) if part)
            grid_ok = not crew.get('transit')
            grid_hint = ('What the pilots see (G)' if crew.get('grid') else
                         'What the pilots see (G). The squad is virtual, so the grid is simulated.') if grid_ok \
                else 'Between systems: no grid'
            cams = [('grid', 'Grid', 'G', (lambda: self.Tile('grid')) if grid_ok else None, grid_hint),
                    ('frame', 'Frame', 'F', lambda: self.FrameCrew(serial),
                     'Frame the squad (F, or press its number twice)')]
            title = '%s %s' % (colored(hex_color(rgba), '<b>%s</b>' % escape(crew_tag(crew))),
                               '<b>%s</b>' % escape(squad_label(crew)))
            self.SelectionHead(parent, rgba, ('icon', ROLE_ICON[crew_role(crew)]), title, sub, cams)

        # One labelled bar: the hold while mining, the route while travelling, else a
        # line of what the squad is doing. Ore in the holds sits on its right.
        def Meter(self, parent, crew):
            rgba = role_rgba(crew)
            row = Container(parent=parent, align=C.TOTOP, height=18, padTop=9, state=C.UI_PICKCHILDREN)
            hold = (crew.get('grid') or {}).get('hold')
            transit = crew.get('transit')
            searching = gas_search_text(crew)
            if searching:
                text(row, dim(searching), align=C.CENTERLEFT, maxLines=1)
                return
            if transit:
                caption, fraction = 'Route', crew_progress(crew)
                after = '%s left' % format_seconds(transit.get('remainingSeconds'))
            elif hold:
                caption = 'Ore hold' if crew_role(crew) == 'mine' else 'Cargo'
                fraction = min(1.0, max(0.0, hold.get('fraction') or 0.0))
                after = FLEET_STATE_TEXT.get((crew.get('grid') or {}).get('fleetState')) or ''
            else:
                text(row, dim(self.CardSubline(crew)), align=C.CENTERLEFT, maxLines=1)
                return
            text(Container(parent=row, align=C.TOLEFT, width=56, state=C.UI_DISABLED), dim(caption),
                 align=C.CENTERLEFT)
            ores = (hold or {}).get('ore') or []
            if ores and not transit:
                cells = Container(parent=row, align=C.TORIGHT, width=4 + 20 * min(4, len(ores)), padLeft=6,
                                  state=C.UI_PICKCHILDREN)
                for index, ore in enumerate(ores[:4]):
                    cell = Clickable(parent=cells, align=C.TOPLEFT, left=index * 20, top=-1, width=18, height=18,
                                     bgColor=TILE_RGBA, hint='%s: %s units, %s' % (
                                         escape(ore.get('name') or 'Ore'), '{:,}'.format(int(ore.get('units') or 0)),
                                         format_m3(ore.get('m3') or 0)))
                    path = self.zoom.Icon(ore.get('typeID')) if self.zoom is not None else None
                    if path is not None:
                        Sprite(parent=cell, align=C.TOALL, texturePath=path, state=C.UI_DISABLED)
            if after:
                holder = Container(parent=row, align=C.TORIGHT, width=40, state=C.UI_DISABLED)
                label_ = text(holder, faint(MIDDOT + ' ' + escape(after)), align=C.CENTERLEFT, left=6)
                holder.width = label_.textwidth + 8
            text(Container(parent=row, align=C.TORIGHT, width=36, state=C.UI_DISABLED),
                 '%d%%' % int(round(fraction * 100)), align=C.CENTERRIGHT)
            bar(row, fraction, rgba, height=6, align=C.TOALL, padTop=3, padBottom=3, padRight=4)

        # A tile per hull: its icon, type and second line, with shield, armour and hull
        # bars (and its hold) when a grid reply has them. A hull in armour turns red.
        def HullTile(self, parent, typeID, title, sub, entity, width, on_click=None, hint=None, **attributes):
            attributes.setdefault('align', C.TOLEFT)
            hit = entity is not None and entity.get('ar') is not None and entity.get('ar') < 0.95
            tile = Clickable(parent=parent, width=width, bgColor=(1.0, 1.0, 1.0, 0.02),
                             hoverColor=(1.0, 1.0, 1.0, 0.06) if on_click else None, onClick=on_click, hint=hint,
                             **attributes)
            Frame(parent=tile, color=faded(DANGER_RGBA, 0.55) if hit else RTS_LINE_RGBA, padding=0,
                  state=C.UI_DISABLED)
            cell = Container(parent=tile, align=C.TOPLEFT, left=5, top=5, width=22, height=22,
                             bgColor=(0.15, 0.21, 0.27, 1.0), state=C.UI_DISABLED)
            Frame(parent=cell, color=(1.0, 1.0, 1.0, 0.12), padding=0, state=C.UI_DISABLED)
            path = self.zoom.Icon(typeID) if self.zoom is not None and typeID else None
            if path is not None:
                Sprite(parent=cell, align=C.TOALL, padding=1, texturePath=path, state=C.UI_DISABLED)
            text(tile, '<b>%s</b>' % escape(title or 'Ship'), align=C.TOPLEFT, left=32, top=3, width=max(20, width - 36),
                 maxLines=1)
            text(tile, faint(escape(sub or '')), align=C.TOPLEFT, left=32, top=16, width=max(20, width - 36),
                 maxLines=1)
            if entity is None:
                return tile
            rows = [((entity.get('sh'), RTS_ACCENT_RGBA), (entity.get('ar'), DANGER_RGBA if hit else ROLE_RGBA['mine']),
                     (entity.get('hu'), HULL_RGBA))]
            if entity.get('hold') is not None:
                rows.append(((entity.get('hold'), CAUTION_RGBA if entity['hold'] > 0.9 else ROLE_RGBA['mine']),))
            for index, parts in enumerate(rows):
                line_ = Container(parent=tile, align=C.TOPLEFT, left=5, top=31 + index * 5, width=width - 10,
                                  height=3, state=C.UI_DISABLED)
                share = 1.0 / len(parts)
                for value, rgba in parts:
                    bar(line_, 1.0 if value is None else value, rgba, height=3, align=C.TOLEFT_PROP, width=share,
                        padRight=2 if len(parts) > 1 else 0)
            return tile

        def CrewHulls(self, parent, crew, inner):
            entities = self.HullEntities(crew)
            ships = crew.get('ships') or [{'typeID': entity.get('typeID'), 'pilot': entity.get('name')}
                                          for entity in entities.values()]
            if not ships:
                return
            row = Container(parent=parent, align=C.TOTOP, height=40, padTop=9, state=C.UI_PICKCHILDREN)
            fit = max(1, int((inner + 6) / 104))
            shown = ships if len(ships) <= fit else ships[:fit - 1]
            slots = len(shown) + (1 if len(shown) < len(ships) else 0)
            width = int((inner - 6 * (slots - 1)) / slots)
            for ship in shown:
                name = self.zoom.TypeName(ship.get('typeID')) if self.zoom is not None else ''
                self.HullTile(row, ship.get('typeID'), name, ship.get('pilot'), entities.get(ship.get('pilot')), width,
                              padRight=6)
            if len(shown) < len(ships):
                more = Container(parent=row, align=C.TOLEFT, width=width, state=C.UI_DISABLED)
                Frame(parent=more, color=RTS_LINE_RGBA, padding=0, state=C.UI_DISABLED)
                text(more, dim('+%d more' % (len(ships) - len(shown))), align=C.CENTER)

        # A crew's hulls on its latest grid reply, by pilot name, to put bars on its tiles.
        def HullEntities(self, crew):
            if self.zoom is None:
                return {}
            data = (self.zoom.grid_feed.get(crew['serial']) or {}).get('data') or {}
            return dict((entity.get('name'), entity) for entity in data.get('entities') or []
                        if entity.get('kind') == 'own' and (not is_op_squad(crew) or
                                                            entity.get('squad') in (None, crew.get('squadID'))))

        def CrewOrders(self, middle, crew):
            features = (owner.crew_state or {}).get('features')
            op = is_op_squad(crew)
            mining = 'mine' in (crew.get('orders') or [])
            if mining and is_gas_crew(crew):
                hint = 'Mine searches for gas from home, out to 5 jumps. Right-click a system to search.'
            else:
                hint = ('Right-click a belt on the map to send them there' if mining else
                        'Right-click a system on the map for the obvious order')
            section_label(middle, 'Squad orders' if op else 'Crew orders', hint)
            grid = Container(parent=middle, align=C.TOTOP, height=66, state=C.UI_PICKCHILDREN)
            now_verb = current_verb(crew)
            rgba = role_rgba(crew)
            whys = []
            x = 0
            for verb, key in CARD_ORDERS:
                enabled, why = order_state(crew, verb, features)
                caption = order_label(crew, verb)
                hint_ = '%s (%s)' % (caption, key) if enabled else why
                if verb == 'mine' and enabled and work_verb(crew, verb) == 'mine':
                    hint_ = 'Mine (M), then click a system or a belt. Right-clicking one does it in one go.'
                if verb == 'home' and enabled and op:
                    hint_ = 'Recall the whole operation (H): every squad flies home'
                current = verb == now_verb
                look = 'armed' if self.mode == verb else 'current' if current else 'normal' if enabled else 'off'
                if not enabled and not current:
                    whys.append((caption, why))
                order_button(grid, work_verb(crew, verb), key, caption, look, hint_,
                             (lambda verb=verb: self.Tile(verb)) if enabled else None, x, 0, 78, 64, tint=rgba,
                             danger=op and verb == 'home')
                x += 84
            if is_combat(crew) and crew.get('opType') == 'fleet':
                order_button(grid, 'goto', 'N', 'Go to', 'armed' if self.mode == 'goto' else 'normal',
                             'Go to system (N), then click a system: the op moves there and its members travel '
                             'with it', lambda: self.Tile('goto'), x, 0, 78, 64, tint=rgba)
            if whys:
                row = Container(parent=middle, align=C.TOTOP, height=16, padTop=12, state=C.UI_DISABLED)
                text(row, '    '.join('%s %s' % (dim('<b>%s</b>' % escape(caption)), faint(escape(why)))
                                      for caption, why in whys[:3]), align=C.CENTERLEFT, maxLines=1)

        # Label on the left, value on the right, one row each.
        def KeyValues(self, parent, rows, key_width=64):
            for key, value in rows:
                row = Container(parent=parent, align=C.TOTOP, height=16, state=C.UI_DISABLED)
                text(row, dim(key), align=C.CENTERLEFT)
                text(row, value, align=C.CENTERLEFT, left=key_width, maxLines=1)

        # A row of choices with the current one lit: [(caption, value)], func(value).
        def Segmented(self, parent, options, current, func, hint=None, **attributes):
            attributes.setdefault('height', 22)
            holder = Container(parent=parent, state=C.UI_PICKCHILDREN, **attributes)
            x = 0
            for caption, value in options:
                on = value == current
                cell = Clickable(parent=holder, align=C.TOPLEFT, left=x, top=0, height=attributes['height'],
                                 bgColor=faded(RTS_ACCENT_RGBA, 0.16) if on else (1.0, 1.0, 1.0, 0.02),
                                 hoverColor=None if on else (1.0, 1.0, 1.0, 0.07),
                                 onClick=(lambda value=value: func(value)) if func else None, hint=hint)
                Frame(parent=cell, color=faded(RTS_ACCENT_RGBA, 0.45) if on else RTS_LINE_RGBA, padding=0,
                      state=C.UI_DISABLED)
                label_ = text(cell, colored('0xffffffff' if on else DIM, caption), align=C.CENTER)
                cell.width = label_.textwidth + 12
                x += cell.width + 2
            holder.width = x
            return holder

        # A labelled row of the engagement column, its key cap beside the label;
        # returns the container for its value.
        def SettingRow(self, parent, caption, key=None):
            row = Container(parent=parent, align=C.TOTOP, height=22, padBottom=6, state=C.UI_PICKCHILDREN)
            label_ = text(row, dim(caption), align=C.CENTERLEFT)
            if key:
                kbd(row, key, align=C.CENTERLEFT, left=label_.textwidth + 5)
            return Container(parent=row, align=C.TOALL, padLeft=78, state=C.UI_PICKCHILDREN)

        def OpCrews(self, crew):
            return [other for other in owner.crews() if is_op_squad(other) and other.get('opID') == crew.get('opID')]

        def OpColumn(self, right, crew):
            squads = self.OpCrews(crew)
            lab = section_label(right, 'Operation')
            icon_button(lab, 'corp', 'Corp', None, self.OpenCorp if owner.corp is not None else None,
                        'Open LU Corp', align=C.CENTERRIGHT, height=18)
            name = Container(parent=right, align=C.TOTOP, height=20, state=C.UI_DISABLED)
            title = text(name, '<b>%s</b>' % escape(crew.get('opName') or 'Operation'), EveLabelMedium,
                         align=C.CENTERLEFT)
            status = group_status(squads or [crew])
            if status:
                chip(name, status[0], status[1], align=C.CENTERLEFT, left=title.textwidth + 8)
            rows = [('Squads', (' %s ' % MIDDOT).join(
                colored(hex_color(role_rgba(other)), '%s %d' % (escape(squad_label(other)), other.get('hullCount') or 0))
                for other in squads))]
            ore = sum(other.get('oreDeliveredTodayM3') or 0 for other in squads)
            if ore:
                rows.append(('So far', colored(TEXT, '%s mined' % format_m3(ore))))
            Container(parent=right, align=C.TOTOP, height=6, state=C.UI_DISABLED)
            self.KeyValues(right, rows)
            if is_combat(crew):
                formation = owner.formations.get(crew.get('opID'))
                self.Segmented(self.SettingRow(right, 'Formation', 'Z'), [(value.capitalize(), value) for value in
                                                                          FORMATIONS], formation,
                               lambda value: self.SetFormation(crew, value), align=C.CENTERLEFT,
                               hint='The whole op flies in this formation (Z cycles)')
            acts = Container(parent=right, align=C.TOTOP, height=26, padTop=8, state=C.UI_PICKCHILDREN)
            x = 0
            opID = crew.get('opID')
            for name_, caption, func, hint, tone in (
                    ('add', 'Reinforce', lambda: self.OpCall('ReinforceOp', {'opID': opID}),
                     'Call more members to the op', 'primary'),
                    (None, 'Stand all by', lambda: self.StandAllBy(crew), 'Every squad of the op stands by', None),
                    ('home', 'Recall op', lambda: self.Verb(crew['serial'], 'home'),
                     'Recall the whole operation: every squad flies home', 'danger')):
                button = icon_button(acts, name_, caption, None, func, hint, tone=tone, align=C.TOPLEFT, left=x)
                x += button.width + 6

        def ContractColumn(self, right, crew):
            section_label(right, 'Contract')
            rows = [('Payroll', colored(TEXT, '%s ISK/h' % format_isk(crew.get('payrollISKPerHour'))))]
            if crew.get('expiresInSeconds'):
                rows.append(('Ends in', colored(TEXT, format_seconds(crew['expiresInSeconds']))))
            rows.append(('Home', colored(TEXT, system_name(owner.names, crew.get('homeSystemID')))))
            if crew.get('oreDeliveredTodayM3'):
                rows.append(('Today', colored(TEXT, format_m3(crew['oreDeliveredTodayM3']))))
            self.KeyValues(right, rows)
            hold = HoldButton(parent=right, align=C.TOBOTTOM, height=28, bgColor=faded(DANGER_RGBA, 0.06),
                              onDone=lambda: owner.dismiss(crew['serial']),
                              hint='Hold for a second to dismiss #%s' % crew['serial'])
            Frame(parent=hold, color=faded(DANGER_RGBA, 0.45), padding=0, state=C.UI_DISABLED)
            text(hold, colored(BAD, '<b>Dismiss</b>  ') + faint('hold 1s'), align=C.CENTER)

        def OpenCorp(self):
            open_corp_window(owner)

        def OpCall(self, method, payload):
            uthread.new(owner.do_simple, method, payload, None)

        def StandAllBy(self, crew):
            features = (owner.crew_state or {}).get('features')
            for other in self.OpCrews(crew):
                if order_state(other, 'standby', features)[0]:
                    owner.order(other['serial'], 'standby')

        def SetFormation(self, crew, value):
            owner.formations[crew.get('opID')] = value
            owner.call('FleetOrder', {'serial': crew['serial'], 'order': 'formation', 'formation': value})
            self.ShowCard()

        # The dock while hulls are selected on a grid.
        def ShipDock(self, dock, ships):
            zoom = self.zoom
            serial = ships[0][0]
            crew = owner.crew(serial) or {}
            combat = is_combat(crew)
            data = (zoom.grid_feed.get(serial) or {}).get('data') or {}
            live = bool(data.get('live'))
            width = self.card.width
            left_w = min(330, int(width * 0.24)) if combat else min(470, int(width * 0.33))
            right = self.Section(dock, C.TORIGHT, min(330, int(width * 0.24)) if combat else min(300, int(width * 0.22)))
            left = self.Section(dock, C.TOLEFT, left_w)
            middle = self.Section(dock, None, 0)
            names = {}
            for entity in data.get('entities') or []:
                names[entity.get('id')] = entity.get('name') if entity.get('kind') == 'rock' else entity.get('type')
            rgba = role_rgba(crew)
            squads = {}
            for _, entity in ships:
                squads[entity.get('squadTag') or crew_tag(crew)] = squads.get(entity.get('squadTag') or crew_tag(crew),
                                                                              0) + 1
            held = len([entity for _, entity in ships if entity.get('held') or entity.get('order')])
            if combat:
                title = '<b>%s</b>' % plural(len(ships), 'ship') if len(squads) > 1 else '%s %s' % (
                    colored(hex_color(rgba), '<b>%s</b>' % escape(crew_tag(crew))),
                    '<b>%s</b>' % escape(squad_label(crew)))
                formation = owner.formations.get(crew.get('opID'))
                sub = (' %s ' % MIDDOT).join(part for part in (
                    escape(crew.get('opName') or ''), plural(len(ships), 'ship'),
                    ', '.join('%s x%d' % (escape(tag), count) for tag, count in sorted(squads.items()))
                    if len(squads) > 1 else ('%s formation' % formation if formation else ''),
                    '%d held' % held if held else '') if part)
                cams = []
            else:
                title = '<b>%s</b> %s' % (plural(len(ships), 'ship'), dim('of %s %s' % (
                    colored(hex_color(rgba), escape(crew_tag(crew))), escape(squad_label(crew)))))
                sub = ('Under your orders %s the crew AI resumes on R' % MIDDOT) if held else \
                    'The crew AI flies them until you give an order'
                cams = [('system', 'System', u'\u21b5', lambda: self.OpenSystem(crew_where(crew)),
                         'Up to the system (Enter)'),
                        ('frame', 'Frame', 'F', lambda: self.FrameCrew(serial), 'Frame the squad (F)')]
            self.SelectionHead(left, rgba, ('type', ships[0][1].get('typeID')), title, sub, cams)
            self.ShipTiles(left, ships, names, data, combat, left_w - 28)
            if combat:
                self.CombatOrders(middle, ships, live)
                self.Engagement(right, crew, data)
            else:
                if live or not is_op_squad(crew):
                    self.ShipOrders(middle)
                else:
                    self.OffGridOrders(middle)
                self.SquadColumn(right, crew, data)

        def ShipTiles(self, parent, ships, names, data, combat, inner):
            if combat:
                holder = Container(parent=parent, align=C.TOTOP, height=86, padTop=8, state=C.UI_PICKCHILDREN)
                per_row = max(1, int((inner + 5) / 101))
                limit = per_row * 2
            else:
                holder = Container(parent=parent, align=C.TOTOP, height=48, padTop=8, state=C.UI_PICKCHILDREN)
                per_row = max(1, int((inner + 6) / 112))
                limit = per_row
            shown = ships if len(ships) <= limit else ships[:limit - 1]
            slots = min(per_row, len(shown) + (1 if len(shown) < len(ships) else 0))
            width = 96 if combat else int((inner - 6 * (slots - 1)) / max(1, slots))
            step = width + (5 if combat else 6)
            for index, (serial, entity) in enumerate(shown):
                doing = ship_doing(entity, names, data.get('fleetState'))
                sub = entity.get('name') if combat else doing
                tag = (entity.get('squadTag') or '') + ' ' if combat else ''
                self.HullTile(holder, entity.get('typeID'), entity.get('type'), sub, entity, width,
                              on_click=lambda entityID=entity['id'], serial=serial: self.OnlyShip(serial, entityID),
                              hint='%s%s, %s: %s' % (escape(tag), escape(entity.get('type') or 'Ship'),
                                                     escape(entity.get('name') or ''), escape(doing)),
                              align=C.TOPLEFT, left=(index % per_row) * step, top=(index // per_row) * 42,
                              height=38 if combat else 40)
            if len(shown) < len(ships):
                index = len(shown)
                more = Container(parent=holder, align=C.TOPLEFT, left=(index % per_row) * step,
                                 top=(index // per_row) * 42, width=width, height=38, state=C.UI_DISABLED)
                Frame(parent=more, color=RTS_LINE_RGBA, padding=0, state=C.UI_DISABLED)
                text(more, dim('+%d more' % (len(ships) - len(shown))), align=C.CENTER)

        def ShipOrders(self, middle):
            zoom = self.zoom
            section_label(middle, 'Ship orders', 'Right-click: a rock to mine, a ship to approach, space to move')
            grid = Container(parent=middle, align=C.TOTOP, height=66, state=C.UI_PICKCHILDREN)
            captions = dict(SHIP_ORDER_LABELS, resume='Back to crew')
            for index, (verb, key) in enumerate(SHIP_CARD_ORDERS):
                order_button(grid, verb, key, captions[verb], 'armed' if zoom.ship_mode == verb else 'normal',
                             SHIP_ORDER_HINTS[verb], lambda verb=verb: self.ShipTile(verb), index * 84, 0, 78, 64)
            row = Container(parent=middle, align=C.TOTOP, height=16, padTop=12, state=C.UI_DISABLED)
            text(row, '%s %s    %s %s' % (dim('<b>Unload</b>'), faint('jettisons ore for the hauler to collect'),
                                          dim('<b>Back to crew</b>'), faint('hands the hulls back to the crew AI')),
                 align=C.CENTERLEFT, maxLines=1)

        def OffGridOrders(self, middle):
            section_label(middle, 'Off-grid orders', 'Virtual: nobody is in the system, so only these work')
            grid = Container(parent=middle, align=C.TOTOP, height=66, state=C.UI_PICKCHILDREN)
            for index, verb in enumerate(('home', 'join')):
                row = COMBAT_BY[verb]
                order_button(grid, verb, row[1], row[2], 'normal', row[5], lambda verb=verb: self.ShipTile(verb),
                             index * 84, 0, 78, 64, danger=verb == 'home',
                             menu=self.JoinMenu if verb == 'join' else None)

        def CombatOrders(self, middle, ships, live):
            if not live:
                return self.OffGridOrders(middle)
            zoom = self.zoom
            kinds = set((entity.get('order') or {}).get('kind') for _, entity in ships)
            doing = kinds.pop() if len(kinds) == 1 else None
            if doing is None and all(not entity.get('held') for _, entity in ships):
                doing = 'resume'
            for title, verbs, cols in COMBAT_GROUPS:
                column = Container(parent=middle, align=C.TOLEFT, width=cols * 60 - 4, padRight=18,
                                   state=C.UI_PICKCHILDREN)
                section_label(column, title)
                grid = Container(parent=column, align=C.TOTOP, height=110, state=C.UI_PICKCHILDREN)
                for index, verb in enumerate(verbs):
                    row = COMBAT_BY[verb]
                    look = 'armed' if zoom.ship_mode == verb else 'current' if doing == verb else 'normal'
                    caption = 'Op AI' if verb == 'resume' else row[2]
                    order_button(grid, verb, row[1], caption, look, row[5], lambda verb=verb: self.ShipTile(verb),
                                 (index % cols) * 60, (index // cols) * 54, 56, 50, tint=ROLE_RGBA['combat'],
                                 danger=verb in DANGER_VERBS, menu=self.JoinMenu if verb == 'join' else None)

        def Engagement(self, right, crew, data):
            zoom = self.zoom
            section_label(right, 'Engagement')
            steps = [(('%g km' % step) if step == RANGE_STEPS[-1] else '%g' % step, step) for step in RANGE_STEPS]
            self.Segmented(self.SettingRow(right, 'Range', '[ ]'), steps, zoom.range_km, self.SetRange,
                           hint='Orbit and keep-at-range distance. Until set, orbit is 5 km and keep range 10 km.',
                           align=C.CENTERLEFT)
            formation = owner.formations.get(crew.get('opID'))
            self.Segmented(self.SettingRow(right, 'Formation', 'Z'),
                           [(value.capitalize(), value) for value in FORMATIONS], formation,
                           lambda value: self.SetFormation(crew, value), align=C.CENTERLEFT,
                           hint='The whole op flies in this formation (Z cycles)')
            calls = self.SettingRow(right, 'Calls', 'C')
            combat = data.get('combat') or {}
            types = dict((entity.get('id'), entity.get('type')) for entity in data.get('entities') or [])
            x = 0
            for key, tone in (('primaryID', 'danger'), ('secondaryID', 'warn')):
                targetID = combat.get(key)
                if not targetID:
                    continue
                holder = Clickable(parent=calls, align=C.CENTERLEFT, left=x, width=40, height=18,
                                   onClick=lambda: owner.call('FleetOrder', {'serial': crew['serial'], 'order': 'clear'}),
                                   hint='Clear the calls (C): clears both')
                tag = chip(holder, '%s %s  x' % (key[0].upper(), escape(types.get(targetID) or 'target')), tone,
                           align=C.TOPLEFT, top=1)
                holder.width = tag.width
                x += tag.width + 5
            if not x:
                text(calls, faint('No calls. P on a hostile calls it primary.'), align=C.CENTERLEFT, maxLines=1)
            if crew.get('opType') == 'roam':
                self.RoamRow(right, crew)

        def RoamRow(self, right, crew):
            route = None
            for entry in (owner.crew_state or {}).get('opRoutes') or []:
                if entry.get('opID') == crew.get('opID'):
                    route = entry
            row = self.SettingRow(right, 'Roam')
            icon_button(row, None, 'Next', None, None, '%s: send the roam on to its next system' % NOT_YET,
                        align=C.CENTERRIGHT, height=20)
            if route:
                systems = route.get('systemIDs') or []
                index = route.get('index') or 0
                names = [('<b>%s</b>' % system_name(owner.names, systemID)) if position == index else
                         dim(system_name(owner.names, systemID))
                         for position, systemID in enumerate(systems) if position >= index][:4]
                text(row, (' %s ' % faint(u'\u203a')).join(names), align=C.CENTERLEFT, maxLines=1)

        def SetRange(self, value):
            if self.zoom is not None:
                self.zoom.range_km = value
                self.zoom.ShipsChanged()

        # A mining squad's column while its hulls are selected: what is on the grid.
        def SquadColumn(self, right, crew, data):
            section_label(right, 'Squad')
            entities = data.get('entities') or []
            hostiles = sorted(entity.get('km') or 0 for entity in entities if entity.get('kind') == 'hostile')
            hold = (data.get('hold') or {}).get('fraction')
            name = Container(parent=right, align=C.TOTOP, height=20, state=C.UI_DISABLED)
            title = text(name, '%s %s' % (colored(hex_color(role_rgba(crew)), '<b>%s</b>' % escape(crew_tag(crew))),
                                          '<b>%s</b>' % escape(squad_label(crew))), EveLabelMedium, align=C.CENTERLEFT)
            status = (('Hostiles', 'danger') if hostiles else ('Holds near full', 'warn') if hold and hold >= HOLD_FULL
                      else None)
            if status:
                chip(name, status[0], status[1], align=C.CENTERLEFT, left=title.textwidth + 8)
            Container(parent=right, align=C.TOTOP, height=6, state=C.UI_DISABLED)
            rows = []
            if 'mine' in (crew.get('orders') or []) or crew_role(crew) == 'mine':
                rows.append(('Rocks here', colored(TEXT, plural(len([entity for entity in entities
                                                                       if entity.get('kind') == 'rock']), 'rock'))))
            for other in self.OpCrews(crew) if is_op_squad(crew) else []:
                if crew_role(other) == 'haul' and other['serial'] != crew['serial']:
                    rows.append(('Hauler', '%s %s' % (colored(hex_color(role_rgba(other)), escape(crew_tag(other))),
                                                      colored(TEXT, describe(other, owner.names)))))
                    break
            rows.append(('Threats', colored(BAD, '%s, nearest %d km' % (plural(len(hostiles), 'hostile'),
                                                                          int(round(hostiles[0])))) if hostiles
                         else colored(GOOD, 'None on grid')))
            self.KeyValues(right, rows, 72)
            acts = Container(parent=right, align=C.TOTOP, height=26, padTop=8, state=C.UI_PICKCHILDREN)
            serial = crew.get('serial')
            squadID = crew.get('squadID') if is_op_squad(crew) else None
            button = icon_button(acts, None, 'Select whole squad', None,
                                 lambda: self.zoom.SelectSquad(serial, squadID) if self.zoom is not None else None,
                                 'Every hull of the squad on this grid', align=C.TOPLEFT, left=0)
            cap = kbd(acts, 'Ctrl+1', align=C.CENTERLEFT, left=button.width + 10)
            text(acts, faint('keeps it as a group'), align=C.CENTERLEFT, left=button.width + 14 + cap.width)

        def ShipTile(self, verb):
            zoom = self.zoom
            if zoom is None:
                return
            if verb == 'range':
                zoom.StepRange(1)
            elif verb == 'join':
                if not zoom.ship_sel:
                    return
                # A left click has no widget with a menu, so a plain object stands in.
                from carbonui.control.contextMenu.contextMenu import ShowMenu
                self.popup = Popup(self.JoinMenu)
                uthread.new(ShowMenu, self.popup, None)
            elif verb in SHIP_MODES:
                zoom.SetShipMode(verb)
            else:
                zoom.IssueShips(verb)

        # The op's other squads, to move the selected hulls into.
        def JoinMenu(self):
            menu = MenuData()
            zoom = self.zoom
            ships = zoom.SelectedShips() if zoom is not None else []
            crew = owner.crew(ships[0][0]) if ships else None
            if crew is None:
                return menu
            held = set(entity.get('squad') for _, entity in ships)
            menu.AddCaption('Join squad')
            for other in owner.crews():
                if is_op_squad(other) and other.get('opID') == crew.get('opID') and other.get('squadID') and \
                        held != set([other['squadID']]):
                    menu.AddEntry(escape(crew_label(other)),
                                  lambda squadID=other['squadID']: zoom.IssueShips('join', squadID))
            return menu

        def JoinPopup(self):
            self.ShipTile('join')

        def CardSubline(self, crew):
            gsum = crew.get('grid') or {}
            transit = crew.get('transit')
            searching = gas_search_text(crew)
            if searching:
                return searching
            if transit:
                route = transit.get('route') or []
                return 'Route %s' % (' > '.join(system_name(owner.names, systemID) for systemID in route[:6]))
            if gsum.get('hold'):
                hold = gsum['hold']
                state = FLEET_STATE_TEXT.get(gsum.get('fleetState'), gsum.get('fleetState') or '')
                return 'Ore hold %d%% %s %s' % (int(round(hold['fraction'] * 100)), MIDDOT, state)
            if gsum.get('fleetState'):
                return 'On grid, %s' % FLEET_STATE_TEXT.get(gsum['fleetState'], gsum['fleetState'])
            return 'Home: %s' % system_name(owner.names, crew.get('homeSystemID'))

        def Tile(self, verb):
            crew = self.SelectedCrew()
            if crew is None:
                return
            if verb == 'focus':
                return self.FrameCrew(crew['serial'])
            if verb == 'system':
                return self.OpenSystem(crew_where(crew))
            if verb == 'grid':
                if self.grid_serial == crew['serial']:
                    return self.CloseGrid()
                if self.zoom is not None and self.zoom.GridSerial() == crew['serial']:
                    return self.zoom.Up()
                return self.OpenGrid(crew['serial'])
            if verb in COMBAT_CREW_KEYS.values():
                return self.CombatTile(crew, verb)
            self.Verb(crew['serial'], verb)

        # Z, C and N on a combat op squad's card; they are fleet calls, not ship orders.
        def CombatTile(self, crew, verb):
            serial = crew['serial']
            if not is_combat(crew) or (verb == 'goto' and crew.get('opType') != 'fleet'):
                return
            if verb == 'goto':
                self.mode = None if self.mode == 'goto' else 'goto'
                self.ShowCard()
                self.ShowChrome()
            elif verb == 'clear':
                owner.call('FleetOrder', {'serial': serial, 'order': 'clear'})
            else:
                now = owner.formations.get(crew.get('opID'))
                after = FORMATIONS[(FORMATIONS.index(now) + 1) % len(FORMATIONS)] if now in FORMATIONS else 'line'
                owner.formations[crew.get('opID')] = after
                owner.call('FleetOrder', {'serial': serial, 'order': 'formation', 'formation': after})
                self.ShowCard()

        # The next click on a system in the zoom view: the fleet op holds it from now on.
        def GoTo(self, systemID):
            crew = self.SelectedCrew()
            self.mode = None
            if crew is not None and crew.get('opType') == 'fleet':
                owner.call('MoveOp', {'serial': crew['serial'], 'systemID': systemID})
            self.Refresh()

        def Verb(self, serial, verb):
            crew = owner.crew(serial)
            if crew is None:
                return
            enabled, why = order_state(crew, verb, (owner.crew_state or {}).get('features'))
            if not enabled:
                owner.add_alert(serial, '#%s: %s' % (serial, ORDER_LABELS.get(verb, verb)), why, 'idle')
                return
            verb = work_verb(crew, verb)
            if verb == 'mine' and is_gas_crew(crew):
                # Nothing to pick: the crew searches for gas itself.
                self.mode = None
                owner.order(serial, verb)
                return
            if verb == 'mine':
                self.mode = None if self.mode == 'mine' else 'mine'
                self.ShowCard()
                self.ShowChrome()
                return
            owner.order(serial, verb)

        # ---- events feed ----

        def ShowFeed(self):
            feed = self.feed
            if feed.destroyed:
                return
            feed.Flush()
            # The old grid view's overview takes the right side.
            feed.display = self.grid_serial is None
            rows, hidden = feed_rows(owner.alerts, FEED_ROWS)
            panel = box(feed, rgba=RTS_PANEL_RGBA, border=RTS_LINE_RGBA, align=C.TOTOP, height=62)
            context = self.Compose('feed', panel, {'rows': rows, 'hidden': hidden})
            panel.height = context['used']

        def FeedHead(self, panel, block, scope, context):
            head = Container(parent=panel, align=C.TOTOP, height=28, state=C.UI_DISABLED)
            text(head, dim('EVENTS'), align=C.CENTERLEFT, left=10)
            text(head, faint('click to frame'), align=C.CENTERRIGHT, left=10)
            context['used'] += 28

        def FeedRows(self, panel, block, scope, context):
            rows = scope['rows']
            if not rows:
                text(panel, faint('Nothing yet: fights, arrivals, full holds and deliveries show here.'),
                     align=C.TOTOP, padLeft=10, padRight=10)
                context['used'] += 34
                return
            now = time.time()
            for row in rows:
                self.FeedRow(panel, row, now)
            context['used'] += 48 * len(rows)

        def FeedMore(self, panel, block, scope, context):
            if not scope['rows']:
                return
            more = Container(parent=panel, align=C.TOTOP, height=26, state=C.UI_PICKCHILDREN)
            Container(parent=more, align=C.TOTOP, height=1, bgColor=RTS_LINE_RGBA, state=C.UI_DISABLED)
            if scope['hidden']:
                text(more, faint('%d older' % scope['hidden']), align=C.CENTERLEFT, left=10)
            mute = Clickable(parent=more, align=C.CENTERRIGHT, left=8, width=100, height=18,
                             hint='%s: hide info events' % NOT_YET)
            cap = kbd(mute, 'Ctrl+M', align=C.CENTERRIGHT)
            label_ = text(mute, faint('Mute info'), align=C.CENTERRIGHT, left=cap.width + 5)
            mute.width = cap.width + label_.textwidth + 6
            context['used'] += 26

        def FeedRow(self, panel, row, now):
            crew = owner.crew(row['serial'])
            danger = row['tone'] == 'danger'
            rgba = {'danger': DANGER_RGBA, 'idle': CAUTION_RGBA, 'warn': CAUTION_RGBA,
                    'good': OK_RGBA}.get(row['tone'], RTS_ACCENT_RGBA)
            item = Clickable(parent=panel, align=C.TOTOP, height=48,
                             bgColor=faded(DANGER_RGBA, 0.07) if danger else (0.0, 0.0, 0.0, 0.0),
                             hoverColor=(1.0, 1.0, 1.0, 0.04) if crew is not None else None,
                             onClick=(lambda serial=row['serial']: self.Go(serial)) if crew is not None else None,
                             hint='Select and frame' if crew is not None else None)
            Container(parent=item, align=C.TOTOP, height=1, bgColor=RTS_LINE_RGBA, state=C.UI_DISABLED)
            Container(parent=item, align=C.TOLEFT, width=4, bgColor=rgba, state=C.UI_DISABLED)
            side = Container(parent=item, align=C.TORIGHT, width=40, padRight=10, state=C.UI_DISABLED)
            text(side, faint(ago(now - row['at'])), align=C.TOPRIGHT, top=7)
            if row['count'] > 1:
                times = Container(parent=side, align=C.TOPRIGHT, top=24, width=24, height=13,
                                  bgColor=(1.0, 1.0, 1.0, 0.07), state=C.UI_DISABLED)
                text(times, dim(u'\u00d7%d' % row['count']), align=C.CENTER)
            elif danger and crew is not None:
                icon(side, 'frame', (0.56, 0.63, 0.69, 1.0), 14, align=C.TOPRIGHT, top=24)
            body = Container(parent=item, align=C.TOALL, padLeft=10, padTop=7, state=C.UI_DISABLED,
                             clipChildren=True)
            text(body, '<b>%s</b>' % self.FeedTitle(row['title'], crew), align=C.TOTOP, maxLines=1)
            text(body, dim(row['sub']), align=C.TOTOP, maxLines=1)
            if not danger and now - row['at'] > ALERT_FRESH_SECONDS:
                item.opacity = 0.6

        # A title that starts with the squad's #tag gets the tag in its role colour.
        def FeedTitle(self, title, crew):
            if crew is None:
                return title
            tag = '#%s' % crew_tag(crew)
            if title.startswith(tag):
                return '%s%s' % (colored(hex_color(role_rgba(crew)), escape(crew_tag(crew))), title[len(tag):])
            return title

        def Go(self, serial):
            crew = owner.crew(serial)
            if crew is None:
                return
            self.selected = serial
            owner.selected_crew = serial
            if (crew.get('grid') or {}).get('hostile'):
                self.OpenGrid(serial)
                return
            self.Refresh()
            self.FrameCrew(serial)

        # ---- hire drawer ----

        def ToggleDrawer(self):
            self.drawer_open = not self.drawer_open
            self.ShowDrawer()

        def ShowDrawer(self):
            drawer = self.drawer
            drawer.Flush()
            if not ((owner.crew_state or {}).get('features') or {}).get('hirelings'):
                self.drawer_open = False
            drawer.display = self.drawer_open
            if not self.drawer_open:
                return
            state = owner.crew_state or {}
            pilot = state.get('pilot') or {}
            docked = bool(pilot.get('docked'))
            panel = box(drawer, rgba=PANEL_SOLID_RGBA, border=LINE_STRONG_RGBA, align=C.TOALL)
            self.Compose('drawer', panel, {'state': state, 'docked': docked, 'pilot': pilot})

        def DrawerHead(self, panel, block, scope, context):
            pilot, docked = scope['pilot'], scope['docked']
            head = Container(parent=panel, align=C.TOTOP, height=34, state=C.UI_PICKCHILDREN)
            Container(parent=head, align=C.TOBOTTOM, height=1, bgColor=LINE_RGBA, state=C.UI_DISABLED)
            text(head, '<b>Hire a crew</b>', EveLabelMedium, align=C.CENTERLEFT, left=12)
            where = location_name(pilot.get('dockedAt')) if docked else None
            text(head, dim(('Docked at %s, which becomes home' % escape(where or 'this station')) if docked
                           else 'Dock to hire: the station becomes its home'), align=C.CENTERLEFT, left=110)
            close = Clickable(parent=head, align=C.TORIGHT, width=30, onClick=self.ToggleDrawer, hint='Esc',
                              hoverColor=(1.0, 1.0, 1.0, 0.06), bgColor=(0.0, 0.0, 0.0, 0.0))
            text(close, dim('x'), EveLabelMedium, align=C.CENTER)

        # The catalog rows fill what the head leaves: list drawer_head first.
        def DrawerList(self, panel, block, scope, context):
            docked = scope['docked']
            rows = Container(parent=panel, align=C.TOALL, state=C.UI_PICKCHILDREN)
            for entry in scope['state'].get('catalog') or []:
                row = Container(parent=rows, align=C.TOTOP, height=40, state=C.UI_PICKCHILDREN)
                Container(parent=row, align=C.TOBOTTOM, height=1, bgColor=LINE_RGBA, state=C.UI_DISABLED)
                hire = Clickable(parent=row, align=C.TORIGHT, width=60, padRight=12, padTop=8, padBottom=8,
                                 bgColor=TILE_RGBA if docked else (0.06, 0.08, 0.1, 0.5),
                                 hoverColor=(0.11, 0.17, 0.22, 1.0) if docked else None,
                                 onClick=(lambda crewTypeID=entry['crewTypeID']: owner.hire(crewTypeID))
                                 if docked else None,
                                 hint='Hire %s' % escape(entry['name']) if docked else 'Dock first')
                Frame(parent=hire, color=LINE_STRONG_RGBA, padding=0, state=C.UI_DISABLED)
                text(hire, 'Hire' if docked else faint('Hire'), align=C.CENTER)
                cost = Container(parent=row, align=C.TORIGHT, width=130, state=C.UI_DISABLED)
                text(cost, '%s ISK' % format_isk(entry.get('upfrontISK')), align=C.TOPRIGHT, left=8, top=5)
                text(cost, faint('payroll %s/h' % format_isk(entry.get('payrollISKPerHour'))), align=C.TOPRIGHT,
                     left=8, top=20)
                body = Container(parent=row, align=C.TOALL, padLeft=12, padTop=4, state=C.UI_DISABLED,
                                 clipChildren=True)
                kind = colored(hex_color(ESCORT_RGBA if entry.get('kind') == 'escort' else MINING_RGBA),
                               DIAMOND)
                text(body, '%s <b>%s</b> %s' % (kind, escape(entry['name']), faint(escape(entry.get('tier') or ''))),
                     align=C.TOTOP)
                text(body, dim(escape(entry.get('composition') or '')), align=C.TOTOP, maxLines=1)

        # ---- levels: region, system, grid ----

        def ExpandedSystem(self):
            return self.zoom.OpenSystemID() if self.zoom is not None else None

        def Level(self):
            if self.grid_serial is not None:
                return 'grid'
            return 'system' if self.ExpandedSystem() else 'region'

        def OpenSystem(self, systemID):
            if not systemID or self.zoom is None:
                return
            if self.grid_serial is not None:
                self.CloseGrid()
            self.zoom.FlyToSystem(systemID)
            self.Refresh()

        def CollapseSystem(self):
            if self.zoom is not None:
                self.zoom.Up()

        def Back(self):
            if self.grid_serial is not None:
                self.CloseGrid()
            elif self.ExpandedSystem():
                self.CollapseSystem()
            self.Refresh()

        def FrameCrew(self, serial):
            crew = owner.crew(serial)
            if crew is None:
                return
            if self.grid_serial is not None and self.grid_serial != serial:
                self.OpenGrid(serial)
                return
            if self.zoom is not None:
                self.zoom.FrameCrew(serial)

        # ---- keys, while the star map is the active window ----

        # On the stock map only V, which opens the zoom view; the rest only inside it.
        def Key(self, vkey, ctrl=False):
            if self.Gone():
                return False
            focus = uicore.registry.GetFocus()
            if focus is not None and 'Edit' in focus.__class__.__name__:
                return False
            if vkey == 0x56:
                self.ToggleZoom()
                return True
            if self.zoom is None:
                return False
            crews = owner.crews()
            if 0x31 <= vkey <= 0x39 or 0x61 <= vkey <= 0x69:
                serial = (vkey - 0x30) if vkey <= 0x39 else (vkey - 0x60)
                if ctrl:
                    return self.zoom.StoreGroup(serial)
                if self.zoom.RecallGroup(serial):
                    return True
                if owner.crew(serial) is None:
                    return False
                self.zoom.ClearShips()
                if self.grid_serial is not None and self.selected == serial:
                    return True
                self.Select(serial)
                if self.grid_serial is not None:
                    self.OpenGrid(serial)
                return True
            if vkey == 9:
                if not crews:
                    return False
                serials = [crew['serial'] for crew in crews]
                index = serials.index(self.selected) if self.selected in serials else -1
                self.Select(serials[(index + 1) % len(serials)])
                return True
            if vkey == 190:
                self.NextIdle()
                return True
            if vkey == 27:
                return self.Escape()
            letter = chr(vkey) if 0x41 <= vkey <= 0x5a else None
            if self.zoom.ship_sel:
                serial = self.zoom.SelectionSerial()
                combat = is_combat(owner.crew(serial))
                keys = COMBAT_KEYS if combat else SHIP_ORDER_KEYS
                # A mining op's members off grid take only Home and Join.
                if not combat and is_op_squad(owner.crew(serial) or {}) and not self.zoom.GridLive(serial):
                    keys = OFF_GRID_KEYS
                if letter in keys:
                    self.ShipTile(keys[letter])
                    return True
                if combat and vkey in (0xDB, 0xDD):
                    self.zoom.StepRange(-1 if vkey == 0xDB else 1)
                    return True
            crew = self.SelectedCrew()
            if crew is None:
                return False
            if is_combat(crew) and letter in COMBAT_CREW_KEYS:
                self.Tile(COMBAT_CREW_KEYS[letter])
                return True
            if letter in ORDER_KEYS:
                self.Verb(crew['serial'], ORDER_KEYS[letter])
                return True
            if letter == 'F':
                self.FrameCrew(crew['serial'])
                return True
            if letter == 'G':
                self.Tile('grid')
                return True
            if vkey == 13:
                self.OpenSystem(crew_where(crew))
                return True
            return False

        def Escape(self):
            if self.drawer_open:
                self.ToggleDrawer()
            elif self.zoom is not None and self.zoom.EscapeShips():
                pass
            elif self.mode:
                self.mode = None
                self.Refresh()
            elif self.grid_serial is not None:
                self.CloseGrid()
                self.Refresh()
            elif self.zoom is not None and self.zoom.Up():
                pass
            elif self.selected is not None:
                self.Select(None)
            elif self.zoom is not None:
                self.zoom.Exit()
            else:
                return False
            return True

        def NextIdle(self):
            idle = [crew['serial'] for crew in owner.crews() if activity(crew) == 'idle']
            if not idle:
                return
            index = idle.index(self.selected) if self.selected in idle else -1
            serial = idle[(index + 1) % len(idle)]
            self.selected = serial
            owner.selected_crew = serial
            self.Refresh()
            self.FrameCrew(serial)

        # ---- orders from the zoom view ----

        def SmartFor(self, systemID, beltID, stationID=None):
            crew = self.SelectedCrew()
            if crew is None or not systemID:
                return None
            state = owner.crew_state or {}
            return smart_order(crew, systemID, owner.system(systemID), owner.crews(),
                               getattr(owner.session, 'solarsystemid2', None), state.get('features'),
                               beltID=beltID, names=owner.names, stationID=stationID)

        def Issue(self, order):
            crew = self.SelectedCrew()
            if crew is None or order is None or order.get('off'):
                return False
            owner.order(crew['serial'], order['verb'], order.get('siteID'), quiet=True, systemID=order.get('systemID'))
            owner.add_alert(crew['serial'], 'Order: #%s %s %s' % (crew['serial'], ARROW, order['label']),
                            escape(order.get('detail') or ''), 'info')
            self.mode = None
            self.Refresh()
            return True

        # The smart order for a target. A mining crew aimed at a system whose belts
        # have not arrived yet waits for them (SystemLoaded issues it). Returns True
        # when the click was used.
        def Smart(self, systemID, beltID, report_refusal, stationID=None):
            order = self.SmartFor(systemID, beltID, stationID)
            if order is None:
                return False
            crew = self.SelectedCrew()
            if order.get('off') and owner.systems.get(systemID) is None and 'mine' in crew.get('orders', []):
                self.pending = (crew['serial'], systemID, beltID)
                return True
            if order.get('off'):
                if report_refusal:
                    owner.add_alert(crew['serial'], order['label'], escape(order.get('detail') or ''), 'idle')
                return report_refusal
            return self.Issue(order)

        # Where the stock 3D map draws a system, for the zoom view's handover.
        def Project(self, systemID, origin):
            marker = self.view.markersHandler.GetMarkerByID(systemID) if self.view.markersHandler else None
            if marker is None:
                return None
            bracket = marker.projectBracket
            if not bracket.isInFront:
                return None
            mx, my = bracket.rawProjectedPosition
            viewport = self.view.sceneContainer.viewport
            return (ReverseScaleDpi(viewport.x + mx) - origin[0], ReverseScaleDpi(viewport.y + my) - origin[1])

        def Track(self):
            while self.running:
                try:
                    if self.Gone():
                        self.running = False
                        return
                    if self.zoom is not None:
                        # The zoom view draws the crews and sets the hover itself.
                        self.Layout()
                        self.ShowTip()
                except Exception as error:
                    self.running = False
                    say(colored(BAD, 'LU Command stopped drawing on the map: %s' % escape(error)))
                    return
                blue.pyos.synchro.SleepWallclock(TRACK_MS)

        def ShowTip(self):
            tip = self.tip
            crew = self.SelectedCrew()
            if crew is None or not self.hover_system or self.grid_serial is not None:
                if tip.display:
                    tip.display = False
                return
            order = self.SmartFor(self.hover_system, self.hover_belt, self.hover_station)
            if order is None:
                tip.display = False
                return
            if self.mode == 'goto':
                order = {'label': 'Send the op to %s' % escape(owner.name_of(self.hover_system) or 'that system'),
                         'detail': 'Its members travel there'}
            key = (self.hover_system, self.hover_belt, self.hover_station, order.get('label'), order.get('detail'),
                   self.mode)
            if getattr(self, 'tip_key', None) != key:
                self.tip_key = key
                tip.Flush()
                rgba = DANGER_RGBA if order.get('off') else crew_rgba(crew)
                Frame(parent=tip, color=LINE_STRONG_RGBA, padding=0, state=C.UI_DISABLED)
                accent(tip, rgba)
                body = Container(parent=tip, align=C.TOALL, padLeft=9, padTop=5, padRight=6, state=C.UI_DISABLED)
                lead = '' if order.get('off') else ('Click: ' if self.mode else 'Right-click: ')
                text(body, '<b>%s%s</b>' % (lead, order['label']), align=C.TOTOP)
                tip.height = 52
                if order.get('detail'):
                    text(body, dim(order['detail']), align=C.TOTOP)
                    tip.height = 66
                jumps = jumps_between(crew_where(crew), self.hover_system)
                meta = '#%s' % crew['serial']
                if jumps:
                    meta += ' %s %s' % (MIDDOT, plural(jumps, 'jump'))
                text(body, faint('%s    Alt + right-click: stock menu' % meta), align=C.TOTOP, padTop=3)
            left, top, _, _ = self.root.GetAbsolute()
            tip.left = uicore.uilib.x - left + 16
            tip.top = uicore.uilib.y - top + 14
            tip.display = True

        # ---- grid view ----

        def OpenGrid(self, serial):
            crew = owner.crew(serial)
            if crew is None:
                return
            if crew.get('transit'):
                owner.add_alert(serial, '#%s has no grid' % serial, 'It is between systems', 'idle')
                return
            self.selected = serial
            owner.selected_crew = serial
            # In the zoom view the grid is one more level down; a crew at the sun has no
            # node there and gets the grid view.
            if self.zoom is not None and self.zoom.FlyToCrew(serial, True):
                self.mode = None
                self.Refresh()
                return
            self.grid_serial = serial
            self.grid_data = None
            self.mode = None
            self.drawer_open = False
            self.BuildGrid()
            self.Refresh()
            uthread.new(self.GridPoll, serial)

        def CloseGrid(self):
            self.grid_serial = None
            self.grid_data = None
            self.ShowFeed()
            if self.gridview is not None and not self.gridview.destroyed:
                self.gridview.Close()
            self.gridview = None

        def GridPoll(self, serial):
            while self.running and self.grid_serial == serial:
                try:
                    reply = remote('GetGrid', {'serial': serial})
                except Exception as error:
                    reply = {'success': False, 'message': str(error)}
                if self.grid_serial != serial or not self.running:
                    return
                if reply.get('success') is not True:
                    owner.add_alert(serial, '#%s: no grid view' % serial, escape(reply.get('message') or ''),
                                    'idle')
                    self.CloseGrid()
                    self.Refresh()
                    return
                self.grid_data = reply
                self.DrawGrid()
                blue.pyos.synchro.SleepWallclock(GRID_POLL_MS if reply.get('live') else POLL_MS)

        def BuildGrid(self):
            if self.gridview is not None and not self.gridview.destroyed:
                self.gridview.Close()
            self.gridview = GridSurface(parent=self.root, idx=1, align=C.TOALL, bgColor=GRID_BG_RGBA,
                                        onOut=self.Back)
            self.grid_draw = Container(parent=self.gridview, align=C.TOALL, state=C.UI_DISABLED)
            self.grid_side = Container(parent=self.gridview, idx=0, align=C.TOPRIGHT, left=12, top=HUD_TOP, width=300,
                                       height=600, state=C.UI_PICKCHILDREN)
            self.grid_readout = Container(parent=self.gridview, idx=0, align=C.CENTERTOP, top=180, width=580,
                                          height=52, state=C.UI_PICKCHILDREN)
            text(self.grid_draw, faint('Reading the grid...'), align=C.CENTER)

        def DrawGrid(self):
            import math
            if self.gridview is None or self.gridview.destroyed:
                return
            data = self.grid_data or {}
            crew = owner.crew(self.grid_serial)
            if crew is None:
                return
            draw = self.grid_draw
            draw.Flush()
            rgba = crew_rgba(crew)
            # The drawing sits between the roster on the left and the overview on the right.
            width, height = self.gridview.GetAbsoluteSize()
            span = max(200.0, width - 276 - 324)
            cx, cy = 276 + span / 2.0, height / 2.0 - 10
            scan = float(data.get('scanRangeKm') or 100)
            outer = max(scan, 70.0)
            radius = max(80.0, min(span / 2.0 - 20, (height - 420) / 2.0 / 0.8))
            self.grid_readout.left = int(cx - width / 2.0)

            # Square-root scale, so 2 km and 100 km both read; anything further sits on the edge.
            def R(km):
                return radius * math.sqrt(min(outer * 1.08, max(0.0, km)) / outer)

            def P(entity):
                x, y = entity.get('x') or 0.0, entity.get('y') or 0.0
                km = math.hypot(x, y) or 1.0
                scale = R(km) / km
                return (cx + x * scale, cy - y * scale * 0.8)

            for km in (10, 30, int(outer)):
                circle(draw, cx, cy, R(km), (0.42, 0.48, 0.55, 0.25 if km == int(outer) else 0.16), squash=0.8,
                       points=48)
                text(draw, faint('%d km' % km), align=C.TOPLEFT, left=int(cx + R(km) + 4), top=int(cy - 8))
            circle(draw, cx, cy, R(scan), faded(DANGER_RGBA, 0.35), squash=0.8, points=48)
            text(draw, colored(BAD, 'pirates inside %d km: the crew retreats' % int(scan)), align=C.TOPLEFT,
                 left=int(cx - 110), top=int(cy - R(scan) * 0.8 - 16), opacity=0.8)
            entities = data.get('entities') or []
            rocks = dict((entity['id'], entity) for entity in entities if entity['kind'] == 'rock')
            for entity in rocks.values():
                x, y = P(entity)
                size = 3.0 + min(6.0, (entity.get('radius') or 2500) / 900.0)
                trace = VectorLineTrace(parent=draw, lineWidth=1.0, isLoop=True, state=C.UI_DISABLED)
                trace.AddPoints([(x + math.cos(k * 2 * math.pi / 7) * size * (0.8 + 0.25 * ((k * 3) % 4) / 3.0),
                                  y + math.sin(k * 2 * math.pi / 7) * size) for k in range(7)], ROCK_RGBA)
            for entity in entities:
                if entity['kind'] == 'own' and entity.get('targetID') in rocks:
                    line(draw, P(entity), P(rocks[entity['targetID']]), faded(rgba, 0.75), width=1.4)
            for entity in entities:
                if entity['kind'] == 'rock':
                    continue
                x, y = P(entity)
                color = {'own': rgba, 'hostile': DANGER_RGBA, 'you': YOU_RGBA}.get(entity['kind'], NEUTRAL_RGBA)
                if entity.get('vx') or entity.get('vy'):
                    ahead = P({'x': (entity.get('x') or 0) + (entity.get('vx') or 0) * 25,
                               'y': (entity.get('y') or 0) + (entity.get('vy') or 0) * 25})
                    line(draw, (x, y), ahead, faded(color, 0.6))
                mark = Container(parent=draw, align=C.TOPLEFT, left=int(x) - 4, top=int(y) - 4, width=8, height=8,
                                 bgColor=color if entity['kind'] in ('own', 'you') else (0.0, 0.0, 0.0, 0.0),
                                 state=C.UI_DISABLED)
                if entity['kind'] not in ('own', 'you'):
                    Frame(parent=mark, color=color, padding=0, state=C.UI_DISABLED)
                if entity['kind'] == 'hostile':
                    circle(draw, x, y, 11, faded(DANGER_RGBA, 0.5))
                if entity['kind'] == 'own':
                    label_text = escape((entity.get('name') or '').split(' ')[0])
                else:
                    label_text = '%s  %s km' % (escape(entity.get('name') or ''), entity.get('km'))
                text(draw, colored(hex_color(color), label_text), align=C.TOPLEFT, left=int(x) + 9, top=int(y) - 14,
                     opacity=0.85 if entity['kind'] == 'own' else 1.0)
            self.GridReadout(crew, data)
            self.GridOverview(crew, data)

        def GridReadout(self, crew, data):
            box_ = self.grid_readout
            box_.Flush()
            entities = data.get('entities') or []
            hostiles = sorted([entity for entity in entities if entity['kind'] == 'hostile'],
                              key=lambda entity: entity.get('km') or 0)
            rgba = DANGER_RGBA if hostiles else crew_rgba(crew)
            panel = box(box_, rgba=(0.03, 0.047, 0.063, 0.92), border=LINE_STRONG_RGBA, align=C.TOALL)
            accent(panel, rgba)
            scope = {'crew': crew, 'data': data, 'hostiles': hostiles, 'live': data.get('live'),
                     'rocks': len([entity for entity in entities if entity['kind'] == 'rock']),
                     'scan': int(data.get('scanRangeKm') or 100)}
            self.Compose('readout', panel, scope)

        def ReadoutHead(self, panel, block, scope, context):
            crew, live = scope['crew'], scope['live']
            head = Container(parent=panel, align=C.TOTOP, height=22, padLeft=10, padRight=8, padTop=3,
                             state=C.UI_DISABLED)
            text(head, '<b>#%s %s %s what the pilots see</b>' % (crew['serial'], escape(crew.get('name') or ''),
                                                                 MIDDOT), align=C.CENTERLEFT)
            tag = box(head, rgba=GOOD_RGBA if live else (0.0, 0.0, 0.0, 0.0),
                      border=None if live else (0.77, 0.55, 1.0, 1.0), align=C.CENTERRIGHT, width=150, height=16,
                      state=C.UI_DISABLED)
            text(tag, colored('0xff0b0f13', '<b>LIVE %s on grid</b>' % MIDDOT) if live
                 else colored(NEEDS, '<b>SIMULATED %s virtual crew</b>' % MIDDOT), align=C.CENTER)

        def ReadoutLine(self, panel, block, scope, context):
            crew, data, hostiles = scope['crew'], scope['data'], scope['hostiles']
            if not scope['live']:
                line_text = ('#%s is virtual: nobody is in %s, so it has no grid and does not mine. Shown: the %s '
                             'Living Universe flights in the system, placed by a seed. Positions are not real.' % (
                                 crew['serial'], system_name(owner.names, crew.get('systemID')),
                                 data.get('flightsInSystem') or 0))
            elif hostiles:
                line_text = ('Pilots see %s, nearest %s km. They retreat to a safe spot when a pirate comes within '
                             '%d km, unless you or an escort wing is near.' % (
                                 plural(len(hostiles), 'hostile'), hostiles[0].get('km'), scope['scan']))
            else:
                hold = data.get('hold') or {}
                state = FLEET_STATE_TEXT.get(data.get('fleetState'), data.get('fleetState') or 'holding')
                line_text = 'Grid clear. The crew is %s' % state
                if 'mine' in crew.get('orders', []):
                    line_text += ', %s in range' % plural(scope['rocks'], 'rock')
                    if hold:
                        line_text += ', holds %d%% full' % int(round((hold.get('fraction') or 0) * 100))
                line_text += '.'
            text(panel, dim(line_text), align=C.TOTOP, padLeft=10, padRight=10)

        def GridOverview(self, crew, data):
            side = self.grid_side
            side.Flush()
            panel = box(side, align=C.TOALL)
            entities = data.get('entities') or []
            order = {'hostile': 0, 'you': 1, 'neutral': 2}
            scope = {'crew': crew, 'data': data, 'entities': entities,
                     'others': sorted([entity for entity in entities if entity['kind'] in order],
                                      key=lambda entity: (order[entity['kind']], entity.get('km') or 0)),
                     'rocks': len([entity for entity in entities if entity['kind'] == 'rock'])}
            self.Compose('overview', panel, scope)

        # The overview's list blocks draw into one body container, made when the first of them needs it.
        def OverviewBody(self, panel, context):
            if 'body' not in context:
                context['body'] = Container(parent=panel, align=C.TOALL, padLeft=10, padRight=10, padTop=8,
                                            state=C.UI_DISABLED)
            return context['body']

        def OverviewHead(self, panel, block, scope, context):
            crew = scope['crew']
            head = Container(parent=panel, idx=0, align=C.TOTOP, height=30, state=C.UI_DISABLED)
            Container(parent=head, align=C.TOBOTTOM, height=1, bgColor=LINE_RGBA, state=C.UI_DISABLED)
            where = system_name(owner.names, crew.get('systemID'))
            if crew.get('belt') and activity(crew) == 'mining':
                where = belt_text(crew['belt'], where)
            text(head, '<b>On grid</b> %s' % dim(where), EveLabelMedium, align=C.CENTERLEFT, left=10)

        def OverviewOthers(self, panel, block, scope, context):
            body = self.OverviewBody(panel, context)
            others = scope['others']
            text(body, dim('OTHERS, BY THREAT'), align=C.TOTOP, padBottom=4)
            if not others:
                text(body, faint('Nothing else on grid'), align=C.TOTOP, padBottom=6)
            for entity in others[:14]:
                color = {'hostile': BAD, 'you': GOOD}.get(entity['kind'], TEXT)
                row = Container(parent=body, align=C.TOTOP, height=30, state=C.UI_DISABLED,
                                bgColor=faded(DANGER_RGBA, 0.06) if entity['kind'] == 'hostile' and
                                (entity.get('km') or 999) < 30 else None)
                Container(parent=row, align=C.TOBOTTOM, height=1, bgColor=LINE_RGBA, state=C.UI_DISABLED)
                glyph = u'\u25bc' if entity['kind'] == 'hostile' else u'\u25c7'
                text(row, colored(color, '%s %s' % (glyph, escape(entity.get('name') or ''))), align=C.TOPLEFT,
                     top=2)
                text(row, dim('%s km' % entity.get('km')), align=C.TOPRIGHT, top=2)
                speed = math_speed(entity)
                sub = escape(entity.get('type') or '')
                if speed:
                    sub += ' %s %d m/s' % (MIDDOT, speed)
                text(row, faint(sub), align=C.TOPLEFT, top=15, left=12)

        def OverviewRocks(self, panel, block, scope, context):
            body = self.OverviewBody(panel, context)
            if 'mine' in scope['crew'].get('orders', []):
                text(body, dim('%s %s in range' % (DIAMOND, plural(scope['rocks'], 'asteroid'))), align=C.TOTOP,
                     padTop=4)

        def OverviewShips(self, panel, block, scope, context):
            body = self.OverviewBody(panel, context)
            rgba = crew_rgba(scope['crew'])
            text(body, dim('CREW SHIPS') + faint('   S / A / H'), align=C.TOTOP, padTop=12, padBottom=4)
            for entity in [entry for entry in scope['entities'] if entry['kind'] == 'own'][:10]:
                row = Container(parent=body, align=C.TOTOP, height=22, state=C.UI_DISABLED)
                Container(parent=row, align=C.TOBOTTOM, height=1, bgColor=LINE_RGBA, state=C.UI_DISABLED)
                text(row, colored(hex_color(rgba), DIAMOND) + ' ' + escape(entity.get('name') or ''),
                     align=C.TOPLEFT, top=3)
                bars = Container(parent=row, align=C.TORIGHT, width=54, padTop=5, padBottom=5, state=C.UI_DISABLED)
                for value, color in ((entity.get('sh'), ACCENT_RGBA), (entity.get('ar'), MINING_RGBA),
                                     (entity.get('hu'), (0.84, 0.87, 0.89, 1.0))):
                    bar(bars, value if value is not None else 1.0, color, height=3, align=C.TOTOP, padBottom=1)

        def OverviewNote(self, panel, block, scope, context):
            body = self.OverviewBody(panel, context)
            if not scope['data'].get('live'):
                text(body, colored(NEEDS, 'Simulated. Go to %s to see the real grid.' % system_name(
                    owner.names, scope['crew'].get('systemID'))), align=C.TOTOP, padTop=10)

    GOOD_RGBA = (0.50, 0.88, 0.65, 1.0)

    def math_speed(entity):
        import math
        speed = math.hypot(entity.get('vx') or 0.0, entity.get('vy') or 0.0) * 1000
        return int(round(speed)) if speed >= 1 else 0

    # ---- Neocom button ------------------------------------------------------------

    class NeocomButton(object):
        # A fixed Neocom button: the client rebuilds it from this extension and
        # never writes it into the saved Neocom layout.
        def __init__(self, service, extension, button_classes, button_class, button_id=NEOCOM_BUTTON_ID):
            self.service = service
            self.extension = extension
            self.button_classes = button_classes
            self.button_class = button_class
            self.button_id = button_id
            button_classes[button_id] = button_class
            self.ensure()

        def registered(self):
            return self.extension in (getattr(self.service, '_fixedButtonExtensions', None) or ())

        def ensure(self):
            try:
                if not self.registered():
                    self.service.RegisterFixedButtonExtension(self.extension)
            except Exception:
                pass

        def remove(self):
            try:
                if self.registered():
                    self.service.UnregisterFixedButtonExtension(self.extension)
            except Exception:
                pass
            if self.button_classes.get(self.button_id) is self.button_class:
                del self.button_classes[self.button_id]

    # The Neocom names come from build 3396210. Without them LU Command still
    # opens from /lucommand.
    def install_neocom_button(open_command):
        try:
            from eve.client.script.ui.shared.neocom.neocom import neocomConst
            from eve.client.script.ui.shared.neocom.neocom.btnData.btnDataNode import BtnDataNode
            from eve.client.script.ui.shared.neocom.neocom.buttons.buttonWindow import ButtonWindow
            from eve.client.script.ui.shared.neocom.neocom.fixedButtonExtension import FixedButtonExtension
            from eve.client.script.ui.shared.neocom.neocom.neocomButtonClasses import NEOCOM_BUTTON_CLASSES_BY_ID
            from eve.client.script.ui.shared.mapView.mapViewPanel import MapViewPanel

            class LuCommandNeocomButton(ButtonWindow):
                def OnClickCommand(self):
                    if self.btnData.children:
                        ButtonWindow.OnClickCommand(self)
                    else:
                        open_command()

            class LuCommandNeocomExtension(FixedButtonExtension):
                @property
                def is_visible(self):
                    return True

                def create_button_data(self, parent):
                    return BtnDataNode(
                        parent=parent, btnID=NEOCOM_BUTTON_ID, btnType=neocomConst.BTNTYPE_EVENT,
                        label=MENU_TITLE, iconPath=WINDOW_ICON,
                        wndCls=MapViewPanel, isRemovable=False, isDraggable=False)

            return NeocomButton(sm.GetService('neocom'), LuCommandNeocomExtension(),
                                NEOCOM_BUTTON_CLASSES_BY_ID, LuCommandNeocomButton)
        except Exception:
            return None

    # Staff only: a button for the stock Server Health window, which has none of its own.
    def install_health_button():
        import sys
        health = server_health_module(sys.modules)
        if health is None:
            return None
        try:
            from eve.client.script.ui.shared.neocom.neocom import neocomConst
            from eve.client.script.ui.shared.neocom.neocom.btnData.btnDataNode import BtnDataNode
            from eve.client.script.ui.shared.neocom.neocom.buttons.buttonWindow import ButtonWindow
            from eve.client.script.ui.shared.neocom.neocom.fixedButtonExtension import FixedButtonExtension
            from eve.client.script.ui.shared.neocom.neocom.neocomButtonClasses import NEOCOM_BUTTON_CLASSES_BY_ID

            class ServerHealthNeocomButton(ButtonWindow):
                def OnClickCommand(self):
                    uthread.new(health.open_window)

            class ServerHealthNeocomExtension(FixedButtonExtension):
                @property
                def is_visible(self):
                    return True

                def create_button_data(self, parent):
                    return BtnDataNode(
                        parent=parent, btnID=SERVER_HEALTH_BUTTON_ID, btnType=neocomConst.BTNTYPE_EVENT,
                        label=SERVER_HEALTH_TITLE, iconPath=SERVER_HEALTH_ICON,
                        wndCls=getattr(health, 'ServerHealthWindow', None), isRemovable=False, isDraggable=False)

            return NeocomButton(sm.GetService('neocom'), ServerHealthNeocomExtension(),
                                NEOCOM_BUTTON_CLASSES_BY_ID, ServerHealthNeocomButton, SERVER_HEALTH_BUTTON_ID)
        except Exception:
            return None

    # The layer attaches once the map is open; open_command's view_pending then opens the zoom view.
    def open_star_map(systemID):
        def run():
            try:
                from eve.client.script.ui.shared.mapView.mapViewUtil import OpenMap
                from eve.client.script.ui.shared.mapView.mapViewPanel import MapViewPanel
                OpenMap(interestID=systemID, zoomToItem=True)
                panel = MapViewPanel.GetIfOpen()
                if panel is None or panel.mapView is None:
                    owner.view_pending = False
                    say('LU Command lives on the new star map. Turn off the classic map in the settings to use it.')
            except Exception as error:
                owner.view_pending = False
                say(colored(BAD, 'LU Command could not open the star map: %s' % escape(error)))
                lu_report_error('LU Command', 'star map', False)

        uthread.new(run)

    # The stock star map is left as it is; LU Command only takes its keys while the map
    # is the active window: V opens the zoom view, and the rest work inside it. Undone
    # on dispose.
    class StarMap(object):
        def __init__(self, MapViewPanel):
            self.running = True
            self.patches = []
            self.patch_keys(MapViewPanel)

        def active(self):
            return self.running and owner.usable()

        def patch(self, target, name, replacement):
            own = name in target.__dict__
            saved = target.__dict__[name] if own else None
            setattr(target, name, replacement)
            self.patches.append((target, name, own, saved, replacement))

        def unpatch(self):
            for target, name, own, saved, replacement in reversed(self.patches):
                try:
                    current = target.__dict__.get(name)
                    if current is not replacement:
                        continue  # wrapped again by someone else; ours stays inert
                    if own:
                        setattr(target, name, saved)
                    else:
                        delattr(target, name)
                except Exception:
                    pass
            self.patches = []

        def patch_keys(self, MapViewPanel):
            inherited = getattr(MapViewPanel, 'OnShortcutKeyDown', None)
            bridge = self

            def OnShortcutKeyDown(panel, modkeys, vkey, flag):
                try:
                    layer = owner.layer
                    # Ctrl+1..9 stores a control group; every other key goes by with no modifier.
                    ctrl = (0x31 <= vkey <= 0x39 or 0x61 <= vkey <= 0x69) and bool(uicore.uilib.Key(C.VK_CONTROL)) \
                        and not uicore.uilib.Key(C.VK_SHIFT) and not uicore.uilib.Key(C.VK_MENU)
                    if (bridge.active() and layer is not None and layer.panel is panel and (ctrl or not any(modkeys))
                            and not flag & 1073741824 and layer.Key(vkey, ctrl)):
                        return True
                except Exception:
                    pass
                return inherited(panel, modkeys, vkey, flag) if inherited else False

            self.patch(MapViewPanel, 'OnShortcutKeyDown', OnShortcutKeyDown)

        def dispose(self):
            self.running = False
            self.unpatch()

    # Names from build 3396210. Without them only /lucommand and the Neocom button open the view.
    def install_star_map():
        try:
            from eve.client.script.ui.shared.mapView.mapViewPanel import MapViewPanel
            return StarMap(MapViewPanel)
        except Exception as error:
            say(colored(WARN, 'LU Command could not take the star map\'s keys: %s' % escape(error)))
            return None

    registered = []
    try:
        for event in owner.__notifyevents__:
            sm.RegisterForNotifyEvent(owner, event)
            registered.append(event)
    except Exception:
        owner.active = False
        for event in registered:
            sm.UnregisterForNotifyEvent(owner, event)
        raise
    owner.neocom = install_neocom_button(owner.open_command)
    # The Corp window's page chunk is fetched on the first open (corpLoader.py). Only the
    # loader and its Neocom button are here at login; without either LU Command still works.
    try:
        owner.corp = make_lazy_corp_window({'sm': sm, 'owner': owner, 'say': say, 'remote': remote, 'text': text,
                                           'accent': accent, 'bar': bar, 'Clickable': Clickable,
                                           'NeocomButton': NeocomButton})
        owner.corp.install_neocom()
    except Exception as error:
        owner.corp = None
        say(colored(WARN, 'LU Corp could not load: %s' % escape(error)))
    owner.health_neocom = install_health_button()
    owner.star_map = install_star_map()
    uthread.new(owner.watch)
    return owner
