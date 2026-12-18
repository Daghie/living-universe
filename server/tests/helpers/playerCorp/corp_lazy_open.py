# Drives LU Command's lazy Corp window loader (corpLoader.py) without a client. It builds the
# login module's scope (the core client files, no Corp page code), serves the Corp page chunk the
# server composes through a fake remote, and reports what happened as one JSON line:
#   python3 -I corp_lazy_open.py  < stdin.json
# stdin: {"scenario": "ok|double-open|throws|refuse|wrong-version|ours|open-throws|draw-throws", "client_dir": ...,
#         "chunk": ..., "version": ...}
# The core files are the client's own (lu_ui.py, window.py, regionSpread.py, zoomView.py,
# corpLoader.py); the chunk is readClientPageSource("corp") (or the v2 stand-in) as the server
# sends it. ASCII only.

import base64
import importlib.abc
import importlib.machinery
import json
import os
import sys
import types
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_render as renderer  # noqa: E402

CORE_FILES = ['lu_ui.py', 'window.py', 'regionSpread.py', 'zoomView.py', 'corpLoader.py']


class FakeNeocomService(object):
    def __init__(self):
        self._fixedButtonExtensions = []

    def RegisterFixedButtonExtension(self, extension):
        self._fixedButtonExtensions.append(extension)

    def UnregisterFixedButtonExtension(self, extension):
        if extension in self._fixedButtonExtensions:
            self._fixedButtonExtensions.remove(extension)


class FakeSm(object):
    def __init__(self):
        self.neocom = FakeNeocomService()

    def GetService(self, name):
        return self.neocom


class FakeNeocomButton(object):
    # What window.py's install() passes as kit['NeocomButton'].
    def __init__(self, service, extension, button_classes, button_class, button_id='LuCommand'):
        self.service = service
        self.extension = extension
        self.button_id = button_id
        button_classes[button_id] = button_class
        self.ensure()

    def ensure(self):
        if self.extension not in self.service._fixedButtonExtensions:
            self.service.RegisterFixedButtonExtension(self.extension)

    def remove(self):
        if self.extension in self.service._fixedButtonExtensions:
            self.service.UnregisterFixedButtonExtension(self.extension)


class BtnDataNode(object):
    def __init__(self, **kwargs):
        self.kwargs = kwargs


class FixedButtonExtension(object):
    pass


class ButtonWindow(object):
    def __init__(self, btnData):
        self.btnData = btnData


BUTTON_CLASSES = {}


def install_neocom_stubs():
    # The build 3396210 Neocom modules install_neocom imports; the names the loader uses.
    ui = sys.modules.get('eve.client.script.ui')
    if ui is not None and not hasattr(ui, '__path__'):
        ui.__path__ = []

    class SharedStub(importlib.abc.MetaPathFinder, importlib.abc.Loader):
        def find_spec(self, fullname, path=None, target=None):
            if fullname.startswith('eve.client.script.ui.shared'):
                return importlib.machinery.ModuleSpec(fullname, self, is_package=True)
            return None

        def create_module(self, spec):
            module = types.ModuleType(spec.name)
            module.__path__ = []
            return module

        def exec_module(self, module):
            pass

    sys.meta_path.insert(0, SharedStub())

    def stub(name, **values):
        module = types.ModuleType(name)
        module.__dict__.update(values)
        sys.modules[name] = module
        return module

    base = 'eve.client.script.ui.shared.neocom.neocom'
    stub(base, neocomConst=types.SimpleNamespace(BTNTYPE_EVENT='event'))
    stub(base + '.btnData.btnDataNode', BtnDataNode=BtnDataNode)
    stub(base + '.buttons.buttonWindow', ButtonWindow=ButtonWindow)
    stub(base + '.fixedButtonExtension', FixedButtonExtension=FixedButtonExtension)
    stub(base + '.neocomButtonClasses', NEOCOM_BUTTON_CLASSES_BY_ID=BUTTON_CLASSES)


def core_scope(client_dir, version, mode):
    scope = {'__name__': 'lu_client_luCommand', '_lu_version': version, 'LU_CORP_WINDOW_MODE': mode}
    for name in CORE_FILES:
        path = os.path.join(client_dir, name)
        with open(path) as handle:
            exec(compile(handle.read(), path, 'exec'), scope)
    return scope


def first_line(text):
    for line in text.split('\n'):
        if line.strip() and not line.strip().startswith('#'):
            return line.strip()
    return ''


def error_scenario(scenario, scope, owner, handle, renderer, said, logged, screen, state):
    # Injected exceptions: what is logged, what shows on screen, and whether the next open works.
    problems = []
    steps = []

    def open_once(label):
        del renderer.DRAWN[:]
        scope['open_corp_window'](owner)
        renderer.run_tasks(problems, label)
        if handle.controller is not None and hasattr(handle.controller, 'fetch'):
            handle.controller.size_class = 'large'
            handle.controller.fetch()
        renderer.run_tasks(problems, label + ' sends')
        steps.append({'label': label, 'logged': len(logged), 'screen': list(screen),
                      'window': renderer.Window.instance is not None,
                      'drawn': any('Overview' in (value or '') for value in renderer.DRAWN),
                      'line_drawn': any('lu-client.log' in (value or '') for value in renderer.DRAWN)})

    if scenario == 'open-throws':
        real_open = renderer.Window.__dict__['Open']

        def failing(cls, *args, **kwargs):
            raise RuntimeError('injected open failure')

        renderer.Window.Open = classmethod(failing)
        open_once('fail 1')
        open_once('fail 2')
        renderer.Window.Open = real_open
        open_once('recovered')
    else:
        open_once('healthy')
        def state_step(label):
            steps.append({'label': label, 'logged': len(logged), 'screen': list(screen),
                          'window': renderer.Window.instance is not None,
                          'drawn': any('Overview' in (value or '') for value in renderer.DRAWN),
                          'line_drawn': any('lu-client.log' in (value or '') for value in renderer.DRAWN)})

        def broken(*args):
            raise RuntimeError('injected draw failure')

        view = handle.controller.view
        # One page's own draw raises, as a broken layout or reply would.
        view.PageOverview = broken
        del renderer.DRAWN[:]
        handle.controller.fetch()
        renderer.run_tasks(problems, 'page fetch')
        state_step('page')
        del view.PageOverview
        del renderer.DRAWN[:]
        handle.controller.fetch()
        state_step('recovered')
        # The shared head/nav raises: the render itself fails, not one page.
        real_rows = scope['corp_needs_by_area']
        scope['corp_needs_by_area'] = broken
        del renderer.DRAWN[:]
        handle.controller.fetch()
        renderer.run_tasks(problems, 'nav fetch')
        state_step('nav')
        scope['corp_needs_by_area'] = real_rows
        del renderer.DRAWN[:]
        handle.controller.fetch()
        state_step('recovered 2')
    return {'scenario': scenario, 'steps': steps, 'logged': logged, 'problems': problems, 'said': list(said)}


def main():
    request = json.load(sys.stdin)
    scenario = request['scenario']
    client_dir = request['client_dir']
    chunk = request['chunk']
    version = request['version']
    mode = 'ours' if scenario == 'ours' else 'tokeiito'

    renderer.install_modules()
    install_neocom_stubs()
    renderer.Window.instance = None
    del renderer.DRAWN[:]
    del renderer.TASKS[:]
    BUTTON_CLASSES.clear()

    scope = core_scope(client_dir, version, mode)
    fetches = {'count': 0}
    problems = []

    logged = []
    screen = []
    state = {}

    def remote(method, payload=None):
        if method == 'LogClientError':
            logged.append(payload)
            return {'success': True, 'ok': True, 'logged': True}
        if method == 'GetCorp':
            # The Corp window's own data fetch, as the render harness answers it.
            return {'success': True, 'corp': renderer.sample_corp()}
        if method != 'GetClientPage':
            return {'success': True, 'ok': True, 'data': {}}
        fetches['count'] += 1
        if scenario == 'double-open':
            # The client's RemoteSvc call yields the tasklet, so a click that arrived during
            # the fetch runs here, before this open has built a controller.
            renderer.run_tasks(problems, 'while the fetch is in flight')
        if scenario == 'throws':
            raise RuntimeError('the server is down')
        if scenario == 'refuse':
            return {'success': False, 'message': 'the server refused the page'}
        reply_version = version + '-other' if scenario == 'wrong-version' else version
        encoded = base64.b64encode(zlib.compress(chunk.encode('utf-8'), 9)).decode('ascii')
        return {'success': True, 'ok': True, 'page': (payload or {}).get('page'), 'version': reply_version,
                'sha': 'f' * 64, 'source64': encoded}

    # window.py's install() does this with the client's remote() and say_on_screen().
    if 'lu_error_sink' in scope:
        scope['lu_error_sink'](lambda method, payload=None: remote(method, payload), screen.append)

    opened = {'v2': 0}
    if scenario == 'ours':
        builtin = types.ModuleType('__builtin__')

        class V2Controller(object):
            def open(self):
                opened['v2'] += 1

        builtin._lu_client_module_luCorpUi = types.SimpleNamespace(controller=V2Controller())
        sys.modules['__builtin__'] = builtin

    calls, said = [], []
    kit = renderer.make_kit(calls, said)
    kit.update({'remote': remote, 'sm': FakeSm(), 'NeocomButton': FakeNeocomButton})
    owner = kit['owner']

    handle = scope['make_lazy_corp_window'](kit)
    # window.py's install() puts the handle on the LU Command controller; open_corp_window()
    # reads owner.corp and owner.usable().
    owner.corp = handle
    handle.install_neocom()
    buttons = []
    for extension in kit['sm'].neocom._fixedButtonExtensions:
        data = extension.create_button_data(None)
        buttons.append({'id': data.kwargs.get('btnID'), 'label': data.kwargs.get('label'),
                        'icon': data.kwargs.get('iconPath'),
                        'windowID': getattr(data.kwargs.get('wndCls'), 'default_windowID', None)})

    if scenario in ('open-throws', 'draw-throws'):
        print(json.dumps(error_scenario(scenario, scope, owner, handle, renderer, said, logged, screen, state)))
        return

    # The LU Command link path: open_corp_window() is what the notify event and the window's
    # Corp button call; it hands the open to the handle's tasklet, as the client does.
    if scenario == 'double-open':
        # Two Corp entries clicked before the first fetch returns: both tasklets queue.
        scope['open_corp_window'](owner)
        scope['open_corp_window'](owner)
        renderer.run_tasks(problems, 'double open')
    else:
        scope['open_corp_window'](owner)
        renderer.run_tasks(problems, 'first open')
    # The client's poll tasklet fetches GetCorp after the window opens; the harness never runs
    # the endless poll, so make that fetch explicitly.
    if handle.controller is not None and hasattr(handle.controller, 'fetch'):
        # The stand-in Window has no size defaults; draw the large layout the harness checks.
        handle.controller.size_class = 'large'
        handle.controller.fetch()
    wnd = renderer.Window.instance
    # Each CorpView puts one container with align TOALL (its main page body) into window.content.
    views = 0 if wnd is None else sum(1 for child in wnd.content.children
                                      if getattr(child, 'align', None) == 'TOALL')
    first = {'fetches': fetches['count'], 'window': wnd is not None,
             'drawn': any('Overview' in (value or '') for value in renderer.DRAWN),
             'said': list(said), 'controller': handle.controller is not None,
             'opened_v2': opened['v2'], 'views': views}

    drawn_before_second = len(renderer.DRAWN)
    scope['open_corp_window'](owner)
    renderer.run_tasks(problems, 'second open')
    second = {'fetches': fetches['count'], 'drawn': len(renderer.DRAWN) > drawn_before_second,
              'said': list(said)}

    # A later handle in this module (the chunk is already in the namespace, as on a retry after
    # make() raised): no fetch. The real bootstrap gives each character its own namespace, so a
    # character switch takes the fetch path, as the first-open rows do.
    del renderer.DRAWN[:]
    calls2, said2 = [], []
    kit2 = renderer.make_kit(calls2, said2)
    kit2.update({'remote': remote, 'sm': FakeSm(), 'NeocomButton': FakeNeocomButton})
    handle2 = scope['make_lazy_corp_window'](kit2)
    handle2.open()
    renderer.run_tasks(problems, 'later handle')
    if handle2.controller is not None and hasattr(handle2.controller, 'fetch'):
        handle2.controller.size_class = 'large'
        handle2.controller.fetch()
    after_character = {'fetches': fetches['count'], 'controller': handle2.controller is not None,
                       'drawn': any('Overview' in (value or '') for value in renderer.DRAWN),
                       'said': list(said2), 'opened_v2': opened['v2']}

    renderer.run_tasks(problems, 'error sends')
    handle2.dispose()
    print(json.dumps({'scenario': scenario, 'mode': mode, 'buttons': buttons, 'first': first,
                      'second': second, 'after_character': after_character, 'opened_v2': opened['v2'],
                      'problems': problems, 'chunk_first': first_line(chunk),
                      'error_logs': logged, 'error_screen': list(screen)}))


main()
