# Prints one JSON line for playerCorpMinerStatus.test.js: for the mock GetCorp's members, the
# status code and text lu_ui_miner_status gives (the same function the Miners page draws), the
# pilot ETA (lu_ui_pilot_eta) rows for a sample op, and the code list. No client, no server. ASCII only.

import argparse
import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--corp')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH)
    args = parser.parse_args(argv)
    preview.install_preview_modules()
    corp, _ = preview.load_corp(args.corp)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(None, args.corp_window)
    exec(compile(source, args.corp_window, 'exec'), scope)
    names = scope['corp_op_names'](corp)
    status = scope['lu_ui_miner_status']
    rows = []
    for member in corp.get('members') or []:
        code, text, tone = status(member, names)
        rows.append({'name': member.get('name'), 'code': code, 'text': text, 'tone': tone,
                     'lines': scope['lu_ui_miner_lines'](member, names)})
    op = {'staging': {'systemName': 'Obe'}, 'ceoAtStaging': True}
    cases = {
        'arrived': {'eta': {'kind': 'arrived', 'seconds': 0, 'source': 'op'}},
        'flight': {'eta': {'kind': 'travelling', 'seconds': 200, 'source': 'flight'}},
        'unknown_leaves': {'eta': {'kind': 'unknown', 'seconds': None, 'leavesInSeconds': 600,
                                   'why': 'it is finishing its current work first, then flies to the rally'}},
        'unknown': {'eta': {'kind': 'unknown', 'seconds': None, 'why': 'its flight has no arrival time yet'}},
        'returning': {'eta': {'kind': 'returning', 'seconds': 45, 'source': 'flight'}},
        'empty': {},
    }
    etas = {key: scope['lu_ui_pilot_eta'](op, value) for key, value in cases.items()}
    elsewhere = scope['lu_ui_pilot_eta'](dict(op, ceoAtStaging=False), cases['flight'])
    filled = scope['lu_ui_fill_status_text']({'ops': {'ops': [dict(op, attendees=[
        {'eta': cases['flight']['eta']}, {'name': 'old server'}])]}})
    texts = [a.get('statusText') for a in filled['ops']['ops'][0]['attendees']]
    def att(state, eta):
        return {'state': state, 'eta': eta}
    fl = lambda sec: {'kind': 'travelling', 'seconds': sec, 'source': 'flight'}
    rt = lambda sec: {'kind': 'returning', 'seconds': sec, 'source': 'flight'}
    unk = {'kind': 'unknown', 'seconds': None, 'why': 'its flight is being ordered (no route or arrival time yet)'}
    ops = {
        'rally_max': {'status': 'rallying', 'attendees': [att('travelling', fl(60)), att('travelling', fl(300)), att('staged', {'kind': 'arrived', 'seconds': 0})]},
        'rally_unknown': {'status': 'rallying', 'attendees': [att('travelling', fl(60)), att('travelling', unk)]},
        'rally_none': {'status': 'rallying', 'attendees': [att('staged', {'kind': 'arrived', 'seconds': 0})]},
        'return_max': {'status': 'returning', 'attendees': [att('returning', rt(30)), att('returning', rt(95)), att('home', None)]},
        'return_unknown': {'status': 'returning', 'attendees': [att('returning', rt(30)), att('returning', {'kind': 'unknown', 'seconds': None, 'why': 'its flight home has no travel time to read'})]},
        'old_server': {'status': 'rallying', 'attendees': [{'state': 'travelling'}]},
        'running': {'status': 'running', 'attendees': [att('travelling', fl(5))]},
    }
    op_eta = dict((k, scope['lu_ui_op_eta'](v)) for k, v in ops.items())
    op_text = dict((k, scope['corp_op_timing_text'](v)) for k, v in ops.items())
    print(json.dumps({'op_eta': op_eta, 'op_text': op_text, 'texts': texts, 'rows': rows, 'etas': etas, 'elsewhere': elsewhere}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
