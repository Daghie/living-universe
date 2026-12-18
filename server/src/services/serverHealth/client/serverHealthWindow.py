# -*- coding: utf-8 -*-
# EvEJS Server Health window. Python 2.7 for the supported client (build 3396210).
#
# The server sends this module to staff accounts at login, inside the handshake signedFunc,
# only when serverHealthWindowEnabled is on (see serverHealthClientDelivery.js). install()
# registers a handler for the server's OnEvejsServerHealthOpen notification, which /health
# sends. The window polls sm.RemoteSvc('serverHealthMonitor').GetHealthStatus every two
# seconds. Keep this file ASCII: the handshake marshals it as a byte string.

import json

import blue
import uthread
from carbonui import uiconst
from carbonui.control.button import Button
from carbonui.control.scrollContainer import ScrollContainer
from carbonui.control.tabGroup import TabGroup
from carbonui.control.window import Window
from carbonui.primitives.container import Container
from carbonui.primitives.containerAutoSize import ContainerAutoSize
from carbonui.primitives.fill import Fill
from eve.client.script.ui.control.eveLabel import Label

OPEN_EVENT = 'OnEvejsServerHealthOpen'
WINDOW_ID = 'EvejsServerHealthWindow'
SERVICE = 'serverHealthMonitor'
REFRESH_MS = 2000
CHART_BARS = 120
CHART_BAR_WIDTH = 3
CHART_BAR_GAP = 1
CHART_HEIGHT = 72
BREAKDOWN_ROWS = 9
TAB_OVERVIEW = 'overview'
TAB_SCENES = 'scenes'
TAB_INCIDENTS = 'incidents'
TAB_CAPTURES = 'captures'
TAB_SAVES = 'saves'
WATCH_MINUTES = (5, 15, 60)

STATUS_RGBA = {
    'healthy': (0.44, 0.9, 0.64, 1.0),
    'degraded': (1.0, 0.82, 0.4, 1.0),
    'stalled': (1.0, 0.42, 0.42, 1.0),
}
STATUS_HEX = {
    'healthy': '0xff71e6a3',
    'degraded': '0xffffd166',
    'stalled': '0xffff6b6b',
}
MUTED_RGBA = (0.65, 0.68, 0.72, 1.0)
LABEL_RGBA = (0.56, 0.85, 1.0, 1.0)
VALUE_RGBA = (1.0, 1.0, 1.0, 1.0)
PANEL_RGBA = (0.05, 0.08, 0.1, 0.85)
WINDOW_RGBA = (0.02, 0.035, 0.045, 0.92)
TRACK_RGBA = (0.15, 0.2, 0.23, 1.0)
THRESHOLD_RGBA = (1.0, 0.82, 0.4, 0.55)
BAR_RGBA = (0.56, 0.85, 1.0, 0.75)
MUTED_HEX = '0xffa6adb8'
LABEL_HEX = '0xff8fd8ff'


def _color(hex_color, text):
    return '<color=%s>%s</color>' % (hex_color, text)


def _number(value, default=None):
    if value is None:
        return default
    try:
        return float(value)
    except Exception:
        return default


def _ms(value):
    number = _number(value)
    if number is None:
        return '-'
    if number >= 1000:
        return '%.2f s' % (number / 1000.0)
    return '%d ms' % int(round(number))


def _ms_fine(value):
    number = _number(value)
    if number is None:
        return '-'
    if number < 10:
        return '%.1f ms' % number
    return _ms(number)


def _count(value):
    number = _number(value)
    if number is None:
        return '-'
    return '%d' % int(round(number))


def _duration(ms):
    number = _number(ms)
    if number is None or number < 0:
        return '-'
    seconds = int(number / 1000.0)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return '%dh %02dm' % (hours, minutes)
    if minutes:
        return '%dm %02ds' % (minutes, seconds)
    return '%ds' % seconds


def _clock(ms):
    number = _number(ms)
    if not number:
        return '--:--:--'
    seconds = int(number / 1000.0) % 86400
    return '%02d:%02d:%02d' % (seconds // 3600, (seconds // 60) % 60, seconds % 60)


def _status_text(status):
    status = str(status or 'unknown').lower()
    return _color(STATUS_HEX.get(status, MUTED_HEX), status.upper())


def _label(parent, text='', **kwargs):
    kwargs.setdefault('align', uiconst.TOTOP)
    kwargs.setdefault('fontsize', 12)
    kwargs.setdefault('state', uiconst.UI_DISABLED)
    return Label(parent=parent, text=text, **kwargs)


# Display names for the tick profiler's labels (space/tickProfiler.js). Others show as sent.
PART_NAMES = {
    'mv.entityLoop': 'entity loop (movement, modules)',
    'scene.other': 'other scene work',
    'runtime.outsideScenes': 'outside scenes',
    '(rest)': '(rest)',
}


def _part(label):
    return PART_NAMES.get(label, label)


def _scene_name(scene):
    if not scene:
        return '-'
    if scene.get('private'):
        return 'a private scene'
    return '%s' % (scene.get('systemName') or scene.get('systemID'))


def _slowest_text(slowest):
    if not slowest:
        return ''
    text = '%s tick' % _ms(slowest.get('durationMs'))
    scene = slowest.get('scene')
    if scene:
        text += ', mostly %s (%s' % (_scene_name(scene), _ms(scene.get('workMs')))
        if scene.get('topLabel'):
            text += ', %s %s' % (_part(scene.get('topLabel')), _ms(scene.get('topMs')))
        text += ')'
    return text


def _function_text(row):
    place = ''
    if row.get('file'):
        place = '  ' + _color(MUTED_HEX, '%s%s' % (row.get('file'), ':%s' % row.get('line') if row.get('line') else ''))
    return '%s %s%s' % (_ms_fine(row.get('ms')), row.get('name') or '?', place)


def _saves_totals_text(stats):
    if not stats:
        return '-'
    return '%s saves from %s sites in %s  |  %s blocked, longest %s  |  %s rows' % (
        _count(stats.get('calls')), _count(stats.get('siteCount')),
        _duration(_number(stats.get('nowMs'), 0) - _number(stats.get('sinceMs'), 0)),
        _ms_fine(stats.get('blockedMs')), _ms_fine(stats.get('maxMs')), _count(stats.get('rows')))


def _lag(sample):
    return max(_number(sample.get('eventLoopDelayMaxMs'), 0.0), _number(sample.get('tickLatenessMaxMs'), 0.0))


class _MetricCard(object):

    def __init__(self, parent, title, pad_right):
        self.cont = Container(parent=parent, align=uiconst.TOLEFT_PROP, width=0.25, padRight=pad_right)
        Fill(bgParent=self.cont, color=PANEL_RGBA)
        _label(self.cont, title.upper(), fontsize=10, color=MUTED_RGBA, padding=(8, 6, 8, 0))
        self.value = _label(self.cont, '-', fontsize=17, color=VALUE_RGBA, padding=(8, 2, 8, 0))
        self.detail = _label(self.cont, '', fontsize=10, color=MUTED_RGBA, padding=(8, 0, 8, 0))

    def set(self, value, detail, rgba=VALUE_RGBA):
        self.value.text = value
        self.value.color = rgba
        self.detail.text = detail


class ServerHealthWindow(Window):
    default_windowID = WINDOW_ID
    default_caption = 'Server Health'
    default_width = 620
    default_height = 600
    default_minSize = (540, 460)
    default_scope = uiconst.SCOPE_INGAME

    def ApplyAttributes(self, attributes):
        Window.ApplyAttributes(self, attributes)
        self._closed = False
        self._state = None
        self._last_error = None
        Fill(bgParent=self.content, color=WINDOW_RGBA)
        self._build_header()
        self._tabs = TabGroup(parent=self.content, align=uiconst.TOTOP, padLeft=14, padRight=14)
        self._footer = _label(self.content, '', align=uiconst.TOBOTTOM, fontsize=10, color=MUTED_RGBA,
                              padding=(14, 4, 14, 8))
        body = Container(parent=self.content, align=uiconst.TOALL, padding=(14, 0, 14, 4))
        self._overview_panel = ScrollContainer(parent=body, align=uiconst.TOALL)
        self._scenes_panel = ScrollContainer(parent=body, align=uiconst.TOALL)
        self._incidents_panel = ScrollContainer(parent=body, align=uiconst.TOALL)
        self._captures_panel = ScrollContainer(parent=body, align=uiconst.TOALL)
        self._saves_panel = ScrollContainer(parent=body, align=uiconst.TOALL)
        self._build_overview(self._overview_panel)
        self._scenes_body = ContainerAutoSize(parent=self._scenes_panel, align=uiconst.TOTOP)
        self._incidents_body = ContainerAutoSize(parent=self._incidents_panel, align=uiconst.TOTOP)
        self._captures_body = ContainerAutoSize(parent=self._captures_panel, align=uiconst.TOTOP)
        self._build_saves(self._saves_panel)
        self._tabs.AddTab(label='Overview', panel=self._overview_panel, tabID=TAB_OVERVIEW)
        self._tabs.AddTab(label='Scenes', panel=self._scenes_panel, tabID=TAB_SCENES)
        self._tabs.AddTab(label='Incidents', panel=self._incidents_panel, tabID=TAB_INCIDENTS)
        self._tabs.AddTab(label='Captures', panel=self._captures_panel, tabID=TAB_CAPTURES)
        self._tabs.AddTab(label='Saves', panel=self._saves_panel, tabID=TAB_SAVES)
        self.select_tab(attributes.get('tab', None) or TAB_OVERVIEW)
        uthread.new(self._refresh_loop)

    # Layout

    def _build_header(self):
        header = ContainerAutoSize(parent=self.content, align=uiconst.TOTOP, padding=(14, 10, 14, 8))
        self._hero = _label(header, 'SERVER HEALTH', fontsize=20)
        self._hero_meta = _label(header, 'Waiting for the server...', fontsize=11, color=MUTED_RGBA,
                                 padding=(0, 2, 0, 8))
        track = Container(parent=header, align=uiconst.TOTOP, height=6)
        Fill(bgParent=track, color=TRACK_RGBA)
        self._gauge = Fill(parent=track, align=uiconst.TOLEFT_PROP, width=0.0, color=STATUS_RGBA['healthy'])

    def _build_overview(self, panel):
        body = ContainerAutoSize(parent=panel, align=uiconst.TOTOP)
        cards = Container(parent=body, align=uiconst.TOTOP, height=62, padTop=4, padBottom=10)
        self._card_loop = _MetricCard(cards, 'Event loop', 6)
        self._card_tick = _MetricCard(cards, 'Runtime tick', 6)
        self._card_cpu = _MetricCard(cards, 'CPU', 6)
        self._card_memory = _MetricCard(cards, 'Memory', 0)

        watch = ContainerAutoSize(parent=body, align=uiconst.TOTOP, padBottom=10)
        Fill(bgParent=watch, color=PANEL_RGBA)
        _label(watch, 'CLOSE WATCH (CPU PROFILE OF EACH STALL)', fontsize=10, color=LABEL_RGBA, padding=(10, 8, 10, 2))
        self._watch_status = _label(watch, 'Close watch is off.', fontsize=12, padding=(10, 0, 10, 4))
        buttons = Container(parent=watch, align=uiconst.TOTOP, height=28, padding=(10, 0, 10, 8))
        for minutes in WATCH_MINUTES:
            Button(parent=buttons, align=uiconst.TOLEFT, padRight=6, label='Watch %d min' % minutes,
                   func=self._set_watch, args=(minutes,))
        self._stop_button = Button(parent=buttons, align=uiconst.TOLEFT, label='Stop', func=self._set_watch, args=(0,))

        self._chart_title = _label(body, 'LAG, LAST 2 MINUTES', fontsize=10, color=LABEL_RGBA, padBottom=4)
        chart = Container(parent=body, align=uiconst.TOTOP, height=CHART_HEIGHT, clipChildren=True)
        Fill(bgParent=chart, color=PANEL_RGBA)
        self._threshold_line = Fill(parent=chart, align=uiconst.TOPLEFT, width=2000, height=1,
                                    top=CHART_HEIGHT, color=THRESHOLD_RGBA)
        self._bars = []
        for _index in range(CHART_BARS):
            column = Container(parent=chart, align=uiconst.TOLEFT, width=CHART_BAR_WIDTH, padRight=CHART_BAR_GAP)
            self._bars.append(Fill(parent=column, align=uiconst.TOBOTTOM, height=0, color=STATUS_RGBA['healthy']))
        self._chart_legend = _label(body, '', fontsize=10, color=MUTED_RGBA, padding=(0, 4, 0, 10))

        parts = ContainerAutoSize(parent=body, align=uiconst.TOTOP, padBottom=10)
        Fill(bgParent=parts, color=PANEL_RGBA)
        self._parts_title = _label(parts, 'WHERE TICK TIME GOES', fontsize=10, color=LABEL_RGBA,
                                   padding=(10, 8, 10, 4))
        self._part_rows = []
        for _index in range(BREAKDOWN_ROWS):
            row = Container(parent=parts, align=uiconst.TOTOP, height=16, padding=(10, 0, 10, 2))
            name = _label(row, '', align=uiconst.TOLEFT, width=190, fontsize=11, maxLines=1)
            value = _label(row, '', align=uiconst.TORIGHT, width=120, fontsize=11, color=MUTED_RGBA, maxLines=1)
            track = Container(parent=row, align=uiconst.TOALL, padding=(4, 4, 8, 4))
            Fill(bgParent=track, color=TRACK_RGBA)
            bar = Fill(parent=track, align=uiconst.TOLEFT_PROP, width=0.0, color=BAR_RGBA)
            self._part_rows.append((row, name, value, bar))
        self._parts_note = _label(parts, '', fontsize=10, color=MUTED_RGBA, padding=(10, 4, 10, 8))

        details = ContainerAutoSize(parent=body, align=uiconst.TOTOP, padBottom=10)
        Fill(bgParent=details, color=PANEL_RGBA)
        _label(details, 'DETAILS', fontsize=10, color=LABEL_RGBA, padding=(10, 8, 10, 4))
        self._details = _label(details, '', fontsize=12, padding=(10, 0, 10, 10))

        recent = ContainerAutoSize(parent=body, align=uiconst.TOTOP, padBottom=10)
        Fill(bgParent=recent, color=PANEL_RGBA)
        _label(recent, 'RECENT INCIDENTS', fontsize=10, color=LABEL_RGBA, padding=(10, 8, 10, 4))
        self._recent = _label(recent, '', fontsize=12, padding=(10, 0, 10, 10))

    def _build_saves(self, panel):
        head = ContainerAutoSize(parent=panel, align=uiconst.TOTOP, padTop=4, padBottom=8)
        Fill(bgParent=head, color=PANEL_RGBA)
        _label(head, 'SAVES ON THE GAME THREAD', fontsize=10, color=LABEL_RGBA, padding=(10, 8, 10, 2))
        self._saves_totals = _label(head, '', fontsize=12, padding=(10, 0, 10, 4))
        _label(head, 'Each save that blocked the game thread (flushAllSync), counted under the line that asked '
               'for it. Gameplay saves only on the 2 s slot, on the worker, so during play this stays empty. '
               'From: the callers that reached that line. Also /health saves.',
               fontsize=10, color=MUTED_RGBA, padding=(10, 0, 10, 4))
        buttons = Container(parent=head, align=uiconst.TOTOP, height=28, padding=(10, 0, 10, 8))
        Button(parent=buttons, align=uiconst.TOLEFT, label='Reset counts', func=self._reset_saves)
        self._saves_body = ContainerAutoSize(parent=panel, align=uiconst.TOTOP)

    def _reset_saves(self, *args):
        uthread.new(self._reset_saves_thread)

    def _reset_saves_thread(self):
        try:
            sm.RemoteSvc(SERVICE).ResetSyncSaveStats()
            self._last_error = None
        except Exception as error:
            self._last_error = 'reset saves: %s' % (str(error) or error.__class__.__name__)
        self._load()

    def select_tab(self, tab_id):
        try:
            self._tabs.SelectByID(tab_id)
        except Exception:
            pass

    # Close watch

    def _set_watch(self, minutes):
        uthread.new(self._set_watch_thread, minutes)

    def _set_watch_thread(self, minutes):
        try:
            sm.RemoteSvc(SERVICE).SetCloseWatch(minutes)
            self._last_error = None
        except Exception as error:
            self._last_error = 'close watch: %s' % (str(error) or error.__class__.__name__)
        self._load()

    def _render_watch(self, state):
        watch = state.get('closeWatch')
        if not watch:
            self._watch_status.text = _color(MUTED_HEX, 'This server has no close watch.')
            return
        now_ms = _number(state.get('nowMs'), 0)
        if watch.get('active'):
            text = '%s  %s left  |  %s stalls of %s+  |  results every %s' % (
                _color(STATUS_HEX['degraded'], 'WATCHING'), _duration(_number(watch.get('endsAtMs'), 0) - now_ms),
                _count(watch.get('stallCount')), _ms(watch.get('stallThresholdMs')), _ms(watch.get('segmentMs')))
        else:
            text = ('Off. While on, the server is CPU-profiled (a few percent CPU) and each stall is named by '
                    'function. Starting pauses the server about 1 s, once.')
            last = watch.get('lastWatch')
            if last:
                text += '  Last ended %s UTC (%s).' % (_clock(last.get('endedAtMs')), last.get('reason') or '-')
        captures = list(watch.get('captures') or [])
        if captures:
            first = captures[0]
            rows = list(first.get('selfFunctions') or [])
            top = [row for row in rows if not str(row.get('name') or '').startswith('(')][:1] or rows[:1]
            text += '<br>Latest: %s stall at %s UTC%s  |  Captures tab for all' % (
                _ms(first.get('durationMs')), _clock(first.get('atMs')),
                ', mostly %s' % _function_text(top[0]) if top else '')
        if watch.get('lastError'):
            text += '<br>' + _color(STATUS_HEX['stalled'], watch.get('lastError'))
        self._watch_status.text = text
        try:
            self._stop_button.display = bool(watch.get('active'))
        except Exception:
            pass

    def _render_captures(self, state):
        self._captures_body.Flush()
        watch = state.get('closeWatch') or {}
        _label(self._captures_body,
               'Each stall of %s or more while a close watch runs, newest first. Own time is the function itself; '
               'total includes what it called. Stalls of %s or more also save a .cpuprofile on the server '
               '(open it in Chrome DevTools). Also in logs/server-health.log.' % (
                   _ms(watch.get('stallThresholdMs') or 100), _ms(watch.get('saveProfileMs') or 250)),
               fontsize=10, color=MUTED_RGBA, padding=(0, 4, 0, 8))
        captures = list(watch.get('captures') or [])
        if not captures:
            if watch.get('active'):
                text = 'No stalls captured yet. Results arrive every %s.' % _ms(watch.get('segmentMs'))
            else:
                text = 'None. Start a close watch on the Overview tab.'
            _label(self._captures_body, _color(MUTED_HEX, text))
            return
        for capture in captures:
            row = ContainerAutoSize(parent=self._captures_body, align=uiconst.TOTOP, padBottom=6)
            Fill(bgParent=row, color=PANEL_RGBA)
            tick = capture.get('tick')
            if tick:
                where = 'space tick: %s' % _slowest_text(tick)
            else:
                where = 'outside the space tick'
            head = '%s  %s  |  %s' % (_clock(capture.get('atMs')),
                                     _color(STATUS_HEX['stalled'], '%s stall' % _ms(capture.get('durationMs'))), where)
            extras = []
            if _number(capture.get('gcMs'), 0) > 0:
                extras.append('GC %s' % _ms_fine(capture.get('gcMs')))
            extras.append('%s samples' % _count(capture.get('sampleCount')))
            if capture.get('partial'):
                extras.append('partly outside the profile')
            head += _color(MUTED_HEX, '  |  ' + ', '.join(extras))
            lines = [head]
            if tick and tick.get('breakdown'):
                lines.append('%s %s' % (_color(LABEL_HEX, 'Tick parts:'), ', '.join(
                    ['%s %s' % (_part(part.get('label')), _ms(part.get('ms'))) for part in tick.get('breakdown')[:4]])))
            lines.append(_color(LABEL_HEX, 'Own time:'))
            lines.extend(['    ' + _function_text(fn) for fn in list(capture.get('selfFunctions') or [])[:6]])
            lines.append(_color(LABEL_HEX, 'Total time:'))
            lines.extend(['    ' + _function_text(fn) for fn in list(capture.get('totalFunctions') or [])[:6]])
            for stack in list(capture.get('stacks') or [])[:2]:
                frames = list(stack.get('frames') or [])
                lines.append('%s %s' % (_color(LABEL_HEX, 'Stack %s:' % _ms_fine(stack.get('ms'))),
                                        _color(MUTED_HEX, ' < '.join(frames[:6]))))
            if capture.get('profileFile'):
                lines.append(_color(MUTED_HEX, 'Profile: %s' % capture.get('profileFile')))
            _label(row, '<br>'.join(lines), padding=(8, 5, 8, 5))

    # Refresh

    def _scenes_showing(self):
        try:
            return bool(self._scenes_panel.display)
        except Exception:
            return False

    def _saves_showing(self):
        try:
            return bool(self._saves_panel.display)
        except Exception:
            return False

    def _refresh_loop(self):
        while not self._closed and not self.destroyed:
            self._load()
            blue.pyos.synchro.SleepWallclock(REFRESH_MS)

    def _load(self):
        try:
            response = sm.RemoteSvc(SERVICE).GetHealthStatus(self._scenes_showing(), self._saves_showing())
            if isinstance(response, basestring):
                response = json.loads(response)
            if not isinstance(response, dict):
                raise RuntimeError('the server returned no health data')
            self._state = response
            self._last_error = None
        except Exception as error:
            self._last_error = str(error) or error.__class__.__name__
        if self._closed or self.destroyed:
            return
        try:
            self._render()
        except Exception as error:
            self._last_error = 'display failed: %s' % error

    def _render(self):
        state = self._state
        if self._last_error:
            self._footer.text = _color(STATUS_HEX['stalled'], 'Server health unavailable: %s' % self._last_error)
        if not state:
            return
        if not self._last_error:
            self._footer.text = 'Updated %s UTC  |  refreshes every %d s  |  /health in chat for a summary' % (
                _clock(state.get('nowMs')), REFRESH_MS // 1000)
        self._render_header(state)
        self._render_cards(state)
        self._render_watch(state)
        self._render_chart(state)
        self._render_parts(state)
        self._render_details(state)
        self._render_recent(state)
        if self._scenes_showing():
            self._render_scenes(state)
        try:
            if self._incidents_panel.display:
                self._render_incidents(state)
        except Exception:
            pass
        try:
            if self._captures_panel.display:
                self._render_captures(state)
        except Exception:
            pass
        if self._saves_showing():
            self._render_saves(state)

    def _render_header(self, state):
        status = str(state.get('status') or 'healthy').lower()
        latest = state.get('latest') or {}
        thresholds = state.get('thresholds') or {}
        since = _duration(_number(state.get('nowMs'), 0) - _number(state.get('statusSinceMs'), 0))
        self._hero.text = '%s  %s' % (_status_text(status), _color(MUTED_HEX, 'for %s' % since))
        self._hero_meta.text = 'Current lag %s  |  event loop %s  |  tick late %s  |  %s UTC' % (
            _ms(_lag(latest) if latest else None), _ms(latest.get('eventLoopDelayMaxMs')),
            _ms(latest.get('tickLatenessMaxMs')), _clock(state.get('nowMs')))
        stalled = _number(thresholds.get('stalledEventLoopDelayMs'), 0)
        lag = _lag(latest) if latest else 0
        self._gauge.width = min(1.0, lag / stalled) if stalled > 0 else 0.0
        self._gauge.color = STATUS_RGBA.get(status, MUTED_RGBA)

    def _render_cards(self, state):
        latest = state.get('latest') or {}
        window = state.get('window') or {}
        thresholds = state.get('thresholds') or {}

        def level(value, degraded, stalled):
            number = _number(value, 0)
            if stalled and number >= stalled:
                return STATUS_RGBA['stalled']
            if degraded and number >= degraded:
                return STATUS_RGBA['degraded']
            return VALUE_RGBA

        loop = latest.get('eventLoopDelayMaxMs')
        self._card_loop.set(_ms(loop), 'p99 %s  |  5m worst %s' % (
            _ms(latest.get('eventLoopDelayP99Ms')), _ms(window.get('worstEventLoopDelayMs'))),
            level(loop, _number(thresholds.get('degradedEventLoopDelayMs')),
                  _number(thresholds.get('stalledEventLoopDelayMs'))))
        tick = latest.get('tickDurationMaxMs')
        self._card_tick.set(_ms(tick), 'late %s  |  %s ticks/s' % (
            _ms(latest.get('tickLatenessMaxMs')), _count(latest.get('tickCount'))),
            level(tick, _number(thresholds.get('degradedTickDurationMs')),
                  _number(thresholds.get('stalledTickDurationMs'))))
        self._card_cpu.set('%s%%' % _count(latest.get('cpuPercent')), 'peak %s%% in 5m' % _count(window.get('peakCpuPercent')))
        self._card_memory.set('%s MB' % _count(latest.get('rssMb')), 'heap %s MB  |  peak %s MB' % (
            _count(latest.get('heapUsedMb')), _count(window.get('peakRssMb'))))

    def _render_chart(self, state):
        history = list(state.get('history') or [])[-CHART_BARS:]
        thresholds = state.get('thresholds') or {}
        degraded = _number(thresholds.get('degradedEventLoopDelayMs'), 100.0)
        peak = max([_lag(sample) for sample in history] or [0.0])
        scale = max(degraded * 2.0, peak)
        padding = CHART_BARS - len(history)
        for index, bar in enumerate(self._bars):
            if index < padding:
                bar.height = 0
                continue
            sample = history[index - padding]
            lag = _lag(sample)
            bar.height = max(1, int(round(min(1.0, lag / scale) * CHART_HEIGHT))) if scale > 0 else 1
            bar.color = STATUS_RGBA.get(str(sample.get('status') or 'healthy'), MUTED_RGBA)
        self._threshold_line.top = CHART_HEIGHT - int(round(min(1.0, degraded / scale) * CHART_HEIGHT))
        jumps = sum([int(_number(sample.get('jumpCount'), 0)) for sample in history])
        self._chart_legend.text = 'One bar per second: the worse of event-loop delay and tick lateness. ' \
            'Line: degraded at %s. Scale top %s. %d jumps in view.' % (_ms(degraded), _ms(scale), jumps)

    def _render_parts(self, state):
        breakdown = state.get('breakdown') or {}
        recent = breakdown.get('recent') or {}
        rows = list(recent.get('rows') or [])
        ticks = _number(recent.get('tickCount'), 0)
        self._parts_title.text = 'WHERE TICK TIME GOES, LAST 10 S (%d TICKS)' % int(ticks)
        top = max([_number(row.get('pct'), 0) for row in rows] or [0.0])
        for index, (row_cont, name, value, bar) in enumerate(self._part_rows):
            if index >= len(rows):
                row_cont.display = False
                continue
            row = rows[index]
            row_cont.display = True
            name.text = _part(row.get('label'))
            per_tick = _number(row.get('ms'), 0) / ticks if ticks > 0 else None
            value.text = '%s/tick  %d%%' % (_ms_fine(per_tick), int(round(_number(row.get('pct'), 0))))
            bar.width = min(1.0, _number(row.get('pct'), 0) / top) if top > 0 else 0.0
        notes = []
        if not rows:
            notes.append('No ticks recorded yet.')
        slowest = breakdown.get('slowestTick')
        if slowest:
            parts = ', '.join(['%s %s' % (_part(row.get('label')), _ms(row.get('ms')))
                               for row in list(slowest.get('breakdown') or [])[:3]])
            notes.append('Slowest tick in view: %s%s' % (_slowest_text(slowest), '  |  %s' % parts if parts else ''))
        notes.append('Self time per part, summed across scenes; nested parts are not counted twice.')
        self._parts_note.text = '<br>'.join(notes)

    def _render_details(self, state):
        latest = state.get('latest') or {}
        window = state.get('window') or {}
        thresholds = state.get('thresholds') or {}
        span = _duration(_number(window.get('sampleCount'), 0) * _number(state.get('sampleIntervalMs'), 1000))
        rows = [
            ('Runtime tick', 'target %s  |  5m worst %s, late %s' % (
                _ms(latest.get('targetTickIntervalMs')), _ms(window.get('worstTickDurationMs')),
                _ms(window.get('worstTickLatenessMs')))),
            ('World', '%s scenes, %s ticking  |  %s sessions, %s in space' % (
                _count(latest.get('sceneCount')), _count(latest.get('tickedSceneCount')),
                _count(latest.get('sessionCount')), _count(latest.get('inSpaceCount')))),
            ('Last %s' % span, '%s of %s samples not healthy  |  last healthy %s ago' % (
                _count(window.get('unhealthySamples')), _count(window.get('sampleCount')),
                _duration(_number(state.get('nowMs'), 0) - _number(state.get('lastHealthyAtMs'), 0)))),
            ('Game-thread saves', _saves_totals_text(state.get('syncSaves')) + '  |  Saves tab'),
            ('Thresholds', 'degraded loop %s, tick %s, late %s  |  stalled %s' % (
                _ms(thresholds.get('degradedEventLoopDelayMs')), _ms(thresholds.get('degradedTickDurationMs')),
                _ms(thresholds.get('degradedTickLatenessMs')), _ms(thresholds.get('stalledEventLoopDelayMs')))),
        ]
        self._details.text = '<br>'.join(['%s  %s' % (_color(LABEL_HEX, name + ':'), value) for name, value in rows])

    def _incident_line(self, incident, now_ms):
        if incident.get('endedAtMs'):
            duration = _duration(incident.get('durationMs'))
        else:
            duration = '%s so far' % _duration(_number(now_ms, 0) - _number(incident.get('startedAtMs'), 0))
        jumps = incident.get('jumps') or {}
        jump_text = ''
        if jumps:
            jump_text = '  |  jumps: %s' % ', '.join(['%s x%s' % (kind, count) for kind, count in sorted(jumps.items())])
        causes = list(incident.get('causes') or [])
        cause_text = ''
        if causes:
            cause_text = '<br>    %s %s' % (_color(LABEL_HEX, 'tick time:'), ', '.join(
                ['%s %d%%' % (_part(row.get('label')), int(round(_number(row.get('pct'), 0)))) for row in causes]))
        slowest = incident.get('slowestTick')
        if slowest:
            cause_text += '<br>    %s %s' % (_color(LABEL_HEX, 'slowest:'), _slowest_text(slowest))
        return '%s  %s  %s  |  loop %s  |  tick %s, late %s  |  cpu %s%%%s%s' % (
            _clock(incident.get('startedAtMs')), _status_text(incident.get('worstStatus')), duration,
            _ms(incident.get('peakEventLoopDelayMs')), _ms(incident.get('peakTickDurationMs')),
            _ms(incident.get('peakTickLatenessMs')), _count(incident.get('peakCpuPercent')), jump_text,
            cause_text)

    def _render_recent(self, state):
        incidents = list(state.get('incidents') or [])[:3]
        if not incidents:
            self._recent.text = _color(MUTED_HEX, 'None since the server started.')
            return
        self._recent.text = '<br>'.join([self._incident_line(incident, state.get('nowMs')) for incident in incidents])

    def _render_incidents(self, state):
        self._incidents_body.Flush()
        incidents = list(state.get('incidents') or [])
        _label(self._incidents_body, 'Newest first. The full record is in logs/server-health.log on the server.',
               fontsize=10, color=MUTED_RGBA, padding=(0, 4, 0, 8))
        if not incidents:
            _label(self._incidents_body, _color(MUTED_HEX, 'None since the server started.'))
            return
        for incident in incidents:
            row = ContainerAutoSize(parent=self._incidents_body, align=uiconst.TOTOP, padBottom=4)
            Fill(bgParent=row, color=PANEL_RGBA)
            _label(row, self._incident_line(incident, state.get('nowMs')), padding=(8, 5, 8, 5))

    def _render_scenes(self, state):
        self._scenes_body.Flush()
        breakdown = state.get('scenes')
        if not breakdown:
            _label(self._scenes_body, _color(MUTED_HEX, 'Loading scenes...'), padding=(0, 4, 0, 0))
            return
        if not breakdown.get('available'):
            _label(self._scenes_body, _color(MUTED_HEX, 'The space runtime is not loaded.'), padding=(0, 4, 0, 0))
            return
        scenes = list(breakdown.get('scenes') or [])
        other = int(_number(breakdown.get('otherSceneCount'), 0))
        summary = '%d solar systems loaded%s. Busiest tick work first.' % (
            len(scenes), ', plus %d other scenes' % other if other else '')
        _label(self._scenes_body, summary, fontsize=10, color=MUTED_RGBA, padding=(0, 4, 0, 8))
        self._scene_row(('System', 'Tick work', 'Sessions', 'NPCs', 'Dynamic', 'Largest kinds'), header=True)
        for scene in scenes:
            kinds = sorted((scene.get('byKind') or {}).items(), key=lambda item: -item[1])[:4]
            self._scene_row((
                '%s' % (scene.get('systemName') or scene.get('systemID')),
                _ms(scene.get('lastTickWorkMs')),
                _count(scene.get('sessionCount')),
                _count(scene.get('npcCount')),
                _count(scene.get('dynamicCount')),
                ', '.join(['%s %s' % (kind, count) for kind, count in kinds]),
            ))

    def _render_saves(self, state):
        stats = state.get('syncSaves')
        self._saves_totals.text = _saves_totals_text(stats)
        self._saves_body.Flush()
        if not stats:
            _label(self._saves_body, _color(MUTED_HEX, 'This server does not count saves.'))
            return
        sites = list(stats.get('sites') or [])
        if not sites:
            _label(self._saves_body, _color(MUTED_HEX, 'None since the counts started.'))
            return
        for site in sites:
            row = ContainerAutoSize(parent=self._saves_body, align=uiconst.TOTOP, padBottom=4)
            Fill(bgParent=row, color=PANEL_RGBA)
            tables = ', '.join([str(entry.get('table')) for entry in list(site.get('tables') or [])])
            if _number(site.get('tableCount'), 0) > len(list(site.get('tables') or [])):
                tables += ', ...'
            lines = [
                '%s  %s' % (_color(LABEL_HEX, site.get('site') or '?'), _color(MUTED_HEX, site.get('fn') or '')),
                '%s x  |  %s total, mean %s, max %s  |  %s rows  |  %s  |  %s' % (
                    _count(site.get('calls')), _ms_fine(site.get('blockedMs')), _ms_fine(site.get('meanMs')),
                    _ms_fine(site.get('maxMs')), _count(site.get('rows')), tables or '-', site.get('kind') or '-'),
            ]
            via = list(site.get('via') or [])
            if via:
                lines.append(_color(MUTED_HEX, 'From: %s' % ', '.join(
                    ['%s (%s)' % (entry.get('site'), _count(entry.get('calls'))) for entry in via])))
            _label(row, '<br>'.join(lines), padding=(8, 5, 8, 5))

    def _scene_row(self, cells, header=False):
        row = Container(parent=self._scenes_body, align=uiconst.TOTOP, height=22)
        if not header:
            Fill(bgParent=row, color=PANEL_RGBA)
        widths = (150, 70, 60, 50, 64)
        color = LABEL_RGBA if header else VALUE_RGBA
        size = 10 if header else 12
        for index, text in enumerate(cells):
            if index < len(widths):
                _label(row, text, align=uiconst.TOLEFT, width=widths[index], fontsize=size, color=color,
                       padding=(6, 4, 0, 0), maxLines=1)
            else:
                _label(row, text, align=uiconst.TOALL, fontsize=size, color=MUTED_RGBA if not header else color,
                       padding=(6, 4, 6, 0), maxLines=1)

    def Close(self, *args, **kwargs):
        self._closed = True
        return Window.Close(self, *args, **kwargs)


def open_window(tab=None):
    window = Window.GetIfOpen(windowID=WINDOW_ID)
    if window is not None and not window.destroyed:
        try:
            window.Maximize()
        except Exception:
            pass
        if tab:
            window.select_tab(tab)
        return window
    return ServerHealthWindow.Open(tab=tab)


class _OpenHandler(object):
    __notifyevents__ = [OPEN_EVENT]

    def OnEvejsServerHealthOpen(self, tab=None):
        uthread.new(open_window, tab)


def install():
    import __builtin__
    previous = getattr(__builtin__, '_evejsServerHealthHandler', None)
    if previous is not None:
        try:
            sm.UnregisterForNotifyEvent(previous, OPEN_EVENT)
        except Exception:
            pass
    handler = _OpenHandler()
    sm.RegisterForNotifyEvent(handler, OPEN_EVENT)
    __builtin__._evejsServerHealthHandler = handler
    return handler
