# Runs the LU Command layer's DoEnterZoom (the V key, /lucommand, the Neocom button and Show in LU Command
# all land there) against a stand-in star map and prints one JSON line: what the map was asked, what was
# said, what was shown on screen, and whether the zoom view opened. For luCommandZoomMap3D.test.js
# (pt3 item 11). Reuses hud_render.py's stand-in client. ASCII only.
#
#   python3 -I zoom_enter_probe.py <client dir> --map {3d,switchable,switch-fails,stuck} [--method NAME]

import argparse
import json
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import hud_render as hud  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('client')
    parser.add_argument('--map', required=True, choices=('3d', 'switchable', 'switch-fails', 'stuck'))
    parser.add_argument('--method', default='SetAbstractMode')
    args = parser.parse_args(argv)
    said, screen, asked = [], [], []
    # The layer's say() is a closure over the stand-in service: every stand-in widget records a notify line.
    hud.Widget.SayMessage = lambda self, text, kind=None: said.append(text)
    namespace = hud.load(args.client)
    owner, layer = hud.attach(namespace)
    hud.TASKS[:] = []
    sys.modules['blue'].pyos.synchro.SleepWallclock = lambda ms: None
    namespace['eve'] = types.SimpleNamespace(Message=lambda key, values=None: screen.append([key, values]))

    state = {'abstract': args.map != '3d'}

    class Camera(object):
        def IsInTransit(self):
            return False

    class StarMap(object):
        camera = Camera()
        constructSceneThread = None
        hilightID = None

        def IsAbstractModeActive(self):
            return state['abstract']

        def GetSelectedItemID(self):
            return None

    def switch(*values):
        asked.append(list(values))
        if args.map == 'switchable':
            state['abstract'] = False

    view = StarMap()
    if args.map in ('switchable', 'switch-fails'):
        setattr(view, args.method, switch)
    layer.view = view
    # ZoomView is a closure of install(): swap it for a recorder (the real one needs the stock map's data).
    code = type(layer).DoEnterZoom.__code__
    cell = type(layer).DoEnterZoom.__closure__[code.co_freevars.index('ZoomView')]
    cell.cell_contents = lambda *a: hud.Widget()
    layer.ZoomTarget = lambda: (10000002, None)
    layer.Activate = lambda: None
    layer.Refresh = lambda: None
    layer.Gone = lambda: False
    layer.zoom = None
    layer.zoom_entering = True
    layer.DoEnterZoom()
    print(json.dumps({'asked': asked, 'said': said, 'screen': screen, 'opened': layer.zoom is not None,
                      'abstract_after': state['abstract']}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
