# Draws LU Corp's Centers page from its layout file (client/layouts/centers.main.json) with
# the headless renderer, then toggles one center's collapsible distribution boxes open and
# draws it again. Prints one JSON line: the DrawLayoutPage decisions, the renderer's problems
# and the two text dumps (tags stripped), for playerCorpCentersLayout.test.js.
#
#   python3 -I server/tests/helpers/playerCorp/corp_centers_probe.py [--corp MOCK.json]
#       [--corp-window corpWindow.py] [--view centers] [--center hq]
#
# No client, no server, no world: corp_window_preview.py's stand-in widgets. ASCII only.

import argparse
import io
import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402


def dump(controller, width=None):
    size_width, height = preview.SIZES['large']
    width = width or size_width
    rows = []
    preview.layout(controller.view.window.content,
                   {'x': 0.0, 'y': 0.0, 'w': float(width), 'h': float(height)}, 0, rows)
    return '\n'.join(preview.dump_text(rows))


def main(argv=None):
    parser = argparse.ArgumentParser(description='Draw the Centers page, closed and with one center open.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--view', default='centers', help='the page to draw')
    parser.add_argument('--center', default='hq', help='the center key to open (default hq)')
    parser.add_argument('--width', type=int, help='window width in points (default: the large size)')
    parser.add_argument('--size', default='large', choices=sorted(preview.SIZES), help='the window size class')
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    corp, mock_name = preview.load_corp(args.corp)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    controller, seen, problems = preview.draw_view(source, args.corp_window, corp, args.view,
                                                   args.size, args.window)
    report = {'corp': mock_name, 'layout': seen[-1] if seen else None,
              'problems': [problem.splitlines()[-1] if problem.splitlines() else problem
                           for problem in problems]}
    try:
        report['closed'] = dump(controller, args.width)
        controller.toggle_center('center:%s' % args.center)
        controller.view.Render()
        renderer.run_tasks(problems, 'centers open')
        report['open'] = dump(controller, args.width)
    except Exception:
        report['problems'].append('toggle: %s' % traceback.format_exc())
    print(json.dumps(report))
    return 0


if __name__ == '__main__':
    sys.exit(main())
