# LU Corp UI v2's stand-in for LU Command's corpWindow.py. Python 2.7: it runs inside the EVE client.
# Sent only with the LU Monitor switch luCorpUiMode at "ours": luCommand/server.js joins this file to
# window.py in place of corpWindow.py (the luCorpUi seam). window.py's install() calls
# make_corp_window(kit) and uses four methods of what it returns; here they open LU Corp UI v2
# (luCorpUi/client/corpUi.py, its own module) through its client event, so LU Command's Corp button
# and /lucommand corp open our window, and Tokeiito's window is not loaded. Keep this file ASCII.

LU_CORP_UI_OPEN_EVENT = 'OnLuCorpUiOpen'


def make_corp_window(kit):
    sm = kit['sm']
    say = kit.get('say')

    class LuCorpUiStandIn(object):
        # The LU Corp Neocom button (same id as Tokeiito's) is installed by LU Corp UI v2's own module.
        def install_neocom(self):
            pass

        def ensure_neocom(self):
            pass

        # The window's controller is what LU Corp UI v2's install() returned, kept by the shared bootstrap
        # (clientDelivery/bootstrap.py) on its module object; the client event is the fallback.
        def open(self):
            try:
                import __builtin__
                module = getattr(__builtin__, '_lu_client_module_luCorpUi', None)
                controller = getattr(module, 'controller', None) if module is not None else None
                if controller is not None and hasattr(controller, 'open'):
                    controller.open()
                    return
            except Exception:
                pass
            # Not loaded (yet): say so instead of a button that does nothing.
            if say is not None:
                try:
                    say('LU Corp v2 has not loaded yet. Wait a few seconds, or log in again.')
                except Exception:
                    pass
            try:
                sm.ScatterEvent(LU_CORP_UI_OPEN_EVENT)
            except Exception:
                pass

        def dispose(self):
            pass

    return LuCorpUiStandIn()
