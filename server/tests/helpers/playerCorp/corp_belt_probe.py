# Draws the Operations page for a mock corp whose running mining op waits for its order
# (staging.belts / staging.sites as the server sends them) and prints one JSON line: problems
# and the option labels of every picker the page drew. For pt2MiningReach.test.js (pt3 item 4:
# the Belt picker names an ore anomaly by its name, never by its number). ASCII only.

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


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--corp')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH)
    parser.add_argument('--staging', help='JSON merged into the op staging (belts, sites)')
    args = parser.parse_args(argv)
    preview.install_preview_modules()
    corp, _ = preview.load_corp(args.corp)
    os.environ.pop('LU_LAYOUTS_JSON', None)
    for entry in ((corp.get('ops') or {}).get('ops') or []):
        entry['status'] = 'rallying'
        entry['waitingForOrder'] = True
        entry.setdefault('staging', {}).update(json.loads(args.staging or '{}'))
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
    controller.size_class = 'large'
    preview.apply_view(controller, 'page:operations', corp)
    pickers = []
    try:
        renderer.Widget.callbacks = []
        controller.view.Render()
        renderer.run_tasks(problems, 'operations')
        for combo in controller.view.combos:
            pickers.append([name for name, value in (getattr(combo, 'options', None) or [])])
    except Exception:
        problems.append(traceback.format_exc())
    print(json.dumps({'problems': [p.splitlines()[-1] if p.splitlines() else p for p in problems], 'pickers': pickers}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
