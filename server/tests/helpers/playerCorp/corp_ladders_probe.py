# Draws LU Corp's Ladders page from client/layouts/ladders.main.json with the headless
# renderer: the default view, the help page, setup problems, the All view, every ladder, the
# first step of every ladder opened, a member's view and a server without reference data.
# Prints one JSON line: the DrawLayoutPage decisions per state, the renderer's problems and
# the text dumps (tags stripped), for playerCorpLaddersLayout.test.js. With --layouts none the
# page falls back to its own plain list.
#
#   python3 -I server/tests/helpers/playerCorp/corp_ladders_probe.py [--corp MOCK.json]
#       [--corp-window corpWindow.py] [--window window.py] [--layouts auto|none]
#
# No client, no server, no world: corp_window_preview.py's stand-in widgets. ASCII only.

import argparse
import copy
import io
import json
import os
import re
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402

UPDATED = re.compile(r'Updated \d+s ago')


def dump(controller):
    width, height = preview.SIZES['large']
    rows = []
    preview.layout(controller.view.window.content,
                   {'x': 0.0, 'y': 0.0, 'w': float(width), 'h': float(height)}, 0, rows)
    return UPDATED.sub('Updated Ns ago', '\n'.join(preview.dump_text(rows)))


def show(controller, problems, label, corp):
    # Draw twice, as the preview tool does (deferred work runs between the draws), then dump
    # the whole window. The footer's age is pinned so two runs compare equal.
    controller.corp = corp
    renderer.CURRENT['corp'] = corp
    renderer.Widget.callbacks = []
    del renderer.DRAWN[:]
    controller.view.Render()
    renderer.run_tasks(problems, label)
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, label)
    return dump(controller)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Draw the Ladders page in its views and steps.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--layouts', choices=('auto', 'none'), default='auto',
                        help='auto: the client layouts; none: draw the page from its own code')
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    if args.layouts == 'none':
        os.environ['LU_LAYOUTS_JSON'] = '{}'
    corp, mock_name = preview.load_corp(args.corp)
    # The words the server sends (corpLadders.describeLadderSetup), so the help page lists every ladder.
    mains = ['Miner', 'Combat', 'Fleet Logistics', 'Explorer', 'Industrial']
    subs = [('Salvager', 'Fleet Logistics', True), ('Mining Logistics', 'Miner', True),
            ('Combat Supply Hauler', 'Combat', True), ('Tackle', 'Combat', True), ('Scout', 'Combat', True),
            ('Hauler', 'Industrial', False), ('Trader', 'Industrial', False), ('Scientist', 'Industrial', False)]
    if isinstance(corp.get('ladderSetup'), dict) and not corp['ladderSetup'].get('words'):
        corp['ladderSetup']['words'] = ([{'word': w, 'of': None, 'inUse': True} for w in mains] +
                                        [{'word': w, 'of': of, 'inUse': True, 'secondShip': second}
                                         for w, of, second in subs])
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(args.window, args.corp_window)
    exec(compile(source, args.corp_window, 'exec'), scope)
    controller = scope['make_corp_window'](preview.make_kit([], []))
    renderer.CURRENT['corp'] = corp
    controller.open()

    states = [('default', None, corp), ('help', 'help', corp), ('problems', ('problems', None), corp),
              ('all', ('all', None), corp)]
    grid = scope['corp_ladder_grid'](corp)
    for entry in grid['rows']:
        states.append(('row:%s' % entry['key'], (entry['key'], None), corp))
        steps = [cell['step'] for cell in entry['cells'] if cell]
        if steps:
            states.append(('step:%s:%d' % (entry['key'], steps[0]), (entry['key'], steps[0]), corp))
    all_plans = ((corp.get('ladderSetup') or {}).get('allPlans') or [])
    if all_plans:
        step = int(all_plans[0].get('step') or 1)
        states.append(('step:all:%d' % step, ('all', step), corp))
    # Owner playtest 15 Dec, items 14/15: PI is a picker entry under All, drawn in every state.
    states.append(('pi', ('pi', None), corp))
    pi_none = copy.deepcopy(corp)
    pi_none['ladderSetup']['piRow'] = {'state': 'none', 'reason': None, 'colonies': 0, 'pilots': [], 'last': None,
                                       'next': None, 'flying': [], 'notes': []}
    states.append(('pi:none', ('pi', None), pi_none))
    states.append(('all:pi-none', ('all', None), pi_none))
    pi_running = copy.deepcopy(pi_none)
    pi_running['ladderSetup']['piRow'] = {'state': 'running', 'reason': None, 'colonies': 1,
                                          'pilots': [{'name': 'Pilot One', 'step': 2}], 'last': None,
                                          'next': {'at': 4102444800000, 'due': True, 'pilot': 'Pilot One', 'planet': 'Sky II'},
                                          'flying': [], 'notes': []}
    states.append(('pi:running', ('pi', None), pi_running))
    member = copy.deepcopy(corp)
    member['isCEO'] = False
    states.append(('member:problems', ('problems', None), member))
    no_refdata = copy.deepcopy(corp)
    no_refdata['ladderSetup'] = {'available': False}
    states.append(('no-refdata', ('problems', None), no_refdata))
    no_setup = copy.deepcopy(corp)
    no_setup.pop('ladderSetup', None)
    states.append(('no-setup', ('problems', None), no_setup))

    problems = []
    decisions = []
    view_class = type(controller.view)
    original = view_class.DrawLayoutPage

    def watched(self, key, parent, scope, restore=None):
        applied = original(self, key, parent, scope, restore)
        decisions.append((key, bool(applied)))
        return applied

    view_class.DrawLayoutPage = watched
    report = {'corp': mock_name, 'layout': None, 'layouts': {}, 'problems': problems, 'states': {}}
    try:
        for label, view, state_corp in states:
            controller.page = 'ladders'
            controller.ladder_view = view
            before = len(decisions)
            try:
                report['states'][label] = show(controller, problems, label, state_corp)
            except Exception:
                problems.append('%s: %s' % (label, traceback.format_exc()))
            found = decisions[before:]
            report['layouts'][label] = list(found[-1]) if found else None
    finally:
        view_class.DrawLayoutPage = original
    report['layout'] = report['layouts'].get('default')
    print(json.dumps(report))
    return 0 if not problems else 1


if __name__ == '__main__':
    sys.exit(main())
