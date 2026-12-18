# Prints one JSON line for item18RecallPending.test.js: the Corp window's op timing text for a running op,
# with and without a pending recall (the same function the Operations page draws). ASCII only.

import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_preview as preview  # noqa: E402
import corp_window_render as renderer  # noqa: E402


def main(argv=None):
    path = argv[0] if argv else renderer.DEFAULT_PATH
    preview.install_preview_modules()
    with io.open(path, encoding='utf-8') as handle:
        source = handle.read()
    scope = renderer.base_scope(None, path)
    exec(compile(source, path, 'exec'), scope)
    text = scope['corp_op_timing_text']
    running = {'status': 'running', 'runningSeconds': 600, 'nextChunkSeconds': 30, 'attendees': []}
    print(json.dumps({
        'running': text(running),
        'pending': text(dict(running, recallPending={'why': 'Recalled', 'secondsLeft': 45})),
        'pending_no_eta': text(dict(running, recallPending={'why': 'Recalled', 'secondsLeft': 0})),
    }))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
