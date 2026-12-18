#!/usr/bin/env python3
"""Phantom NPC buy orders: >= 26 h sim batch (P3). Derived from the Market Job3 rerun driver (same harness: gridcheck managed tree, warps,
Monitor read-only bridge, RAM pauses, flags read-back). Only a test tree under lu-work/test-tree; never an installed/played folder.
No world/market DB is opened here: state comes from the Monitor read-only bridge, the server log, gridcheck commands and file sizes (stat).

Environment (all required unless a default is shown):
  TREE            test tree, e.g. /srv/lu-work/test-tree/phantom-26h-YYYYMMDD (built from the merged final head)
  HEAD            the exact commit hash of that tree (recorded, not checked)
  PHANTOM_ON      1 (default) = phantom bids ON in the test copy; 0 = the same scenario OFF (baseline for Performance)
  SIM_HOURS       default 27 (must be >= 26 so every station rolls and a UTC day passes)
  PORT_LO/PORT_HI default 42360/42370 (the tree's gridcheck port slot)
  RUN_NAME        default phantom-26h-on / phantom-26h-off

Legs in one run: trading ON (station trading + surplus sales + order expiry, treasury OFF, as Job3), phantom ON/OFF, a LOG-ONLY BUG1 probe
(collection-stall starvation) and the phantom state-size probe. The probes are test-only and are not in the product."""
import datetime, json, os, pathlib, re, shutil, signal, subprocess, sys, threading, time, traceback, urllib.request

ROOT = pathlib.Path('/srv/lu-work')
TREE = pathlib.Path(os.environ['TREE'])
PHANTOM_ON = os.environ.get('PHANTOM_ON', '1') == '1'
RUN_NAME = os.environ.get('RUN_NAME', 'phantom-26h-' + ('on' if PHANTOM_ON else 'off'))
PORT_LO = int(os.environ.get('PORT_LO', '42360'))
PORT_HI = int(os.environ.get('PORT_HI', '42370'))
OUT = ROOT / '.internal-tools/scratch' / RUN_NAME
EVID = pathlib.Path(__file__).resolve().parent
NODE = shutil.which('node')
GRID = [NODE, str(TREE / 'tools/gridcheck/bin/gridcheck.js')]
HEAD = os.environ['HEAD']
SIM_HOURS = float(os.environ.get('SIM_HOURS', '27'))
STEP_MIN = 30
WORLD = RUN_NAME + '-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
OWNER_PORTS = {26000, 26001, 26002, 26003, 26050, 26051, 40110, 40111, 443, 5222}
TRADING_ENV = {
    'EVEJS_LIVING_ECONOMY_ENABLED': '1',
    'EVEJS_LIVING_ECONOMY_STATION_TRADING_ENABLED': '1',
    'EVEJS_LIVING_ECONOMY_FACTION_SURPLUS_SALES_ENABLED': '1',
    'EVEJS_LIVING_ECONOMY_FACTION_ORDER_EXPIRY_ENABLED': '1',
    'EVEJS_LIVING_ECONOMY_FACTION_TREASURY_ENABLED': '0',
}
if PHANTOM_ON:
    # After a clock jump the default 5 rolls / 5 s needs ~23 min of wall time to roll 1,376 stations: raise both for the warp.
    TRADING_ENV.update({'EVEJS_PHANTOM_BIDS': '1', 'EVEJS_PHANTOM_BIDS_MAX_ROLLS': '200', 'EVEJS_PHANTOM_BIDS_TICK_MS': '1000'})
PHANTOM_SERIES = []
BUG1_HITS = []
PAUSE = threading.Event()
ABORT = threading.Event()
STATE = {'serverPid': None, 'marketPid': None, 'minAvailGiB': 1e9, 'peakRss': 0, 'peakMarketRss': 0, 'peakSwapGiB': 0, 'pauses': 0}


def sim_hours_now():
    return SIM_HOURS


def now_ms():
    return round(time.time() * 1000)


def event(stage, **kw):
    rec = {'wallMs': now_ms(), 'iso': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'stage': stage, **kw}
    with (OUT / 'events.jsonl').open('a') as f:
        f.write(json.dumps(rec) + '\n')
    print(json.dumps(rec), flush=True)


def contained(path):
    return pathlib.Path(path).resolve().is_relative_to(TREE.resolve())


def target_guard():
    """Coordinator cond. 3: gridcheck must resolve to THIS folder, never 'EveJS LU Latest'."""
    assert TREE.parent == ROOT / 'test-tree', 'the tree must live under lu-work/test-tree'
    assert SIM_HOURS >= 26, 'SIM_HOURS must be >= 26'
    cfg = json.loads((TREE / 'gridcheck.config.json').read_text())
    assert cfg['mode'] in ('managed',), cfg['mode']
    resolved = {}
    for k in ('serverDir', 'gameStore', 'dataRoot', 'manifest', 'e2eDir', 'worldsDir', 'handshake', 'logFile'):
        p = (TREE / cfg[k]).resolve()
        resolved[k] = str(p)
        assert p.is_relative_to(TREE.resolve()), 'escapes test tree: %s -> %s' % (k, p)
    for rel in ('_local/sde', '_local/gameStore/data'):
        assert (TREE / rel).is_symlink() and str((TREE / rel).resolve()).startswith(str(ROOT / 'living-universe-dac/_local')), rel
    out = subprocess.run(GRID + ['status'], cwd=TREE, capture_output=True, text=True, timeout=60)
    (OUT / 'target-guard-status.txt').write_text(out.stdout + out.stderr)
    txt = out.stdout + out.stderr
    assert 'EveJS LU Latest' not in txt and 'EveJS with LU Latest' not in txt, 'gridcheck status names an owner folder'
    (OUT / 'target-guard.json').write_text(json.dumps({'tree': str(TREE), 'resolved': resolved, 'ok': True}, indent=2))
    return resolved


def listening():
    rows = subprocess.check_output(['ss', '-H', '-ltn'], text=True)
    ports = set()
    for line in rows.splitlines():
        b = line.split()
        try:
            ports.add(int(b[3].rsplit(':', 1)[1]))
        except (IndexError, ValueError):
            pass
    return ports


def meminfo():
    f = {}
    for line in pathlib.Path('/proc/meminfo').read_text().splitlines():
        k = line.split(':')[0]
        if k in ('MemAvailable', 'SwapTotal', 'SwapFree'):
            f[k] = int(line.split()[1]) * 1024
    f['SwapUsed'] = f['SwapTotal'] - f['SwapFree']
    return f


def rss(pid):
    try:
        for line in pathlib.Path('/proc/%d/status' % pid).read_text().splitlines():
            if line.startswith('VmRSS:'):
                return int(line.split()[1]) * 1024
    except (OSError, ValueError, TypeError):
        pass
    return None


def owned_pids():
    try:
        cg = [l for l in pathlib.Path('/proc/self/cgroup').read_text().splitlines()][0].split('::')[1]
        procs = pathlib.Path('/sys/fs/cgroup' + cg + '/cgroup.procs').read_text().split()
        return [int(p) for p in procs if int(p) != os.getpid()]
    except Exception:
        return []


def signal_owned(sig):
    n = 0
    for p in owned_pids():
        try:
            os.kill(p, sig)
            n += 1
        except OSError:
            pass
    return n


PAUSED_S = [0.0]


def sampler():
    paused = False
    while not ABORT.is_set():
        m = meminfo()
        a = m['MemAvailable'] / 2 ** 30
        row = {'wallMs': now_ms(), 'availGiB': round(a, 3), 'swapUsedGiB': round(m['SwapUsed'] / 2 ** 30, 3)}
        for key, label in (('serverPid', 'serverRss'), ('marketPid', 'marketRss')):
            v = rss(STATE[key]) if STATE[key] else None
            row[label] = v
            if v:
                pk = 'peakRss' if key == 'serverPid' else 'peakMarketRss'
                STATE[pk] = max(STATE[pk], v)
        STATE['minAvailGiB'] = min(STATE['minAvailGiB'], a)
        STATE['peakSwapGiB'] = max(STATE['peakSwapGiB'], row['swapUsedGiB'])
        with (OUT / 'resources.jsonl').open('a') as f:
            f.write(json.dumps(row) + '\n')
        if a < 5:
            if paused:
                signal_owned(signal.SIGCONT)
            (OUT / 'STOP').write_text('RESOURCE: MemAvailable <5 GiB (%.2f)\n' % a)
        if a < 6 and not paused:
            paused = True
            PAUSE.set()
            STATE['pauses'] += 1
            n = signal_owned(signal.SIGSTOP)
            event('pause-ram', availGiB=a, stopped=n)
            t_pause = time.monotonic()
        elif a >= 7 and paused:
            paused = False
            PAUSE.clear()
            n = signal_owned(signal.SIGCONT)
            PAUSED_S[0] += time.monotonic() - t_pause
            event('resume-ram', availGiB=a, resumed=n)
        time.sleep(5)


def grid(tag, *args, timeout=900, env=None):
    event('grid', tag=tag, args=list(args))
    e = dict(os.environ)
    e.update(TRADING_ENV)
    if env:
        e.update(env)
    with (OUT / ('logs/' + tag + '.out')).open('w') as f:
        p = subprocess.Popen(GRID + list(args), cwd=TREE, stdout=f, stderr=subprocess.STDOUT, env=e)
        dl = time.monotonic() + timeout
        was = PAUSED_S[0]
        while p.poll() is None:
            if PAUSE.is_set():
                dl += 1
            if time.monotonic() > dl + (PAUSED_S[0] - was):
                p.terminate()
                raise RuntimeError(tag + ' timeout')
            if (OUT / 'STOP').exists() and not tag.startswith(('down', 'final', 'end', 'error')):
                p.terminate()
                raise RuntimeError(tag + ' interrupted by STOP')
            time.sleep(1)
    if p.returncode:
        raise RuntimeError('%s rc=%s' % (tag, p.returncode))
    return (OUT / ('logs/' + tag + '.out')).read_text()


def bridge(route, agent=False, body=None):
    cfg = json.loads((TREE / 'gridcheck.config.json').read_text())
    hs = TREE / cfg['handshake'] if agent else TREE / '_local/luMonitor/bridge.json'
    assert contained(hs)
    auth = json.loads(hs.read_text())
    port = int(auth['port'])
    assert PORT_LO <= port <= PORT_HI, 'bridge port outside this tree slot: %d' % port
    hd = {'Authorization': 'Bearer ' + auth['token']}
    data = None
    if body is not None:
        assert agent and route == '/warp/stop'
        data = json.dumps(body).encode()
        hd['Content-Type'] = 'application/json'
    req = urllib.request.Request('http://127.0.0.1:%d%s' % (port, route), headers=hd, data=data)
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def server_log():
    return TREE / '_local/gridcheck/server.out.log'


def log_counts():
    p = server_log()
    c = {'lines': 0, 'ERROR': 0, 'WARN': 0, 'FATAL': 0, 'TickStall': 0, 'TickGap': 0, 'locked': 0, 'flushFailed': 0,
         'worstStallMs': 0, 'tradingLines': 0, 'negativeLines': 0}
    if not p.exists():
        return c
    with p.open(errors='replace') as f:
        for line in f:
            c['lines'] += 1
            if 'FATAL' in line: c['FATAL'] += 1
            if re.search(r'\bERROR\b|\[error\]', line, re.I): c['ERROR'] += 1
            if re.search(r'\bWARN(ING)?\b|\[warn\]', line, re.I): c['WARN'] += 1
            if 'TickStall' in line:
                c['TickStall'] += 1
                for m in re.finditer(r'(\d+(?:\.\d+)?)\s*ms', line):
                    c['worstStallMs'] = max(c['worstStallMs'], float(m.group(1)))
            if 'TickGap' in line: c['TickGap'] += 1
            if 'database is locked' in line: c['locked'] += 1
            if 'flush FAILED' in line: c['flushFailed'] += 1
            if re.search(r'TRADING_|StationTrading|stationTrad|faction.*(buy|purchase)', line, re.I): c['tradingLines'] += 1
    return c


def snapshot(tag):
    got = {}
    for route, name in (('/market', 'market'), ('/industry', 'industry'), ('/universe', 'universe')):
        try:
            doc = bridge(route)
            (OUT / 'snap' / ('%s-%s.json' % (tag, name))).write_text(json.dumps(doc))
            got[name] = len(json.dumps(doc))
            if name == 'universe' and (doc.get('process') or {}).get('pid'):
                STATE['serverPid'] = int(doc['process']['pid'])
        except Exception as e:  # keep running, record
            got[name] = 'ERR ' + str(e)[:200]
    try:
        clk = grid(tag + '-clock', 'clock', '--json', timeout=120)
        (OUT / 'snap' / (tag + '-clock.json')).write_text(clk)
    except Exception as e:
        got['clock'] = 'ERR ' + str(e)[:200]
    c = log_counts()
    (OUT / 'snap' / (tag + '-logcounts.json')).write_text(json.dumps(c))
    shutil.copy2(server_log(), OUT / 'snap' / (tag + '-server.out.log')) if server_log().exists() else None
    event('snapshot', tag=tag, got=got, log=c, rss=rss(STATE['serverPid']) if STATE['serverPid'] else None)
    try:
        probes(tag)
    except Exception as e:
        event('probe-error', tag=tag, error=str(e)[:200])


def sim_now_ms():
    try:
        return int(bridge('/clock', agent=True)['clock']['simNowMs'])
    except Exception:
        return None


def file_sizes():
    """Sizes only (stat), never a read of a world or market database."""
    out = {}
    for rel in ('_local/gameStore/gamestore.sqlite', '_local/gameStore/gamestore.sqlite-wal', 'externalservices/market-server/data/generated/market.sqlite',
                'externalservices/market-server/data/generated/market.sqlite-wal'):
        f = TREE / rel
        out[rel] = f.stat().st_size if f.exists() else None
    return out


# Virtual phases a collection flight can sit in while it is travelling; overdue = its own due time is more than 5 sim minutes in the past.
VIRTUAL_PHASES = ('virtual_departure', 'virtual_transit', 'virtual_crossing', 'virtual_station_approach')
OVERDUE_MS = 5 * 60 * 1000


def bug1_probe(tag, sim_now):
    """LOG-ONLY (Test Orch order, coordinator 7d7dc7f1): any collection/freight flight in a virtual phase that is overdue by > 5 sim minutes.
    Read through the Monitor /fleets?all=1 bridge (flight id, phase, arrivesAtMs, nextTransitionAtMs). The queue's own due time and the
    per-pass 'economy pulsed' flag are not visible through the bridge: the /economy telemetry saved next to it carries the pulse timing,
    and a hit here is the trigger for a server-side trace on the worker."""
    if sim_now is None:
        return None
    try:
        doc = bridge('/fleets?all=1')
    except Exception as e:
        return {'tag': tag, 'error': str(e)[:200]}
    flights = doc.get('fleets') or []
    rows = []
    for f in flights:
        phase = str(f.get('phase') or '')
        if phase not in VIRTUAL_PHASES:
            continue
        activity = str(f.get('activity') or '')
        if not re.search(r'freight|collect|haul', activity + ' ' + str(f.get('family') or ''), re.I):
            continue
        travel = f.get('virtualTravel') or {}
        due = max(int(travel.get('arrivesAtMs') or 0), 0) or int(f.get('nextTransitionAtMs') or 0)
        if due and sim_now - due > OVERDUE_MS:
            rows.append({'flightID': f.get('flightID'), 'family': f.get('family'), 'activity': activity, 'phase': phase,
                         'arrivesAtMs': travel.get('arrivesAtMs'), 'nextTransitionAtMs': f.get('nextTransitionAtMs'), 'overdueMs': sim_now - due})
    rec = {'tag': tag, 'simNowMs': sim_now, 'flightsSeen': len(flights), 'virtualCollectionChecked': sum(
        1 for f in flights if str(f.get('phase') or '') in VIRTUAL_PHASES), 'overdue': rows}
    (OUT / 'snap' / (tag + '-bug1.json')).write_text(json.dumps(rec))
    BUG1_HITS.extend(rows)
    return rec


def phantom_probe(tag, sim_now):
    """The Monitor /market view carries the phantomBids block (state, stations, rows, budget, stats, sizes). Saved per checkpoint."""
    try:
        market = bridge('/market')
    except Exception as e:
        return {'tag': tag, 'error': str(e)[:200]}
    block = (market.get('market') or {}).get('phantomBids')
    try:
        econ = bridge('/economy?since=%d' % max((sim_now or 0) - 1800000, 0), agent=True)
        (OUT / 'snap' / (tag + '-economy.json')).write_text(json.dumps(econ))
    except Exception as e:
        event('economy-probe-failed', tag=tag, error=str(e)[:160])
    rec = {'tag': tag, 'simNowMs': sim_now, 'block': block, 'fileSizes': file_sizes()}
    PHANTOM_SERIES.append(rec)
    (OUT / 'snap' / (tag + '-phantom.json')).write_text(json.dumps(rec))
    return rec


def probes(tag):
    sim = sim_now_ms()
    bug1_probe(tag, sim)
    if PHANTOM_ON:
        rec = phantom_probe(tag, sim)
        b = (rec or {}).get('block') or {}
        event('phantom', tag=tag, state=b.get('state'), reason=b.get('reason'), activeStations=b.get('activeStations'), activeSystems=b.get('activeSystems'),
              rowsLive=b.get('rowsLive'), paid=(b.get('budget') or {}).get('worldPaidIsk'), stats=b.get('stats'), sizes=b.get('sizes'))
    else:
        phantom_probe(tag, sim)


def verdict(sim_hours_done):
    """PASS/FAIL lines for the phantom legs; the numbers behind them are in snap/*-phantom.json and snap/*-bug1.json."""
    checks = []
    blocks = [r.get('block') for r in PHANTOM_SERIES if r.get('block')]
    c = log_counts()
    if PHANTOM_ON:
        checks.append(('PH1 service running at every checkpoint after the first', bool(blocks) and all((b.get('state') == 'running') for b in blocks[1:])))
        by_two_h = [b for b in blocks[4:]] or blocks[-1:]
        checks.append(('PH2 stations with bids and live rows by hour 2', bool(by_two_h) and all((b.get('activeStations') or 0) > 0 and (b.get('rowsLive') or 0) > 0 for b in by_two_h)))
        last = blocks[-1] if blocks else {}
        # stats are per process: add up the processes (a drop in the counter marks the mid-run restart).
        total_rolls, prev = 0, 0
        for b in blocks:
            r = (b.get('stats') or {}).get('rolls', 0)
            if r < prev:
                total_rolls += prev
            prev = r
        total_rolls += prev
        checks.append(('PH3 every tracked station rolled at least once (rolls over all processes %d >= stationRecords)' % total_rolls, total_rolls >= (last.get('sizes') or {}).get('stationRecords', 10 ** 9)))
        checks.append(('PH4 no daemon failures (stats.failures == 0)', (last.get('stats') or {}).get('failures', 1) == 0))
        biggest = max([(b.get('sizes') or {}).get('dailyRowBytes', 0) for b in blocks] or [0])
        checks.append(('PH5 phantom daily ledger row < 300 KB (max %d bytes)' % biggest, biggest < 300 * 1024))
        checks.append(('PH6 sim >= 26 h (%.1f h)' % sim_hours_done, sim_hours_done >= 26))
        phantom_lines = [l for l in server_log().read_text(errors='replace').splitlines() if '[PhantomBids]' in l and re.search(r'ERR|WARN|FAIL', l)] if server_log().exists() else []
        (OUT / 'phantom-log-problems.txt').write_text('\n'.join(phantom_lines))
        checks.append(('PH7 no [PhantomBids] ERR/WARN/FAIL log line (%d)' % len(phantom_lines), not phantom_lines))
        if RESTART_RESULT:
            b4, af = RESTART_RESULT['before'], RESTART_RESULT['after']
            rec = (RESTART_RESULT.get('lastReconcile') or {})
            checks.append(('PH8 restart mid-cycle: running again, same stations (+-5%%) and rows (+-10%%), reconcile repaired 0 (%s -> %s)' % (b4, af),
                           af.get('state') == 'running' and b4.get('activeStations') and abs((af.get('activeStations') or 0) - b4['activeStations']) <= 0.05 * b4['activeStations']
                           and b4.get('rowsLive') and abs((af.get('rowsLive') or 0) - b4['rowsLive']) <= 0.10 * b4['rowsLive']
                           and (rec.get('reapplied') or 0) == 0 and (rec.get('orphansCleared') or 0) == 0))
    checks.append(('BUG1 0 overdue collection flights over the run (%d hits)' % len(BUG1_HITS), not BUG1_HITS))
    checks.append(('STB ERROR 0, FATAL 0, locked 0, flush FAILED 0 (%s)' % {k: c[k] for k in ('ERROR', 'FATAL', 'locked', 'flushFailed')},
                   c['ERROR'] == 0 and c['FATAL'] == 0 and c['locked'] == 0 and c['flushFailed'] == 0))
    out = {'phantomOn': PHANTOM_ON, 'simHours': sim_hours_done, 'head': HEAD, 'checks': [{'name': n, 'pass': bool(ok)} for n, ok in checks],
           'allPass': all(ok for _, ok in checks), 'bug1Hits': BUG1_HITS[:50], 'logCounts': c, 'resources': STATE}
    (OUT / 'phantom-summary.json').write_text(json.dumps(out, indent=2))
    event('verdict', allPass=out['allPass'], checks=out['checks'])
    return out


WANT_FLAGS = {'stationTrading': True, 'surplusSales': True, 'orderExpiry': True, 'treasury': False}


def require_flags(tag):
    """Order step 2: read the resolved trading flags back from the new Monitor /market view; stop if not as ordered."""
    flags = None
    for _ in range(45):
        try:
            flags = bridge('/market').get('flags')
        except Exception:
            flags = None
        if flags:
            break
        time.sleep(4)
    (OUT / ('flags-%s.json' % tag)).write_text(json.dumps(flags))
    event('flags', tag=tag, flags=flags)
    if not flags or any(flags.get(k) is not v for k, v in WANT_FLAGS.items()):
        (OUT / 'STOP').write_text('FLAGS NOT AS ORDERED at %s: %s\n' % (tag, flags))
        raise RuntimeError('trading flags not as ordered at %s: %s' % (tag, flags))
    return flags


def require_phantom(tag):
    """The phantom switch as ordered: ON leg -> the Monitor block says enabled; OFF leg -> the block is absent or disabled."""
    block = None
    for _ in range(45):
        try:
            block = (bridge('/market').get('market') or {}).get('phantomBids')
        except Exception:
            block = None
        if PHANTOM_ON and block and block.get('enabled') is True:
            break
        if not PHANTOM_ON and (block is None or block.get('enabled') is False):
            break
        time.sleep(4)
    (OUT / ('phantom-flag-%s.json' % tag)).write_text(json.dumps(block))
    event('phantom-flag', tag=tag, want=PHANTOM_ON, state=(block or {}).get('state'), reason=(block or {}).get('reason'))
    ok = (block is not None and block.get('enabled') is True) if PHANTOM_ON else (block is None or block.get('enabled') is False)
    if not ok:
        (OUT / 'STOP').write_text('PHANTOM SWITCH NOT AS ORDERED at %s: %s\n' % (tag, block))
        raise RuntimeError('phantom switch not as ordered at %s' % tag)
    return block


def wait_ports_free():
    dl = time.monotonic() + 120
    while True:
        used = [p for p in listening() if PORT_LO <= p <= PORT_HI]
        if not used:
            return
        if time.monotonic() > dl:
            raise RuntimeError('test ports busy %s' % used)
        time.sleep(3)


def find_market_pid():
    out = subprocess.run(['pgrep', '-f', str(TREE / 'externalservices/market-server')], capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None


def warp_step(label):
    while PAUSE.is_set() and not (OUT / 'STOP').exists():
        time.sleep(5)
    t0 = time.time()
    out = grid(label, 'warp', '--for', '%dm' % STEP_MIN, '--step', '2000', timeout=1800)
    event('warp-done', label=label, wallS=round(time.time() - t0, 1), head=out[:200])


RESTART_RESULT = {}


def mid_restart():
    """Runbook checkpoint 9: stop the server mid-cycle and bring the same world back. Phantom rows and counters must survive:
    after the restart the Monitor block shows the same stations/rows (reconcile repairs nothing) and the service is running again."""
    before = (PHANTOM_SERIES[-1].get('block') or {}) if PHANTOM_SERIES else {}
    grid('mid-down', 'down', timeout=300)
    shutil.copy2(server_log(), OUT / 'snap/mid-server.out.log')
    wait_ports_free()
    grid('mid-save', 'world', 'save', WORLD + '-mid', '--note', 'Phantom 26h mid-run restart', timeout=600)
    grid('mid-up', 'up', '--world', WORLD + '-mid', '--real-clock', timeout=900)
    STATE['marketPid'] = find_market_pid()
    time.sleep(90)
    snapshot('r01')
    after = (PHANTOM_SERIES[-1].get('block') or {}) if PHANTOM_SERIES else {}
    RESTART_RESULT.update({'before': {k: before.get(k) for k in ('state', 'activeStations', 'rowsLive')},
                           'after': {k: after.get(k) for k in ('state', 'activeStations', 'rowsLive')},
                           'lastReconcile': after.get('lastReconcile')})
    event('mid-restart', **RESTART_RESULT)


def main():
    OUT.mkdir(exist_ok=True)
    for d in ('logs', 'snap', 'tmp'):
        (OUT / d).mkdir(exist_ok=True)
    resolved = target_guard()
    owner = sorted(p for p in listening() if p in OWNER_PORTS)
    (OUT / 'metadata.json').write_text(json.dumps({'head': HEAD, 'tree': str(TREE), 'world': WORLD, 'startWallMs': now_ms(),
        'simHours': SIM_HOURS, 'stepMin': STEP_MIN, 'phantomOn': PHANTOM_ON, 'tradingEnv': TRADING_ENV, 'ownerPortsListeningReadOnly': owner, 'resolved': resolved}, indent=2))
    event('start', world=WORLD, simHours=SIM_HOURS, ownerPorts=owner)
    threading.Thread(target=sampler, daemon=True).start()
    wait_ports_free()
    up = grid('fresh-up', 'up', '--fresh', timeout=900)
    event('fresh-up-done', head=up[-300:])
    snapshot('fresh0')
    require_flags('fresh0')
    require_phantom('fresh0')
    STATE['marketPid'] = find_market_pid()
    t_ready = time.monotonic()
    while time.monotonic() < t_ready + 120 and not (OUT / 'STOP').exists():
        time.sleep(2)
    grid('down-fresh', 'down', timeout=300)
    shutil.copy2(server_log(), OUT / 'snap/fresh-boot-server.out.log')
    wait_ports_free()
    grid('fresh-save', 'world', 'save', WORLD, '--note', 'Phantom 26h fresh ' + HEAD[:8] + ' before run')
    up = grid('soak-up', 'up', '--world', WORLD, '--real-clock', timeout=900)
    STATE['marketPid'] = find_market_pid()
    event('soak-ready', head=up[-300:])
    snapshot('t0')
    require_flags('t0')
    require_phantom('t0')
    sim_hours = sim_hours_now()
    event('sim-length', simHours=sim_hours, utcNow=datetime.datetime.now(datetime.timezone.utc).isoformat())
    (OUT / 'READY').write_text(str(now_ms()))
    steps = int(round(sim_hours * 60 / STEP_MIN))
    done = 0
    restart_step = int(round(float(os.environ.get('RESTART_AT_HOUR', '12')) * 60 / STEP_MIN))
    for i in range(1, steps + 1):
        if (OUT / 'STOP').exists():
            event('stop-requested')
            break
        warp_step('warp%02d' % i)
        snapshot('s%02d' % i)
        done = i
        if i % (60 // STEP_MIN) == 0:
            event('hour-checkpoint', hour=i * STEP_MIN / 60)
        if i == restart_step:
            mid_restart()
    grid('final-down', 'down', timeout=300)
    shutil.copy2(server_log(), OUT / 'snap/final-server.out.log')
    wait_ports_free()
    grid('end-save', 'world', 'save', WORLD + '-end', '--note', 'Phantom 26h stopped end world', timeout=600)
    verdict(done * STEP_MIN / 60.0)
    (OUT / 'DONE').write_text(json.dumps({'state': STATE, 'wallMs': now_ms()}))
    event('done', state=STATE)


try:
    main()
except BaseException:
    (OUT / 'driver-error.txt').write_text(traceback.format_exc())
    event('driver-error')
    try:
        grid('error-down', 'down', timeout=180)
    except BaseException:
        pass
    raise
finally:
    ABORT.set()
