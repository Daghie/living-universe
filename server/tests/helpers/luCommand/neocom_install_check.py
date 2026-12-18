# Runs LU Command's install() (the joined client source, as login delivery sends it) against
# stand-in client modules, then prints the Neocom buttons it registered as JSON. It checks
# which buttons a login gets, not how they look.
#
#   python3 -I neocom_install_check.py <joined client source> <staff|player>
#
# "staff" also loads a stand-in for the stock Server Health window module
# (services/serverHealth/client/serverHealthWindow.py), as the login handshake does for a staff
# account with serverHealthWindowEnabled on. ASCII only.

import importlib.abc
import importlib.machinery
import json
import sys
import types

STUB_ROOTS = ('blue', 'uthread', 'carbonui', 'eve', 'eveicon', 'carbon', 'localization', 'trinity', 'geo2',
              'evetypes', 'inventorycommon', 'appConst', 'eveui', 'menu', 'utillib', 'gametime', 'log', 'eveformat',
              'mathext', 'signals', 'evegraphics', 'fsdBuiltData', 'characterdata', 'eveexceptions')
NEOCOM = 'eve.client.script.ui.shared.neocom.neocom'


class AnyClass(type):
    # A stand-in class's own attributes (uiconst.TOLEFT, a constant used at install time).
    def __getattr__(cls, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return Anything()


class Anything(object, metaclass=AnyClass):
    # Any client object: takes any arguments, has every attribute, and can be called,
    # subclassed, compared and iterated (as empty).
    def __init__(self, *args, **kwargs):
        pass

    def __call__(self, *args, **kwargs):
        return Anything()

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return Anything()

    def __iter__(self):
        return iter(())

    def __bool__(self):
        return False

    def __int__(self):
        return 0

    def __float__(self):
        return 0.0


class StubModule(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        value = type(name, (Anything,), {})
        setattr(self, name, value)
        return value


class StubFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    def find_spec(self, fullname, path, target=None):
        if fullname.split('.')[0] in STUB_ROOTS:
            return importlib.machinery.ModuleSpec(fullname, self, is_package=True)
        return None

    def create_module(self, spec):
        module = StubModule(spec.name)
        module.__path__ = []
        return module

    def exec_module(self, module):
        pass


sys.meta_path.insert(0, StubFinder())

# The Neocom names install() uses, as build 3396210 has them.
BUTTON_CLASSES = {}


class FixedButtonExtension(object):
    pass


class BtnDataNode(object):
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.children = []


class ButtonWindow(object):
    def __init__(self, btnData):
        self.btnData = btnData

    def OnClickCommand(self):
        pass


def stub(name, **values):
    module = types.ModuleType(name)
    module.__dict__.update(values)
    sys.modules[name] = module
    return module


import eve.client.script.ui.shared.neocom.neocom  # noqa: E402,F401  (the stub packages above it)
stub(NEOCOM + '.neocomConst', BTNTYPE_EVENT='event')
stub(NEOCOM + '.btnData.btnDataNode', BtnDataNode=BtnDataNode)
stub(NEOCOM + '.buttons.buttonWindow', ButtonWindow=ButtonWindow)
stub(NEOCOM + '.fixedButtonExtension', FixedButtonExtension=FixedButtonExtension)
stub(NEOCOM + '.neocomButtonClasses', NEOCOM_BUTTON_CLASSES_BY_ID=BUTTON_CLASSES)
import uthread  # noqa: E402
# Work install() hands to uthread.new waits here; the watch loop never ends, so it never runs.
TASKS = []
uthread.new = lambda func, *args, **kwargs: TASKS.append((func, args))


class NeocomService(object):
    def __init__(self):
        self._fixedButtonExtensions = []

    def RegisterFixedButtonExtension(self, extension):
        self._fixedButtonExtensions.append(extension)

    def UnregisterFixedButtonExtension(self, extension):
        self._fixedButtonExtensions.remove(extension)


class ServiceManager(object):
    def __init__(self):
        self.neocom = NeocomService()

    def GetService(self, name):
        return self.neocom if name == 'neocom' else Anything()

    def RemoteSvc(self, name):
        return Anything()

    def RegisterForNotifyEvent(self, *args):
        pass

    def UnregisterForNotifyEvent(self, *args):
        pass


def main():
    source_path, account = sys.argv[1], sys.argv[2]
    opened = []
    if account == 'staff':
        health = types.ModuleType('evejs_server_health')
        health.ServerHealthWindow = type('ServerHealthWindow', (object,), {})
        health.open_window = lambda tab=None: opened.append(tab or 'overview')
        sys.modules['evejs_server_health'] = health
    sm = ServiceManager()
    namespace = {'__name__': 'lu_client_luCommand', 'cfg': Anything()}
    with open(source_path) as handle:
        code = compile(handle.read(), '<lu-luCommand>', 'exec')
    exec(code, namespace)
    owner = namespace['install'](sm, Anything(), lambda: True)
    buttons = []
    for extension in sm.neocom._fixedButtonExtensions:
        data = extension.create_button_data(None)
        button_id = data.kwargs.get('btnID')
        buttons.append({'id': button_id, 'label': data.kwargs.get('label'),
                        'icon': data.kwargs.get('iconPath'), 'hasClass': button_id in BUTTON_CLASSES})
        if button_id in BUTTON_CLASSES and account == 'staff' and button_id == 'EvejsServerHealth':
            del TASKS[:]
            BUTTON_CLASSES[button_id](data).OnClickCommand()
            for func, args in TASKS:
                func(*args)
    owner.OnSessionChanged()
    after_session_change = len(sm.neocom._fixedButtonExtensions)
    owner.dispose()
    print(json.dumps({'buttons': buttons, 'opened': opened, 'afterSessionChange': after_session_change,
                      'afterDispose': [extension.create_button_data(None).kwargs.get('btnID')
                                       for extension in sm.neocom._fixedButtonExtensions],
                      'classesAfterDispose': sorted(BUTTON_CLASSES)}))


main()
