# Prints one JSON line for pt2122OpForm.test.js: the Corp window's draft-op Setup form and the Belt
# picker, edited the way a player does it, while the server's answer is still the OLD op (the
# harness's GetCorp keeps returning the same corp, like a reply that has not caught up yet).
# ASCII only; reads no database, starts no client.
#   python3 -I corp_op_form_probe.py PATH_TO_corpWindow.py

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_press as press  # noqa: E402
import corp_window_press_cases as cases  # noqa: E402
import corp_window_render as renderer  # noqa: E402


def unit_of(widget):
    holder = getattr(widget, 'parent', None)
    for child in getattr(holder, 'children', []):
        shown = vars(child).get('text')
        if shown:
            return press.plain(shown)
    return ''


def edits(controller, unit):
    return [w for w in press.controls_of(controller.view.main)
            if press.kind_of(w) == 'SingleLineEditInteger' and unit_of(w) == unit]


def combos(controller):
    return [w for w in press.controls_of(controller.view.main) if press.kind_of(w) == 'Combo']


def settle(controller, problems, label):
    renderer.run_tasks(problems, label)
    press.render(controller, problems, label)


def type_into(widget, value, problems, label):
    widget.setvalue = value
    vars(widget)['OnReturn']()
    renderer.run_tasks(problems, label)


def slots_of(calls):
    return [c[1] for c in calls if c[0] == 'SetOpSlots']


def main(argv):
    path = os.path.abspath(argv[0])
    with open(path, encoding='utf-8') as handle:
        source = handle.read()
    problems, out = [], {}
    # (21) change the miners, then Range at the moment the first call is answered but the window has
    # not been redrawn yet (the player's next edit lands in that gap). The server applies each call.
    corp = cases.build('ceo-draft-mining-share')
    controller, calls, said, errors = press.draw(source, path, corp, 'operations', 'large', None)
    problems += errors
    press.render(controller, problems, 'form')
    served = renderer.CURRENT['corp']
    served_op = served['ops']['ops'][0]
    ships = edits(controller, 'ships')
    stale_jumps = edits(controller, 'jumps')[0]
    out['ships_before'] = [int(vars(w).get('setvalue') or 0) for w in ships]
    served_applied = [0]
    gap = [True]
    original_fetch = controller.fetch

    def apply_served():
        for method, payload in calls[served_applied[0]:]:
            if method == 'SetOpSlots':
                for slot in served_op['slots']:
                    slot['size'] = payload['slots'].get(slot['slot'], slot['size'])
                if 'jumpRange' in payload:
                    served_op['jumpRange'] = payload['jumpRange']
        served_applied[0] = len(calls)

    def lagging_fetch():
        apply_served()
        if gap[0]:
            gap[0] = False
            type_into(stale_jumps, 6, problems, 'form')
        original_fetch()

    controller.fetch = lagging_fetch
    del calls[:]
    type_into(ships[0], 9, problems, 'form')
    settle(controller, problems, 'form')
    apply_served()
    settle(controller, problems, 'form')
    out['slot_calls'] = slots_of(calls)
    out['served'] = [[slot['slot'], slot['size']] for slot in served_op['slots']] + [served_op['jumpRange']]
    out['ships_after'] = [int(vars(w).get('setvalue') or 0) for w in edits(controller, 'ships')]
    out['jumps_after'] = [int(vars(w).get('setvalue') or 0) for w in edits(controller, 'jumps')]
    # (22) pick the second belt of a waiting op; the picker must still show it after the redraw.
    controller, calls, said, errors = press.draw(
        source, path, cases.build('ceo-waiting-mining'), 'operations', 'large', None)
    problems += errors
    press.render(controller, problems, 'belt')
    picker = [w for w in combos(controller)
              if any('Belt' in str(o[0]) for o in (vars(w).get('options') or []))][0]
    options = list(vars(picker).get('options') or [])
    out['belt_options'] = [press.plain(o[0]) for o in options]
    target = [i for i, o in enumerate(options) if 'Belt Two' in str(o[0])][0]
    del calls[:]
    vars(picker)['callback'](picker, options[target][0], options[target][1])
    settle(controller, problems, 'belt')
    out['belt_calls'] = [c for c in calls if c[0] == 'OrderSquad']
    again = [w for w in combos(controller)
             if any('Belt' in str(o[0]) for o in (vars(w).get('options') or []))][0]
    shown = vars(again).get('select')
    out['belt_shown'] = None
    for o in vars(again).get('options') or []:
        if o[1] == shown:
            out['belt_shown'] = press.plain(o[0])
    out['problems'] = problems
    print(json.dumps(out, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
