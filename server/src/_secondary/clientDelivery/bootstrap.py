# LU client module bootstrap. Python 2.7: it runs inside the EVE client.
# clientLoginDelivery.js prepends the _lu_* settings. One bootstrap runs per module
# per login; a later login's copy disposes the earlier one.
try:
    import __builtin__ as _lu_builtins
    import base64 as _lu_base64
    import json as _lu_json
    import uthread as _lu_uthread
    import blue as _lu_blue
    import zlib as _lu_zlib

    _lu_key = '_lu_client_module_' + _lu_module_id
    _lu_previous = getattr(_lu_builtins, _lu_key, None)
    if _lu_previous is not None:
        try:
            _lu_previous.dispose()
        except Exception:
            pass

    class _LuClientModule(object):
        __notifyevents__ = ['OnSessionChanged']

        def __init__(self):
            self.active = True
            self.ready = False
            self.character = None
            self.generation = 0
            self.registered = []
            self.controller = None
            self.sm = None
            self.session = None
            self.fetched = None
            self.fetch_failed = False
            self.fetch_error = False

        def current(self):
            return self.active and getattr(_lu_builtins, _lu_key, None) is self

        def usable(self):
            return (self.current() and self.ready and self.session is not None and
                    self.character == getattr(self.session, 'charid', None))

        def dispose_controller(self):
            if self.controller is not None:
                try:
                    self.controller.dispose()
                except Exception:
                    pass
                self.controller = None

        def dispose(self):
            self.active = False
            self.ready = False
            self.generation += 1
            self.dispose_controller()
            for event in list(self.registered):
                try:
                    self.sm.UnregisterForNotifyEvent(self, event)
                except Exception:
                    pass
            self.registered = []

        # The signedFunc runs before the client has a session or services, so
        # this waits for both on its own tasklet.
        def start(self):
            try:
                for attempt in range(_lu_initial_wait_attempts):
                    _lu_blue.pyos.synchro.SleepWallclock(_lu_initial_wait_ms)
                    if not self.current():
                        return
                    self.sm = _lu_context.get('sm', getattr(_lu_builtins, 'sm', None))
                    self.session = _lu_context.get('session', getattr(_lu_builtins, 'session', None))
                    if self.sm is not None and self.session is not None:
                        break
                else:
                    self.dispose()
                    return
                for event in self.__notifyevents__:
                    self.sm.RegisterForNotifyEvent(self, event)
                    self.registered.append(event)
                self.changed()
            except Exception:
                self.dispose()
                print('LU_CLIENT:%s:FAILED' % _lu_module_id)

        def OnSessionChanged(self, *args):
            if not self.current():
                return
            if len(args) > 1 and hasattr(args[1], 'charid'):
                self.session = args[1]
            self.changed()

        def changed(self):
            character = getattr(self.session, 'charid', None)
            if character == self.character and self.ready:
                return
            self.ready = False
            self.dispose_controller()
            self.character = character
            self.generation += 1
            if character:
                _lu_uthread.new(self.connect, self.generation)

        def request(self, stage):
            payload = _lu_json.dumps({'token': _lu_token, 'version': _lu_version, 'stage': stage})
            result = _lu_json.loads(self.sm.RemoteSvc(_lu_service).ClientReady(payload))
            if result.get('success') is not True:
                reason = result.get('code') or result.get('message') or 'no reason supplied'
                raise RuntimeError('LU client module readiness refused: %s' % reason)
            if result.get('token') != _lu_token or result.get('version') != _lu_version:
                raise RuntimeError('LU client module readiness reply has an unexpected token or version')
            return result

        # The module source. A module too big for the login payload comes without it
        # (_lu_source64 empty) and asks the server once (stage 'source'); the answer is
        # kept for later attempts and characters. A failed fetch returns None and the connect
        # loop tries again (bounded by _lu_connect_attempts); when they are used up it prints
        # one line, once, and the client runs on without the module (a later character change
        # asks again).
        def module_source(self):
            if _lu_source64:
                return _lu_zlib.decompress(_lu_base64.b64decode(_lu_source64))
            if self.fetched is None:
                try:
                    fetched = _lu_zlib.decompress(_lu_base64.b64decode(
                        str(self.request('source').get('source64') or '')))
                    if not fetched:
                        raise RuntimeError('empty module source')
                    self.fetched = fetched
                    self.fetch_error = False
                except Exception:
                    self.fetch_error = True
                    return None
            return self.fetched

        def connect(self, generation):
            self.fetch_error = False
            for attempt in range(_lu_connect_attempts):
                _lu_blue.pyos.synchro.SleepWallclock(_lu_connect_retry_ms)
                if not self.current() or generation != self.generation or not self.character:
                    return
                try:
                    self.request('bootstrap')
                    # _lu_version lets a module's own lazy fetches (LU Command's Corp page) send
                    # the version they were delivered for, so a server update is refused, never mixed.
                    namespace = {'__builtins__': _lu_builtins, '__name__': 'lu_client_' + _lu_module_id,
                                 '_lu_version': _lu_version}
                    source = self.module_source()
                    if source is None:
                        continue
                    eval(compile(source, '<lu-%s>' % _lu_module_id, 'exec'), namespace)
                    controller = namespace['install'](self.sm, self.session, self.usable)
                    if not self.current() or generation != self.generation:
                        controller.dispose()
                        return
                    self.controller = controller
                    self.request('installed')
                    if not self.current() or generation != self.generation:
                        self.dispose_controller()
                        return
                    self.ready = True
                    print('LU_CLIENT:%s:READY:%s' % (_lu_module_id, _lu_version))
                    return
                except Exception:
                    import traceback
                    traceback.print_exc()
                    self.dispose_controller()
            if self.current() and generation == self.generation:
                self.ready = False
                if self.fetch_error:
                    if not self.fetch_failed:
                        self.fetch_failed = True
                        print('LU_CLIENT:%s:SOURCE_FETCH_FAILED' % _lu_module_id)
                else:
                    print('LU_CLIENT:%s:NOT_READY' % _lu_module_id)

    _lu_handler = _LuClientModule()
    setattr(_lu_builtins, _lu_key, _lu_handler)
    _lu_uthread.new(_lu_handler.start)
except Exception:
    print('LU_CLIENT:FAILED')
