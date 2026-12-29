# Draws LU Corp's Settings pages (one per topic, from client/layouts/settings.<topic>.json)
# with the headless renderer, then each setting's editor opened, and a member's view, and
# prints one JSON line: the DrawLayoutPage decisions per state, the renderer's problems and
# the text dumps (tags stripped), for playerCorpSettingsLayout.test.js. With --layouts none
# every page falls back to its own code, so the fallback draws the plain list.
#
#   python3 -I server/tests/helpers/playerCorp/corp_settings_probe.py [--corp MOCK.json]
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
    # Draw the page the way the preview tool does (twice, letting the deferred work run),
    # then dump the whole window. The footer's age is pinned so two runs compare equal.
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
    parser = argparse.ArgumentParser(description='Draw the Settings topics and their editors.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--layouts', choices=('auto', 'none'), default='auto',
                        help='auto: the client layouts; none: draw every page from its own code')
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    if args.layouts == 'none':
        os.environ['LU_LAYOUTS_JSON'] = '{}'
    corp, mock_name = preview.load_corp(args.corp)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(args.window, args.corp_window)
    exec(compile(source, args.corp_window, 'exec'), scope)
    controller = scope['make_corp_window'](preview.make_kit([], []))
    renderer.CURRENT['corp'] = corp
    controller.open()

    member = copy.deepcopy(corp)
    member['isCEO'] = False
    # The stock sample has no PI, reserve, stance, fund-reserve, buyable-ship or hauler-route settings, so
    # its editor rows do not exist; a rich copy carries them, one editor state each.
    rich = copy.deepcopy(corp)
    rich['plans'].setdefault('pi', {})['weeks'] = 2
    rich['plans'].setdefault('funding', {})['reservePercent'] = 25
    rich['plans']['funding']['stance'] = 'steady'
    rich['plans']['shipBuying'] = {'enabled': False, 'available': True}
    rich['plans']['haulRoutes'] = {'style': 'shorter'}
    rich['treasury']['automaticSpendingReserve'] = 600000000
    topics = scope['CORP_SETTINGS_TOPICS']
    states = []
    for topic, _ in topics:
        states.append(('topic:%s' % topic, topic, None, corp))
    for topic, _ in topics:
        for entry in scope['corp_settings_rows'](corp, topic):
            # 'tax' has no editor of its own (its Edit link opens the EVE Corporation window).
            if entry.get('edit') and entry['key'] != 'tax':
                states.append(('edit:%s:%s' % (topic, entry['key']), topic, entry['key'], corp))
    for entry in scope['corp_settings_rows'](rich, 'industry'):
        if entry['key'] == 'piWeeks':
            states.append(('edit:rich:industry:piWeeks', 'industry', entry['key'], rich))
    for entry in scope['corp_settings_rows'](rich, 'wallet'):
        if entry['key'] in ('spendingReserve', 'reserve', 'stance'):
            states.append(('edit:rich:wallet:%s' % entry['key'], 'wallet', entry['key'], rich))
    for entry in scope['corp_settings_rows'](rich, 'ships'):
        if entry['key'] == 'buying':
            states.append(('edit:rich:ships:buying', 'ships', entry['key'], rich))
        if entry['key'] == 'haulRoutes':
            states.append(('rich:ships', 'ships', None, rich))
            states.append(('edit:rich:ships:haulRoutes', 'ships', entry['key'], rich))
    # The wallet topic's surplus-sales card, when the server sends blocked lines and a sale.
    selling = copy.deepcopy(corp)
    selling['plans']['funding']['blocked'] = [{'text': '15 unclaimed sale jobs'}]
    selling['plans']['funding']['sales'] = [{'value': 1200000, 'secondsAgo': 300,
                                             'lines': [{'quantity': 1500, 'name': 'Tritanium'}]}]
    states.append(('wallet:sales', 'wallet', None, selling))
    if topics:
        states.append(('member:%s' % topics[0][0], topics[0][0], None, member))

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
        for label, topic, edit, state_corp in states:
            controller.page = 'settings'
            controller.settings_topic = topic
            controller.setting_edit = edit
            before = len(decisions)
            try:
                report['states'][label] = show(controller, problems, label, state_corp)
            except Exception:
                problems.append('%s: %s' % (label, traceback.format_exc()))
            found = decisions[before:]
            report['layouts'][label] = list(found[-1]) if found else None
    finally:
        view_class.DrawLayoutPage = original
    first = report['layouts'].get(states[0][0]) if states else None
    report['layout'] = first
    print(json.dumps(report))
    return 0 if not problems else 1


if __name__ == '__main__':
    sys.exit(main())
