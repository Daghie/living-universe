# LU's Corp window page components: the block builders that layouts/<page>.<tab>.json names,
# moved out of the login module. luCommand/server.js sends this file only in the Corp page
# chunk (readClientPageSource), fetched on the first Corp window open and evaluated into the
# same client module namespace as lu_ui.py and corpWindow.py, so make_widget_kit, the layout
# engine and corpWindow.py's helpers resolve as module globals exactly as they did when the
# files were joined at login. Keep this file ASCII: the client compiles it as a byte string
# under Python 2.7.


# P4 "Where my miners are" (owner 7 Dec): the Corp window's Miners page. Each
# miner's last idle window names where it worked (the server's member row:
# idle.lastWindow with systemName, siteKind belt/anomaly/none, siteName and the
# ore rows). The page groups the miners by that system; the same three lines
# draw in a member's Work tab. Item 87 (real flights) can fill the live site
# into the same rows; until then a line is the window the member settled.

def lu_ui_ore_text(rows):
    # "Veldspar 1,000, Scordite 500"; "-" when a row has no name (never invented).
    parts = []
    for row in rows or []:
        if not isinstance(row, dict):
            return '-'
        name = row.get('name')
        quantity = int(row.get('quantity') or 0)
        if not name or quantity <= 0:
            return '-'
        parts.append('%s %s' % (name, '{:,}'.format(quantity)))
    return ', '.join(parts) if parts else '-'


# A system with more miners than this starts collapsed on the My miners page.
MINERS_FOLD = 5


# Playtest-1 B (14 Dec): what a miner is doing, or WHY it is not working, in one line. Read only: it
# only words what the member row already carries (op, state, ship, schedule, base, idle.inProgress,
# idle.planned, idle.flight, idle.lastWindow.note, idle.nextWindowInSeconds); no decision is made here.
# Returns (code, text, tone); the codes are pinned by playerCorpMinerStatus.test.js:
# op relocating podded fetching_ship no_ship offline break flying flying_home jumping mining_site
# undocking window_open idle_note lost between first_window no_simulation.
LU_UI_FLIGHT_ACTS = {'mining': 'mining', 'ratting': 'ratting', 'exploration': 'exploring',
                     'manufacturing': 'building'}


def lu_ui_miner_status(member, op_names=None):
    member = member or {}
    op = member.get('op') or {}
    if op.get('opID'):
        return 'op', 'On %s' % ((op_names or {}).get(op['opID']) or 'an op'), 'good'
    movement = member.get('movement') or {}
    state = member.get('state') or 'docked'
    if state == 'relocating':
        return 'relocating', 'Relocating to the HQ, arrives in %s' % corp_duration(movement.get('arrivesInSeconds')), 'accent'
    if state == 'podded':
        return 'podded', 'Podded, flying home, arrives in %s' % corp_duration(movement.get('arrivesInSeconds')), 'bad'
    if not member.get('ship'):
        base = member.get('base') or {}
        if base.get('fetching'):
            return 'fetching_ship', 'Idle: %s' % (base.get('reason') or 'fetching its ship'), 'warn'
        return 'no_ship', 'Idle: it has no ship yet', 'warn'
    online = corp_member_online(member)
    if online and online[0] == 'offline':
        return 'offline', 'Idle: offline, off duty by its schedule', None
    if online and online[0] == 'break':
        return 'break', 'Idle: on a break', None
    idle = member.get('idle')
    if not isinstance(idle, dict):
        return 'no_simulation', 'No work info: the corp simulation is not running for it', 'warn'
    planned = idle.get('planned') or {}
    flight = idle.get('flight') or {}
    in_progress = idle.get('inProgress') or {}
    last = idle.get('lastWindow') or {}
    nxt = idle.get('nextWindowInSeconds')
    where = planned.get('systemName')
    if flight.get('dir') == 'returning':
        return 'flying_home', 'Flying home%s' % (' from %s' % flight['systemName'] if flight.get('systemName') else ''), None
    if in_progress or flight.get('dir') == 'outbound' or (flight and flight.get('dir') is None and flight.get('phase') not in ('docked', 'undocked')):
        phase = flight.get('phase')
        due = flight.get('inSeconds')
        if planned.get('activity') == 'none':
            note = planned.get('note') or 'no work available'
            return 'idle_note', 'Idle: %s' % note, None
        if phase == 'mission_travel':
            text = 'Flying to %s' % (where or 'its work site')
            if due is not None:
                text += ', next step in %s' % corp_duration(due)
            return 'flying', text, None
        if phase == 'mission_transit':
            return 'jumping', 'Jumping gates toward %s' % (where or 'its work site'), None
        if phase in ('mission_holding', 'mission_waiting'):
            act = LU_UI_FLIGHT_ACTS.get(planned.get('activity')) or 'working'
            return 'mining_site', 'On site in %s, %s' % (flight.get('systemName') or where or 'its work system', act), None
        if phase in ('docked', 'undocked'):
            return 'undocking', 'At its station, %s' % ('about to fly to %s' % where if where else 'getting ready to fly'), None
        act = (LU_UI_FLIGHT_ACTS.get(in_progress.get('activity') or planned.get('activity')) or 'working')
        return 'window_open', 'Working: %s%s' % (act, ' in %s' % where if where else ''), None
    if last.get('lost'):
        return 'lost', 'Lost its ship in the last window (%s)' % corp_ago(last.get('endedSecondsAgo')), 'bad'
    if last.get('activity') == 'none':
        return 'idle_note', 'Idle: %s' % (last.get('note') or 'no work available'), None
    if nxt is not None:
        text = 'Between work windows, next in %s' % corp_duration(nxt)
        if last.get('activity') in LU_UI_FLIGHT_ACTS:
            text = 'Last window: %s, %s. Next in %s' % (LU_UI_FLIGHT_ACTS[last['activity']],
                                                             corp_ago(last.get('endedSecondsAgo')), corp_duration(nxt))
        return 'between', text, None
    return 'first_window', 'Waiting for its first work window', None


# Owner playtest 15 Dec, item 3: the Ladders page's PI row. The server's setup.piRow says state
# (running / blocked / none), the pilots with their steps, the newest pickup (last) and the soonest
# (next). Returns (first line, second line or None): status + pilots, then last and next pickup.
def corp_pi_row_lines(row, now_ms):
    state = row.get('state')
    pilots = row.get('pilots') or []
    who = ', '.join('%s (step %s)' % (p.get('name'), p.get('step')) for p in pilots[:3])
    if len(pilots) > 3:
        who += ' and %d more' % (len(pilots) - 3)
    if state == 'blocked':
        first = 'PI blocked: %s' % (row.get('reason') or 'setup incomplete')
    elif state == 'none':
        return 'PI: no PI pilots yet', None
    else:
        first = 'PI running'
    if who:
        first += '; PI pilots: %s' % who
    last = row.get('last')
    if isinstance(last, dict) and last.get('at'):
        text = 'Last pickup %s %s' % (corp_day(last['at']), corp_clock(last['at']))
        if last.get('carried') is not None:
            text += ': %s units' % '{:,}'.format(int(last['carried']))
            if last.get('tax'):
                text += ', tax %s ISK' % '{:,}'.format(int(last['tax']))
        if last.get('planet'):
            text += ' (%s)' % last['planet']
    else:
        text = 'No pickup yet'
    nxt = row.get('next')
    if row.get('flying'):
        text += '. Pickup on its way'
    elif isinstance(nxt, dict) and nxt.get('at'):
        if nxt.get('due'):
            text += '. Next pickup due now'
        else:
            text += '. Next pickup %s %s' % (corp_day(nxt['at']), corp_clock(nxt['at']))
        if nxt.get('planet'):
            text += ' (%s)' % nxt['planet']
    elif state == 'running':
        text += '. No next pickup set'
    return first, text


# What each ladder offers, for the Ladders page's help (owner playtest 15 Dec, item 15; the Combat Supply
# Hauler line moved here from the ladder's own page).
CORP_LADDER_HELP = {
    'Miner': 'Mines ore for the corporation; a step can have several fits, one line per fit.',
    'Combat': 'Flies the corporation combat ships on combat missions and fleet operations.',
    'Fleet Logistics': 'Flies remote-repair ships that keep the fleet alive in operations.',
    'Salvager': "A Fleet Logistics pilot's second ship that salvages wrecks.",
    'Explorer': 'Scans and hacks data and relic sites and brings the loot to the corporation hangar; earns no ISK.',
    'Industrial': 'Does the corporation industry work: each pilot is given one kind of work below.',
    'Hauler': 'Moves goods between corporation offices and fetches planet goods and ship kits.',
    'Trader': 'Sells and buys goods for the corporation on the market.',
    'Scientist': 'Researches and copies the corporation blueprints.',
    'Mining Logistics': "A Miner's second ship that hauls ore for the mining center.",
    'Combat Supply Hauler': "A combat pilot's second ship that hauls supplies for the combat center; not a remote-repair role.",
    'Tackle': "A combat pilot's second ship that holds targets down; fleet operations fill their Tackle slots with it.",
    'Scout': "A combat pilot's second ship that scouts ahead; fleet operations fill their Scout slots with it.",
    'PI': 'Planet pilots run the corporation planet colonies and collect their goods about every 48 hours; every member trains the PI plans last at each step.',
    'All': 'The skills every member trains at each step, starting with the Magic 14.',
}

# The picker entry for PI, listed right under All (owner playtest 15 Dec, item 14).
def corp_pi_pick(setup):
    row = (setup or {}).get('piRow')
    if not isinstance(row, dict):
        return {'key': 'pi', 'title': 'PI', 'note': 'planet pilots', 'bad': 0, 'soon': 0, 'sub': True, 'role': None}
    pilots = len(row.get('pilots') or [])
    if row.get('state') == 'blocked':
        note, bad = 'blocked', 1
    elif row.get('state') == 'none':
        note, bad = 'no PI pilots yet', 0
    else:
        note, bad = '%d PI pilot%s' % (pilots, '' if pilots == 1 else 's'), 0
    return {'key': 'pi', 'title': 'PI', 'note': note, 'bad': bad, 'soon': 0, 'sub': True, 'role': None}


# Playtest-1 B (14 Dec): one op pilot's status and ETA, for the Operations page's Squads rows. Read only:
# the ETA is the server's attendee.eta (playerCorpOps etaViewOf): "flight" = the pilot's own flight clock
# (jumps, warps, hull speed); there is no timer fallback: an unknown ETA says why and is never
# guessed. The destination is the op's rally point (staging system); ceoAtStaging False says it is not
# where the CEO is. Returns (code, text, tone), codes: arrived eta_flight eta_unknown returning.
def lu_ui_pilot_eta(op, attendee):
    attendee = attendee or {}
    eta = attendee.get('eta') or {}
    staging = ((op or {}).get('staging') or {}).get('systemName')
    kind = eta.get('kind')
    seconds = eta.get('seconds')
    if kind == 'arrived':
        return 'arrived', 'At the rally point' + (' (%s)' % staging if staging else ''), 'good'
    if kind == 'returning' and seconds is not None:
        return 'returning', 'Flying home, arrives in %s' % corp_duration(seconds), None
    if kind == 'travelling' and seconds is not None:
        text = 'Arrives in %s' % corp_duration(seconds)
        if eta.get('afterUnloading'):  # G4: priced before departure; includes the stop/offload phase
            text += ' (projected, after unloading; leaves in %s)' % corp_duration(eta.get('leavesInSeconds') or 0)
        if staging:
            text += ' at %s' % staging
        if (op or {}).get('ceoAtStaging') is False:
            text += ', the rally point is not where you are'
        return 'eta_flight', text, None
    why = eta.get('why') or 'no arrival time is known yet'
    if eta.get('leavesInSeconds'):
        why += ' (leaves in %s)' % corp_duration(eta['leavesInSeconds'])
    return 'eta_unknown', 'ETA unknown: %s' % why, 'warn'


# Playtest-3 (11): the op box's ETA. Rallying = the SLOWEST travelling pilot's ETA (max of the per-pilot
# lu_ui_pilot_eta numbers); returning = the last pilot home. Both come from the pilots' live flight data
# (attendee.eta); any pilot without it makes the whole line 'unknown: <why>' - never a partial maximum.
# Returns None when the op is neither rallying nor returning, or no pilot is on the way, or the server
# sent no eta (older server).
def lu_ui_op_eta(op):
    status = (op or {}).get('status')
    if status not in ('rallying', 'returning'):
        return None
    want = 'travelling' if status == 'rallying' else 'returning'
    seconds = []
    for attendee in (op.get('attendees') or []):
        if attendee.get('state') != want:
            continue
        eta = attendee.get('eta')
        if not eta:
            return None
        if eta.get('kind') == want and eta.get('seconds') is not None:
            seconds.append(int(eta['seconds']))
        elif eta.get('kind') == 'arrived':
            seconds.append(0)
        else:
            return ('unknown: %s' % (eta.get('why') or 'no live travel data'))
    if not seconds:
        return None
    if status == 'rallying':
        return 'everyone at the rally point in %s (slowest pilot)' % corp_duration(max(seconds))
    return 'last pilot home in %s' % corp_duration(max(seconds))


def lu_ui_fill_status_text(corp):
    # Puts each op attendee's status/ETA words in attendee['statusText'] (the one field the Squads
    # rows read), from lu_ui_pilot_eta; an attendee from an older server is left as it is.
    for op in ((corp or {}).get('ops') or {}).get('ops') or []:
        for attendee in op.get('attendees') or []:
            if isinstance(attendee, dict) and attendee.get('eta'):
                text = lu_ui_pilot_eta(op, attendee)[1]
                presence = attendee.get('presence') or {}
                if presence.get('text'):
                    text = '%s %s %s' % (presence['text'], MIDDOT, text)  # presence first: a long line is clipped at its end
                attendee['statusText'] = text
    return corp


def lu_ui_miner_lines(member, op_names=None):
    # The owner's lines: center; the status (what it does or why it is idle); then, only when the miner
    # has a settled window, system - kind - site and ore - last window (a miner with none shows no dashes).
    member = member or {}
    last = (member.get('idle') or {}).get('lastWindow') or {}
    base = member.get('base') or {}
    center = base.get('stationName') or '-'
    lines = ['%s - %s' % (member.get('name') or '?', center), lu_ui_miner_status(member, op_names)[1]]
    if last.get('systemName') or last.get('siteName') or last.get('ore'):
        kind = {'belt': 'belt', 'anomaly': 'ore anomaly'}.get(last.get('siteKind')) or '-'
        seconds = last.get('endedSecondsAgo')
        lines.append('%s - %s - %s' % (last.get('systemName') or '-', kind, last.get('siteName') or '-'))
        lines.append('Ore %s - %s' % (lu_ui_ore_text(last.get('ore')), corp_ago(seconds) if seconds is not None else '-'))
    return lines


def lu_ui_miner_groups(corp):
    # The miners (careerRole 'miner'), grouped by the system of their last
    # window; a miner with no mining window yet is grouped last.
    groups = []
    by_key = {}
    op_names = corp_op_names(corp)
    for member in (corp or {}).get('members') or []:
        if not isinstance(member, dict) or member.get('careerRole') != 'miner':
            continue
        last = (member.get('idle') or {}).get('lastWindow') or {}
        mining = last.get('activity') == 'mining' and (last.get('systemID') or last.get('systemName'))
        key = ('system', last.get('systemID') or last.get('systemName')) if mining else ('none',)
        group = by_key.get(key)
        if group is None:
            group = {'system': last.get('systemName') if mining else None, 'members': []}
            by_key[key] = group
            groups.append(group)
        group['members'].append(member)
    groups.sort(key=lambda group: (group['system'] is None, (group['system'] or '').lower()))
    out = []
    for group in groups:
        if group['system'] is None:
            title = 'Mining: no system yet (%s)' % plural(len(group['members']), 'miner')
        else:
            title = 'Mining: %s (%s)' % (group['system'], plural(len(group['members']), 'miner'))
        out.append({'title': title, 'key': 'miners:%s' % (group['system'] or ''),
                    'members': [{'name': member.get('name') or '?',
                                 'code': lu_ui_miner_status(member, op_names)[0],
                                 'tone': lu_ui_miner_status(member, op_names)[2],
                                 'lines': lu_ui_miner_lines(member, op_names)}
                                for member in group['members']]})
    return out


# The generic card block every P4 page uses to wrap its rows: a titled card whose child
# blocks render into its body (layouts/centers.main.json, layouts/settings.<topic>.json).
def lu_ui_page_card_builder(env):
    def draw_card(window, parent, block, scope, context):
        functions = context['functions']
        title = None
        if block.get('title'):
            title = lu_ui_template(block.get('title'), scope, functions)
        badge = None
        if block.get('badge') is not None:
            badge = (lu_ui_template(block.get('badge'), scope, functions), block.get('badge_tone'))
        body = env['card'](parent, title, badge=badge)
        lu_ui_render(block.get('blocks') or [], body, scope, context)
    return draw_card


def lu_ui_centers_components(env):
    def draw_center_distribution(window, parent, block, scope, context):
        C = env['C']
        distribution = scope.get('distribution') or {}
        line = env['row'](parent, 24)
        env['text'](line, '<b>%s</b>' % escape('Pilot distribution'), align=C.TOLEFT, padTop=4)
        env['switch'](line, bool(distribution.get('even')),
                      lambda on: window.CenterCall('SetCenterDistribution', {'mode': 'even' if on else 'auto'}),
                      enabled=scope.get('ceo'))
        env['text'](parent, dim(distribution.get('hint') or ''), align=C.TOTOP)

    def draw_center_row(window, parent, block, scope, context):
        C = env['C']
        c = env['container']
        r = env['row']
        s = env['stack']
        p = env['pin']
        A = env['actions']
        h = env['chip']
        call = window.CenterCall
        entry = scope.get('entry') or {}
        corp = scope.get('corp') or {}
        ceo = scope.get('ceo')
        index = scope.get('index') or 0
        callID = entry['callID']
        box = s(parent, padTop=10 if index else 0)
        head = r(box, 28, padTop=6)
        if corp.get('isCEO') and not entry['isHQ']:
            A(head, [dict(label='Decommission' if not entry['decommissioned'] else 'Bring back', func=call,
                          args=('SetCenter', {'stationID': callID,
                                              'decommissioned': not entry['decommissioned']}), enabled=ceo),
                     dict(label='Remove', func=call, args=('RemoveCenter', {'stationID': callID}),
                          danger=True, enabled=ceo)])
        if entry['isHQ']:
            p(head, lambda holder: h(holder, 'HQ', tone='accent', align=C.CENTERLEFT), padRight=8)
        if entry['isStructure']:
            p(head, lambda holder: h(holder, 'Structure', align=C.CENTERLEFT), padRight=8)
        env['text'](head, '<b>%s</b>' % escape(entry['name']), env['font'], align=C.TOLEFT, padTop=4, padRight=8)
        env['text'](head, '%s %s' % (dim(escape(entry['system'])), colored(entry['securityColour'], entry['securityText'])),
                    align=C.TOLEFT, padTop=5)
        if entry['status']:
            env['text'](box, colored(env['tone_hex'](entry['status'][1]), escape(entry['status'][0])), align=C.TOTOP)
        if entry['fuelDays'] is not None:
            fuel = corp_center_fuel(entry['fuelDays'])
            env['text'](box, colored(WARN, fuel[0]) if fuel[1] else dim(fuel[0]), align=C.TOTOP)
        for start in (0, 3, 6):
            line = r(box, 22, padTop=6)
            for key, label, on in entry['roles'][start:start + 3]:
                click = (lambda key=key: call('SetCenter', {
                    'stationID': callID, 'roles': corp_center_roles_after(entry['center'], key)})) if ceo else None
                p(line, lambda holder, label=label, on=on, click=click: h(
                    holder, label, on=on, height=22, align=C.CENTERLEFT, on_click=click), padRight=4)
        line = r(box, 28, padTop=6)
        field = c(parent=line, align=C.TOLEFT, width=150, state=C.UI_PICKCHILDREN)
        env['text'](field, faint('Radius'), align=C.TOLEFT, padTop=6)
        window.N(field, entry['radius'], lambda value: call('SetCenter', {'stationID': callID,
                                                                          'radius': value}),
                 maxValue=5, width=44, unit='jumps', enabled=ceo, align=C.TORIGHT)
        if entry['showGuards']:
            field = c(parent=line, align=C.TOLEFT, width=110, padLeft=10, state=C.UI_PICKCHILDREN)
            env['text'](field, faint('Guards'), align=C.TOLEFT, padTop=6)
            window.N(field, entry['guards'], lambda value: call('SetCenter', {'stationID': callID,
                                                                              'guards': value}),
                     maxValue=20, width=60, unit='', enabled=ceo, align=C.TORIGHT)
        env['text'](line, dim(escape(entry['pilots'])), align=C.TOALL, padLeft=14, padTop=6, maxLines=1)
        # (a) Refining is a center role for reprocessing routing, not a pilot career: it has
        # no pilot distribution, so its minimum field never shows among the boxes.
        given = entry['given']
        fields = []
        for item in given.get('fields') or []:
            if item and item[0] != 'refining':
                fields.append(item)
        # (c) The boxes sit in one collapsible field per center, closed by default.
        if fields:
            open_key = 'center:%s' % (entry['center'].get('key') or callID)
            is_open = open_key in (window.controller.center_open or set())
            head_line = env['Clickable'](parent=box, align=C.TOTOP, height=22, hoverColor=env['raise_rgba'],
                                         onClick=lambda: window.controller.toggle_center(open_key))
            env['text'](head_line, '%s <b>%s</b>' % (colored(CORP_ACCENT, '-' if is_open else '+'),
                                                     escape('Distribution')), align=C.TOLEFT, padTop=3)
            if is_open:
                # Below the large size a long hint needs a second line, so the row is taller.
                wrap = window.controller.size_class != 'large'
                height, lines, drop = (38, 2, 13) if wrap else (24, 1, 6)
                for role, label, hint in fields:
                    line = r(box, height, padTop=2)
                    # Owner 22 Dec: 220 clears the longest role label, 60 shows 999.
                    field = c(parent=line, align=C.TOLEFT, width=220, state=C.UI_PICKCHILDREN)
                    env['text'](field, faint(label), align=C.TOLEFT, padTop=drop)
                    window.N(field, (given.get('minimums') or {}).get(role, 0),
                             lambda value, role=role: call('SetCenterDistribution', {
                                 'stationID': callID, 'role': role, 'minimum': value}),
                             maxValue=999, width=60, unit='', enabled=ceo, align=C.TORIGHT)
                    env['text'](line, dim(hint), align=C.TOALL, padLeft=14, padTop=4 if wrap else 6, maxLines=lines)
        if entry['work']:
            env['text'](box, dim(escape(entry['work'])), align=C.TOTOP, padTop=2, maxLines=1)
        if entry['showGuards']:
            env['text'](box, faint(CORP_CENTER_GUARDS_HINT), align=C.TOTOP, padTop=2)
        for value in entry['notes'] + (given.get('ignored') or []):
            env['text'](box, dim(escape(value)), align=C.TOTOP, padTop=2, maxLines=1)

    def draw_center_add(window, parent, block, scope, context):
        C = env['C']
        options = scope.get('options') or []
        corp = scope.get('corp') or {}
        ceo = scope.get('ceo')
        if not (options and corp.get('isCEO')):
            return
        line = env['row'](parent, 30, padTop=10)
        choice = window.controller.center_choice
        values = [value for _, value in options]
        if choice not in values:
            choice = options[0][1]
        env['button'](line, 'Add center', window.controller.add_center, args=(choice,), enabled=ceo,
                      align=C.TORIGHT, padRight=0)
        window.K(line, options, choice, window.controller.choose_center, width=300, enabled=ceo, padRight=8)

    def draw_center_floors(window, parent, block, scope, context):
        C = env['C']
        tables = scope.get('floors') or []
        if not tables:
            return
        corp = scope.get('corp') or {}
        ceo = scope.get('ceo')
        body = env['card'](parent, 'Security floors')
        env['text'](body, dim(CORP_FLOOR_HELP), align=C.TOTOP)
        for table in tables:
            env['text'](body, env['caps'](table['title']), align=C.TOTOP, padTop=10)
            for hull, label, value in table['rows']:
                line = env['row'](body, 28)
                env['line_under'](line)
                if not corp.get('isCEO'):
                    env['text'](line, '<b>%s</b>' % corp_security_text(value), align=C.TORIGHT,
                                padTop=6, padRight=8)
                else:
                    window.K(line, CORP_FLOOR_CHOICES, value,
                             lambda number, kind=table['kind'], hull=hull: window.CenterCall(
                                 'SetSecurityFloor', {'kind': kind, 'hullClass': hull, 'floor': number}),
                             width=90, enabled=ceo, align=C.TORIGHT)
                env['text'](line, escape(label), align=C.TOALL, padTop=6, padLeft=4, maxLines=1)

    def draw_center_ranges(window, parent, block, scope, context):
        corp = scope.get('corp') or {}
        ceo = scope.get('ceo')
        for title, call, rows in (('Explorers', 'SetExploreRange', scope.get('explore') or []),
                                  ('Combat missions', 'SetCombatMissions', scope.get('missions') or [])):
            if not rows:
                continue
            body = env['card'](parent, title)
            for entry in rows:
                field = window.S(body, entry['title'], entry['what'], height=42)
                window.N(field, entry['value'],
                         lambda value, key=entry['key'], call=call: window.CenterCall(call, {key: value}),
                         minValue=entry['min'], maxValue=entry['max'], width=60,
                         unit=entry['unit'], enabled=ceo)
                env['text'](body, faint(escape(entry['hint'])), align=env['C'].TOTOP, padLeft=4)

    def draw_center_waiting(window, parent, block, scope, context):
        groups = scope.get('waiting') or []
        if not groups:
            return
        body = env['card'](parent, 'Pilots waiting', badge=(str(len(groups)), 'bad'))
        for entry in groups:
            env['text'](body, colored(WARN, '<b>%s</b>' % escape(entry['name'])),
                        align=env['C'].TOTOP, padTop=4)
            env['text'](body, dim(escape(entry['reason'])), align=env['C'].TOTOP)

    def draw_center_proposals(window, parent, block, scope, context):
        C = env['C']
        proposals = scope.get('proposals') or []
        if not proposals:
            return
        corp = scope.get('corp') or {}
        ceo = scope.get('ceo')
        body = env['card'](parent, 'Proposals', badge=(str(len(proposals)), None))
        for entry in proposals:
            env['text'](body, '<b>%s</b>' % escape(entry['title']), align=C.TOTOP, padTop=4)
            env['text'](body, dim(escape(entry['sub'])), align=C.TOTOP)
            if corp.get('isCEO') and entry['id']:
                env['link'](env['row'](body, 20, padTop=2), 'Dismiss',
                            (lambda key=entry['id']: window.CenterCall('DismissProposal', {'id': key}))
                            if ceo else None)

    def draw_center_member_note(window, parent, block, scope, context):
        env['text'](parent, faint('Only the CEO can change these.'), align=env['C'].TOTOP)

    def draw_center_shortfall(window, parent, block, scope, context):
        # Owner 7 Dec: one line per center below its minimum, from the server's counts:
        # "short 3: 2 hull too small for this sec, 1 out of range, 0 held/on op".
        # A builder center has no hull or range reason: it carries {have, want}
        # and the line says how many builders it has and how many it wants.
        short = (scope.get('entry') or {}).get('shortfall')
        if not isinstance(short, dict) or not short.get('short'):
            return
        builders = short.get('builders') if isinstance(short.get('builders'), dict) else {}
        have = int(builders.get('have') or 0)
        want = int(builders.get('want') or 0)
        builderShort = max(want - have, 0)
        parts = []
        if int(short.get('short') or 0) - builderShort > 0:
            parts += ['%d hull too small for this sec' % int(short.get('hull') or 0),
                      '%d out of range' % int(short.get('range') or 0),
                      '%d held/on op' % int(short.get('held') or 0)]
        if builderShort:
            parts.append('only %d builder%s; wants %d' % (have, '' if have == 1 else 's', want))
        if not parts:
            return
        value = 'short %d: %s' % (int(short.get('short') or 0), ', '.join(parts))
        env['text'](parent, dim(escape(value)), align=env['C'].TOTOP, padTop=2, maxLines=1)

    return {
        'card': lu_ui_page_card_builder(env),
        'center_distribution': draw_center_distribution,
        'center_row': draw_center_row,
        'center_add': draw_center_add,
        'center_floors': draw_center_floors,
        'center_ranges': draw_center_ranges,
        'center_waiting': draw_center_waiting,
        'center_proposals': draw_center_proposals,
        'center_member_note': draw_center_member_note,
        'center_shortfall': draw_center_shortfall,
    }


def lu_ui_copying_components(env):
    def draw_copy_row(window, parent, entry, scope):
        # One blueprint original's line: what it holds and has coming, the goal field (the
        # same fixed-width label+number pattern as the Centers radius field, so the edit box
        # is really drawn), and the hint under it.
        C = env['C']
        c = env['container']
        r = env['row']
        holder = env['stack'](parent, padTop=10)
        head = r(holder, 22)
        env['text'](head, '<b>%s</b>' % escape(entry.get('name') or 'Blueprint'), align=C.TOLEFT, padTop=3,
                    padRight=8, maxLines=1)
        env['text'](head, dim(escape(entry.get('state') or '')), align=C.TORIGHT, padTop=4)
        env['text'](holder, faint(escape('ME %s  TE %s - %s here' % (
            corp_count(entry.get('me')), corp_count(entry.get('te')),
            plural(int(entry.get('originals') or 0), 'original')))), align=C.TOTOP)
        line = r(holder, 30)
        env['text'](line, 'Copies %s   Coming %s' % (corp_count(entry.get('copies')),
                                                     corp_count(entry.get('coming'))),
                    align=C.CENTERLEFT, padTop=6)
        # Owner 14 Dec: the number box is wide enough to read, and the 'Goal' label sits right
        # beside it (the field is only as wide as label + box + unit).
        field = c(parent=line, align=C.TORIGHT, width=168, height=30, state=C.UI_PICKCHILDREN)
        env['text'](field, faint('Goal'), align=C.TOLEFT, padTop=6, width=36)
        window.N(field, corp_copy_goal_value(entry), lambda value, entry=entry: window.o.start_call('CorpCall', {
            'method': 'SetCopyGoal', 'payload': {'stationID': entry.get('stationID'),
                                                 'blueprintTypeID': entry.get('blueprintTypeID'), 'goal': value}}),
                 minValue=0, maxValue=1000, width=72, unit='copies',
                 enabled=scope.get('ceo') and entry.get('copyable'), align=C.TORIGHT)
        env['text'](holder, faint('copies to keep at this center; 0 keeps none beyond what builds need'
                                  if entry.get('copyable') else 'cannot be copied'), align=C.TOTOP, padTop=2)

    def draw_copy_center(window, parent, block, scope, context):
        # Owner 7 Dec: each research center is one collapsible list, closed by default
        # (the Centers page's distribution field pattern).
        C = env['C']
        center = scope.get('center') or {}
        body = env['card'](parent)
        key = 'copy:%s' % (center.get('stationID') or center.get('title') or '')
        is_open = key in (window.controller.copying_open or set())
        head_line = env['Clickable'](parent=body, align=C.TOTOP, height=24,
                                     hoverColor=env['raise_rgba'],
                                     onClick=lambda: window.controller.toggle_copying(key))
        env['text'](head_line, '%s %s' % (colored(CORP_ACCENT, '-' if is_open else '+'),
                                          env['caps'](center.get('title') or '')),
                    align=C.TOLEFT, padTop=4)
        if is_open:
            for entry in center.get('rows') or []:
                draw_copy_row(window, body, entry, scope)

    def draw_copy_note(window, parent, block, scope, context):
        C = env['C']
        env['text'](parent, faint(escape('Copy jobs go to industrialists through the work queue; a job nobody '
                                         'can take shows why on the Orders tab. A copy already installed finishes '
                                         'even if you lower the goal.')), align=C.TOTOP, padTop=6)
        if not scope.get('isCEO'):
            env['text'](parent, faint('Only the CEO can set copy goals.'), align=C.TOTOP, padTop=4)

    return {
        'copy_center': draw_copy_center,
        'copy_note': draw_copy_note,
    }


def lu_ui_settings_components(env):
    # The Settings page's blocks (layouts/settings.<topic>.json): the topic list on the left,
    # the card of setting rows, each row's editor, and the wallet topic's surplus-sales card.
    # The drawing is the page's own code moved here so corpWindow.py keeps its tripwire
    # headroom (P4); every call is the one the page made, so the page looks unchanged.
    C = env.get('C')
    c = env.get('container')
    t = env.get('text')

    def setting_cells(window, line, title, now, what, what_hint=None):
        # Three cells: the setting, its value now, and what it does (the last only at large,
        # the size where the sidebar leaves room for it). The returned cell is where an open
        # editor draws.
        small = window.size_class != 'large'
        cell = c(parent=line, align=C.TOLEFT, width=150 if small else 190, padLeft=4,
                 state=C.UI_PICKCHILDREN)
        t(cell, title, align=C.CENTERLEFT, maxLines=1)
        cell = c(parent=line, align=C.TOLEFT, width=170 if small else 200, padLeft=8,
                 state=C.UI_PICKCHILDREN)
        if now is not None:
            t(cell, now, align=C.CENTERLEFT, maxLines=1)
        if what is not None and not small:
            holder = c(parent=line, align=C.TOALL, padLeft=8, clipChildren=True, state=C.UI_NORMAL)
            holder.hint = what_hint
            t(holder, what, align=C.CENTERLEFT, maxLines=1)
        return cell

    def setting_editor(window, parent, corp, key):
        plans = corp.get('plans') or {}
        ceo = window.Ceo(corp)

        def call(method, payload):
            window.controller.start_call('CorpCall', {'method': method, 'payload': payload})

        if key == 'spares':
            window.N(parent, (plans.get('stockpile') or {}).get('spares'),
                     lambda value: call('SetStockpileSpares', {'spares': value}), maxValue=20, width=60,
                     unit='hulls', enabled=ceo)
        elif key == 'piWeeks':
            window.N(parent, (plans.get('pi') or {}).get('weeks'),
                     lambda value: call('SetPiSurplusWeeks', {'weeks': value}), maxValue=8, width=60,
                     unit='weeks', enabled=ceo)
        elif key == 'wage':
            window.N(parent, (plans.get('wage') or {}).get('perJob'),
                     lambda value: call('SetJobWage', {'perJob': value}), maxValue=100000000, enabled=ceo)
        elif key == 'spendingReserve':
            window.N(parent, (corp.get('treasury') or {}).get('automaticSpendingReserve'),
                     lambda value: call('SetAutomaticSpendingReserve', {'amount': value}),
                     maxValue=10 ** 13, width=150, enabled=ceo)
        elif key == 'floor':
            window.N(parent, (plans.get('funding') or {}).get('floor'),
                     lambda value: call('SetWalletFloor', {'floor': value}),
                     maxValue=2 ** 53 - 1, width=150, enabled=ceo)
        elif key.startswith('wallet:'):
            wallets = (plans.get('walletLayout') or {}).get('layout') or {}
            role = key.split(':', 1)[1]
            window.K(parent, [('Master wallet' if number == 1 else 'Division %d' % number, 999 + number)
                              for number in range(1, 8)],
                     wallets.get(role),
                     lambda value: call('SetWalletLayout', {'layout': dict(wallets, **{role: value})}),
                     width=120, enabled=ceo, align=C.CENTERLEFT)
        elif key == 'notices':
            env['switch'](parent, bool((plans.get('blockedNotices') or {}).get('on')),
                          lambda value: call('SetBlockedNotices', {'on': value}), enabled=ceo,
                          align=C.CENTERLEFT)
        elif key == 'fund':
            options = [('Division %d%s' % (number, ' (master wallet)' if number == 1 else ''), number)
                       for number in range(1, 8)]
            window.Picker(parent, options, (plans.get('blueprintFund') or {}).get('division'),
                          lambda value: call('SetBlueprintFundDivision', {'division': value}), width=120,
                          enabled=ceo, align=C.CENTERLEFT)
        elif key == 'reserve':
            window.N(parent, (plans.get('funding') or {}).get('reservePercent'),
                     lambda value: call('SetStockReserve', {'percent': value}), maxValue=100, width=60,
                     unit='%', enabled=ceo)
        elif key == 'stance':
            window.K(parent, [(name.capitalize(), name) for name in ('cautious', 'steady', 'aggressive')],
                     (plans.get('funding') or {}).get('stance'),
                     lambda value: call('SetMarketStance', {'stance': value}), width=120, enabled=ceo,
                     align=C.CENTERLEFT)
        elif key == 'haulRoutes':
            window.K(parent, [('Safer', 'safer'), ('Shorter', 'shorter')],
                     (plans.get('haulRoutes') or {}).get('style'),
                     lambda value: call('SetHaulRoutes', {'style': value}), width=120, enabled=ceo,
                     align=C.CENTERLEFT)
        elif key == 'buying':
            buying = plans.get('shipBuying') or {}
            env['switch'](parent, bool(buying.get('enabled')), lambda value: None, enabled=False,
                          align=C.CENTERLEFT)
        elif key.startswith('division:'):
            layout = plans.get('divisions') or {}
            role = key.split(':', 1)[1]
            options = [('Division %d' % number, number) for number in range(1, 8)]
            if role == 'trade':
                options.insert(0, ('Off', 0))

            def pick(value):
                call('SetDivisionLayout', {'layout': dict(layout, **{role: value})})

            window.K(parent, options, layout.get(role), pick, width=120, enabled=ceo, align=C.CENTERLEFT)

    def draw_settings_side(window, parent, block, scope, context):
        # The topic list: one clickable line per topic, the open one highlighted and bold.
        o = window.controller
        topic = o.settings_topic
        side = c(parent=parent, align=C.TOLEFT, width=200 if window.size_class == 'large' else 160,
                 padRight=14, state=C.UI_PICKCHILDREN)
        box = c(parent=side, align=C.TOALL, bgColor=CORP_CARD_RGBA, state=C.UI_PICKCHILDREN)
        env['frame'](parent=box, color=CORP_LINE_RGBA, state=C.UI_DISABLED)
        listing = c(parent=box, align=C.TOALL, padding=(6, 6, 6, 6), state=C.UI_PICKCHILDREN)
        for key, label in CORP_SETTINGS_TOPICS:
            on = key == topic
            entry = env['Clickable'](parent=listing, align=C.TOTOP, height=32,
                                     bgColor=i(ACCENT_RGBA, 0.12) if on else (0.0, 0.0, 0.0, 0.0),
                                     hoverColor=RA, onClick=lambda key=key: o.set_settings_topic(key))
            if on:
                c(parent=entry, align=C.TOLEFT, width=2, bgColor=ACCENT_RGBA, state=C.UI_DISABLED)
            t(entry, ('<b>%s</b>' % e(label)) if on else d(e(label)), align=C.CENTERLEFT, left=10)
        t(listing, f('Each topic is one short page.'), align=C.TOBOTTOM, padLeft=10, padBottom=8)

    def draw_settings_head(window, parent, block, scope, context):
        head = env['row'](parent, 22)
        env['line_under'](head)
        setting_cells(window, head, env['caps']('Setting'), env['caps']('Now'), env['caps']('What it does'))

    def draw_settings_empty(window, parent, block, scope, context):
        t(parent, d('These settings are not running on this server.'), align=C.TOTOP)

    def draw_settings_member_note(window, parent, block, scope, context):
        t(parent, f('Only the CEO can change these.'), align=C.TOTOP, padTop=8)

    def draw_settings_row(window, parent, block, scope, context):
        o = window.controller
        corp = scope.get('corp') or {}
        entry = scope.get('entry') or {}
        key = entry['key']
        is_ceo = bool(corp.get('isCEO'))
        editing = o.setting_edit == key and is_ceo
        line = env['row'](parent, 36)
        env['line_under'](line)
        right = c(parent=line, align=C.TORIGHT, width=60, state=C.UI_PICKCHILDREN)
        if editing:
            env['link'](right, 'Done', lambda: o.set_setting_edit(None), align=C.TORIGHT)
        elif entry.get('edit') and is_ceo:
            if key == 'tax':
                env['link'](right, 'Edit', o.open_corp_panel, align=C.TORIGHT)
            else:
                env['link'](right, 'Edit', lambda: o.set_setting_edit(key), align=C.TORIGHT)
        if entry.get('hint'):
            mark = c(parent=line, align=C.TORIGHT, width=18, state=C.UI_NORMAL)
            mark.hint = entry['hint']
            t(mark, f('<b>?</b>'), align=C.CENTER)
        what = entry.get('what') or ''
        cell = setting_cells(window, line, e(entry['title']),
                             None if editing else '<b>%s</b>' % e(entry['now']),
                             None if editing else d(e(what)), e(what))
        if editing:
            cell.width = 320
            setting_editor(window, cell, corp, key)

    def draw_settings_floor_sales(window, parent, block, scope, context):
        # The wallet topic's surplus-sales card: the listing line under the settings card,
        # drawn only when the server sent blocked lines or a sale (the retired FloorSales method).
        corp = scope.get('corp') or {}
        funding = (corp.get('plans') or {}).get('funding') or {}
        if not funding.get('blocked') and not funding.get('sales'):
            return
        body = env['card'](parent, 'Surplus sales')
        for line in funding.get('blocked') or []:
            t(body, m(WARN, e(line.get('text') or '')), align=C.TOTOP, padTop=4)
        for sale in funding.get('sales') or []:
            what = ', '.join('%s x %s' % (F(line.get('quantity')), e(line.get('name') or ''))
                             for line in sale.get('lines') or [])
            # A given-up payment (unpaid) says so instead of a plain 0 ISK.
            worth = e(sale.get('note') or 'unpaid') if sale.get('unpaid') else '%s ISK' % F(sale.get('value'))
            t(body, '<b>%s</b>  %s  %s' % (worth, what,
                                           f(corp_ago(sale.get('secondsAgo')))), align=C.TOTOP, padTop=4)

    return {
        'card': lu_ui_page_card_builder(env),
        'settings_side': draw_settings_side,
        'settings_head': draw_settings_head,
        'settings_row': draw_settings_row,
        'settings_empty': draw_settings_empty,
        'settings_member_note': draw_settings_member_note,
        'settings_floor_sales': draw_settings_floor_sales,
    }


def lu_ui_ladders_components(env):
    # The Ladders page's blocks (layouts/ladders.main.json): the help button bar, the ladder
    # picker on the left, and the right side's help, setup problems, All view or one ladder's
    # steps. Drawing moved here from corpWindow.py (P4) call for call, so the page looks
    # unchanged; the layout decides which blocks draw and in which order.
    C = env.get('C')
    c = env.get('container')
    t = env.get('text')
    r = env.get('row')

    def problem_line(window, parent, item, tone, fix_link=True):
        o = window.controller
        line = r(parent, 22, padTop=4)
        env['pin'](line, lambda holder: env['chip'](holder, e(item['chip']), tone=tone, height=16,
                                                    align=C.CENTERLEFT), padRight=8)
        target = item['target']
        if target and fix_link:
            env['link'](line, 'Fix', lambda: o.set_ladder_view(target), align=C.TORIGHT)
        t(line, e(item['text']), align=C.TOALL, padTop=2, maxLines=1)
        opens_step = bool(target) and target[1] is not None and target[0] != 'all'
        if not opens_step and item['fix']:
            t(parent, d(e(item['fix'])), align=C.TOTOP, padLeft=4)

    def step_body(window, parent, data, corp):
        body = env['stack'](parent, padTop=2, padBottom=4, bgColor=C2)
        env['frame'](parent=body, color=CORP_LINE_RGBA, state=C.UI_DISABLED)
        body = env['stack'](body, padding=(12, 8, 12, 8))
        if data['plan']:
            skills = q(data['skills'], 'skill') if data['skills'] else m(WARN, 'empty plan')
            t(body, '<b>Plan</b>  %s' % d('%s %s %s' % (e(data['plan']), MIDDOT, skills)), align=C.TOTOP)
        else:
            t(body, '<b>Plan</b>  ' + m(WARN, 'none saved'), align=C.TOTOP)
        for fit in data['fits']:
            if fit['fit']:
                name = e(fit['fit'])
                if fit['inherited']:
                    name = 'keeps %s' % name
            else:
                name = m(BAD, 'no fit')
            shown = '%s %s %s' % (e(fit['hull']), MIDDOT, name) if fit['hull'] else name
            t(body, '<b>Fit</b>  %s' % d(shown), align=C.TOTOP, padTop=4)
            if fit['holds']:
                t(body, f(e(fit['holds'])), align=C.TOTOP, padLeft=12)
            if fit.get('mines'):
                t(body, f(e(fit['mines'])), align=C.TOTOP, padLeft=12)
            if fit['closed']:
                t(body, m(BAD, e(fit['closed'])), align=C.TOTOP, padLeft=12)
                if fit['closedFix']:
                    t(body, d(e(fit['closedFix'])), align=C.TOTOP, padLeft=12)
        names = data['here']
        if names:
            t(body, '<b>Flying it</b>  %s' % d(', '.join(e(name) for name in names[:8])
                                                + (' and %d more' % (len(names) - 8) if len(names) > 8 else '')),
              align=C.TOTOP, padTop=4)
        elif data['fits']:
            t(body, '<b>Flying it</b>  ' + d('nobody yet'), align=C.TOTOP, padTop=4)
        if data['advice']:
            t(body, '<b>Needs</b>', align=C.TOTOP, padTop=10)
        for entry in data['advice']:
            t(body, m(BAD, e(entry['message'])), align=C.TOTOP, padTop=4)
            if entry['fix']:
                t(body, d(e(entry['fix'])), align=C.TOTOP, padTop=1)
        if data['advice'] and not corp.get('isCEO'):
            t(body, f('Only the CEO can fix these.'), align=C.TOTOP, padTop=8)
        elif not data['advice']:
            t(body, d('Nothing stuck on this step.'), align=C.TOTOP, padTop=10)

    def draw_ladders_body(window, parent, block, scope, context):
        body = c(parent=parent, align=C.TOALL, state=C.UI_PICKCHILDREN)
        lu_ui_render(block.get('blocks') or [], body, scope, context)

    def draw_ladders_bar(window, parent, block, scope, context):
        o = window.controller
        helping = scope.get('helping')
        line = r(parent, 30, padBottom=8)
        env['actions'](line, [dict(label='Back to ladders' if helping else '? How ladders work',
                                   func=o.set_ladder_view, args=(None if helping else 'help',))])
        all_plans = (scope.get('setup') or {}).get('allPlans') or []
        if all_plans:
            shown = ', '.join('All %s %s %s' % (entry.get('step'), MIDDOT,
                                                q(int(entry.get('skills') or 0), 'skill'))
                              for entry in all_plans)
            t(line, f(shown + ', every member'), align=C.TOLEFT, padTop=6, maxLines=1)
        else:
            t(line, m(WARN, 'No [Auto Corp] All 1 plan.'), align=C.TOLEFT, padTop=6, maxLines=1)

    def draw_ladders_left(window, parent, block, scope, context):
        left = window.O('left', parent=parent, align=C.TOLEFT,
                        width=CORP_LADDER_LABEL + (66 if window.size_class == 'large' else 20))
        lu_ui_render(block.get('blocks') or [], left, scope, context)

    def draw_ladders_right(window, parent, block, scope, context):
        right = window.O('right', parent=parent, align=C.TOALL, padLeft=14)
        lu_ui_render(block.get('blocks') or [], right, scope, context)

    def draw_ladders_pick(window, parent, block, scope, context):
        o = window.controller
        pick = scope.get('pick') or {}
        key = pick.get('key')
        title = pick.get('title')
        note = pick.get('note') or ''
        sub = pick.get('sub')
        role = pick.get('role')
        on = key == scope.get('view_key')
        line = env['Clickable'](parent=parent, align=C.TOTOP, height=40, padTop=2,
                                bgColor=i(ACCENT_RGBA, 0.10) if on else C2, hoverColor=RA,
                                onClick=lambda: o.set_ladder_view((key, None)))
        env['frame'](parent=line, color=ACCENT_RGBA if on else CORP_LINE_RGBA, state=C.UI_DISABLED)
        inner = c(parent=line, align=C.TOALL, padding=(10 if not sub else 22, 4, 8, 3),
                  state=C.UI_DISABLED)
        top = c(parent=inner, align=C.TOTOP, height=18, state=C.UI_DISABLED)
        if pick.get('bad'):
            env['pin'](top, lambda holder: env['chip'](holder, str(pick.get('bad')), tone='bad', height=16,
                                                       align=C.CENTERLEFT), align=C.TORIGHT, padLeft=4)
        elif pick.get('soon'):
            env['pin'](top, lambda holder: env['chip'](holder, str(pick.get('soon')), tone='warn', height=16,
                                                       align=C.CENTERLEFT), align=C.TORIGHT, padLeft=4)
        if role and not sub:
            c(parent=top, align=C.CENTERLEFT, width=8, height=8, bgColor=env['career_rgba'](role),
              state=C.UI_DISABLED)
            t(top, '<b>%s</b>' % e(title), align=C.TOLEFT, padLeft=14, padTop=1, maxLines=1)
        elif sub:
            t(top, d('%s %s' % (CORP_SUB_MARK, e(title))), align=C.TOLEFT, padTop=1, maxLines=1)
        else:
            t(top, '<b>%s</b>' % e(title), align=C.TOLEFT, padTop=1, maxLines=1)
        if note:
            t(inner, f(e(note)), align=C.TOTOP, padTop=1, padLeft=14 if role and not sub else 0, maxLines=1)

    def draw_ladders_steps(window, parent, block, scope, context):
        o = window.controller
        corp = scope.get('corp') or {}
        entry = scope.get('entry') or {}
        open_step = scope.get('open_step')
        grid = scope.get('grid')
        body = env['card'](parent, entry['title'],
                           more=q(sum(1 for cell in entry['cells'] if cell), 'step'))
        quiet = not entry['inUse']
        for warning in entry.get('loose') or []:
            tone = BAD if warning.get('inUse', True) else WARN
            t(body, m(tone, e(warning.get('message') or '')), align=C.TOTOP, padTop=2)
            if warning.get('fix'):
                t(body, d(e(warning.get('fix'))), align=C.TOTOP, padTop=1)
        if not any(entry['cells']):
            t(body, f('No steps: save a plan or fit named [Auto Corp] %s 1.' % e(entry['title'])),
              align=C.TOTOP)
            return
        for cell in entry['cells']:
            if cell is None:
                continue
            step = cell['step']
            opened = open_step == step
            bad = cell['bad']
            line = env['Clickable'](parent=body, align=C.TOTOP, height=8 + 20 * len(cell['lines']), padTop=4,
                                    bgColor=i(CORP_BAD_RGBA, 0.07) if bad else C2, hoverColor=RA,
                                    onClick=lambda step=step, opened=opened: o.set_ladder_view(
                                        (entry['key'], None if opened else step)))
            env['frame'](parent=line,
                         color=ACCENT_RGBA if opened else (i(CORP_BAD_RGBA, 0.5) if bad else CORP_LINE_RGBA),
                         state=C.UI_DISABLED)
            inner = c(parent=line, align=C.TOALL, padding=(10, 4, 8, 3), state=C.UI_DISABLED)
            label = c(parent=inner, align=C.TOLEFT, width=54, state=C.UI_DISABLED)
            t(label, env['caps']('Step %d' % step), align=C.TOTOP, padTop=2)
            if bad:
                env['pin'](inner, lambda holder, bad=bad: env['chip'](holder, str(bad), tone='bad', height=16,
                                                                      align=C.CENTERLEFT), align=C.TORIGHT,
                           padLeft=4)
            elif cell['soon']:
                env['pin'](inner, lambda holder, cell=cell: env['chip'](holder, str(cell['soon']), tone='warn',
                                                                       height=16, align=C.CENTERLEFT),
                           align=C.TORIGHT, padLeft=4)
            if cell['here']:
                env['pin'](inner, lambda holder, cell=cell: env['chip'](holder, '%d here' % len(cell['here']),
                                                                       on=True, height=16,
                                                                       align=C.CENTERLEFT),
                           align=C.TORIGHT, padLeft=4)
            lines = c(parent=inner, align=C.TOALL, state=C.UI_DISABLED)
            for one in cell['lines']:
                shown = '<b>%s</b>  %s' % (e(one['hull']), f(e(one['detail'])))
                t(lines, f(shown) if quiet else shown, align=C.TOTOP, padTop=2, maxLines=1)
            if opened:
                data = corp_ladder_step_card(corp, entry['key'], step, grid)
                if data is not None:
                    step_body(window, body, data, corp)

    def draw_ladders_problems(window, parent, block, scope, context):
        corp = scope.get('corp') or {}
        grid = scope.get('grid') or {}
        problems = grid['problems']
        body = env['card'](parent, 'Setup problems',
                           badge=(str(len(problems)), 'bad') if problems else None,
                           border=i(CORP_BAD_RGBA, 0.4) if problems else CORP_LINE_RGBA)
        if not problems:
            t(body, d('No blockers in the occupations members fly.'), align=C.TOTOP)
        for item in problems:
            problem_line(window, body, item, 'bad')
        if problems:
            t(body, f('Fix opens the step with the full advice.'), align=C.TOTOP, padTop=8)
        if problems and not corp.get('isCEO'):
            t(body, f('Only the CEO can fix these.'), align=C.TOTOP, padTop=4)
        notes = grid['notes']
        if notes:
            t(body, f('Notes:'), align=C.TOTOP, padTop=10)
            for w in notes:
                t(body, f(e(w.get('message'))), align=C.TOTOP, padTop=2)
                if w.get('fix'):
                    t(body, f(e(w.get('fix'))), align=C.TOTOP, padTop=0, padLeft=12)
        if grid['later']:
            later = env['card'](parent, 'Not flown yet', padTop=0)
            for item in grid['later']:
                problem_line(window, later, item, 'warn')

    def pi_block(window, parent, setup):
        # The PI row (owner playtest 15 Dec, items 3/14): status, PI pilots with steps, last and next
        # pickup. Always drawn: an older server that sends no row still shows its PI line or says so.
        row = setup.get('piRow')
        if not isinstance(row, dict):
            line = setup.get('piLine')
            t(parent, m(WARN, e(line)) if line else d('PI: the server sent no PI row'), align=C.TOTOP, padTop=2)
            return
        first, second = corp_pi_row_lines(row, int(corp_time.time() * 1000))
        state = row.get('state')
        t(parent, m(WARN, e(first)) if state == 'blocked' else (d(e(first)) if state == 'none' else f(e(first))),
          align=C.TOTOP, padTop=2)
        if second:
            t(parent, d(e(second)), align=C.TOTOP, padTop=2)
        for trip in row.get('flying') or []:
            t(parent, d(e(trip)), align=C.TOTOP, padTop=2)
        for note in row.get('notes') or []:
            t(parent, d(e(note)), align=C.TOTOP, padTop=2)

    def draw_ladders_pi(window, parent, block, scope, context):
        setup = scope.get('setup') or {}
        row = setup.get('piRow') if isinstance(setup.get('piRow'), dict) else {}
        body = env['card'](parent, 'PI', more=corp_pi_pick(setup)['note'])
        pi_block(window, body, setup)
        t(body, f('PI is not a ladder of its own: every member trains the PI plans last at each step, '
                  'and a member who meets [Auto Corp] PI 1 is a PI pilot.'), align=C.TOTOP, padTop=8)

    def draw_ladders_all(window, parent, block, scope, context):
        setup = scope.get('setup') or {}
        grid = scope.get('grid') or {}
        body = env['card'](parent, 'All', more='every member')
        plans = setup.get('allPlans') or []
        if not plans:
            t(body, m(WARN, 'No [Auto Corp] All 1 plan.'), align=C.TOTOP)
            t(body, d('Every member trains the All plans; put the Magic 14 in them.'), align=C.TOTOP,
              padTop=1)
        for entry in plans:
            skills = int(entry.get('skills') or 0)
            count = q(skills, 'skill') if skills else m(WARN, 'empty plan')
            t(body, '<b>All %s</b>  %s' % (entry.get('step'), f('%s %s %s' % (
                e(entry.get('name')), MIDDOT, count))), align=C.TOTOP, padTop=2, maxLines=1)
        mine = [item for item in grid['problems'] if item['target'] and item['target'][0] == 'all']
        for item in mine:
            problem_line(window, body, item, 'bad', fix_link=False)
        t(body, '<b>PI</b>', align=C.TOTOP, padTop=10)
        pi_block(window, body, setup)

    def draw_ladders_help(window, parent, block, scope, context):
        setup = scope.get('setup') or {}
        body = env['card'](parent, 'Help')
        lines = [
            '<b>Ladders:</b> match occupation and step in Corporation skill plan and fit names.',
            '<b>Skill plans:</b> [Auto Corp] All N (everyone) and [Auto Corp] &lt;Occupation&gt; N. Add only new skills.',
            '<b>Fits:</b> [Auto Corp] &lt;Occupation&gt; N. Sets hull and race. Steps without a fit keep the prior one.',
            '<b>Haulers:</b> save several [Auto Corp] Hauler N fits with unique suffixes. Fits and holds show below.',
            '<b>Training order:</b> All 1, Occupation 1, All 2, Occupation 2, etc. Prerequisites first.',
            '<b>Labels:</b> pick a suffix, e.g. [Auto Corp] Miner 3 Covetor. Ignore case and extra spaces. Number from 1 without gaps.',
            '<b>Advance:</b> train through step N. Wait for the full corp fit. Members never buy hulls or modules.',
            '<b>Magic 14:</b> put these in All plans for ship pilots.',
        ]
        for index, line in enumerate(lines):
            t(body, line, align=C.TOTOP, padTop=6 if index else 0)
        t(body, '<b>Occupations:</b> what each ladder offers', align=C.TOTOP, padTop=10)
        words = setup.get('words') or []
        for entry in words:
            word = entry.get('word')
            text = CORP_LADDER_HELP.get(word)
            if not text:
                continue
            sub = bool(entry.get('of'))
            tail = ' (second ship)' if entry.get('secondShip') else (' (not flown yet)' if sub and not entry.get('inUse') else '')
            t(body, '<b>%s</b>  %s%s' % (e(word), f(e(text)), f(tail)), align=C.TOTOP, padTop=3,
              padLeft=16 if sub else 0)
        for word in ('PI', 'All'):
            t(body, '<b>%s</b>  %s' % (word, f(e(CORP_LADDER_HELP[word]))), align=C.TOTOP, padTop=3)
        t(body, f('Empty examples are created once. Deleted plans stay deleted.'), align=C.TOTOP,
          padTop=10)

    return {
        'card': lu_ui_page_card_builder(env),
        'ladders_body': draw_ladders_body,
        'ladders_bar': draw_ladders_bar,
        'ladders_left': draw_ladders_left,
        'ladders_right': draw_ladders_right,
        'ladders_pick': draw_ladders_pick,
        'ladders_steps': draw_ladders_steps,
        'ladders_problems': draw_ladders_problems,
        'ladders_all': draw_ladders_all,
        'ladders_pi': draw_ladders_pi,
        'ladders_help': draw_ladders_help,
    }


# ---------------------------------------------------------------------------
# P4 of the owner's UI framework request, second batch: the Recruitment and Overview
# pages drew from layouts/recruitment.main.json and layouts/overview.main.json. Their
# block components live here for the same reason as the Centers page's: corpWindow.py is
# under its growth tripwire, so the drawing moved into the kit. Each factory builds the
# kit-bound builders (window, parent, block, scope, context) as the kit's other page
# components do; page-specific helpers (corp_cap_text, corp_hire_warning, CORP_* colours)
# resolve as module globals when a component runs, because corpWindow.py joins after this
# file into the one client module.

def lu_ui_layout_columns(env):
    # One layout block that draws the page's two columns the way Columns() does: a share of
    # the width on the left (a single scroll on a narrower window) and the right column with
    # its gap. The nested 'left' and 'right' lists are checked by lu_ui_layout_problem(), so
    # a bad block inside either column falls back to the page's own code before drawing.
    def draw_columns(window, parent, block, scope, context):
        left, right = window.Columns(block.get('share', 0.55), top=parent)
        lu_ui_render(block.get('left') or [], left, scope, context)
        lu_ui_render(block.get('right') or [], right, scope, context)
    return draw_columns


def lu_ui_recruitment_components(env):
    # The Recruitment page's blocks: Applications, Join bonuses, Reputation and Campaigns,
    # each drawing one card of the page's own code, unchanged in look.
    def draw_applications(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        card = env['card']
        z = env['z']
        corp = scope['corp']
        recruitment = scope['recruitment']
        applications = recruitment.get('applications') or []
        cap = recruitment.get('cap') or {}
        ceo = scope['ceo']
        more = '~%s a day %s %d%% veterans' % (recruitment.get('applicationsPerDay'), MIDDOT,
                                              int(round((recruitment.get('veteranShare') or 0) * 100)))
        body = card(parent, 'Applications', more=more,
                    badge=('%d waiting' % len(applications), 'needs') if applications else None)
        pending = recruitment.get('pending')
        if pending:
            text(body, 'Taking in %s...' % e(pending.get('name')), align=C.TOTOP, padBottom=6)
        # A recruitment refusal no listed application shows: a bonus change, or one gone since.
        refused = window.o.refusal
        listed = set(application.get('applicationID') for application in applications)
        if refused and refused.get('method') in ('AcceptApplication', 'RejectApplication', 'SetJoinBonus') \
                and refused.get('applicationID') not in listed:
            text(body, m(BAD, e(refused.get('message'))), align=C.TOTOP, padBottom=6)
        if not applications:
            z(body, 'Nobody is waiting', 'Applications arrive every hour or so. Campaigns bring more.')
        for index, application in enumerate(applications):
            draw_application(window, body, corp, application, cap, ceo, padTop=8 if index else 0)
        if cap.get('full'):
            text(body, m(BAD, "The corporation is full: train the CEO's Corporation Management skills "
                                    "to take more in."), align=C.TOTOP, padTop=8)
        head, why = corp_cap_text(cap)
        text(body, '%s  %s' % (head, f(why)), align=C.TOTOP, padTop=10)
        history = recruitment.get('history') or []
        if history:
            recent = []
            for entry in history[:4]:
                outcome = entry.get('outcome')
                word = 'joined' if outcome == 'accepted' else outcome
                recent.append('%s %s %s' % (e(entry.get('name')), word, corp_ago(entry.get('secondsAgo'))))
            text(body, f('Rejecting does no harm. Recent: %s.' % '; '.join(recent)), align=C.TOTOP, padTop=4)
        else:
            text(body, f('Rejecting does no harm. Recent: nobody yet.'), align=C.TOTOP, padTop=4)

    def draw_application(window, parent, corp, application, cap, ceo, padTop=0):
        C = env['C']
        text = env['text']
        cont = env['container']
        stack = env['stack']
        row = env['row']
        pin = env['pin']
        chip = env['chip']
        career_tag = env['career_tag']
        career_rgba = env['career_rgba']
        Frame = env['Frame']
        font = env['font']
        actions_list = env['actions_list']
        role = application.get('careerRole')
        holder = stack(parent, padTop=padTop, bgColor=C2)
        Frame(parent=holder, color=CORP_LINE_RGBA, state=C.UI_DISABLED)
        cont(parent=holder, align=C.TOLEFT, width=3, bgColor=career_rgba(role), state=C.UI_DISABLED)
        body = stack(holder, padding=(12, 10, 12, 10))
        head = row(body, 20)
        text(head, f('expires in %s' % corp_duration(application.get('expiresInSeconds'))), align=C.TORIGHT,
             padTop=3)
        text(head, '<b>%s</b>' % e(application.get('name')), font, align=C.TOLEFT)
        veteran = application.get('tier') == 'veteran'
        pin(head, lambda holder: chip(holder, 'Veteran' if veteran else 'Rookie',
                                      tone='good' if veteran else None,
                                      height=17, align=C.CENTERLEFT), padLeft=8)
        career_tag(head, role, application.get('careerTitle') or role, padLeft=8)
        parts = [corp_sp(application.get('skillPoints'))]
        if application.get('flies'):
            parts.append('flies the %s' % e(application.get('flies')))
        if application.get('hull'):
            parts.append(m(GOOD, 'brings a %s' % e(application.get('hull'))))
        if application.get('starterHull'):
            parts.append('starter %s' % e(application.get('starterHull')))
        text(body, (' %s ' % MIDDOT).join(parts), align=C.TOTOP, padTop=4)
        ask = float(application.get('ask') or 0)
        offered = float(application.get('offered') or 0)
        meets = application.get('meetsAsk') or ask <= 0
        line = row(body, 18, padTop=8)
        text(line, d('Asks'), align=C.TOLEFT, width=62)
        text(line, '<b>%s ISK</b>' % F(ask) if ask > 0 else d('no bonus'), align=C.TOLEFT)
        line = row(body, 18)
        text(line, d('You offer'), align=C.TOLEFT, width=62)
        offer = '<b>%s ISK</b>' % F(offered)
        text(line, m(GOOD if meets else BAD, offer), align=C.TOLEFT, width=90)
        text(line, f('%s join bonus' % e(application.get('careerTitle') or role)), align=C.TOLEFT)
        if not corp.get('isCEO'):
            text(body, f('Only the CEO can accept or reject.'), align=C.TOTOP, padTop=8)
            return
        full = cap.get('full')
        # Hires are paid from a corp wallet division; one that cannot pay greys Accept out.
        short = corp_hire_warning(corp.get('recruitment'), application)
        # One red line: the kept refusal when there is one, else the wallet warning.
        refused = window.o.refused_for(application.get('applicationID'),
                                       ('AcceptApplication', 'RejectApplication'))
        if refused or short:
            text(body, m(BAD, e(refused.get('message')) if refused else short), align=C.TOTOP,
                 padTop=8)
        entries = []
        if not meets:
            entries.append(dict(label='Raise %s bonus to %s & accept' % (e(application.get('careerTitle')),
                                                                         F(ask)),
                                func=window.o.offer_and_accept, args=(application,),
                                enabled=ceo and not full and not short, primary=True, hint=short))
        entries.append(dict(label='Accept', func=window.o.accept, args=(application.get('applicationID'),),
                            enabled=ceo and meets and not full and not short, primary=meets,
                            hint=short or (None if meets else 'The offer is below the ask.')))
        entries.append(dict(label='Reject', func=window.o.reject, args=(application.get('applicationID'),),
                            enabled=ceo, ghost=True))
        actions_list(body, entries, padTop=10)

    def draw_bonus(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        cont = env['container']
        row = env['row']
        card = env['card']
        line_under = env['line_under']
        career_tag = env['career_tag']
        switch = env['switch']
        auto = env['auto']
        switch_word = env['switch_word']
        corp = scope['corp']
        recruitment = scope['recruitment']
        ceo = scope['ceo']
        is_ceo = bool(corp.get('isCEO'))
        division = recruitment.get('divisionName') or 'division %s' % recruitment.get('divisionNumber')
        for entry in (corp.get('treasury') or {}).get('divisions') or []:
            if entry.get('key') == recruitment.get('division'):
                division = entry.get('name') or division
        body = card(parent, 'Join bonuses', more='from %s %s %s' % (e(division), MIDDOT,
                                                                   F(recruitment.get('divisionBalance'))))
        wanted = set(application.get('careerRole') for application in recruitment.get('applications') or []
                     if not application.get('meetsAsk') and float(application.get('ask') or 0) > 0)
        header = row(body, 20)
        line_under(header)
        widths = (122, 50, 74, 74)
        labels = ('Career', 'Share', 'Rookie ask', 'Vet ask')
        for index, label in enumerate(labels):
            cell = cont(parent=header, align=C.TOLEFT, width=widths[index], state=C.UI_DISABLED)
            text(cell, f('<b>%s</b>' % label.upper()),
                 align=C.CENTERRIGHT if index else C.CENTERLEFT)
        cell = cont(parent=header, align=C.TOALL, state=C.UI_DISABLED)
        text(cell, f('<b>BONUS</b>'), align=C.CENTERRIGHT, left=4)
        careers = recruitment.get('careers') or []
        for index, career in enumerate(careers):
            role = career.get('role')
            line = cont(parent=body, align=C.TOTOP, height=34, state=C.UI_PICKCHILDREN,
                        bgColor=i(ACCENT_RGBA, 0.07) if role in wanted else (0.0, 0.0, 0.0, 0.0))
            if index < len(careers) - 1:
                line_under(line)
            cell = cont(parent=line, align=C.TOLEFT, width=widths[0], state=C.UI_DISABLED)
            career_tag(cell, role, career.get('title') or role)
            share = '%d%%' % int(round((career.get('share') or 0) * 100))
            if career.get('targeted'):
                share = m(GOOD, share)
            values = (share, F(career.get('rookieAsk')), F(career.get('veteranAsk')))
            for column, value in enumerate(values):
                cell = cont(parent=line, align=C.TOLEFT, width=widths[column + 1], state=C.UI_DISABLED)
                text(cell, value, align=C.CENTERRIGHT)
            cell = cont(parent=line, align=C.TOALL, padTop=1, padBottom=1, state=C.UI_PICKCHILDREN)
            if is_ceo:
                window.N(cell, career.get('joinBonus'),
                         lambda value, role=role: window.o.set_bonus(role, value), width=118,
                         enabled=ceo, align=C.TORIGHT)
            else:
                text(cell, '<b>%s ISK</b>' % F(career.get('joinBonus')), align=C.CENTERRIGHT)
        text(body, f('Hires get their ask up to the bonus. Higher bonuses draw more of this career up to the top veteran ask.'),
             align=C.TOTOP, padTop=6)
        starter = recruitment.get('starterProgram')
        holder = auto(parent=body, align=C.TOTOP, alignMode=C.TOTOP, minHeight=44, padTop=10,
                      state=C.UI_PICKCHILDREN)
        cont(parent=holder, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
        controls = cont(parent=holder, align=C.TORIGHT, width=86, padLeft=10, state=C.UI_PICKCHILDREN)
        switch(controls, bool(starter), window.o.set_starter, enabled=ceo and is_ceo, align=C.CENTERRIGHT)
        switch_word(controls, starter, align=C.CENTERRIGHT).left = 42
        text(holder, '<b>Starter program</b>', align=C.TOTOP, padTop=8)
        text(holder, f('Corp buys hired rookies their first ladder hull. More rookies apply.'),
             align=C.TOTOP, padBottom=4)

    def draw_reputation(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        cont = env['container']
        row = env['row']
        card = env['card']
        gauge = env['gauge']
        recruitment = scope['recruitment']
        reputation = recruitment.get('reputation') or {}
        body = card(parent, 'Reputation')
        score = int(reputation.get('score') or 0)
        factors = reputation.get('factors') or []
        earning = [factor for factor in factors if int(factor.get('points') or 0) > 0]
        others = [factor for factor in factors if int(factor.get('points') or 0) <= 0]
        top = max([abs(int(factor.get('points') or 0)) for factor in factors] + [1])
        main = row(body, max(136, 22 * len(earning) + 4))
        gauge(main, score, reputation.get('tier'))
        column = cont(parent=main, align=C.TOALL, padLeft=18, state=C.UI_DISABLED)
        for factor in earning:
            draw_factor(window, column, factor, top)
        following = reputation.get('nextTier')
        if following:
            if isinstance(following, dict):
                following = '%s at %s' % (following.get('label'), following.get('atScore'))
            text(body, f('Next tier: %s' % e(following)), align=C.TOTOP, padTop=4)
        if others:
            cont(parent=body, align=C.TOTOP, height=1, padTop=8, padBottom=6, bgColor=CORP_LINE_RGBA,
                 state=C.UI_DISABLED)
            for factor in others:
                draw_factor(window, body, factor, top, link_to=factor.get('id') in ('buyback', 'srp')
                            and bool(factor.get('off')))

    def draw_factor(window, parent, factor, top, link_to=False):
        C = env['C']
        text = env['text']
        cont = env['container']
        bar = env['bar']
        link = env['link']
        points = int(factor.get('points') or 0)
        line = cont(parent=parent, align=C.TOTOP, height=22, state=C.UI_PICKCHILDREN)
        color = GOOD if points > 0 else BAD if points < 0 else FAINT
        text(line, m(color, '<b>%s</b>' % corp_signed(points)), align=C.TOLEFT, width=30, padTop=4)
        track = cont(parent=line, align=C.TORIGHT, width=60, padLeft=8, state=C.UI_DISABLED)
        bar(track, abs(points) / float(top), CORP_GOOD_RGBA if points > 0 else CORP_BAD_RGBA, height=5,
            align=C.CENTERLEFT, width=60)
        if link_to:
            link(line, 'Turn on ' + ARROW, lambda: window.o.go('programs'), align=C.TORIGHT, padLeft=8)
        detail = e(factor.get('detail') or '')
        holder = cont(parent=line, align=C.TOALL, padLeft=6, clipChildren=True, state=C.UI_NORMAL)
        holder.hint = detail
        return text(holder, detail if points else f(detail), align=C.TOTOP, padTop=4, maxLines=1)

    def draw_campaigns(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        cont = env['container']
        row = env['row']
        card = env['card']
        button = env['button']
        bar = env['bar']
        segmented_row = env['segmented_row']
        font = env['font']
        corp = scope['corp']
        recruitment = scope['recruitment']
        ceo = scope['ceo']
        is_ceo = bool(corp.get('isCEO'))
        campaigns = recruitment.get('campaigns') or []
        running = [campaign for campaign in campaigns if campaign.get('status') in ('active', 'paying')]
        body = card(parent, 'Campaigns', more='%d running' % len(running) if running else 'none running')
        for campaign in campaigns:
            text(body, corp_campaign_text(campaign), align=C.TOTOP, padBottom=2)
            if campaign.get('status') == 'active':
                bar(body, campaign.get('progress') or 0.0, ACCENT_RGBA, align=C.TOTOP, padBottom=8)
        if not is_ceo:
            if not campaigns:
                text(body, f('None running.'), align=C.TOTOP)
            return
        prices = recruitment.get('campaignPrices') or {}
        o = window.o
        kind = o.campaign_kind
        careers = recruitment.get('careers') or []
        role = o.campaign_role or (careers[0].get('role') if careers else None)
        line = row(body, 26, padTop=4 if campaigns else 0)
        segmented_row(line, [('General', 'general'), ('Targeted', 'targeted')], kind, o.set_campaign_kind,
                      enabled=ceo)
        if kind == 'targeted' and careers:
            options = [(e(career.get('title')), career.get('role')) for career in careers]
            window.K(line, options, role, o.set_campaign_role, enabled=ceo, align=C.TOALL, padLeft=10)
        line = row(body, 26, padTop=10)
        text(line, d('Length'), align=C.TOLEFT, width=56, padTop=5)
        lengths = [days for days in (1, 3, 7) if days <= int(prices.get('maxDays') or 7)]
        segmented_row(line, [('%d day%s' % (days, '' if days == 1 else 's'), days) for days in lengths],
                      o.campaign_days, o.set_campaign_days, enabled=ceo)
        days = o.campaign_days
        per_day = float(prices.get('generalPerDay' if kind == 'general' else 'targetedPerDay') or 0)
        if kind == 'general':
            effect = 'Twice the applicants for %s' % q(days, 'day')
        else:
            effect = '%s applicants much more often for %s' % (e(corp_career_title(corp, role)), q(days, 'day'))
        taken = (kind, role if kind == 'targeted' else None) in set(
            (campaign.get('kind'), campaign.get('careerRole')) for campaign in running)
        holder = row(body, 44, padTop=12)
        cont(parent=holder, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
        start = button(holder, 'Start campaign', o.start_campaign,
                       args=(kind, role if kind == 'targeted' else None), enabled=ceo and not taken, primary=True,
                       align=C.CENTERRIGHT, padRight=0)
        if taken:
            start.hint = 'That campaign is already running.'
        text(holder, f(effect), align=C.TOTOP, padTop=6)
        text(holder, '<b>%s ISK</b>  %s' % (F(per_day * days), f('%s a day' % F(per_day))),
             font, align=C.TOTOP)

    return {
        'columns': lu_ui_layout_columns(env),
        'recruit_applications': draw_applications,
        'recruit_bonus': draw_bonus,
        'recruit_reputation': draw_reputation,
        'recruit_campaigns': draw_campaigns,
    }


def lu_ui_overview_components(env):
    # The Overview page's blocks: the CEO's needs list, the four tiles and the recent
    # earnings card, each drawing what the page's own code drew.
    def draw_needs(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        card = env['card']
        z = env['z']
        corp = scope['corp']
        rows = scope['rows']
        body = card(parent, 'Needs you', badge=(q(corp_area_count(rows), 'area'), 'bad') if rows else None)
        if not rows:
            z(body, 'Nothing needs you', 'Applications, claims and settings awaiting the CEO.')
        for index, entry in enumerate(rows):
            draw_area_row(window, body, corp, entry, padTop=8 if index else 0)

    def draw_area_row(window, parent, corp, entry, padTop=0):
        o = window.o
        is_open = o.area_open(entry)
        entries = []
        if entry.get('action'):
            label, target = entry['action']
            if target == 'tax':
                entries.append(dict(label=label, func=o.open_corp_panel,
                                    hint='Tax is set in the Corporation window.'))
            else:
                entries.append(dict(label=label, func=o.go, args=(target,)))
        if entry.get('items'):
            entries.append(dict(label=CORP_OPEN_MARK if is_open else CORP_CLOSED_MARK,
                                func=o.toggle_area, args=(entry['key'], is_open), ghost=True,
                                hint='Hide the list' if is_open else 'Show what is in it'))
        draw_todo(window, parent, corp, entry, padTop=padTop, entries=entries)
        if is_open:
            for item in entry.get('items') or []:
                draw_area_item(window, parent, corp, item)

    def draw_area_item(window, parent, corp, item):
        C = env['C']
        text = env['text']
        cont = env['container']
        stack = env['stack']
        row = env['row']
        pin = env['pin']
        chip = env['chip']
        auto = env['auto']
        actions = env['actions']
        holder = auto(parent=parent, align=C.TOTOP, alignMode=C.TOTOP, minHeight=30,
                      state=C.UI_PICKCHILDREN)
        entries = draw_todo_actions(window, corp, item)
        if entries:
            actions(holder, entries, padRight=10)
        body = stack(holder, padding=(46, 5, 12, 5))
        line = row(body, 20)
        word = item.get('chip')
        if word:
            pin(line, lambda box: chip(box, e(word), tone=item.get('tone'), align=C.CENTERLEFT), padRight=8)
        text(line, corp_plain(item.get('title')), align=C.TOALL, padTop=2, maxLines=1)
        names = item.get('names')
        if names:
            shown = ', '.join(e(name) for name in names[:6])
            if len(names) > 6:
                shown += ' and %d more' % (len(names) - 6)
            text(body, d(shown), align=C.TOTOP, padTop=1)
        elif item.get('sub'):
            text(body, d(item.get('sub')), align=C.TOTOP, padTop=1)
        # An Accept refused from this row stays on it, as on the Recruitment page.
        if item.get('kind') == 'application':
            refused = window.o.refused_for((item.get('application') or {}).get('applicationID'),
                                           ('AcceptApplication',))
            if refused:
                text(body, m(BAD, e(refused.get('message'))), align=C.TOTOP, padTop=2)

    def draw_tile(window, parent, caption, align=None):
        C = env['C']
        text = env['text']
        cont = env['container']
        caps = env['caps']
        Frame = env['Frame']
        if align is None:
            align = C.TOLEFT_PROP
        attributes = dict(width=0.5, padRight=5) if align == C.TOLEFT_PROP else dict(padLeft=5)
        slot = cont(parent=parent, align=align, state=C.UI_PICKCHILDREN, **attributes)
        box = cont(parent=slot, align=C.TOALL, bgColor=CORP_CARD_RGBA, state=C.UI_PICKCHILDREN)
        Frame(parent=box, color=CORP_LINE_RGBA, state=C.UI_DISABLED)
        inner = cont(parent=box, align=C.TOALL, padding=(12, 10, 12, 8), state=C.UI_PICKCHILDREN)
        text(inner, caps(caption), align=C.TOTOP, maxLines=1)
        return inner

    def draw_tiles(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        cont = env['container']
        row = env['row']
        pin = env['pin']
        chip = env['chip']
        strip = env['strip']
        font = env['font']
        font_large = env['font_large']
        corp = scope['corp']
        top = row(parent, 112, padBottom=10)
        low = row(parent, 112, padBottom=10)
        working, total, parts, line = corp_working_summary(corp)
        body = draw_tile(window, top, 'Working')
        text(body, '<b>%d</b>  %s' % (working, d('of %d' % total)), font_large, align=C.TOTOP, padTop=4)
        if parts:
            strip(body, [(count, corp_doing_rgba(key)) for count, key in parts], height=5, padTop=6)
        text(body, f(e(line)), align=C.TOTOP, padTop=6, maxLines=2)
        body = draw_tile(window, top, 'Production', align=C.TOALL)
        plans = corp.get('plans') or {}
        stuck = corp_stuck_goals(corp)
        jobs = plans.get('jobs') or {}
        text(body, '<b>%d</b>  %s' % (len(stuck), d('goal stuck' if len(stuck) == 1 else 'goals stuck')),
             font_large, align=C.TOTOP, padTop=4)
        chips = row(body, 20, padTop=6)
        if stuck:
            pin(chips, lambda box: chip(box, 'stuck', tone='bad', align=C.CENTERLEFT), padRight=6)
        if jobs.get('ready'):
            pin(chips, lambda box: chip(box, '%d jobs ready' % int(jobs.get('ready')), tone='good',
                                        align=C.CENTERLEFT))
        if jobs.get('waiting'):
            text(body, f('%d jobs waiting' % int(jobs.get('waiting'))), align=C.TOTOP, padTop=2)
        body = draw_tile(window, low, 'Operations')
        ops = corp.get('ops')
        if ops is None:
            text(body, d('Not running'), align=C.TOTOP, padTop=6)
        else:
            op = corp_live_op(corp)
            if op is None:
                text(body, '<b>None open</b>', font_large, align=C.TOTOP, padTop=4)
            else:
                text(body, '<b>%s</b>' % e(op.get('name')), font, align=C.TOTOP, padTop=4,
                     maxLines=1)
                text(body, d(corp_op_status_word(op.get('status'))), align=C.TOTOP, padTop=1, maxLines=1)
            window.NewOpButtons(body, ops, corp_open_ops(corp))
        body = draw_tile(window, low, 'Earned 24h', align=C.TOALL)
        treasury = corp.get('treasury') or {}
        gross = (treasury.get('lastDay') or {}).get('gross')
        text(body, '<b>%s</b>' % F(gross), font_large, align=C.TOTOP, padTop=4)
        series = corp_hourly_series(treasury.get('hourly'), 6)
        top_value = max([value for _, value in series] + [1.0])
        bars = row(body, 34, padTop=8)
        for index, (_, value) in enumerate(series):
            column = cont(parent=bars, align=C.TOLEFT_PROP, width=1.0 / len(series), padRight=4,
                          state=C.UI_DISABLED)
            size = max(2, int(round(30 * value / top_value))) if value > 0 else 0
            if size:
                cont(parent=column, align=C.TOBOTTOM, height=size,
                     bgColor=i(CR['miner'], 0.55) if index == len(series) - 1
                     else CR['miner'], state=C.UI_DISABLED)

    def draw_recent(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        card = env['card']
        row = env['row']
        corp = scope['corp']
        recent = (corp.get('treasury') or {}).get('recent') or []
        if not recent:
            return
        body = card(parent, 'Recent', more='Finance ' + ARROW, more_click=lambda: window.o.go('finance'))
        for entry in recent[:4]:
            line = row(body, 20)
            text(line, f(corp_ago(entry.get('secondsAgo'))), align=C.TOLEFT, width=64, padTop=2)
            text(line, '%s %s' % (e(entry.get('name')), d('earned %s ISK' % F(entry.get('gross')))),
                 align=C.TOALL, padTop=2, maxLines=1)

    def draw_todo(window, parent, corp, item, padTop=0, entries=None):
        C = env['C']
        text = env['text']
        cont = env['container']
        stack = env['stack']
        actions = env['actions']
        auto = env['auto']
        Frame = env['Frame']
        font = env['font']
        tone_hex = env['tone_hex']
        tone_rgba = env['tone_rgba']
        holder = auto(parent=parent, align=C.TOTOP, alignMode=C.TOTOP, minHeight=52, padTop=padTop,
                      bgColor=C2, state=C.UI_PICKCHILDREN)
        Frame(parent=holder, color=CORP_LINE_RGBA, state=C.UI_DISABLED)
        mark = cont(parent=holder, align=C.TOLEFT, width=30, padLeft=12, state=C.UI_DISABLED)
        tone = item.get('tone')
        badge = cont(parent=mark, align=C.CENTER, width=30, height=30, bgColor=i(tone_rgba(tone), 0.15),
                     state=C.UI_DISABLED)
        text(badge, m(tone_hex(tone), '<b>%s</b>' % e(item.get('mark'))), font,
             align=C.CENTER)
        if entries is None:
            entries = draw_todo_actions(window, corp, item)
        if entries:
            actions(holder, entries, padRight=10)
        body = stack(holder, padding=(12, 9, 12, 9))
        text(body, item.get('title'), align=C.TOTOP)
        text(body, d(item.get('sub') or ''), align=C.TOTOP, padTop=1)

    def draw_todo_actions(window, corp, item):
        o = window.o
        ceo = window.Ceo(corp)
        kind = item.get('kind')
        if kind == 'application':
            application = item['application']
            if not corp.get('isCEO'):
                return []
            recruitment = corp.get('recruitment') or {}
            full = (recruitment.get('cap') or {}).get('full')
            short = corp_hire_warning(recruitment, application)
            ask = float(application.get('ask') or 0)
            if application.get('meetsAsk') or ask <= 0:
                accept = dict(label='Accept', func=o.accept, args=(application.get('applicationID'),),
                              enabled=ceo and not full and not short, primary=True, hint=short)
            else:
                accept = dict(label='Offer %s & accept' % F(ask), func=o.offer_and_accept,
                              args=(application,), enabled=ceo and not full and not short, primary=True,
                              hint=short or 'Raises the bonus to the ask and accepts.')
            return [accept, dict(label='Reject', func=o.reject, args=(application.get('applicationID'),),
                                 enabled=ceo, ghost=True)]
        if kind == 'tax':
            return [dict(label='Set tax rate', func=o.open_corp_panel,
                         hint='Tax is set in the Corporation window.')]
        if kind == 'plans':
            return [dict(label='Review production', func=o.go, args=('production:blockers',))]
        if kind == 'ladders':
            return [dict(label='Review ladders', func=o.go, args=('ladders',))]
        if kind in ('programs', 'claims'):
            return [dict(label='Review programs' if kind == 'programs' else 'Review claims', func=o.go,
                         args=('programs',))]
        if kind in ('shipless', 'career'):
            return [dict(label='Show', func=o.show_member, args=(item.get('characterID'),))]
        return []

    return {
        'columns': lu_ui_layout_columns(env),
        'overview_needs': draw_needs,
        'overview_tiles': draw_tiles,
        'overview_recent': draw_recent,
    }


# ---------------------------------------------------------------------------
# P4 of the owner's UI framework request, third batch (7 Dec 2026): the Finance, Market and
# Work Queue (Orders tab) pages draw from layouts/finance.main.json, market.main.json and
# queue.orders.json. Same route as the pages above: the block drawing lives here so
# corpWindow.py keeps its size tripwire headroom, and each page's method only binds the
# scope the layout names. A missing or broken layout keeps a plain read-only list.

def lu_ui_finance_components(env):
    # The Finance page's blocks: the five figures, the stopped-flow warning, the
    # earned-per-hour chart, by activity and by member, each drawing what PageFinance drew.
    def draw_kpis(window, parent, block, scope, context):
        C = env['C']
        V = env['V']
        treasury = scope['treasury']
        day = treasury.get('lastDay') or {}
        sim = treasury.get('simulation') or {}
        used = scope['used']
        unused = scope['unused']
        figures = env['row'](parent, 48, padBottom=14)
        share = 0.2
        V(figures, 'Members earned 24h', F(day.get('gross')),
          q(int(day.get('windows') or 0), 'window'), width=share)
        tax = float(day.get('tax') or 0)
        V(figures, 'Tax collected 24h', F(tax), 'rate %s' % corp_tax_rate_text(treasury.get('taxRate')),
          tone='warn' if tax <= 0 else None, width=share)
        V(figures, 'Wallets', F(treasury.get('divisionTotal')),
          '%d of %d in use' % (len(used), len(used) + unused), width=share)
        V(figures, 'Kills / losses', '%d / %d' % (int(treasury.get('killsThisWeek') or 0),
                                                    int(treasury.get('lossesThisWeek') or 0)), 'this week',
          width=share)
        next_in = sim.get('nextWindowInSeconds')
        V(figures, 'Next window', corp_duration(next_in) if next_in is not None else '-',
          q(int(sim.get('members') or 0), 'member'), width=share, padRight=0)

    def draw_flow(window, parent, block, scope, context):
        C = env['C']
        body = env['card'](parent, border=i(CORP_BAD_RGBA, 0.4))
        env['text'](body, m(BAD, 'Member money flow is stopped: windows pass but earn nothing.'),
                    align=C.TOTOP)

    def draw_earned(window, parent, block, scope, context):
        C = env['C']
        treasury = scope['treasury']
        body = env['card'](parent, 'Earned per hour')
        env['pin'](body.lu_head, lambda holder: env['segmented_row'](
            holder, [('6h', 6), ('12h', 12), ('24h', 24)], window.o.finance_hours,
            window.o.set_finance_hours, align=C.CENTERRIGHT), align=C.TORIGHT)
        series = corp_hourly_series(treasury.get('hourly'), window.o.finance_hours)
        if not any(value for _, value in series):
            env['z'](body, 'No income yet', 'Members with a ship earn every 15 to 30 minutes.')
            return
        env['column_chart'](body, series, CR['miner'], height=130)
        env['text'](body, faint("Members' gross earnings, all activities. Current hour last."),
                    align=C.TOTOP, padTop=8)

    def draw_activity(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        card = env['card']
        z = env['z']
        cont = env['container']
        row = env['row']
        stack = env['stack']
        career_tag = env['career_tag']
        bar = env['bar']
        link = env['link']
        line_under = env['line_under']
        treasury = scope['treasury']
        used = scope['used']
        unused = scope['unused']
        activities = sorted(treasury.get('byActivity') or [], key=lambda entry: -float(entry.get('gross') or 0))
        body = card(parent, 'By activity', more='since the corp began')
        if not activities:
            z(body, 'No income yet', 'Miners with a ship earn every 15 to 30 minutes.')
        top = max([float(entry.get('gross') or 0) for entry in activities] + [1.0])
        any_tax = any(float(entry.get('tax') or 0) > 0 for entry in activities)
        for index, entry in enumerate(activities):
            key = entry.get('activity')
            rgba = CORP_ACTIVITY_RGBA.get(key, IDLE_RGBA)
            line = row(body, 38)
            if index < len(activities) - 1:
                line_under(line)
            figure = '<b>%s</b>' % F(entry.get('gross'))
            if any_tax:
                figure += faint('  tax %s' % F(entry.get('tax')))
            text(line, figure, align=C.TORIGHT, padTop=11, width=110 if any_tax else 64)
            labels = cont(parent=line, align=C.TOLEFT, width=170, state=C.UI_DISABLED)
            label = (entry.get('label') or key or '').split(' (')
            career_tag(labels, None, label[0], align=C.TOTOP, rgba=rgba, height=16, padTop=4)
            detail = label[1].rstrip(')') if len(label) > 1 else ''
            text(labels, faint('%s%s' % (escape(detail) + ' %s ' % MIDDOT if detail else '',
                                         q(int(entry.get('windows') or 0), 'window'))),
                 align=C.TOTOP, padLeft=14, maxLines=1)
            bar(line, max(0.01, float(entry.get('gross') or 0) / top), rgba, height=6, align=C.TOTOP, padTop=16,
                padLeft=8, padRight=12)
        divisions = row(body, 20, padTop=10)
        names = ', '.join('%s %s' % (escape(entry.get('name')), F(entry.get('balance'))) for entry in used)
        text(divisions, dim('Wallet divisions: <b>%s</b>' % (names or 'all empty')), align=C.TOLEFT)
        if unused:
            show = window.o.show_empty_divisions
            text(divisions, dim(' %s %d empty ' % (MIDDOT, unused)), align=C.TOLEFT)
            link(divisions, 'hide' if show else 'show', window.o.toggle_empty_divisions)
            if show:
                for entry in treasury.get('divisions') or []:
                    if float(entry.get('balance') or 0) <= 0:
                        text(body, faint('%s  0 ISK' % escape(entry.get('name'))), align=C.TOTOP, padTop=1)
        text(body, faint('One Master Wallet tax journal entry per member window.'), align=C.TOTOP,
             padTop=6)
        skipped = int(treasury.get('skippedSeconds') or 0)
        if skipped:
            text(body, faint('%s of downtime past the catch-up cap went unworked.' % corp_duration(skipped)),
                 align=C.TOTOP, padTop=2)

    def draw_debt(window, parent, block, scope, context):
        # Corp economy step 3a (PR 736): what members owe the corp for the kits they bought; PR 738:
        # how many members sit at their wallet cap. Without any debt only the cap line shows.
        debt = scope['member_debt']
        at_cap = scope['members_at_cap']
        B = env['B']
        if not debt:
            B(env['card'](parent, 'Member wallets', padTop=12), 'Members at wallet cap', str(int(at_cap)))
            return
        body = env['card'](parent, 'Member debt', padTop=12)
        B(body, 'Owed', '%s, %s' % (F(debt.get('owed')), q(int(debt.get('members') or 0), 'member')))
        B(body, 'Paid back, 7 days', F(debt.get('repaid7d')))
        B(body, 'Written off', F(debt.get('writtenOff')))
        B(body, 'Member payments, 7 days', F(debt.get('memberPay7d')))
        if at_cap is not None:
            B(body, 'Members at wallet cap', str(int(at_cap)))

    def draw_ledger(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        card = env['card']
        z = env['z']
        cont = env['container']
        row = env['row']
        bar = env['bar']
        line_under = env['line_under']
        caps = env['caps']
        treasury = scope['treasury']
        members = sorted(treasury.get('byMember') or [], key=lambda entry: -float(entry.get('gross') or 0))
        body = card(parent, 'By member', more='since the corp began')
        if not members:
            z(body, 'Nobody has earned yet', 'Each member window adds a line here.')
            return
        any_tax = any(float(entry.get('tax') or 0) > 0 for entry in members)
        lp = treasury.get('lp')
        if lp:
            text(body, dim('Mission LP to the corp: <b>%s</b> %s counted since %s' % (
                F(lp.get('corp')), MIDDOT, corp_ago(lp.get('sinceSecondsAgo')))), align=C.TOTOP, padBottom=6)
        header = row(body, 20)
        line_under(header)
        columns = (('Tax', 70), ('Earned ' + DOWN_ARROW, 80), ('Windows', 70)) + ((('LP', 60),) if lp else ())
        for label, width in columns:
            cell = cont(parent=header, align=C.TORIGHT, width=width, state=C.UI_DISABLED)
            shown = '<b>%s</b>' % label.upper()
            text(cell, m(CORP_ACCENT, shown) if DOWN_ARROW in label else faint(shown), align=C.CENTERRIGHT)
        cell = cont(parent=header, align=C.TOLEFT, width=170, state=C.UI_DISABLED)
        text(cell, faint('<b>MEMBER</b>'), align=C.CENTERLEFT)
        text(cont(parent=header, align=C.TOALL, state=C.UI_DISABLED), faint('<b>MOSTLY</b>'),
             align=C.CENTERLEFT)
        best = max([float(entry.get('gross') or 0) for entry in members] + [1.0])
        for index, entry in enumerate(members):
            activity = entry.get('lastActivity')
            rgba = CORP_ACTIVITY_RGBA.get(activity, IDLE_RGBA)
            line = row(body, 36)
            if index < len(members) - 1:
                line_under(line)
            cell = cont(parent=line, align=C.TORIGHT, width=70, state=C.UI_DISABLED)
            tax = float(entry.get('tax') or 0)
            text(cell, '<b>%s</b>' % F(tax) if tax else faint('0'), align=C.CENTERRIGHT)
            cell = cont(parent=line, align=C.TORIGHT, width=80, state=C.UI_DISABLED)
            text(cell, '<b>%s</b>' % F(entry.get('gross')), align=C.CENTERRIGHT)
            cell = cont(parent=line, align=C.TORIGHT, width=70, state=C.UI_DISABLED)
            text(cell, str(int(entry.get('windows') or 0)), align=C.CENTERRIGHT)
            if lp:
                cell = cont(parent=line, align=C.TORIGHT, width=60, state=C.UI_DISABLED)
                text(cell, F(entry.get('lp')) if entry.get('lp') else faint('0'), align=C.CENTERRIGHT)
            who = cont(parent=line, align=C.TOLEFT, width=170, state=C.UI_DISABLED)
            text(who, '<b>%s</b>' % escape(entry.get('name')), align=C.TOTOP, padTop=6, maxLines=1)
            bar(who, max(0.01, float(entry.get('gross') or 0) / best), rgba, height=3, align=C.TOTOP, padTop=4,
                padRight=40)
            cell = cont(parent=line, align=C.TOALL, state=C.UI_DISABLED)
            if activity:
                holder = cont(parent=cell, align=C.CENTERLEFT, width=10, height=16, state=C.UI_DISABLED)
                cont(parent=holder, align=C.CENTERLEFT, width=8, height=8, bgColor=rgba, state=C.UI_DISABLED)
                label = text(holder, escape(CORP_ACTIVITY_SHORT.get(activity, activity)), align=C.CENTERLEFT,
                             left=14)
                holder.width = label.textwidth + 16
        if not any_tax:
            text(body, faint('Nobody has paid tax: the rate is %s.' % corp_tax_rate_text(treasury.get('taxRate'))),
                 align=C.TOTOP, padTop=8)
        recent = treasury.get('recent') or []
        if recent:
            text(body, caps('Latest windows'), align=C.TOTOP, padTop=14, padBottom=4)
            for entry in recent[:12]:
                text(body, '%s  %s  %s' % (
                    escape(entry.get('name')),
                    dim('%s ISK%s' % (F(entry.get('gross')),
                                       ', tax %s' % F(entry.get('tax')) if entry.get('tax') else '')),
                    faint(corp_ago(entry.get('secondsAgo')))), align=C.TOTOP, padTop=2, maxLines=1)

    return {
        'columns': lu_ui_layout_columns(env),
        'finance_kpis': draw_kpis,
        'finance_flow': draw_flow,
        'finance_earned': draw_earned,
        'finance_activity': draw_activity,
        'finance_ledger': draw_ledger,
        'finance_debt': draw_debt,
    }


def lu_ui_market_components(env):
    # The Market page's blocks: the five figures and the server's cards, unchanged in look.
    def draw_kpis(window, parent, block, scope, context):
        board = scope['board']
        kpis = board.get('kpis') or []
        figures = env['row'](parent, 48, padBottom=14)
        for index, (caption, value, small, tone) in enumerate(kpis):
            env['V'](figures, caption, escape(value), escape(small) if small else None, tone=tone, width=0.2,
                     padRight=0 if index == len(kpis) - 1 else 6)

    def draw_card(window, parent, block, scope, context):
        C = env['C']
        title, rows, more = scope['entry']
        body = env['card'](parent, title, more=more)
        for head, detail in rows:
            env['text'](body, '<b>%s</b>  %s' % (escape(head), dim(escape(detail))), align=C.TOTOP, padTop=3)

    return {
        'market_kpis': draw_kpis,
        'market_card': draw_card,
    }


def lu_ui_queue_components(env):
    # The Work Queue's Orders tab: the rule hint, the filter chips, the rows card and the
    # pager, each drawing what PageQueue drew.
    def draw_filters(window, parent, block, scope, context):
        chips = scope['chips']
        window.Chips(parent, chips.get('states') or [], 'queue_filter')
        window.Chips(parent, chips.get('types') or [], 'queue_type')

    def draw_rows_card(window, parent, block, scope, context):
        body = env['card'](parent, padTop=8)
        lu_ui_render(block.get('blocks') or [], body, scope, context)

    def draw_rows(window, parent, block, scope, context):
        C = env['C']
        text = env['text']
        stack = env['stack']
        rows = scope['rows']
        if not rows:
            text(parent, dim('Nothing here.'), align=C.TOTOP)
        for item in rows:
            line = stack(parent, padTop=8)
            who = item.get('member')
            text(line, '<b>%s</b> %s' % (escape(item.get('label') or item.get('orderID') or ''), dim(escape(
                '%s - %s' % (item.get('type'), 'taken by %s' % who if who else 'open')))),
                align=C.TOTOP, maxLines=1)
            text(line, faint(escape(item.get('words') or '')), align=C.TOTOP)
            if item.get('reason'):
                text(line, dim(escape(item['reason'])), align=C.TOTOP)
            if item.get('blockedBy'):
                text(line, m(WARN, escape('Nobody can take it: ' + item['blockedBy'])), align=C.TOTOP)

    def draw_pager(window, parent, block, scope, context):
        C = env['C']
        board = scope['board']
        window.Pager(parent, board, 'queue', corp_page_line(board))
        if board.get('medianWords'):
            env['text'](parent, faint(escape('Median wait, last 24 h: ' + board['medianWords'])),
                        align=C.TOTOP, padTop=6)

    return {
        'queue_filters': draw_filters,
        'queue_card': draw_rows_card,
        'queue_rows': draw_rows,
        'queue_pager': draw_pager,
    }


def lu_ui_miners_components(env):
    def draw_miners_group(window, parent, block, scope, context):
        # One system's miners, a collapsible card (owner 14 Dec): the header toggles it.
        # A system with more than MINERS_FOLD miners starts closed, the rest open; what the
        # player flipped is kept for the session.
        C = env['C']
        group = scope.get('group') or {}
        members = group.get('members') or []
        is_open = (len(members) <= MINERS_FOLD) != (group.get('key') in (window.controller.miners_flipped or set()))
        body = env['card'](parent)
        head_line = env['Clickable'](parent=body, align=C.TOTOP, height=24, hoverColor=env['raise_rgba'],
                                     onClick=lambda: window.controller.toggle_miners(group.get('key')))
        env['text'](head_line, '%s %s' % (colored(CORP_ACCENT, '-' if is_open else '+'),
                                          env['caps'](group.get('title') or 'Mining')),
                    align=C.TOLEFT, padTop=4)
        for entry in members if is_open else []:
            lines = entry.get('lines') or []
            holder = env['stack'](body, padTop=8)
            if lines:
                env['text'](holder, '<b>%s</b>' % escape(lines[0]), align=C.TOTOP, maxLines=1)
            for index, line in enumerate(lines[1:]):
                if index == 0:
                    # The status line: what the miner does, or why it is idle (playtest-1 B).
                    tone = entry.get('tone')
                    shown = colored(env['tone_hex'](tone), escape(line)) if tone else escape(line)
                    env['text'](holder, shown, align=C.TOTOP, maxLines=2)
                else:
                    env['text'](holder, dim(escape(line)), align=C.TOTOP, maxLines=1)

    def draw_miners_note(window, parent, block, scope, context):
        env['text'](parent, faint(escape('The site is where the last window worked (a settled number); '
                                         'the site a hull flies to comes with real flights.')),
                    align=env['C'].TOTOP, padTop=6, maxLines=2)

    return {
        'miners_group': draw_miners_group,
        'miners_note': draw_miners_note,
    }


def lu_ui_programs_components(env):
    # The Programs page's blocks (layouts/programs.main.json): the ore buyback card, the SRP
    # card and the SRP claims card. The drawing is the page's own code moved here call for
    # call, so the page looks unchanged; every press still goes through the page's own
    # controller functions (set_buyback, set_srp, approve_claim, deny_claim), so each call,
    # its payload and its authority path are the ones the page sent before.
    def program_head(window, body, title, sub, on, on_toggle, enabled):
        # The card's head: its title and line, the switch or On/Off word at the right.
        C = env['C']
        text = env['text']
        cont = env['container']
        head = env['auto'](parent=body, align=C.TOTOP, alignMode=C.TOTOP, minHeight=38,
                           state=C.UI_PICKCHILDREN)
        controls = cont(parent=head, align=C.TORIGHT, width=86, state=C.UI_PICKCHILDREN)
        if on_toggle is None:
            env['switch_word'](controls, on, align=C.CENTERRIGHT)
        else:
            env['switch'](controls, bool(on), on_toggle, enabled=enabled, align=C.CENTERRIGHT)
            env['switch_word'](controls, on, align=C.CENTERRIGHT).left = 42
        text(head, '<b>%s</b>' % e(title), env['font_large'], align=C.TOTOP)
        text(head, f(sub), align=C.TOTOP, padTop=2, padRight=8)

    def program_summary(window, parent, corp, key, title, on, rows):
        C = env['C']
        text = env['text']
        cont = env['container']
        body = env['card'](parent)
        head = env['row'](body, 26)
        if window.Ceo(corp) and (corp.get('programs') or {}).get('isCEO'):
            env['actions'](head, [dict(label='Edit', func=window.o.toggle_program_edit, args=(key,))])
        text(head, '<b>%s</b>' % e(title), env['font_large'], align=C.TOLEFT, padRight=8)
        env['pin'](head, lambda holder: env['switch_word'](holder, on, align=C.CENTERLEFT, padRight=0))
        for label, value in rows:
            line = env['row'](body, 26)
            cont(parent=line, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
            cell = cont(parent=line, align=C.TOLEFT, width=150, state=C.UI_DISABLED)
            text(cell, d(e(label)), align=C.CENTERLEFT)
            text(line, '<b>%s</b>' % e(value), align=C.CENTERLEFT, left=150, maxLines=1)

    def done_row(window, parent, key):
        C = env['C']
        env['actions_list'](parent, [dict(label='Done', func=window.o.toggle_program_edit, args=(key,))],
                            padTop=0)
        env['container'](parent=parent, align=C.TOTOP, height=12, state=C.UI_DISABLED)

    def buyback_card(window, parent, corp, programs):
        C = env['C']
        text = env['text']
        is_ceo = bool(programs.get('isCEO'))
        ceo = window.Ceo(corp) and is_ceo
        buyback = programs.get('buyback') or {}
        percent = int(round(float(buyback.get('percent') or 0)))
        set_buyback = window.o.set_buyback
        body = env['card'](parent)
        program_head(window, body, 'Ore buyback', "The corp buys members' ore into its home hangar.",
                     True, None, ceo)
        if not programs.get('hasOffice'):
            env['g'](body, m(BAD, 'No corp office at home: idle-mined ore is left behind.'), padTop=10)
        else:
            env['g'](body, m(GOOD, 'All idle-mined ore sells to the corp at this price.'), padTop=10)
        body.children[-1].padBottom = 6
        field = window.S(body, 'Price', "of the ore's regional value", height=42)
        window.N(field, percent, lambda value: set_buyback({'percent': value}), minValue=1, maxValue=100,
                 width=60, unit='%', enabled=ceo, align=C.TORIGHT)
        if ceo:
            hook = CorpHook(lambda slider: set_buyback({'percent': int(round(slider.GetValue()))})
                            if int(round(slider.GetValue())) != percent else None)
            slider = env['Slider'](parent=field, align=C.TOALL, padRight=12, padTop=6, minValue=1,
                                   maxValue=100, value=percent, isInteger=True, callback=hook.Call)
            slider.lu_hook = hook
        else:
            env['bar'](field, percent / 100.0, ACCENT_RGBA, height=4, align=C.CENTERLEFT, width=180)
        field = window.S(body, 'Paid from', 'wallet division')
        text(field, 'Division %s %s <b>%s ISK</b>' % (buyback.get('divisionNumber'), MIDDOT,
                                                      F(buyback.get('divisionBalance'))), align=C.CENTERLEFT)
        week = (programs.get('week') or {}).get('buyback') or {}
        field = window.S(body, 'This week')
        if int(week.get('windows') or 0):
            text(field, '%s %s %s units %s paid <b>%s ISK</b> %s' % (
                q(int(week.get('windows') or 0), 'window'), MIDDOT,
                '{:,}'.format(int(week.get('quantity') or 0)), MIDDOT, F(week.get('paid')),
                f('for %s ISK of ore' % F(week.get('value')))), align=C.CENTERLEFT)
        else:
            text(field, f('No ore bought yet.'), align=C.CENTERLEFT)

    def srp_card(window, parent, corp, programs):
        C = env['C']
        text = env['text']
        is_ceo = bool(programs.get('isCEO'))
        ceo = window.Ceo(corp) and is_ceo
        srp = programs.get('srp') or {}
        on = srp.get('enabled')
        basis = srp.get('basis') or 'percent'
        percent = int(round(float(srp.get('percent') or 0)))
        set_srp = window.o.set_srp
        body = env['card'](parent)
        program_head(window, body, 'Ship replacement (SRP)',
                     'SRP pays members for hull losses. They hold less cash and fly bigger hulls sooner.',
                     on, lambda value: set_srp({'enabled': value}), ceo)
        env['container'](parent=body, align=C.TOTOP, height=8, state=C.UI_DISABLED)
        field = window.S(body, 'Pays')
        env['segmented_row'](field, [('% of hull value', 'percent'), ('Fixed per class', 'fixed')], basis,
                             lambda value: set_srp({'basis': value}), enabled=ceo)
        if basis == 'percent':
            field = window.S(body, 'Share of value')
            options = [('%d%%' % value, value) for value in (50, 75, 90, 100)]
            if percent not in (50, 75, 90, 100):
                options.append(('%d%%' % percent, percent))
            env['segmented_row'](field, options, percent, lambda value: set_srp({'percent': value}),
                                 enabled=ceo)
        else:
            for entry in srp.get('classes') or []:
                field = window.S(body, entry.get('label') or entry.get('hullClass'), 'fixed payout')
                window.N(field, entry.get('fixed'), lambda value, hull_class=entry.get('hullClass'):
                         set_srp({'hullClass': hull_class, 'amount': value}), width=120, enabled=ceo)
        field = window.S(body, 'Cover idle losses', 'op losses are always covered')
        env['switch'](field, bool(srp.get('coverIdle')), lambda value: set_srp({'coverIdle': value}),
                      enabled=ceo, align=C.CENTERLEFT)
        field = window.S(body, 'Auto-approve up to', 'bigger claims wait for you')
        window.N(field, srp.get('autoApproveLimit'), lambda value: set_srp({'autoApproveLimit': value}),
                 width=130, maxValue=10000000000, enabled=ceo)
        field = window.S(body, 'Paid from', 'wallet division')
        text(field, 'Division %s %s <b>%s ISK</b>' % (srp.get('divisionNumber'), MIDDOT,
                                                      F(srp.get('divisionBalance'))), align=C.CENTERLEFT)

    def claims_card(window, parent, corp, programs):
        C = env['C']
        text = env['text']
        row = env['row']
        is_ceo = bool(programs.get('isCEO'))
        ceo = window.Ceo(corp) and is_ceo
        claims = programs.get('claims') or {}
        week = (programs.get('week') or {}).get('srp') or {}
        body = env['card'](parent, 'SRP claims', more='this week: %d paid %s %d denied %s %d overdue' % (
            int(week.get('paid') or 0), MIDDOT, int(week.get('denied') or 0), MIDDOT,
            int(week.get('overdue') or 0)))
        open_claims = claims.get('open') or []
        recent = claims.get('recent') or []
        if not open_claims and not recent:
            env['z'](body, 'No claims', 'SRP claims appear here for member hull losses.')
        for claim in open_claims:
            line = row(body, 42, padBottom=4)
            env['line_under'](line)
            if is_ceo and claim.get('status') == 'pending':
                env['actions'](line, [dict(label='Approve', func=window.o.approve_claim,
                                           args=(claim.get('claimID'),), enabled=ceo, primary=True),
                                      dict(label='Deny', func=window.o.deny_claim,
                                           args=(claim.get('claimID'),), enabled=ceo, ghost=True)])
            head, money = corp_claim_lines(claim)
            text(line, head, align=C.TOTOP, padTop=4, maxLines=1)
            text(line, money, align=C.TOTOP, maxLines=1)
        if recent:
            text(body, env['caps']('Recent'), align=C.TOTOP, padTop=10 if open_claims else 0, padBottom=4)
            for claim in recent[:8]:
                head, money = corp_claim_lines(claim)
                text(body, '%s  %s  %s' % (head, money, f(corp_ago(claim.get('decidedSecondsAgo')))),
                     align=C.TOTOP, padTop=2, maxLines=1)
        text(body, f('Paying SRP claims and buying ore above market raise recruitment reputation.'),
             align=C.TOTOP, padTop=10)

    def draw_buyback(window, parent, block, scope, context):
        corp = scope['corp']
        programs = scope['programs']
        if 'buyback' in window.o.program_edit:
            buyback_card(window, parent, corp, programs)
            done_row(window, parent, 'buyback')
        else:
            program_summary(window, parent, corp, 'buyback', 'Ore buyback', True,
                            corp_buyback_rows(programs))

    def draw_srp(window, parent, block, scope, context):
        corp = scope['corp']
        programs = scope['programs']
        if 'srp' in window.o.program_edit:
            srp_card(window, parent, corp, programs)
            done_row(window, parent, 'srp')
        else:
            srp = programs.get('srp') or {}
            program_summary(window, parent, corp, 'srp', 'Ship replacement (SRP)', srp.get('enabled'),
                            corp_srp_rows(programs))

    def draw_claims(window, parent, block, scope, context):
        claims_card(window, parent, scope['corp'], scope['programs'])

    return {
        'columns': lu_ui_layout_columns(env),
        'program_buyback': draw_buyback,
        'program_srp': draw_srp,
        'program_claims': draw_claims,
    }


def lu_ui_production_components(env):
    # The Production page's tabs other than Goals (P4d, 8 Dec 2026): Blockers, Jobs, Stock,
    # Offices and Work draw from layouts/production.<tab>.json. The drawing is the page's own
    # code moved here call for call, so every tab looks the same; every press still calls the
    # window controller's own methods (toggle_blocker, set_blocker_group, set_paged,
    # toggle_plan, set_production_tab, CopyText), so each call and its authority path are the
    # ones the page made before. A missing or broken layout draws PagePlans' plain fallback.
    C = env.get('C')
    t = env.get('text')
    c = env.get('container')
    r = env.get('row')

    def clip_text(parent, value):
        # The page's T(): a clipped one-line cell in the table rows.
        holder = c(parent=parent, align=C.TOALL, padLeft=10, clipChildren=True,
                   state=C.UI_DISABLED)
        t(holder, value, align=C.CENTERLEFT, maxLines=1)
        return holder

    def stat_line(parent, key, value=None):
        # The page's B(): a line under a table, the label left and the value right.
        line = r(parent, 26)
        c(parent=line, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
        t(line, d(key), align=C.CENTERLEFT, maxLines=1)
        if value is not None:
            t(line, value, align=C.CENTERRIGHT, maxLines=1)
        return line

    # ---- Blockers tab: the CEO blocker groups and the aside ------------------------------

    def blocker_head(parent, codes_title):
        head = r(parent, 22, padTop=4)
        env['line_under'](head)
        cell = c(parent=head, align=C.TORIGHT, width=190, padLeft=10, state=C.UI_DISABLED)
        t(cell, f('<b>%s</b>' % codes_title), align=C.CENTERLEFT)
        cell = c(parent=head, align=C.TORIGHT, width=70, padLeft=10, state=C.UI_DISABLED)
        t(cell, f('<b>RUNS</b>'), align=C.CENTERLEFT)
        t(head, f('<b>ITEM</b>'), align=C.CENTERLEFT, left=10)

    def blocker_rows(window, parent, key, items):
        o = window.o
        opened = key in o.blocker_more
        first = 3 if window.size_class == 'small' else CORP_BLOCKER_GROUP_ROWS
        shown = items if opened else items[:first]
        for item in shown:
            line = r(parent, 24)
            env['line_under'](line)
            cell = c(parent=line, align=C.TORIGHT, width=190, padLeft=10, state=C.UI_PICKCHILDREN)
            for code in reversed(item['also']):
                tone = 'off' if code == 'OUT_OF_SCOPE' else 'warn'
                env['pin'](cell, lambda holder, code=code, tone=tone: env['chip'](
                    holder, CORP_BLOCKER_SHORT.get(code) or corp_blocker_label(code).lower(),
                    tone=tone if tone != 'off' else None, align=C.CENTERLEFT),
                    align=C.TORIGHT, padLeft=4)
            cell = c(parent=line, align=C.TORIGHT, width=70, padLeft=10, state=C.UI_DISABLED)
            t(cell, corp_count(item['runs']) if item.get('runs') else '', align=C.CENTERLEFT)
            t(line, '<b>%s</b>' % e(item['name']), align=C.CENTERLEFT, left=10, maxLines=1)
        hidden = items[len(shown):]
        if hidden:
            line = r(parent, 24)
            env['link'](line, 'show', lambda: o.toggle_blocker_more(key), align=C.TORIGHT)
            names = ', '.join(item['name'] for item in hidden[:6]) + (', ...' if len(hidden) > 6 else '')
            t(line, f('+ %d more: %s' % (len(hidden), e(names))), align=C.TOALL, padLeft=10,
              padTop=5, maxLines=1)
        elif opened and len(items) > first:
            line = r(parent, 24)
            env['link'](line, 'show less', lambda: o.toggle_blocker_more(key), align=C.TORIGHT)

    def blocker_group_head(window, parent, group, key, is_open):
        o = window.o
        line = env['Clickable'](parent=parent, align=C.TOTOP, height=30, padTop=8, bgColor=RA,
                                hoverColor=i(ACCENT_RGBA, 0.08),
                                onClick=lambda: o.toggle_blocker(key, is_open))
        t(line, d(CORP_OPEN_MARK if is_open else CORP_CLOSED_MARK), align=C.CENTERLEFT, left=10)
        tag = env['chip'](line, group['tag'], tone=group['tone'] if group['tone'] != 'off' else None,
                          align=C.CENTERLEFT)
        tag.left = 26
        title = t(line, '<b>%s</b>' % e(group['title']), align=C.CENTERLEFT, left=26 + tag.width + 8)
        if group['sub']:
            t(line, d(e(group['sub'])), align=C.CENTERLEFT,
              left=26 + tag.width + 8 + title.textwidth + 10, maxLines=1)
        if group['code'] == 'NO_BLUEPRINT':
            names = '\n'.join(item['name'] for item in group['items'])
            env['actions'](line, [dict(label='Copy list', func=window.CopyText, args=(names,))],
                           padRight=6)

    def blocker_goal(window, parent, entry, flat=False):
        body = env['card'](parent)
        head = r(body, 22)
        if not entry.get('corporation'):
            t(head, env['caps']('Goal'), align=C.TOLEFT, padTop=4, padRight=8)
        t(head, '<b>%s</b>' % e(entry['goal']), env['font'], align=C.TOLEFT, padTop=2, padRight=8)
        env['pin'](head, lambda holder: env['chip'](holder, 'CEO' if entry.get('corporation') else 'stuck',
                                                    tone='bad', align=C.CENTERLEFT))
        t(head, f('%s in %s' % (q(entry['count'], 'blocked item'),
                                q(len(entry['groups']), 'group'))), align=C.TORIGHT, padTop=4)
        if flat:
            items = {}
            order = []
            for group in entry['groups']:
                for item in group['items']:
                    if item['key'] not in items:
                        items[item['key']] = {'name': item['name'], 'runs': item['runs'],
                                              'also': [group['code']] + item['also']}
                        order.append(item['key'])
            blocker_head(body, 'BLOCKED BY')
            key = 'goal:%s' % entry['goal']
            blocker_rows(window, body, key, [items[k] for k in order])
            return
        for index, group in enumerate(entry['groups']):
            key = '%s:%s' % (entry['goal'], group['code'])
            is_open = window.o.blocker_is_open(key, index == 0)
            blocker_group_head(window, body, group, key, is_open)
            if not is_open:
                continue
            if group['parked']:
                chips = c(parent=body, align=C.TOTOP, height=10, padTop=6, padLeft=10,
                          state=C.UI_PICKCHILDREN)
                window.ChipFlow(chips, [item['name'] for item in group['items']])
                continue
            blocker_head(body, 'ALSO BLOCKED BY')
            blocker_rows(window, body, key, group['items'])

    def blocker_items(window, parent, blockers):
        items = corp_blocker_items(blockers)
        body = env['card'](parent, 'Blocked items', more=q(len(items), 'item'))
        head = r(body, 22)
        env['line_under'](head)
        cell = c(parent=head, align=C.TORIGHT, width=180, padLeft=10, state=C.UI_DISABLED)
        t(cell, f('<b>GOALS</b>'), align=C.CENTERLEFT)
        cell = c(parent=head, align=C.TORIGHT, width=190, padLeft=10, state=C.UI_DISABLED)
        t(cell, f('<b>BLOCKED BY</b>'), align=C.CENTERLEFT)
        t(head, f('<b>ITEM</b>'), align=C.CENTERLEFT, left=10)
        opened = 'items' in window.o.blocker_more
        shown = items if opened else items[:CORP_PLAN_ROW_LIMIT]
        for item in shown:
            line = r(body, 24)
            env['line_under'](line)
            cell = c(parent=line, align=C.TORIGHT, width=180, padLeft=10, state=C.UI_DISABLED)
            t(cell, f(e(', '.join(item['goals']))), align=C.CENTERLEFT, maxLines=1)
            cell = c(parent=line, align=C.TORIGHT, width=190, padLeft=10, state=C.UI_PICKCHILDREN)
            for code in item['codes']:
                env['pin'](cell, lambda holder, code=code: env['chip'](
                    holder, CORP_BLOCKER_SHORT.get(code) or corp_blocker_label(code).lower(),
                    tone=None if code == 'OUT_OF_SCOPE' else 'bad', align=C.CENTERLEFT),
                    padRight=4)
            t(line, '<b>%s</b>' % e(item['name']), align=C.CENTERLEFT, left=10, maxLines=1)
        if len(items) > len(shown):
            line = r(body, 24)
            env['link'](line, 'show all %d' % len(items),
                        lambda: window.o.toggle_blocker_more('items'), align=C.TORIGHT)

    def blueprints_to_buy(parent, plans):
        items = (plans.get('blueprints') or {}).get('items') or []
        if not items:
            return
        fund = plans.get('blueprintFund') or {}
        body = env['card'](parent, 'Blueprints to buy', more=str(len(items)))
        for item in items:
            line = r(body, 22)
            price = item.get('price')
            shown = '%s ISK' % F(price) if price else 'price not known yet'
            t(line, f(shown), align=C.TORIGHT, padLeft=6, maxLines=1)
            if item.get('component'):
                env['pin'](line, lambda holder: env['chip'](holder, 'component', align=C.CENTERRIGHT),
                           align=C.TORIGHT, padLeft=4)
            name = c(parent=line, align=C.TOALL, clipChildren=True, state=C.UI_NORMAL)
            name.hint = e(item.get('name') or '')
            t(name, '<b>%s</b>' % e(item.get('name') or ''), align=C.CENTERLEFT, maxLines=1)
        stat_line(body, 'Total', '%s ISK' % F((plans.get('blueprints') or {}).get('total')))
        if fund:
            stat_line(body, 'Fund (division %s)' % fund.get('division'),
                      '%s ISK' % F(fund.get('balance')))
        t(body, f('Buy blueprints yourself for the Blueprints division.'), align=C.TOTOP, padTop=4)

    def blocker_aside(window, parent, plans, groups, project_names):
        blueprints_to_buy(parent, plans)
        goals = dict((goal.get('name'), goal) for goal in plans.get('goals') or [])
        for entry in groups:
            parked = [group for group in entry['groups'] if group['parked']]
            if not parked or entry.get('corporation') or entry['goal'] not in project_names:
                continue
            count = sum(len(group['items']) for group in parked)
            body = env['card'](parent, 'Why %s is stuck' % entry['goal'])
            t(body, 'It needs <b>%s</b>. PI is parked, so blueprints and skills alone cannot finish it.'
              % q(count, 'planetary part'), align=C.TOTOP)
            env['actions_list'](body, [dict(label='Pause goal', func=lambda: None, enabled=False,
                                            hint='Not implemented yet')])
        stuck = [goals[entry['goal']] for entry in groups
                 if entry['goal'] in goals and not entry.get('corporation')]
        if stuck:
            body = env['card'](parent, 'Bill of materials')
            for goal in stuck:
                bill = (goal.get('plan') or {}).get('bill') or []
                short = len([line for line in bill if float(line.get('short') or 0) > 0])
                line = r(body, 22)
                have = len(bill) - short
                if bill:
                    env['pin'](line, lambda holder, have=have, total=len(bill), short=short: env['chip'](
                        holder, '%d of %d in stock' % (have, total), tone='warn' if short else 'good',
                        align=C.CENTERRIGHT), align=C.TORIGHT)
                else:
                    env['pin'](line, lambda holder: env['chip'](holder, 'no bill', align=C.CENTERRIGHT),
                               align=C.TORIGHT)
                t(line, '<b>%s</b>' % e(goal.get('name') or ''), align=C.CENTERLEFT, maxLines=1)
            env['link'](r(body, 20, padTop=4), 'Open the goals',
                        lambda: window.o.set_production_tab('goals'))
        other = []
        for spare in (plans.get('stockpile') or {}).get('goals') or []:
            if spare.get('status') == 'blocked':
                other.append((spare.get('name') or '', spare.get('fit') or 'hull only', 'blocked', 'bad'))
        for order in plans.get('shipOrders') or []:
            if order.get('status') not in ('ready', None):
                other.append(('Ship order: %s' % (order.get('typeName') or order.get('name') or ''),
                              order.get('memberName') or '', order.get('status'),
                              CORP_PLAN_TONES.get(order.get('status'), 'off')))
        body = env['card'](parent, 'Other blocked work', more=str(len(other)) if other else None)
        if not other:
            t(body, d('No spare hull or ship order is held up.'), align=C.TOTOP)
        for name, detail, status, tone in other:
            line = r(body, 22)
            env['pin'](line, lambda holder, status=status, tone=tone: env['chip'](
                holder, status, tone=tone if tone != 'off' else None, align=C.CENTERRIGHT),
                align=C.TORIGHT)
            t(line, '<b>%s</b>  %s' % (e(name), d(e(detail))), align=C.CENTERLEFT, maxLines=1)

    def draw_blockers_left(window, parent, block, scope, context):
        plans = scope['plans']
        corp = scope['corp']
        blockers = plans.get('ceoBlockers') or []
        groups = corp_blocker_groups(blockers, corp_blocker_goals(plans))
        if plans.get('notice'):
            env['g'](parent, e(plans.get('notice')), padTop=0).padBottom = 12
        if not blockers:
            env['z'](parent, 'Nothing is blocked', 'Nothing in the plans waits on the CEO.')
        elif window.o.blocker_group == 'item':
            blocker_items(window, parent, blockers)
        else:
            for entry in groups:
                blocker_goal(window, parent, entry, flat=window.o.blocker_group == 'goal')
        if blockers and not corp.get('isCEO'):
            t(parent, f('Only the CEO can clear these.'), align=C.TOTOP, padTop=4)

    def draw_blockers_aside(window, parent, block, scope, context):
        plans = scope['plans']
        blockers = plans.get('ceoBlockers') or []
        groups = corp_blocker_groups(blockers, corp_blocker_goals(plans))
        project_names = set(goal.get('name') for goal in plans.get('goals') or [])
        blocker_aside(window, parent, plans, groups, project_names)

    # ---- Jobs tab: the job board and its aside ------------------------------------------

    def job_columns(parent, labels):
        head = r(parent, 22, padTop=4)
        env['line_under'](head)
        for label, width in reversed(list(zip(labels[2:], (60, 80)))):
            cell = c(parent=head, align=C.TORIGHT, width=width, padLeft=8, state=C.UI_DISABLED)
            t(cell, f('<b>%s</b>' % label.upper()), align=C.CENTERLEFT)
        first = c(parent=head, align=C.TOLEFT_PROP, width=0.45, padLeft=26, clipChildren=True,
                  state=C.UI_DISABLED)
        t(first, f('<b>%s</b>' % labels[0].upper()), align=C.CENTERLEFT)
        clip_text(head, f('<b>%s</b>' % labels[1].upper()))

    def job_cells(window, line, runs, state):
        label, tone = CORP_JOB_STATES.get(state, (state or '', 'off'))
        cell = c(parent=line, align=C.TORIGHT, width=80, padLeft=8, state=C.UI_PICKCHILDREN)
        env['pin'](cell, lambda holder: env['chip'](holder, label, tone=tone,
                                                    align=C.CENTERLEFT))
        cell = c(parent=line, align=C.TORIGHT, width=60, padLeft=8, state=C.UI_DISABLED)
        t(cell, corp_count(runs), align=C.CENTERLEFT)

    def job_ship_line(window, parent, line):
        key = line.get('key')
        is_open = key in window.o.job_open
        holder = env['Clickable'](parent=parent, align=C.TOTOP, height=24, hoverColor=RA,
                                  onClick=lambda: window.o.toggle_job(key))
        env['line_under'](holder)
        job_cells(window, holder, line.get('jobs'), line.get('status'))
        first = c(parent=holder, align=C.TOLEFT_PROP, width=0.45, clipChildren=True,
                  state=C.UI_DISABLED)
        t(first, d(CORP_OPEN_MARK if is_open else CORP_CLOSED_MARK), align=C.CENTERLEFT, left=8)
        t(first, '<b>%s</b>' % e(line.get('member') or 'A member'), align=C.CENTERLEFT, left=26,
          maxLines=1)
        clip_text(holder, e(line.get('name') or ''))
        if is_open:
            for part in line.get('parts') or []:
                job_line(window, parent, part, indent=26)

    def job_line(window, parent, line, indent=0):
        holder = r(parent, 24)
        env['line_under'](holder)
        job_cells(window, holder, line.get('runs'), line.get('status'))
        first = c(parent=holder, align=C.TOLEFT_PROP, width=0.45, clipChildren=True,
                  state=C.UI_DISABLED)
        name = e(line.get('name') or '')
        t(first, d(name) if indent else '<b>%s</b>' % name, align=C.CENTERLEFT,
          left=26 + indent, maxLines=1)
        clip_text(holder, f(e(corp_job_why(line))))

    def jobs_list(window, parent, board, status):
        body = env['card'](parent)
        groups = board.get('groups') or []
        if not groups:
            t(body, d('No jobs here: nothing in the plans needs building.' if status == 'all'
                      else 'No %s jobs.' % status), align=C.TOTOP)
        for index, group in enumerate(groups):
            head = c(parent=body, align=C.TOTOP, height=30, padTop=8 if index else 0,
                     bgColor=RA, state=C.UI_PICKCHILDREN)
            lines = group.get('lines') or []
            count = c(parent=head, align=C.TORIGHT, width=10, padRight=10, state=C.UI_DISABLED)
            label = t(count, f(q(len(lines), 'line') + ' on this page'), align=C.CENTERRIGHT)
            count.width = max(1, label.textwidth)
            title = c(parent=head, align=C.TOALL, padLeft=10, padRight=8, clipChildren=True,
                      state=C.UI_DISABLED)
            t(title, '<b>%s</b>' % e(group.get('title') or ''), align=C.CENTERLEFT,
              maxLines=1)
            if group.get('key') == 'ships':
                job_columns(body, ('For', 'Builds', 'Jobs', 'State'))
                for line in lines:
                    job_ship_line(window, body, line)
            else:
                job_columns(body, ('Job', 'Why / who', 'Runs', 'State'))
                for line in lines:
                    job_line(window, body, line)
        window.Pager(body, board, 'job', corp_job_page_line(board, status))

    def job_side(window, parent, plans, corp, counts):
        body = env['card'](parent, 'Job board')
        env['strip'](body, [(counts.get('ready', 0), CORP_GOOD_RGBA),
                            (counts.get('waiting', 0), WARN_RGBA),
                            (counts.get('taken', 0), ACCENT_RGBA)], height=8)
        line = r(body, 22, padTop=8)
        for key, tone in (('ready', 'good'), ('waiting', 'warn'), ('taken', None)):
            env['pin'](line, lambda holder, key=key, tone=tone: env['chip'](
                holder, '%d %s' % (counts.get(key, 0), key), tone=tone,
                align=C.CENTERLEFT), padRight=4)
        stalled = corp_jobs_stalled(corp, counts)
        if stalled:
            t(body, d(e(stalled)), align=C.TOTOP, padTop=8)
        jobs = plans.get('jobs') or {}
        minerals = jobs.get('minerals') or []
        if minerals:
            body = env['card'](parent, 'Minerals short')
            for entry in minerals:
                line = r(body, 20)
                t(line, m(BAD, corp_count(entry.get('short'))), align=C.CENTERRIGHT)
                t(line, e(entry.get('name') or 'type %s' % entry.get('typeID')),
                  align=C.CENTERLEFT)
            t(body, f('Miners start with ore for these minerals. Bought ore goes to Industry.'),
              align=C.TOTOP, padTop=4)
        failed = jobs.get('failed') or []
        if failed:
            body = env['card'](parent, 'Could not start')
            for entry in failed:
                t(body, m(BAD, '%s: %s' % (e(entry.get('name') or ''),
                                           e(entry.get('reason') or ''))),
                  align=C.TOTOP, padTop=2)

    def draw_jobs_left(window, parent, block, scope, context):
        plans = scope['plans']
        o = window.o
        board = o.job_board
        if plans.get('notice'):
            env['g'](parent, e(plans.get('notice')), padTop=0).padBottom = 12
        if plans.get('jobs') is None:
            env['g'](parent, 'The job board is not running on this server.', padTop=0)
        elif board is None:
            o.want_read('job')
            body = env['card'](parent)
            t(body, d(e(o.job_message or 'Loading the job board...')), align=C.TOTOP)
        else:
            jobs_list(window, parent, board, o.job_status)

    def draw_jobs_aside(window, parent, block, scope, context):
        plans = scope['plans']
        corp = scope['corp']
        counts = corp_job_counts(corp, window.o.job_board)
        job_side(window, parent, plans, corp, counts)

    # ---- Stock tab: spare hulls and the ammo cards --------------------------------------

    def plan_stock(window, parent, stock):
        spares = int(stock.get('spares') or 0)
        toggled = window.o.plan_toggled
        body = env['card'](parent, 'Spare hulls', more='%d per step' % spares)
        if not stock.get('goals'):
            t(body, d('Nothing to stock.' if spares else 'The stockpile is off.'),
              align=C.TOTOP)
        for kit in stock.get('goals') or []:
            key = 's%s' % kit.get('goalID')
            status = kit.get('status') or 'unsupported'
            line = env['Clickable'](parent=body, align=C.TOTOP, height=22, hoverColor=RA,
                                    onClick=lambda key=key: window.o.toggle_plan(key))
            env['pin'](line, lambda holder, status=status: env['chip'](
                holder, status.capitalize(), align=C.CENTERRIGHT,
                tone=CORP_PLAN_TONES.get(status, 'off')), align=C.TORIGHT)
            t(line, '%s / %s' % (corp_count(kit.get('have')),
                                 corp_count(kit.get('quantity'))), align=C.TORIGHT,
              padTop=4, padRight=8)
            t(line, '%s <b>%s</b>  %s' % (m(CORP_ACCENT, '-' if key in toggled else '+'),
                                          e(kit.get('name') or ''),
                                          f(e(kit.get('fit') or 'hull only'))),
              align=C.TOLEFT, padTop=4)
            if key in toggled:
                window.PlanGoal(body, kit)

    def plan_ammo(window, parent, ammo, title, more):
        body = env['card'](parent, title, more=more)
        if not ammo:
            t(body, d('No ammo used. Each ratting trip draws one fitted load.'),
              align=C.TOTOP)
        for entry in ammo:
            line = r(body, 20)
            short = int(entry.get('short') or 0)
            # A bulk line short but not under its restock line (half the target) waits:
            # nothing is built yet.
            tag = ('Restock below %s' % corp_count(entry['restockBelow']), 'off') if entry.get('restockWaits') else (
                'Short', 'warn') if short else ('Ready', 'good')
            env['pin'](line, lambda holder, tag=tag: env['chip'](holder, tag[0],
                                                                 align=C.CENTERRIGHT,
                                                                 tone=tag[1]),
                       align=C.TORIGHT)
            t(line, '%s / %s' % (corp_count(entry.get('have')),
                                 corp_count(entry.get('target'))), align=C.TORIGHT,
              padTop=2, padRight=8)
            t(line, '<b>%s</b>' % e(entry.get('name') or ''), align=C.TOLEFT, padTop=2)

    def draw_stock_hulls(window, parent, block, scope, context):
        plans = scope['plans']
        plan_stock(window, parent, plans.get('stockpile') or {})

    def draw_ammo(window, parent, block, scope, context):
        ammo = lu_ui_eval(block.get('data'), scope, context['functions']) if block.get('data') else None
        plan_ammo(window, parent, ammo, block.get('title') or 'Ammo stock',
                  block.get('more') or '')

    # ---- Offices tab: the corp's other offices ------------------------------------------

    def plan_offices(window, parent, corp):
        small = window.size_class == 'small'
        for entry in corp_office_cards(corp):
            body = env['card'](parent)
            place = '%s %s' % (d(e(entry['system'])),
                               m(entry['securityColour'], entry['securityText']))
            head = r(body, 24)
            if entry['status']:
                env['pin'](head, lambda holder, status=entry['status']: env['chip'](
                    holder, status[0], tone=status[1], align=C.CENTERRIGHT), align=C.TORIGHT)
            t(head, '<b>%s</b>' % e(entry['name']), env['font'],
              align=C.TOLEFT if not small else C.TOALL, padRight=8, padTop=2, maxLines=1)
            if small:
                t(body, place, align=C.TOTOP)
            else:
                t(head, place, align=C.TOLEFT, padTop=3)
            for kind in entry['kinds']:
                if small:
                    t(body, '<b>%s</b>  %s %s' % (e(kind['label']), d(kind['figures']),
                                                  m(WARN, kind['transit'])), align=C.TOTOP,
                      padTop=2)
                    continue
                line = r(body, 22)
                env['line_under'](line)
                t(line, '%s  %s' % (d(kind['figures']), m(WARN, kind['transit'])),
                  align=C.TORIGHT, padTop=3)
                t(line, '<b>%s</b>' % e(kind['label']), align=C.TOLEFT, padTop=3)
            t(body, f(entry['footer']), align=C.TOTOP, padTop=6)

    def draw_offices(window, parent, block, scope, context):
        plan_offices(window, parent, scope['corp'])

    # ---- Work tab: couriers and R&D -----------------------------------------------------

    def work_who(corp):
        names = dict((member.get('characterID'), member.get('name'))
                     for member in corp.get('members') or [])
        return lambda memberID: e(names.get(memberID) or 'member %s' % memberID)

    def draw_couriers(window, parent, block, scope, context):
        plans = scope['plans']
        corp = scope['corp']
        work = plans.get('work') or {}
        who = work_who(corp)
        couriers = work.get('couriers') or {}
        active = couriers.get('active') or []
        body = env['card'](parent, 'Couriers',
                           more='%d under way' % len(active) if active else 'contracts assigned to the corp')
        if not active and not couriers.get('blocked') and not couriers.get('recent'):
            t(body, d('No corp courier contracts. Haulers take them when available.'),
              align=C.TOTOP)
        for haul in active:
            left = haul.get('secondsLeft')
            when = 'arrives in %dm' % max(1, (int(left) + 59) // 60) if left else (haul.get('stage') or '')
            t(body, '<b>%s</b> to %s%s  %s' % (
                who(haul.get('memberID')), e(haul.get('to') or ''),
                ' in %s' % e(haul['ship']) if haul.get('ship') else '',
                f('%s, %s ISK reward' % (when, F(haul.get('reward'))))),
              align=C.TOTOP, padTop=2)
        for line in couriers.get('blocked') or []:
            t(body, m(WARN, e(line.get('text') or '')), align=C.TOTOP, padTop=4)
        for line in couriers.get('recent') or []:
            outcome = line.get('outcome') or ''
            tone = m(BAD, e(outcome)) if outcome not in ('delivered', 'taken') else e(outcome)
            t(body, f('%s to %s: %s  %s' % (who(line.get('memberID')), e(line.get('to') or ''),
                                            tone, corp_ago(line.get('secondsAgo')))),
              align=C.TOTOP, padTop=2)

    def draw_research(window, parent, block, scope, context):
        plans = scope['plans']
        corp = scope['corp']
        work = plans.get('work') or {}
        who = work_who(corp)
        research = work.get('research') or {}
        projects = research.get('projects') or []
        body = env['card'](parent, 'R&D agents',
                           more='%d researching' % len(projects) if projects else 'industrialists with Science V')
        if not projects:
            t(body, d('No research yet. With Science V and a science skill, industrialists use the nearest compatible agent.'),
              align=C.TOTOP)
        for project in projects:
            t(body, '<b>%s</b>  %s with %s  %s' % (
                who(project.get('memberID')), e(project.get('field') or ''),
                e(project.get('agent') or ''), f('%s RP' % corp_count(project.get('points')))),
              align=C.TOTOP, padTop=2)
        for line in research.get('recent') or []:
            what = line.get('what') or ''
            detail = '%s x %s' % (corp_count(line.get('quantity')), line.get('name')) if what == 'handed in' else (
                '%s with %s' % (line.get('name') or '', line.get('agent') or ''))
            t(body, f('%s %s %s  %s' % (who(line.get('memberID')), e(what), e(detail),
                                        corp_ago(line.get('secondsAgo')))),
              align=C.TOTOP, padTop=2)
        t(body, f('Members pay 10,000 ISK per datacore. Industry gets them and traders sell spares.'),
          align=C.TOTOP, padTop=4)

    return {
        'columns': lu_ui_layout_columns(env),
        'production_blockers_left': draw_blockers_left,
        'production_blockers_aside': draw_blockers_aside,
        'production_jobs_left': draw_jobs_left,
        'production_jobs_aside': draw_jobs_aside,
        'production_stock_hulls': draw_stock_hulls,
        'production_ammo': draw_ammo,
        'production_offices': draw_offices,
        'production_couriers': draw_couriers,
        'production_research': draw_research,
    }


def lu_ui_members_components(env):
    # P4e of the Members page (owner 7 Dec): the member list and the Fits & ships tab (part
    # A), the Skills, Work and History detail tabs (part B) and the Summary tab (part C), drawn
    # from layouts/members.<tab>.json. Each block is the page's own code moved here call for
    # call (CorpView helpers stay in corpWindow.py), so the page looks unchanged; the layout
    # decides which blocks draw and in which order. The list's controls change only local UI
    # state (search text, career filter, group mode, sort key, the selected member); the fits
    # tab reads GetMemberDetail and clicks only local UI state; the skills tab has no
    # controls; the work and history tabs read GetMemberDetail's stats and their range/kind
    # chips and pager change only local UI state. The one block that writes a payload is
    # members_summary_attention: a CEO's Change button sends SetMemberRole (o.set_role).
    # env.get(): the kinds probe calls this builder with an empty env to list the block types.
    C = env.get('C')
    c = env.get('container')
    t = env.get('text')
    r = env.get('row')
    p = env.get('pin')
    h = env.get('chip')
    card = env.get('card')
    z = env.get('z')
    V = env.get('V')
    caps = env.get('caps')
    segmented_row = env.get('segmented_row')
    link = env.get('link')
    type_name = env.get('type_name')
    location_text = env.get('location_text')
    career_rgba = env.get('career_rgba')

    def stat_line(parent, key, value=None):
        # The page's B(): a line under a table, the label left and the value right.
        line = r(parent, 26)
        c(parent=line, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
        t(line, d(key), align=C.CENTERLEFT, maxLines=1)
        if value is not None:
            t(line, value, align=C.CENTERRIGHT, maxLines=1)
        return line

    def draw_members_body(window, parent, block, scope, context):
        # The body container the legacy PageMembers draws around the list.
        body = c(parent=parent, align=C.TOALL, state=C.UI_PICKCHILDREN)
        lu_ui_render(block.get('blocks') or [], body, scope, context)

    def draw_members_toolbar(window, parent, block, scope, context):
        # Search, the career filter chips and the group-by chips (PageMembers' toolbar).
        o = window.o
        members = scope.get('members') or []
        toolbar = r(parent, 28)
        window.SearchBox(toolbar, 118)
        counts = corp_career_counts(members)
        career = o.career_filter
        p(toolbar, lambda holder: h(holder, 'All %d' % len(members), on=career is None, height=22,
                                    align=C.CENTERLEFT,
                                    on_click=lambda: o.set_career_filter(None)), padRight=3)
        for role in CORP_CAREERS:
            if counts.get(role):
                p(toolbar, lambda holder, role=role: h(
                    holder, '%s %d' % (CORP_CAREER_SHORT[role], counts[role]), on=career == role,
                    height=22, dot=career_rgba(role), align=C.CENTERLEFT,
                    on_click=lambda: o.set_career_filter(role)), padRight=3)
        group_mode = o.member_group
        group_row = toolbar
        if window.size_class != 'large':
            group_row = r(parent, 28, padTop=4)
        for mode, label in reversed(corp_group_modes(members)):
            p(group_row, lambda holder, mode=mode, label=label: h(
                holder, label, on=group_mode == mode, height=22, align=C.CENTERLEFT,
                on_click=lambda: o.set_member_group(mode)), align=C.TORIGHT, padLeft=3)
        group_label = c(parent=group_row, align=C.TORIGHT, width=10, padLeft=8, padRight=4,
                        state=C.UI_DISABLED)
        group_label.width = t(group_label, f('Group by'), align=C.CENTERLEFT).textwidth + 2

    def draw_members_head(window, parent, block, scope, context):
        # The column header; a sortable column's label is the sort control (PageMembers).
        o = window.o
        header = r(parent, 24, padTop=12)
        env['line_under'](header)
        sort = o.member_sort
        for key, label, width in window.MemberColumns():
            cell = c(parent=header, align=C.TOLEFT if width else C.TOALL, width=width, padLeft=10,
                     state=C.UI_PICKCHILDREN)
            shown = e(label).upper()
            if key and key == sort:
                t(cell, m(CORP_ACCENT, '<b>%s %s</b>' % (shown, DOWN_ARROW)), align=C.CENTERLEFT)
            elif key:
                holder = env['Clickable'](parent=cell, align=C.TOLEFT, width=10, hoverColor=RA,
                                          onClick=lambda key=key: o.set_member_sort(key))
                label_widget = t(holder, f('<b>%s</b>' % shown), align=C.CENTERLEFT)
                holder.width = label_widget.textwidth + 2
            else:
                t(cell, f('<b>%s</b>' % shown), align=C.CENTERLEFT)

    def draw_members_rows(window, parent, block, scope, context):
        # The rows scroll; RenderMemberRows draws the groups and rows (PageMembers).
        window.member_rows = window.O('rows', parent=parent, align=C.TOALL)
        window.RenderMemberRows()

    def draw_members_fits_card(window, parent, block, scope, context):
        # MemberFits' left card: the corp fits table, the selected fit's modules and the
        # online check. The segmented control and the fit rows change only local UI state.
        o = window.o
        corp = scope['corp']
        member = scope['member']
        box = env['card'](parent, 'Corp fits for this member')
        p(box.lu_head, lambda holder: env['segmented_row'](
            holder, [('Their ladder', False), ('All corp fits', True)], o.fits_all, o.set_fits_all,
            align=C.CENTERRIGHT), align=C.TORIGHT)
        o.want_fits(member.get('characterID'))
        fits = o.fits
        if fits is None:
            t(box, d(e(o.fits_message or 'Reading the fits...')), align=C.TOTOP)
        else:
            small = window.size_class == 'small'
            columns = (('Fit', 0), ('Hull', 90), ('Can fly', 110)) if small else \
                (('Fit', 170), ('Hull', 90), ('Can fly', 110), ('What is missing', 0))
            head = r(box, 20)
            env['line_under'](head)
            for label, width in columns:
                t(c(parent=head, align=C.TOLEFT if width else C.TOALL, width=width, padLeft=6,
                    state=C.UI_DISABLED), f('<b>%s</b>' % label.upper()), align=C.CENTERLEFT)
            chosen = None
            for fit in fits:
                on = fit.get('rungID') == o.fit_open or (o.fit_open is None and chosen is None
                                                         and fit.get('state') == 'flying')
                if on:
                    chosen = fit
                window.FitLine(box, fit, columns, on)
            if not fits:
                t(box, d('This career has no steps with a fit yet.'), align=C.TOTOP, padTop=6)
            note = corp_cap_note(member)
            if note:
                t(box, f(escape(note)), align=C.TOTOP, padTop=6)
            chosen = chosen or (fits[0] if fits else None)
            if chosen is not None:
                t(box, env['caps']('Selected fit: %s (%s)' % (
                    chosen.get('fit') or chosen.get('label') or '?',
                    chosen.get('hull') or 'no hull')), align=C.TOTOP, padTop=12)
                flow = c(parent=box, align=C.TOTOP, height=22, padTop=4,
                         state=C.UI_PICKCHILDREN)
                window.ChipFlow(flow, chosen.get('modules') or ['no modules'])
                if chosen.get('state') != 'no_fit':
                    heavy = chosen.get('state') == 'too_heavy'
                    line = r(box, 22, padTop=6)
                    t(line, f('Online check'), align=C.TOLEFT, padTop=3)
                    p(line, lambda holder: h(holder, 'too heavy' if heavy else 'fits',
                                             tone='bad' if heavy else 'good',
                                             align=C.CENTERLEFT), padLeft=8)

    def draw_members_ships_card(window, parent, block, scope, context):
        # MemberShipsCard: the member's hangar, spare hull and losses, read from the member
        # row (the same method the legacy tab calls).
        window.MemberShipsCard(parent, scope['corp'], scope['member'])

    # ---- Part B: the Skills, Work and History detail tabs -------------------------------

    def draw_members_skills_training(window, parent, block, scope, context):
        # MemberSkills' TrainingCard: drawn only while the member has a next rung.
        member = scope['member']
        skills = member.get('skills') or {}
        target = skills.get('nextRung')
        if target:
            window.TrainingCard(parent, skills, target, career_rgba(member.get('careerRole')))

    def draw_members_skills_needed(window, parent, block, scope, context):
        # MemberSkills' "Needed for the X" card: the target's skill requirements.
        member = scope['member']
        skills = member.get('skills') or {}
        target = skills.get('nextRung')
        if not target:
            return
        box = card(parent, 'Needed for the %s' % (target.get('label') or 'next step'), padTop=12)
        for name, need, have in corp_skill_rows(target):
            line = stat_line(box, '%s %s' % (e(name), corp_level(need)))
            if have >= need:
                p(line, lambda holder: h(holder, 'trained', tone='good', align=C.CENTERLEFT),
                  align=C.TORIGHT)
            else:
                t(line, d('has %s' % corp_level(have)), align=C.CENTERRIGHT)

    def draw_members_skills_status(window, parent, block, scope, context):
        # MemberSkills' no-next-rung line: the top of the ladder, or the no-ladder hint.
        skills = scope['member'].get('skills') or {}
        if skills.get('nextRung'):
            return
        if skills.get('ladder'):
            t(parent, m(GOOD, 'Top of the ladder. Nothing left to train.'), align=C.TOTOP)
        else:
            z(parent, 'No ladder', "Build this career's ladder on the Ladders page.")

    def draw_members_skills_ladder(window, parent, block, scope, context):
        # MemberSkills' Ladder card: every rung, with the met ones marked.
        skills = scope['member'].get('skills') or {}
        if not skills.get('ladder'):
            return
        box = card(parent, 'Ladder', padTop=12)
        for index, rung in enumerate(skills.get('ladder') or []):
            line = stat_line(box, '%d %s %s' % (corp_step_number(rung, index), MIDDOT,
                                                e(rung.get('label') or '')))
            if rung.get('met'):
                p(line, lambda holder: h(holder, 'met', tone='good', align=C.CENTERLEFT),
                  align=C.TORIGHT)

    def draw_members_skills_note(window, parent, block, scope, context):
        # MemberSkills' closing line, drawn for every member.
        t(parent, f('Only ladder skills are shown.'), align=C.TOTOP, padTop=4)

    def draw_members_work_earning(window, parent, block, scope, context):
        # MemberWork's Earning card: windows and ISK earned, where they were and the rank.
        corp = scope['corp']
        member = scope['member']
        characterID = member.get('characterID')
        paid = corp_member_paid(corp, characterID)
        box = card(parent, 'Earning')
        figures = r(box, 46)
        V(figures, 'Windows', str(int(paid.get('windows') or 0)), width=0.5, height=46)
        V(figures, 'Earned', F(paid.get('gross')), width=0.5, height=46, padRight=0)
        windows = corp_member_windows(corp, characterID)
        systems = []
        for entry in windows:
            name = location_text(entry.get('systemID'))
            if name and name not in systems:
                systems.append(name)
        if windows:
            stat_line(box, 'Where, last %s' % q(len(windows), 'window'),
                      e(', '.join(systems) or '?'))
        rank = corp_member_rank(corp, member)
        if rank and paid.get('gross'):
            stat_line(box, 'Rank in %s by earned' % e(member.get('careerTitle') or 'career'),
                      '%d of %d' % rank)

    def draw_members_work_site(window, parent, block, scope, context):
        # MemberWork's Mining site card: only a mining window names a site.
        member = scope['member']
        last = (member.get('idle') or {}).get('lastWindow') or {}
        if last.get('activity') != 'mining':
            return
        site = card(parent, 'Mining site')
        for line in lu_ui_miner_lines(member):
            t(site, e(line), align=C.TOTOP, padTop=2, maxLines=1)

    def draw_members_work_planets(window, parent, block, scope, context):
        # MemberWork's PlanetsCard: the PI block of the stats read (nothing without one).
        stats = window.o.want_stats(scope['member'].get('characterID'))
        window.PlanetsCard(parent, (stats or {}).get('pi'))

    def draw_members_work_range(window, parent, block, scope, context):
        # MemberWork's "Recorded work" header with the range chips (local UI state only).
        o = window.o
        line = r(parent, 26, padBottom=8)
        t(line, caps('Recorded work'), align=C.TOLEFT, padTop=6)
        segmented_row(line, CORP_STAT_RANGES, o.stats_range,
                      lambda value: o.set_stats('stats_range', value), align=C.TORIGHT)

    def draw_members_work_sections(window, parent, block, scope, context):
        # MemberWork's recorded-work cards, or the reading / no-work line.
        o = window.o
        stats = o.want_stats(scope['member'].get('characterID'))
        if stats is None:
            t(parent, d('Reading...'), align=C.TOTOP)
            return
        sections = corp_work_sections(stats.get('totals'))
        for title, lines, types in sections:
            box = card(parent, title)
            for words, value in lines:
                stat_line(box, e(words), value)
            for typeID, count in sorted((types or {}).items(), key=lambda entry: -entry[1])[:12]:
                stat_line(box, e(type_name(typeID)), '{:,}'.format(int(count)))
        if not sections:
            t(parent, d('No work recorded in this range.'), align=C.TOTOP)

    def draw_members_work_recorded(window, parent, block, scope, context):
        # MemberWork's closing "Recorded from" line.
        stats = window.o.want_stats(scope['member'].get('characterID'))
        window.RecordedFrom(parent, stats)

    def draw_members_history_kinds(window, parent, block, scope, context):
        # MemberHistory's kind chips (local UI state only).
        o = window.o
        line = r(parent, 26, padBottom=8)
        segmented_row(line, [(label, key) for key, label, _ in CORP_HISTORY_KINDS], o.history_kind,
                      lambda value: o.set_stats('history_kind', value))

    def draw_members_history_recorded(window, parent, block, scope, context):
        # MemberHistory's "Recorded from" line, drawn under the kind chips.
        stats = window.o.want_stats(scope['member'].get('characterID'))
        window.RecordedFrom(parent, stats)

    def draw_members_history_events(window, parent, block, scope, context):
        # MemberHistory's event card and pager: only when the read has events.
        o = window.o
        stats = o.want_stats(scope['member'].get('characterID'))
        events = (stats or {}).get('events') or []
        if not events:
            return
        box = card(parent, padTop=8)
        for caption, event in corp_event_days(events):
            if caption:
                t(box, caps(caption), align=C.TOTOP, padTop=8)
            words = e(event.get('text') or '')
            if event.get('isk'):
                words += '  ' + d('%s ISK' % F(event['isk']))
            stat_line(box, corp_clock(event.get('t')), words)
        offset = int(stats.get('offset') or 0)
        pages = r(parent, 24)
        if offset + len(events) < int(stats.get('eventCount') or 0):
            link(pages, 'Older', lambda: o.set_stats('history_offset', offset + 30), align=C.TORIGHT)
        if offset:
            link(pages, 'Newer', lambda: o.set_stats('history_offset', max(0, offset - 30)))

    def draw_members_history_nothing(window, parent, block, scope, context):
        # MemberHistory's "nothing of this kind" line: a filtered kind with no events.
        o = window.o
        stats = o.want_stats(scope['member'].get('characterID'))
        events = (stats or {}).get('events') or []
        if events:
            return
        if stats is not None and o.history_kind != 'all':
            t(parent, d('Nothing of this kind recorded yet.'), align=C.TOTOP)

    def draw_members_history_rollup(window, parent, block, scope, context):
        # MemberHistory's hour rollup card (windows, losses, joined): the no-events view.
        o = window.o
        corp = scope['corp']
        member = scope['member']
        stats = o.want_stats(member.get('characterID'))
        events = (stats or {}).get('events') or []
        if events:
            return
        if stats is not None and o.history_kind != 'all':
            return
        box = card(parent, padTop=8)
        windows = corp_member_windows(corp, member.get('characterID'))
        for hour, count, gross, systems, activities in corp_hour_rollup(windows):
            where = ', '.join(name for name in (location_text(systemID) for systemID in systems) if name)
            what = ', '.join(CORP_ACTIVITY_SHORT.get(activity, activity).lower() for activity in activities)
            stat_line(box, '%s %s' % (corp_day(hour), corp_clock(hour)), '%s%s %s %s ISK%s' % (
                q(count, 'window'), (' (%s)' % e(what)) if what else '', MIDDOT, F(gross),
                (' %s %s' % (MIDDOT, e(where))) if where else ''))
        for claim in corp_member_claims(corp, member.get('characterID')):
            stat_line(box, 'Lost %s' % e(claim.get('hullName') or 'a hull'),
                      corp_claim_lines(claim)[1])
        if member.get('joinedAtMs'):
            stat_line(box, '%s %s' % (corp_day(member['joinedAtMs']), corp_clock(member['joinedAtMs'])),
                      'Joined the corp')

    def draw_members_summary_ladder(window, parent, block, scope, context):
        # The Summary tab's Career ladder card: next step, training, second ships.
        member = scope['member']
        window.SummaryLadder(parent, member, career_rgba(member.get('careerRole')))

    def draw_members_summary_attention(window, parent, block, scope, context):
        # The Needs attention card. For the CEO it carries the Career row: the combo only
        # picks a career (local state) and Change presses o.set_role(characterID, choice),
        # which sends SetMemberRole - the same call, the same payload as before the layout.
        window.SummaryAttention(parent, scope['corp'], scope['member'], controls=True)

    def draw_members_summary_now(window, parent, block, scope, context):
        # The Right now card (its Operation link opens that op's page: local state only).
        window.MemberNow(parent, scope['corp'], scope['member'])

    def draw_members_summary_hours(window, parent, block, scope, context):
        # The Online hours card: only for a member who is online and has a schedule read.
        member = scope['member']
        stats = window.o.want_stats(member.get('characterID'))
        if corp_member_online(member):
            window.MemberHours(parent, member, stats)

    def draw_members_summary_earned(window, parent, block, scope, context):
        # The Earned per day card (7-day column chart) and its Recorded from line.
        member = scope['member']
        stats = window.o.want_stats(member.get('characterID'))
        window.SummaryEarned(parent, member, career_rgba(member.get('careerRole')), stats)

    return {
        'columns': lu_ui_layout_columns(env),
        'members_body': draw_members_body,
        'members_fits_card': draw_members_fits_card,
        'members_head': draw_members_head,
        'members_rows': draw_members_rows,
        'members_ships_card': draw_members_ships_card,
        'members_skills_ladder': draw_members_skills_ladder,
        'members_skills_needed': draw_members_skills_needed,
        'members_skills_note': draw_members_skills_note,
        'members_skills_status': draw_members_skills_status,
        'members_skills_training': draw_members_skills_training,
        'members_summary_attention': draw_members_summary_attention,
        'members_summary_earned': draw_members_summary_earned,
        'members_summary_hours': draw_members_summary_hours,
        'members_summary_ladder': draw_members_summary_ladder,
        'members_summary_now': draw_members_summary_now,
        'members_toolbar': draw_members_toolbar,
        'members_history_events': draw_members_history_events,
        'members_history_kinds': draw_members_history_kinds,
        'members_history_nothing': draw_members_history_nothing,
        'members_history_recorded': draw_members_history_recorded,
        'members_history_rollup': draw_members_history_rollup,
        'members_work_earning': draw_members_work_earning,
        'members_work_planets': draw_members_work_planets,
        'members_work_range': draw_members_work_range,
        'members_work_recorded': draw_members_work_recorded,
        'members_work_sections': draw_members_work_sections,
        'members_work_site': draw_members_work_site,
    }


def lu_ui_operations_components(env):
    # P4e of the Operations page (owner 7 Dec): layouts/operations.main.json decides the side
    # list and the detail. The block bodies are the page's own methods (OpSide, OpNone,
    # ReportDetail, OpDetail in corpWindow.py), so every control sends exactly the call it
    # sent before the layout: + New op and the Mining/Fleet/Roam draft entries (CreateOp),
    # Call now (CallOp), In 30 min and the schedule field (ScheduleOp), Cancel (CloseOp),
    # Reinforce (ReinforceOp), Recall all (RecallOp), the setup fields (SetOpSlots,
    # SetOpTarget, SetOpRoamLength, SetOpHoldLimit, SetOpRole), the belt pick and the squad
    # orders (OrderSquad), the attendee share and the rules (SetOpRules) and the escape switch
    # (SetOpEscape). The press rows in playerCorpOperationsPress.test.js pin them all.
    # env.get(): the kinds probe calls this builder with an empty env to list the block types.

    def draw_operations_side(window, parent, block, scope, context):
        # The side list: the op cards, the finished reports and + New op.
        window.OpSide(parent, scope['ops'], scope['open_ops'], scope['reports'], scope['chosen'])

    def draw_operations_none(window, parent, block, scope, context):
        # The detail when no op is open and no report is chosen: the draft buttons.
        if scope['chosen'] is None:
            window.OpNone(parent, scope['ops'], scope['open_ops'])

    def draw_operations_report(window, parent, block, scope, context):
        # The detail of a finished op (read only).
        chosen = scope['chosen']
        if chosen is not None and (chosen.get('closedAtMs') is not None or chosen in scope['reports']):
            window.ReportDetail(parent, chosen)

    def draw_operations_op(window, parent, block, scope, context):
        # The detail of an open op: its controls (calls, setup, rules, squads).
        chosen = scope['chosen']
        if chosen is not None and not (chosen.get('closedAtMs') is not None
                                       or chosen in scope['reports']):
            window.OpDetail(parent, scope['corp'], chosen)

    return {
        'operations_none': draw_operations_none,
        'operations_op': draw_operations_op,
        'operations_report': draw_operations_report,
        'operations_side': draw_operations_side,
    }
