# Writes one press case's mock GetCorp reply (the corp_window_press_cases build) as JSON, for
# the preview harness's --corp argument: corp_window_press_mock.py CASE OUT.json. The
# press-only keys (_press_*) are dropped. ASCII only; reads no database.

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_press_cases as cases  # noqa: E402


def main(argv):
    if len(argv) != 3:
        raise SystemExit('usage: corp_window_press_mock.py CASE OUT.json')
    corp = cases.build(argv[1])
    for key in [key for key in corp if key.startswith('_press')]:
        del corp[key]
    with open(argv[2], 'w') as handle:
        json.dump(corp, handle, indent=1, sort_keys=True)
        handle.write('\n')


if __name__ == '__main__':
    main(sys.argv)
