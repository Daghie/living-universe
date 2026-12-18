# Draws LU Corp's window with the two public-build switches set the way luCommand/server.js sends them
# (LU_COMMAND_ENABLED, LU_CORP_OPS_ENABLED) and prints one JSON line: the window text on the Overview page,
# the page after go('operations'), the nav keys, and the drawn Operations page text. For luHideCommandOps.test.js.
#
#   python3 -I server/tests/helpers/playerCorp/corp_hide_probe.py --command on|off|unset --ops on|off|unset
#
# No client, no server, no world: corp_window_preview.py's stand-in widgets. ASCII only.

import argparse
import io
import json
import os
import re
import sys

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


def draw(controller, problems, label):
    renderer.Widget.callbacks = []
    del renderer.DRAWN[:]
    controller.view.Render()
    renderer.run_tasks(problems, label)
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, label)
    return dump(controller)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--command', choices=('on', 'off', 'unset'), default='unset')
    parser.add_argument('--ops', choices=('on', 'off', 'unset'), default='unset')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH)
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'))
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    corp, mock_name = preview.load_corp(None)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(args.window, args.corp_window)
    if args.command != 'unset':
        scope['LU_COMMAND_ENABLED'] = args.command == 'on'
    if args.ops != 'unset':
        scope['LU_CORP_OPS_ENABLED'] = args.ops == 'on'
    exec(compile(source, args.corp_window, 'exec'), scope)
    controller = scope['make_corp_window'](preview.make_kit([], []))
    renderer.CURRENT['corp'] = corp
    controller.open()
    controller.corp = corp
    controller.size_class = 'large'
    problems = []
    report = {'corp': mock_name, 'problems': problems}
    controller.page = 'overview'
    report['overview'] = draw(controller, problems, 'overview')
    controller.go('operations')
    report['pageAfterGoOperations'] = controller.page
    report['afterGo'] = draw(controller, problems, 'after-go')
    report['navKeys'] = [key for _group, entries in scope['corp_nav']() for key, _label in entries]
    # Every other page still draws with the switches as given.
    report['pages'] = {}
    for page in ('members', 'miners', 'production', 'queue', 'finance', 'settings'):
        controller.go(page)
        report['pages'][page] = [controller.page, bool(draw(controller, problems, page))]
    print(json.dumps(report, sort_keys=True))
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
