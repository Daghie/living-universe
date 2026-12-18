# Draws the Corp window's Work Queue > Copying tab from layouts/queue.copying.json with the
# headless renderer: closed (each research center a collapsible list), then with one center
# open (its blueprint rows and goal fields), then with a row that carries no goal (the field
# must show the default 10). Prints one JSON line for playerCorpCopyingLayout.test.js:
# the DrawLayoutPage decision, the renderer's problems, the text dumps and the goal fields'
# values and box widths. No client, no server, no world. ASCII only.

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
    return '\n'.join(preview.dump_text(rows)), rows


def goal_fields(controller, rows):
    # Each goal field's own box and its parent container's box: the owner's complaint was
    # that the field had no room (a Container with no width/height), so the row pins the
    # container the field is drawn in, not only the edit's own width.
    edits = []
    for index, (depth, widget, box, label) in enumerate(rows):
        if type(widget).__name__ != 'SingleLineEditInteger':
            continue
        if getattr(widget, 'lu_hook', None) is None:
            continue
        ancestors = []
        want = depth
        for back in range(index - 1, -1, -1):
            if rows[back][0] < want:
                widget_above = rows[back][1]
                ancestors.append({'w': rows[back][2]['w'], 'h': rows[back][2]['h'],
                                  'given': sorted(getattr(widget_above, 'lu_given', []))})
                want = rows[back][0]
                if want <= 0 or len(ancestors) >= 3:
                    break
        edits.append({'value': widget.GetValue(), 'width': box['w'], 'height': box['h'],
                      'ancestors': ancestors})
    return edits


def draw(controller):
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks([], 'copying probe')


def main(argv=None):
    parser = argparse.ArgumentParser(description='Draw the Copying tab closed and open.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    corp, mock_name = preview.load_corp(args.corp)
    corp['isCEO'] = True
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    controller, seen, problems = preview.draw_view(source, args.corp_window, corp, 'queue', 'large',
                                                   args.window)
    report = {'corp': mock_name,
              'problems': [problem.splitlines()[-1] if problem.splitlines() else problem
                           for problem in problems]}
    # The Copying draws happen after draw_view's own render, so watch DrawLayoutPage here too.
    view_class = type(controller.view)
    original = view_class.DrawLayoutPage
    drew = []

    def watched(self, key, parent, scope, restore=None):
        applied = original(self, key, parent, scope, restore)
        drew.append((key, applied))
        return applied

    view_class.DrawLayoutPage = watched
    try:
        controller.corp = corp
        controller.page = 'queue'
        controller.queue_tab = 'copying'
        controller.queue_board = None
        controller.queue_message = None
        draw(controller)
        closed, rows = dump(controller)
        report['closed'] = closed
        report['closed_edits'] = goal_fields(controller, rows)
        controller.toggle_copying('copy:60000001')
        draw(controller)
        opened, rows = dump(controller)
        report['open'] = opened
        report['open_edits'] = goal_fields(controller, rows)
        rows_data = controller.queue_board['centers'][0]['rows']
        rows_data[0].pop('goal')
        rows_data[1]['copyable'] = False
        rows_data[1].pop('goal')
        draw(controller)
        defaulted, rows = dump(controller)
        report['default_edits'] = goal_fields(controller, rows)
        report['layout'] = drew[-1] if drew else None
    except Exception:
        report['problems'].append('draw: %s' % traceback.format_exc())
    finally:
        view_class.DrawLayoutPage = original
    print(json.dumps(report))
    return 0


if __name__ == '__main__':
    sys.exit(main())
