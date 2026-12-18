# Prints one JSON line for playerCorpSquadPresence.test.js: the status text lu_ui_fill_status_text gives an
# attendee with and without the server's presence (older servers send none). ASCII only.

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
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH)
    args = parser.parse_args(argv)
    preview.install_preview_modules()
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(None, args.corp_window)
    exec(compile(source, args.corp_window, 'exec'), scope)
    eta = {'kind': 'travelling', 'seconds': 200, 'source': 'flight'}
    op = {'staging': {'systemName': 'Obe'}, 'ceoAtStaging': True, 'attendees': [
        {'eta': eta},
        {'eta': eta, 'presence': {'kind': 'virtual', 'text': 'Virtual: no belt ordered yet'}},
        {'eta': {'kind': 'arrived', 'seconds': 0}, 'presence': {'kind': 'physical', 'text': 'In space (on grid)'}}]}
    filled = scope['lu_ui_fill_status_text']({'ops': {'ops': [op]}})
    print(json.dumps([a.get('statusText') for a in filled['ops']['ops'][0]['attendees']]))


if __name__ == '__main__':
    main()
