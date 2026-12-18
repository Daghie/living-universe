# The mock corps the press-every-control rows draw (corp_window_press.py). Each case is one
# GetCorp reply of the render harness's sample corp with its Operations data (or one member)
# replaced, so every branch of the Operations page and of the Members Summary tab draws its
# controls. ASCII only; nothing here reads a database or starts a client.

import copy

import corp_window_render as renderer

STAGING = {'systemName': 'Testsystem', 'beltID': None,
           'belts': [{'id': 40001, 'name': 'Belt One'}, {'id': 40002, 'name': 'Belt Two'}]}
SITES = [{'siteID': 's-anomaly', 'kind': 'rat_site', 'name': 'Hidden Hideaway', 'difficulty': 3},
         {'siteID': 's-signature', 'kind': 'hostile_site', 'name': 'Forsaken Rally Point', 'difficulty': None}]


def attendees(count, state='staged'):
    return [{'characterID': 7000 + number, 'name': 'Pilot %d' % number, 'shipName': 'Ship %d' % number,
             'state': state, 'kills': number, 'minedM3': 100 * number} for number in range(1, count + 1)]


def preview(attending, refused, refused_total=None):
    return {'attending': [{'characterID': 7100 + number, 'name': 'Answer %d' % number, 'jumps': number,
                           'fleetRole': 'dps' if number % 2 else ''} for number in range(1, attending + 1)],
            'refused': [{'characterID': 7200 + number, 'name': 'Home %d' % number, 'reason': 'no ship'}
                        for number in range(1, refused + 1)],
            'refusedTotal': refused_total if refused_total is not None else refused}


def op(kind, status, **extra):
    fleet = kind in ('fleet', 'roam')
    made = {'opID': 'op-%s-%s' % (kind, status), 'name': '%s %s' % (kind.capitalize(), status), 'type': kind,
            'status': status, 'staging': dict(STAGING), 'jumpRange': 4, 'attendees': [],
            'slots': [{'slot': 'dps' if fleet else 'miner', 'label': 'DPS' if fleet else 'Miners', 'size': 3},
                      {'slot': 'logi' if fleet else 'hauler', 'label': 'Logistics' if fleet else 'Haulers',
                       'size': 1}],
            'holdLimit': {'minutes': 60, 'secondsLeft': 1800}, 'preview': preview(2, 6, 9),
            'targetOptions': SITES, 'target': {'kind': 'hold'}, 'attendeeSharePercent': 20,
            'profitShare': True, 'roe': {'mode': 'npcs'}, 'roeText': 'Hostile NPCs only',
            'escape': {'on': True, 'available': True},
            'route': {'systems': [{'name': 'Alpha'}, {'name': 'Beta'}, {'name': 'Gamma'}]},
            'events': [{'atMs': 1000, 'text': 'Drafted'}, {'atMs': 2000, 'text': 'Called'}]}
    made.update(extra)
    return made


def report(kind):
    fleet = kind != 'mining'
    return {'opID': 'rep-%s' % kind, 'name': 'Finished %s' % kind, 'type': kind, 'closedAtMs': 5000,
            'durationMs': 1800000, 'staging': dict(STAGING), 'attendance': [
                {'characterID': 7001, 'name': 'Pilot 1', 'shipName': 'Ship 1', 'kills': 3, 'minedM3': 900,
                 'share': 12.5, 'lost': False, 'left': False, 'escapes': 1, 'leftDamaged': True},
                {'characterID': 7002, 'name': 'Pilot 2', 'shipName': 'Ship 2', 'kills': 1, 'minedM3': 300,
                 'lost': True}], 'losses': [{'name': 'Ship 2'}],
            'combat': {'kills': 4, 'bounty': 100, 'loot': 50} if fleet else {},
            'oreM3': 1200, 'oreValue': 5000, 'ore': [] if fleet else [
                {'name': 'Veldspar', 'quantity': 900}, {'name': 'Scordite', 'quantity': 300}],
            'deposit': {'delivered': True}}


def with_ops(corp, ops, reports=(), ceo=True, busy=False):
    corp['isCEO'] = ceo
    corp['ops'] = {'isCEO': ceo, 'live': True, 'limits': {'maxOpen': 5, 'maxSlot': 20, 'maxJumpRange': 10,
                                                          'holdLimitMinutes': {'min': 10, 'max': 480}},
                   'ops': list(ops), 'reports': list(reports)}
    return corp


def mining_running():
    return op('mining', 'running', attendees=attendees(3), runningSeconds=900, nextChunkSeconds=120,
              squads=[{'squadID': 'miner', 'slot': 'miner', 'label': 'Miners', 'members': [7001, 7002],
                       'order': {'kind': 'standby'}},
                      {'squadID': 'hauler', 'slot': 'hauler', 'label': 'Haulers', 'members': [7003],
                       'order': {'kind': 'haul'}}],
              ore=[{'name': 'Veldspar', 'quantity': 900}, {'name': 'Scordite', 'quantity': 300}],
              refusedAtCall=[{'name': 'Stayed %d' % number, 'reason': 'no hull'} for number in range(1, 7)],
              refusedCallTotal=9, oreM3=1200, payment={}, oreAppraisal={})


def build(name):
    corp = renderer.sample_corp()
    corp = copy.deepcopy(corp)
    if name == 'ceo-empty':
        return with_ops(corp, [])
    if name == 'member-empty':
        return with_ops(corp, [], ceo=False)
    if name == 'ceo-full':
        return with_ops(corp, [op('mining', 'draft', opID='full%d' % number, name='Full %d' % number)
                               for number in range(5)])
    if name == 'ceo-draft-fleet':
        return with_ops(corp, [op('fleet', 'draft'), op('mining', 'draft')], [report('mining')])
    if name == 'ceo-draft-fleet-who':
        made = with_ops(corp, [op('fleet', 'draft')])
        made['_press_who_open'] = ['op-fleet-draft']
        return made
    if name == 'ceo-draft-fleet-share':
        return with_ops(corp, [op('fleet', 'draft', requiresPilotProfitShare=True, attendeeSharePercent=None)])
    if name == 'ceo-draft-roam':
        return with_ops(corp, [op('roam', 'draft', escape={'on': False, 'available': False,
                                                            'reason': 'core_too_old'})])
    if name == 'ceo-draft-mining-share':
        return with_ops(corp, [op('mining', 'draft', requiresPilotProfitShare=True, attendeeSharePercent=None,
                                  oreAppraisal={}, payment={})])
    if name == 'ceo-scheduled-fleet':
        return with_ops(corp, [op('fleet', 'scheduled', scheduledInSeconds=1800)])
    if name == 'ceo-scheduled-mining':
        return with_ops(corp, [op('mining', 'scheduled', scheduledInSeconds=600)])
    if name == 'ceo-running-mining':
        return with_ops(corp, [mining_running()])
    if name == 'ceo-waiting-mining':
        waiting = mining_running()
        waiting.update(status='rallying', waitingForOrder=True, waitingTimeoutSeconds=300,
                       attendees=attendees(2, 'docked'))
        return with_ops(corp, [waiting])
    if name == 'ceo-running-fleet':
        fleet = op('fleet', 'running', attendees=attendees(3), runningSeconds=900,
                   squads=[{'squadID': 'dps', 'slot': 'dps', 'label': 'DPS', 'members': [7001, 7002],
                            'order': {'kind': 'engage'}}],
                   combat={'kills': 5, 'bounty': 1000, 'loot': 500}, refusedAtCall=[])
        return with_ops(corp, [fleet])
    if name == 'ceo-returning-fleet':
        return with_ops(corp, [op('fleet', 'returning', attendees=attendees(2, 'returning'))])
    if name == 'ceo-report-mining':
        return with_ops(corp, [], [report('mining')])
    if name == 'ceo-report-fleet':
        return with_ops(corp, [], [report('fleet')])
    if name == 'member-running-mining':
        return with_ops(corp, [mining_running()], ceo=False)
    if name == 'member-draft-fleet':
        return with_ops(corp, [op('fleet', 'draft')], ceo=False)
    if name.startswith('summary-'):
        corp['isCEO'] = name != 'summary-member'
        corp['ops'] = dict(corp.get('ops') or {}, isCEO=corp['isCEO'])
        member = (corp.get('members') or [{}])[0]
        if name == 'summary-ceo-changed':
            corp['_press_role_choice'] = next(role for role in ('miner', 'combat', 'logistics')
                                              if role != member.get('careerRole'))
        if name == 'summary-ceo-busy':
            corp['_press_busy'] = True
            corp['_press_role_choice'] = next(role for role in ('miner', 'combat', 'logistics')
                                              if role != member.get('careerRole'))
        if name == 'summary-ceo-warnings':
            member['warnings'] = [{'message': 'No fit'}, {'message': 'Skills short'}]
        if name == 'summary-ceo-top':
            member['skills'] = dict(member.get('skills') or {}, nextRung=None)
        return corp
    raise SystemExit('no press case %r' % (name,))


SUMMARY_CASES = ['summary-ceo', 'summary-ceo-changed', 'summary-ceo-busy', 'summary-member',
                 'summary-ceo-warnings', 'summary-ceo-top']
VIEWS = dict((name, 'member:summary') for name in SUMMARY_CASES)
CASES = SUMMARY_CASES + ['ceo-empty', 'member-empty', 'ceo-full', 'ceo-draft-fleet', 'ceo-draft-fleet-who', 'ceo-draft-fleet-share', 'ceo-draft-roam',
         'ceo-draft-mining-share', 'ceo-scheduled-fleet', 'ceo-scheduled-mining', 'ceo-running-mining',
         'ceo-waiting-mining', 'ceo-running-fleet', 'ceo-returning-fleet', 'ceo-report-mining',
         'ceo-report-fleet', 'member-running-mining', 'member-draft-fleet']
