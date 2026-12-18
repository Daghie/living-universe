# Presses EVERY control one Corp window view draws and writes what each press sent, as JSON
# (P4e Operations + Members Summary: no press change). The preview harness draws the view; this
# helper walks the widget tree it drew, lists every control in draw order (kind, label, enabled)
# and presses each one on a fresh draw of the same view, so one press never changes the next:
#   button / link / chip / switch  -> its callback (onClick / func), with its args
#   combo                          -> its callback once per option, as the combo calls it
#   number field                   -> the typed value, then the field's OnReturn
# The press is recorded as the remote calls it made (method + payload, as the page sent them)
# and the window state it changed (the selected op, the opened lists). A control that is
# disabled is listed, flagged, and pressed only to show that it is NOT pressable here
# (a disabled widget's callback is never run by the client).
#
#   python3 -I corp_window_press.py --corp-window corpWindow.py --case ceo-draft-fleet \
#       --view operations --out presses.json
#
# Exit 0 = every press ran; 1 = a press raised (the JSON is still written). ASCII only.

import argparse
import json
import os
import re
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402
import corp_window_press_cases as cases  # noqa: E402

TAGS = re.compile(r'<[^>]+>')
MENUS_NOTE = None
menus = []
CALLBACKS = ('onClick', 'func', 'callback', 'OnChange', 'OnSetValue', 'OnReturn', 'OnChanged')


def plain(value):
    return TAGS.sub('', str(value or '')).strip()


def label_of(widget):
    # A button's label; else the first text drawn under the control (depth first); else its hint.
    given = vars(widget).get('label')
    if given:
        return plain(given)

    def first_text(node):
        for child in getattr(node, 'children', []):
            shown = vars(child).get('text')
            if shown:
                return plain(shown)
            found = first_text(child)
            if found:
                return found
        return ''

    return first_text(widget) or plain(vars(widget).get('hint') or '')


def controls_of(root):
    # Every widget with a callback, in draw order (depth first).
    found = []

    def walk(widget):
        has = [key for key in CALLBACKS if callable(vars(widget).get(key))]
        if has:
            found.append(widget)
        for child in getattr(widget, 'children', []):
            walk(child)

    walk(root)
    return found


def kind_of(widget):
    name = type(widget).__name__
    if name in ('Combo', 'SingleLineEditInteger', 'SingleLineEditText', 'Button'):
        return name
    return 'Clickable'


def disabled(widget):
    return (vars(widget).get('enabled') is False or bool(vars(widget).get('lu_disabled'))
            or vars(widget).get('state') == 'UI_DISABLED')


def describe(index, widget):
    return {'index': index, 'kind': kind_of(widget), 'label': label_of(widget),
            'enabled': not disabled(widget)}


def draw(source, path, corp, view, size_class, window_path):
    problems = []
    preview.install_preview_modules()
    scope = renderer.base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    for module, name in (('carbonui.control.combo', 'Combo'),
                         ('carbonui.control.singlelineedits.singleLineEditInteger', 'SingleLineEditInteger')):
        cls = getattr(sys.modules[module], name)
        # The stand-ins swallow Disable(); the press list needs to see that the page disabled it.
        cls.Disable = lambda self: setattr(self, 'lu_disabled', True)
    calls, said = [], []
    # A menu the page opens (the + New op menu): keep its entries so the press can pick each.
    menus.clear()
    menu_class = sys.modules['carbonui.control.contextMenu.menuData'].MenuData
    menu_class.AddEntry = lambda self, label, func=None, *a, **k: vars(self).setdefault('entries', []).append(
        (label, func))
    sys.modules['carbonui.control.contextMenu.contextMenu'].ShowMenu = (
        lambda source, *a, **k: menus.append(source.GetMenu()))
    kit = preview.make_kit(calls, said)
    kit['owner'].crews = lambda *args: []
    controller = scope['make_corp_window'](kit)
    renderer.CURRENT['corp'] = corp
    controller.open()
    controller.corp = corp
    opened = corp.pop('_press_who_open', None)
    if opened:
        controller.who_open = set(opened)
    choice = corp.pop('_press_role_choice', None)
    if choice:
        controller.role_choice[(corp.get('members') or [{}])[0].get('characterID')] = choice
    if corp.pop('_press_busy', False):
        controller.busy = True
    controller.size_class = size_class
    preview.apply_view(controller, view, corp)
    return controller, calls, said, problems


def render(controller, problems, label):
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, label)
    renderer.Widget.callbacks = []
    controller.view.Render()
    renderer.run_tasks(problems, label)


def state_of(controller):
    return {'op_selected': getattr(controller, 'op_selected', None),
            'who_open': sorted(str(item) for item in getattr(controller, 'who_open', ())),
            'role_choice': dict((str(key), value) for key, value in
                                (getattr(controller, 'role_choice', None) or {}).items()),
            'busy': bool(getattr(controller, 'busy', False))}


def sent_of(calls):
    return [{'method': method, 'payload': payload} for method, payload in calls
            if method != 'GetCorp']


def press(widget, controller, problems, label, option=None, typed=None):
    kind = kind_of(widget)
    vals = vars(widget)
    if kind == 'Combo':
        options = vals.get('options') or []
        name, value = options[option]
        vals['callback'](widget, name, value)
    elif kind in ('SingleLineEditInteger', 'SingleLineEditText'):
        widget.setvalue = 'abc' if kind == 'SingleLineEditText' else typed
        func = next(vals[key] for key in ('OnReturn', 'OnChange', 'OnSetValue', 'OnChanged') if callable(vals.get(key)))
        if kind == 'SingleLineEditText':
            # A text box (the member search): type a word; the callback takes it or nothing.
            widget.text = 'abc'
            try:
                func('abc')
            except TypeError:
                func()
        else:
            func()
    else:
        func = vals.get('onClick') or vals.get('func')
        func(*tuple(vals.get('args') or ()))
    renderer.run_tasks(problems, label)


def press_all(source, path, corp_factory, view, size_class, window_path, label, type_value=None):
    problems = []
    controller, calls, said, errors = draw(source, path, corp_factory(), view, size_class, window_path)
    problems += errors
    render(controller, problems, label)
    listed = [describe(index, widget) for index, widget in enumerate(controls_of(controller.view.main))]
    result = []
    for index, entry in enumerate(listed):
        widget_count = 1
        if entry['kind'] == 'Combo':
            probe, _, _, _ = draw(source, path, corp_factory(), view, size_class, window_path)
            render(probe, problems, label)
            widget_count = len(vars(controls_of(probe.view.main)[index]).get('options') or [])
        pressed = []
        for option in range(widget_count):
            controller, calls, said, errors = draw(source, path, corp_factory(), view, size_class, window_path)
            problems += errors
            render(controller, problems, label)
            widgets = controls_of(controller.view.main)
            if len(widgets) != len(listed):
                problems.append('%s: the control list changed between draws' % label)
                break
            widget = widgets[index]
            if disabled(widget):
                break
            typed = 7
            if entry['kind'] == 'SingleLineEditInteger':
                typed = int(round(float(vars(widget).get('setvalue') or 0))) + 7 if type_value is None else type_value
            before = state_of(controller)
            del calls[:]
            try:
                press(widget, controller, problems, label, option=option, typed=typed)
            except Exception:
                problems.append('%s press %d (%s): %s' % (label, index, entry['label'], traceback.format_exc()))
                continue
            record = {'sent': sent_of(calls), 'state': state_of(controller)}
            opened = list(menus)
            if opened:
                # Pick every entry of the menu the press opened, one after the other.
                record['menu'] = []
                for entry_label, func in opened[0].__dict__.get('entries', []):
                    controller.busy = False
                    del calls[:]
                    func()
                    renderer.run_tasks(problems, label)
                    record['menu'].append({'entry': plain(entry_label), 'sent': sent_of(calls)})
                controller.busy = False
            if entry['kind'] == 'Combo':
                record['option'] = option
            if entry['kind'].startswith('SingleLine'):
                record['typed'] = typed if entry['kind'] == 'SingleLineEditInteger' else 'abc'
            record['changed'] = record['state'] != before
            pressed.append(record)
        entry['presses'] = pressed
        result.append(entry)
    return result, problems


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--corp-window', required=True)
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'))
    parser.add_argument('--case', required=True)
    parser.add_argument('--view', default=None, help='default: the case\'s own view')
    parser.add_argument('--size', default='large')
    parser.add_argument('--out', required=True)
    parser.add_argument('--type', type=int, default=None, help='type this value into every number field (default: its value + 7)')
    args = parser.parse_args(argv)
    os.environ.pop('LU_LAYOUTS_JSON', None)
    os.environ.pop('LU_LAYOUTS_DIR', None)
    path = os.path.abspath(args.corp_window)
    with open(path, encoding='utf-8') as handle:
        source = handle.read()
    view = args.view or cases.VIEWS.get(args.case, 'operations')
    result, problems = press_all(source, path, lambda: cases.build(args.case), view, args.size,
                                 args.window, args.case, args.type)
    document = {'case': args.case, 'view': view, 'controls': result}
    with open(args.out, 'w', encoding='utf-8') as handle:
        # One control a line, so a fixture diff names the control that changed.
        handle.write('{"case": %s, "view": %s, "controls": [\n' % (json.dumps(args.case), json.dumps(view)))
        handle.write(',\n'.join(json.dumps(entry, sort_keys=True) for entry in result))
        handle.write('\n]}\n')
    for problem in problems:
        print('PROBLEM', problem)
    print('%s: %d controls, %d presses, %d problems' % (
        args.case, len(result), sum(len(entry['presses']) for entry in result), len(problems)))
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
