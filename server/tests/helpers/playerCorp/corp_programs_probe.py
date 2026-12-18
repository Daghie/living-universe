# Presses the Corp window's Programs page controls with the headless renderer's stand-in kit
# and prints one JSON line: the call each press sent (method + payload), the DrawLayoutPage
# decision, and the renderer's problems, for playerCorpProgramsLayout.test.js.
#
# The page is drawn in the edit state (both cards open, the claims card under the buyback
# card), the state whose controls send SetBuyback / SetSrp / ApproveClaim / DenyClaim. Each
# press is made on a fresh window, so one press cannot leave the busy flag or a redraw in the
# way of the next. --layouts none draws every page from its own code, which is how the same
# probe presses the page before the migration (the old tree has no programs layout).
#
#   python3 -I server/tests/helpers/playerCorp/corp_programs_probe.py \
#       [--corp MOCK.json] [--corp-window corpWindow.py] [--window window.py] \
#       [--layouts auto|none]
#
# No client, no server, no world: corp_window_preview.py's stand-in widgets. ASCII only.

import argparse
import copy
import io
import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402

SENT = ('SetBuyback', 'SetSrp', 'ApproveClaim', 'DenyClaim')


def load_corp(path):
    if not path:
        return renderer.sample_corp(), 'sample'
    with io.open(path, encoding='utf-8') as handle:
        data = json.load(handle)
    if isinstance(data, dict) and isinstance(data.get('corp'), dict):
        return data['corp'], os.path.basename(path)
    return data, os.path.basename(path)


def walk(node):
    yield node
    for child in getattr(node, 'children', []):
        for found in walk(child):
            yield found


def by_label(root, kind, label):
    for node in walk(root):
        if type(node).__name__ == kind and getattr(node, 'label', None) == label:
            return node
    return None


def switches(root):
    return [node for node in walk(root)
            if type(node).__name__ == 'Clickable' and getattr(node, 'width', 0) == 34
            and getattr(node, 'height', 0) == 18]


def sliders(root):
    return [node for node in walk(root) if type(node).__name__ == 'Slider']


def plain(value):
    return renderer.TAGS.sub('', value) if isinstance(value, str) else ''


def clickable_with_text(root, wanted):
    # A segmented option: a Clickable holding the option's label (the SRP card's Pays and
    # Share of value pickers are clickable labels, not combos).
    for node in walk(root):
        if type(node).__name__ != 'Clickable' or not callable(getattr(node, 'onClick', None)):
            continue
        for child in walk(node):
            if plain(getattr(child, 'text', '')).strip() == wanted:
                return node
    return None


def open_page(scope, corp, calls):
    controller = scope['make_corp_window'](renderer.make_kit(calls, []))
    renderer.CURRENT['corp'] = corp
    controller.open()
    controller.corp = corp
    controller.page = 'programs'
    controller.program_edit = set(['buyback', 'srp'])
    problems = []
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, 'programs draw')
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, 'programs draw')
    return controller, problems


def sent_since(calls, before):
    return [list(call) for call in calls[before:] if call[0] in SENT]


def press(name, corp, source, path, window_path, layouts_none):
    # A fresh window for every press; the taken controls are the ones the page drew now.
    if layouts_none:
        os.environ['LU_LAYOUTS_JSON'] = '{}'
    else:
        os.environ.pop('LU_LAYOUTS_JSON', None)
        os.environ.pop('LU_LAYOUTS_DIR', None)
    scope = renderer.base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls = []
    controller, problems = open_page(scope, corp, calls)
    root = controller.view.main
    before = len(calls)
    action = ''
    try:
        if name == 'buyback_field':
            edit = controller.view.edits[0]
            edit.setvalue = 91
            edit.OnReturn()
            action = 'edit=%r' % (edit.setvalue,)
        elif name == 'buyback_slider':
            slider = sliders(root)[0]
            slider.value = 95
            slider.lu_hook.Call(slider)
            action = 'slider=95'
        elif name == 'srp_enabled':
            slider = switches(root)[0]
            slider.onClick()
            action = 'switch'
        elif name == 'srp_cover_idle':
            switches(root)[1].onClick()
            action = 'switch'
        elif name == 'srp_basis':
            clickable_with_text(root, 'Fixed per class').onClick()
            action = 'basis=fixed'
        elif name == 'srp_percent':
            clickable_with_text(root, '75%').onClick()
            action = 'percent=75'
        elif name == 'srp_classes':
            edit = controller.view.edits[1]
            edit.setvalue = 1500000
            edit.OnReturn()
            action = 'fixed=1500000'
        elif name == 'srp_auto_approve':
            edit = controller.view.edits[1]
            edit.setvalue = 5000000
            edit.OnReturn()
            action = 'auto=5000000'
        elif name == 'claim_approve':
            by_label(root, 'Button', 'Approve').func(*by_label(root, 'Button', 'Approve').args)
            action = 'approve'
        elif name == 'claim_deny':
            by_label(root, 'Button', 'Deny').func(*by_label(root, 'Button', 'Deny').args)
            action = 'deny'
        else:
            problems.append('unknown press %r' % (name,))
    except Exception:
        problems.append('%s press: %s' % (name, traceback.format_exc()))
    renderer.run_tasks(problems, name)
    sends = sent_since(calls, before)
    if not sends:
        problems.append('%s: the press sent no SetBuyback/SetSrp/ApproveClaim/DenyClaim' % (name,))
    return {'action': action, 'sends': sends, 'problems': problems}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Press the Programs page controls.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--layouts', choices=('auto', 'none'), default='auto',
                        help='auto: the client layouts; none: draw every page from its own code')
    args = parser.parse_args(argv)

    preview.install_preview_modules()
    corp, mock_name = load_corp(args.corp)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    fixed = copy.deepcopy(corp)
    fixed['programs']['srp']['basis'] = 'fixed'
    # The SRP card's editor order: the one switch in its head, the cover-idle switch, the
    # buyback percent field, the fixed per-class field and the auto-approve field.
    presses = ['buyback_field', 'buyback_slider', 'srp_enabled', 'srp_cover_idle', 'srp_basis',
               'srp_percent', 'srp_auto_approve', 'claim_approve', 'claim_deny', 'srp_classes']
    states = {}
    problems = []
    for name in presses:
        state_corp = fixed if name == 'srp_classes' else corp
        try:
            states[name] = press(name, state_corp, source, args.corp_window, args.window,
                                 args.layouts == 'none')
        except Exception:
            states[name] = {'action': '', 'sends': [], 'problems': [traceback.format_exc()]}
        for problem in states[name]['problems']:
            problems.append('%s: %s' % (name, problem))
    # The DrawLayoutPage decision for the page, read from the render the probe already made.
    report = {'corp': mock_name, 'layout': None, 'layouts': {}, 'problems': problems, 'presses': states}
    try:
        if args.layouts == 'none':
            os.environ['LU_LAYOUTS_JSON'] = '{}'
        else:
            os.environ.pop('LU_LAYOUTS_JSON', None)
            os.environ.pop('LU_LAYOUTS_DIR', None)
        scope = renderer.base_scope(args.window, args.corp_window)
        exec(compile(source, args.corp_window, 'exec'), scope)
        seen = []
        controller, _ = open_page(scope, corp, [])
        view_class = type(controller.view)
        original = view_class.DrawLayoutPage

        def watched(self, key, parent, scope_value, restore=None):
            applied = original(self, key, parent, scope_value, restore)
            seen.append((key, bool(applied)))
            return applied

        view_class.DrawLayoutPage = watched
        try:
            controller.view.Render()
            renderer.run_tasks([], 'layout probe')
        finally:
            view_class.DrawLayoutPage = original
        report['layout'] = list(seen[-1]) if seen else None
    except Exception:
        report['layout'] = None
    print(json.dumps(report))
    return 0 if not problems else 1


if __name__ == '__main__':
    sys.exit(main())
