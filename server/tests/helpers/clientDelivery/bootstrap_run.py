# TEST ONLY: runs the LU client bootstrap (clientDelivery/bootstrap.py, with its _lu_*
# header as the login delivery builds it) under Python 3 with a fake client: fake sm,
# session, uthread and blue. The fake luCommand ClientReady answers from the JSON spec
# given on argv. Prints one JSON line with what the bootstrap did. Used by
# clientLoginDelivery.test.js; the real client is Python 2.7, this checks the logic.
import builtins, contextlib, io, json, sys, types

spec = json.loads(sys.argv[1])
queue = []
uthread = types.ModuleType('uthread')
uthread.new = lambda fn, *args: queue.append((fn, args))
blue = types.ModuleType('blue')
blue.pyos = types.SimpleNamespace(synchro=types.SimpleNamespace(SleepWallclock=lambda ms: None))
sys.modules['__builtin__'] = builtins
sys.modules['uthread'] = uthread
sys.modules['blue'] = blue

calls = []

class Service(object):
    def ClientReady(self, payload):
        stage = json.loads(payload)['stage']
        calls.append(stage)
        reply = spec['replies'].get(stage)
        if isinstance(reply, list):
            # A list = successive answers for this stage; the last one repeats.
            reply = reply.pop(0) if len(reply) > 1 else reply[0]
        if reply == 'raise':
            raise RuntimeError('fake RPC failure')
        return json.dumps(reply)

class Sm(object):
    def RemoteSvc(self, name):
        return Service()
    def RegisterForNotifyEvent(self, *a):
        pass
    def UnregisterForNotifyEvent(self, *a):
        pass

session = types.SimpleNamespace(charid=90000001)
out = io.StringIO()
result = None
with contextlib.redirect_stdout(out):
    if 'expression' in spec:
        # The whole login expression, as the client evaluates it: the stock part and the
        # deflated bootstrap with its module.
        result = eval(spec['expression'], {'__builtins__': builtins, 'sm': Sm(), 'session': session})
    else:
        exec(compile(spec['bootstrap'], '<bootstrap>', 'exec'),
             {'__builtins__': builtins, '_lu_context': {'sm': Sm(), 'session': session}, '_lu_source64': spec['source64']})
    def drain():
        while queue:
            fn, args = queue.pop(0)
            fn(*args)
    drain()
    handler = getattr(builtins, '_lu_client_module_' + spec['id'])
    for charid in spec.get('characterChanges', []):
        handler.OnSessionChanged(None, types.SimpleNamespace(charid=charid))
        drain()
print(json.dumps({'calls': calls, 'lines': out.getvalue().splitlines(), 'ready': handler.ready, 'result': result}))
