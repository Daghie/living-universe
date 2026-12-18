# Draws the Operations page for a mock corp with a kept squad-order refusal (the controller's
# refusal, as do_calls stores it) and prints one JSON line: problems and the text dump. For
# playerCorpMinerStatus.test.js (the Squads card's ETA rows and the refusal reason). ASCII only.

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


# The narrowest window of each size class (corpWindow: large from 1180, medium from 900, small down to 720).
NARROWEST = {'large': 1180, 'medium': 900, 'small': 720}


def text_overlaps(rows):
    # The texts that share a parent (one row's name and status): every pair whose boxes cross
    # (more than a hairline), as [first, second]. The squad head's own label sits beside the
    # rows, not in them.
    found = []
    for index, (depth, widget, box, label) in enumerate(rows):
        if label:
            continue
        kids = []
        for later in rows[index + 1:]:
            if later[0] <= depth:
                break
            if later[0] == depth + 1 and later[3]:
                kids.append(later)
        for place, first in enumerate(kids):
            for second in kids[place + 1:]:
                a, b = first[2], second[2]
                across = min(a['x'] + a['w'], b['x'] + b['w']) - max(a['x'], b['x'])
                down = min(a['y'] + a['h'], b['y'] + b['h']) - max(a['y'], b['y'])
                if across > 1 and down > 1:
                    found.append([preview.plain_text(first[3]), preview.plain_text(second[3])])
    return found


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--corp')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH)
    parser.add_argument('--status', help='statusText of the first attendee (as lu_ui_fill_status_text gives it)')
    parser.add_argument('--refusal', help='JSON of the kept refusal (method, opID, message)')
    parser.add_argument('--size', default='large', choices=sorted(preview.SIZES))
    parser.add_argument('--width', type=int, help='window width in points (default: the narrowest window of --size)')
    args = parser.parse_args(argv)
    preview.install_preview_modules()
    corp, _ = preview.load_corp(args.corp)
    os.environ.pop('LU_LAYOUTS_JSON', None)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    problems = []
    scope = renderer.base_scope(None, args.corp_window)
    exec(compile(source, args.corp_window, 'exec'), scope)
    calls, said = [], []
    controller = scope['make_corp_window'](preview.make_kit(calls, said))
    renderer.CURRENT['corp'] = corp
    controller.open()
    controller.corp = corp
    controller.size_class = args.size
    if args.status:
        for op in ((corp.get('ops') or {}).get('ops') or []):
            for attendee in (op.get('attendees') or [])[:1]:
                attendee['statusText'] = args.status
    preview.apply_view(controller, 'page:operations', corp)
    if args.refusal:
        controller.refusal = json.loads(args.refusal)
    try:
        renderer.Widget.callbacks = []
        controller.view.Render()
        renderer.run_tasks(problems, 'operations')
        width, height = preview.SIZES[args.size]
        width = args.width or NARROWEST[args.size]
        rows = []
        preview.layout(controller.view.window.content, {'x': 0.0, 'y': 0.0, 'w': float(width), 'h': float(height)}, 0, rows)
        text = '\n'.join(preview.dump_text(rows))
        overlaps = text_overlaps(rows)
    except Exception:
        problems.append(traceback.format_exc())
        text = ''
        overlaps = []
    print(json.dumps({'problems': [p.splitlines()[-1] if p.splitlines() else p for p in problems], 'text': text,
                      'overlaps': overlaps, 'size': args.size, 'width': width}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
