# Draws the Corp window's "Where my miners are" page (page 'miners', drawn from
# layouts/miners.main.json by default) with the headless renderer, and prints one JSON line:
# the DrawLayoutPage decision, the renderer's problems and the text dump (tags stripped), for
# playerCorpWhereMiners.test.js. --members N trims the corp to its first N members (the 0 and
# 1 miner rows); --member-index N draws the Work tab of that member (0-based, the combat row);
# --no-layouts drops every layout so the page's own fallback draws; --view member:work draws
# a member's Work tab (the same three lines). No client, no server, no world. ASCII only.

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


def dump(controller):
    width, height = preview.SIZES['large']
    rows = []
    preview.layout(controller.view.window.content,
                   {'x': 0.0, 'y': 0.0, 'w': float(width), 'h': float(height)}, 0, rows)
    return '\n'.join(preview.dump_text(rows))


def main(argv=None):
    parser = argparse.ArgumentParser(description='Draw the Miners page (and a member Work tab).')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--view', default='miners', help='the view to draw (default miners)')
    parser.add_argument('--members', type=int, help='keep only the first N members')
    parser.add_argument('--member-index', type=int,
                        help='rotate the corp so member N (0-based) is the Work tab opened')
    parser.add_argument('--repeat', type=int,
                        help='make N miners of the first member (same system), ids 100+')
    parser.add_argument('--flip', help='then flip this My miners group key (e.g. miners:Obe) with '
                                       'controller.toggle_miners and dump again as text_flipped')
    parser.add_argument('--no-layouts', action='store_true',
                        help="draw with no layout files (the page's own fallback)")
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    corp, mock_name = preview.load_corp(args.corp)
    if args.member_index is not None and corp.get('members'):
        index = max(0, min(len(corp['members']) - 1, args.member_index))
        corp['members'] = corp['members'][index:] + corp['members'][:index]
    if args.members is not None:
        corp['members'] = (corp.get('members') or [])[:max(0, args.members)]
    if args.repeat:
        first = corp['members'][0]
        corp['members'] = [dict(first, characterID=100 + n, name='Clone %d' % n) for n in range(args.repeat)]
    if args.no_layouts:
        os.environ['LU_LAYOUTS_JSON'] = '{}'
    else:
        os.environ.pop('LU_LAYOUTS_JSON', None)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    controller, seen, problems = preview.draw_view(source, args.corp_window, corp, args.view,
                                                   'large', args.window)
    report = {'corp': mock_name, 'view': args.view,
              'layout': seen[-1] if seen else None,
              'problems': [problem.splitlines()[-1] if problem.splitlines() else problem
                           for problem in problems]}
    try:
        report['text'] = dump(controller)
    except Exception:
        report['problems'].append('dump: %s' % traceback.format_exc())
    if args.flip:
        try:
            controller.toggle_miners(args.flip)
            renderer.Widget.callbacks = []
            controller.view.Render()
            renderer.run_tasks([], 'miners fold probe')
            report['text_flipped'] = dump(controller)
            report['flipped_set'] = sorted(controller.miners_flipped)
        except Exception:
            report['problems'].append('flip: %s' % traceback.format_exc())
    print(json.dumps(report))
    return 0


if __name__ == '__main__':
    sys.exit(main())
