# LU Corp's lazy page loader. Python 2.7: it runs inside the EVE client.
# The Corp window's pages (lu_ui_pages.py + corpWindow.py) do not ride in the login module: they
# come as one page chunk over the luCommand service (GetClientPage), fetched on the first Corp
# window open and evaluated into this module's namespace, so the kit, the layout engine, the
# colours and corpWindow.py's helpers resolve exactly as they did when the files were joined at
# login. The Neocom button is installed here at login with the same id, label and icon as before;
# a failed fetch says one plain line and never touches LU Command. Keep this file ASCII.

CORP_PAGE = 'corp'
CORP_NEOCOM_BUTTON_ID = 'LuCorp'
CORP_WINDOW_ID = 'LuCorpConsole'
CORP_WINDOW_TITLE = 'LU Corp'
CORP_WINDOW_ICON = 'res:/ui/texture/windowicons/corporation.png'

_CORP_WINDOW_CLASS = None


def corp_window_class():
    # The one CorpWindow class: the Neocom button here and corpWindow.py's controller share it,
    # so the client sees the same window id, caption and icon it had before the split.
    global _CORP_WINDOW_CLASS
    if _CORP_WINDOW_CLASS is None:
        from carbonui import uiconst as C
        from carbonui.control.window import Window

        class CorpWindow(Window):
            default_windowID = CORP_WINDOW_ID
            default_caption = CORP_WINDOW_TITLE
            default_iconNum = CORP_WINDOW_ICON
            default_width = 1180
            default_height = 760
            default_minSize = (720, 520)
            default_scope = C.SCOPE_INGAME

        _CORP_WINDOW_CLASS = CorpWindow
    return _CORP_WINDOW_CLASS


def corp_mode():
    # luCommand/server.js sends the mode (luCorpUiMode, read at login) on the module's first line.
    return globals().get('LU_CORP_WINDOW_MODE') or 'tokeiito'


# page -> the version its chunk was evaluated for. This lives as long as the client module (one
# character's login): a second Corp open reuses it; the bootstrap gives each character a fresh
# namespace, so the first open after a character switch fetches once more, and a new login is a
# new module namespace too.
_CORP_PAGES = {}


def corp_page_reply(remote, page):
    version = globals().get('_lu_version') or ''
    reply = remote('GetClientPage', {'page': page, 'version': version})
    if not isinstance(reply, dict) or reply.get('success') is not True:
        raise RuntimeError((reply or {}).get('message') or 'the server refused the Corp page')
    if version and reply.get('version') != version:
        raise RuntimeError('stale client code')
    return reply


def load_corp_page(kit, page):
    import base64
    import zlib
    reply = corp_page_reply(kit['remote'], page)
    source = zlib.decompress(base64.b64decode(str(reply.get('source64') or '')))
    if not source:
        raise RuntimeError('the Corp page source is empty')
    namespace = globals()
    eval(compile(source, '<lu-luCommand-%s>' % page, 'exec'), namespace)
    make = namespace.get('make_corp_window')
    if make is None:
        raise RuntimeError('the Corp page did not define make_corp_window')
    _CORP_PAGES[page] = reply.get('version') or ''
    return make


def make_lazy_corp_window(kit):
    class LazyCorpWindow(object):
        # What window.py uses: install_neocom at login, open from every Corp entry (the notify
        # event, the window's Corp button, the Neocom button), ensure_neocom on a session change,
        # dispose when the module is replaced. The page code is fetched on the first open of each
        # character's module.
        def __init__(self, kit):
            self.kit = kit
            self.controller = None
            self.neocom = None
            self.loading = False

        def open(self):
            import uthread
            uthread.new(self.load_and_open)

        def load_and_open(self):
            if self.loading:
                # A second Corp click arrived while the first fetch was still in flight (the
                # service call yields the tasklet): the first open draws the window, not this one.
                return
            self.loading = True
            try:
                if self.controller is None:
                    self.controller = self.load()
                self.controller.open()
            except Exception as error:
                import traceback
                traceback.print_exc()
                lu_report_error('LU Corp', 'open', False)
                self.show_failure(error)
            finally:
                self.loading = False

        def load(self):
            page = CORP_PAGE
            if _CORP_PAGES.get(page) is not None:
                # The chunk is already in this module's namespace (a later handle in the same
                # login, e.g. a retry after make() raised): build a fresh controller, no fetch.
                # A character switch is a fresh namespace, so it takes the fetch below.
                make = globals().get('make_corp_window')
                if make is not None:
                    return make(self.kit)
            return load_corp_page(self.kit, page)(self.kit)

        def show_failure(self, error):
            # Every failed open says its line: a pilot who presses again is answered, not met
            # with silence (a kept "already failed" state used to swallow the retry's message).
            say = self.kit.get('say')
            if say is None:
                return
            try:
                say(colored(WARN, 'LU Corp could not load: %s' % escape(error)))
            except Exception:
                pass

        def install_neocom(self):
            if corp_mode() == 'ours':
                # LU Corp UI v2's own module installs the one LuCorp button; the stand-in chunk
                # opens its window, so a second button with the same id must not appear.
                return
            NeocomButton = self.kit.get('NeocomButton')
            if NeocomButton is None:
                return
            try:
                from eve.client.script.ui.shared.neocom.neocom import neocomConst
                from eve.client.script.ui.shared.neocom.neocom.btnData.btnDataNode import BtnDataNode
                from eve.client.script.ui.shared.neocom.neocom.buttons.buttonWindow import ButtonWindow
                from eve.client.script.ui.shared.neocom.neocom.fixedButtonExtension import FixedButtonExtension
                from eve.client.script.ui.shared.neocom.neocom.neocomButtonClasses import NEOCOM_BUTTON_CLASSES_BY_ID
                o = self
                owner = self.kit.get('owner')
                CorpWindow = corp_window_class()

                class LuCorpNeocomButton(ButtonWindow):
                    def OnClickCommand(self):
                        if owner is not None and owner.usable():
                            o.open()

                class LuCorpNeocomExtension(FixedButtonExtension):
                    @property
                    def is_visible(self):
                        return True

                    def create_button_data(self, parent):
                        return BtnDataNode(
                            parent=parent, btnID=CORP_NEOCOM_BUTTON_ID, btnType=neocomConst.BTNTYPE_EVENT,
                            label=CORP_WINDOW_TITLE, iconPath=CORP_WINDOW_ICON,
                            wndCls=CorpWindow, isRemovable=False, isDraggable=False)

                self.neocom = NeocomButton(self.kit['sm'].GetService('neocom'), LuCorpNeocomExtension(),
                                           NEOCOM_BUTTON_CLASSES_BY_ID, LuCorpNeocomButton, CORP_NEOCOM_BUTTON_ID)
            except Exception:
                self.neocom = None

        def ensure_neocom(self):
            if self.neocom is not None:
                self.neocom.ensure()

        def dispose(self):
            if self.controller is not None:
                self.controller.dispose()
                self.controller = None
            if self.neocom is not None:
                self.neocom.remove()
                self.neocom = None

    return LazyCorpWindow(kit)
