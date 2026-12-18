# LU's client widget kit and layout engine: the helper builders that drew LU Corp's window,
# the layouts/<page>.<tab>.json reader, and the block registry. The Corp window's page
# components live in lu_ui_pages.py: luCommand/server.js sends that file only in the Corp page
# chunk, fetched on the first Corp window open and evaluated into this module's namespace (the
# EVE client cannot import a second file), so corpWindow.py's make_corp_window reaches the kit
# by name (make_widget_kit), the page components see this file's names, and the builders see
# window.py's helpers and colours as module globals. Keep this file ASCII: the client compiles
# it as a byte string under Python 2.7.
#
# One theme file, theme.json, sits beside this file (colours, fonts, spacing, icons). server.js reads
# it when the Corp page chunk is asked for and sends its text in that chunk as LU_UI_THEME_JSON;
# lu_ui_theme() merges it over the defaults below, which are exactly the values the window used
# before this file existed, so a missing, broken or empty theme changes nothing.

import json

# Client error log. Every LU Command / LU Corp entry point that can raise runs through
# lu_run / lu_report_error: the full traceback goes to the server (luCommand LogClientError ->
# <data root>/logs/lu-client.log; the EVE client keeps no Python log) and a short line shows on
# screen, so a failed open is never silent. window.py's install() points the sink at its
# remote() and say_on_screen(); until then (or when the server is down) only the screen line
# and the game log notify happen. Repeats of one error from a poll or draw loop are throttled.
LU_ERROR_LINE = 'LU Command error - see lu-client.log'
LU_ERROR_SINK = []
LU_ERROR_SEEN = {}


def lu_error_sink(remote, screen):
    LU_ERROR_SINK[:] = remote, screen


def lu_report_error(window, where, throttle=True):
    # Logs the exception being handled (traceback, window, where; the server stamps the time) and shows the error line.
    # throttle=False for a click the pilot made (always answered); True for polls and draws.
    import time, traceback, uthread
    try:
        now = time.time()
        if throttle and now - LU_ERROR_SEEN.get((window, where), 0) < 30:
            return
        LU_ERROR_SEEN[window, where] = now
        remote, screen = LU_ERROR_SINK
        screen(LU_ERROR_LINE)
        # Under the server's 4096-byte request cap: ASCII only, the tail of the traceback.
        text = ''.join(c if ord(c) < 128 else '?' for c in traceback.format_exc()[-1200:])
        uthread.new(remote, 'LogClientError', dict(window=window, where=where, text=text))
    except Exception:
        pass


def lu_run(window, where, func):
    # Runs func(); an exception is logged and shown, never raised.
    try:
        func()
    except Exception:
        lu_report_error(window, where, False)


# The current values (2 Dec 2026), the same as theme.json. Text colours are '0xffrrggbb'
# strings and fills are (r, g, b, a) floats, as the window has always written them.
LU_UI_THEME_DEFAULTS = {
    'colors': {
        'text': '0xffdbe5ee',
        'dim': '0xff8fa0b1',
        'faint': '0xff5d6b7b',
        'good': '0xff7fe0a6',
        'bad': '0xffff8a80',
        'accent': '0xff59c7ff',
        'idle_rgba': (0.79, 0.82, 0.85, 1.0),
        'accent_rgba': (0.35, 0.78, 1.0, 1.0),
        'aside_rgba': (0.059, 0.082, 0.11, 1.0),
        'card_rgba': (0.071, 0.102, 0.137, 1.0),
        'field_rgba': (0.043, 0.067, 0.09, 1.0),
        'good_rgba': (0.5, 0.88, 0.65, 1.0),
        'line_rgba': (1.0, 1.0, 1.0, 0.07),
        'line2_rgba': (1.0, 1.0, 1.0, 0.13),
        'raise_rgba': (0.11, 0.157, 0.204, 1.0),
        'track_rgba': (0.149, 0.192, 0.239, 1.0),
        'tones': {
            'good': ['0xff7fe0a6', (0.5, 0.88, 0.65, 1.0)],
            'live': ['0xff7fe0a6', (0.5, 0.88, 0.65, 1.0)],
            'warn': ['0xffffb36b', (1.0, 0.7, 0.42, 1.0)],
            'bad': ['0xffff8a80', (1.0, 0.54, 0.5, 1.0)],
            'needs': ['0xffc58cff', (0.77, 0.55, 1.0, 1.0)],
            'accent': ['0xff59c7ff', (0.35, 0.78, 1.0, 1.0)],
            'off': ['0xff8fa0b1', (0.37, 0.42, 0.48, 1.0)],
        },
        'careers': {
            'miner': (0.91, 0.7, 0.22, 1.0),
            'hauler': (0.31, 0.7, 1.0, 1.0),
            'combat': (1.0, 0.36, 0.36, 1.0),
            'logistics': (0.34, 0.82, 0.54, 1.0),
            'explorer': (0.77, 0.55, 1.0, 1.0),
            'industrialist': (0.79, 0.82, 0.85, 1.0),
        },
    },
    'fonts': {
        'label': 'EveLabelMedium',
        'large': 'EveLabelLarge',
    },
    'spacing': {
        'card_padding': (14, 12, 14, 12),
        'card_gap': 12,
        'card_title_height': 22,
        'card_title_gap': 8,
        'chip_height': 18,
        'kpi_height': 48,
    },
    'icons': {
        'circle': 'res:/UI/Texture/circle_full.png',
    },
}

# Every name make_widget_kit() returns, in the order corpWindow.py binds them.
LU_UI_WIDGETS = (
    'tone_hex', 'tone_rgba', 'career_rgba', 'caps', 'line_under',
    'stack', 'card', 'pin', 'actions', 'link',
    'chip', 'square', 'career_tag', 'row', 'rest_cell',
    'pair', 'kpi', 'button', 'button_row', 'hint_box',
    'empty', 'segmented', 'switch', 'status_pill', 'ladder_glyph',
    'strip', 'column_chart', 'gauge', 'disc', 'big_ladder')


try:
    _THEME_TEXT = unicode
except NameError:
    _THEME_TEXT = str


def _theme_value(value):
    # The client is Python 2.7 and its json module hands back unicode strings, but the defaults
    # above are byte str, and window.py's colored() formats byte str: a unicode colour would
    # promote the window's non-ASCII byte-str text to unicode and raise UnicodeDecodeError. Turn
    # every loaded string (keys too) back into the literal's type. A non-ASCII string cannot be
    # byte str, so str() raises and lu_ui_theme() keeps the defaults, as for a broken file.
    if isinstance(value, _THEME_TEXT):
        return str(value)
    if isinstance(value, list):
        return [_theme_value(item) for item in value]
    if isinstance(value, dict):
        return dict((_theme_value(key), _theme_value(item)) for key, item in value.items())
    return value


def lu_ui_theme(raw=None):
    # The defaults with theme.json's sections merged over them. Only known keys are taken, so a
    # stray key in a hand-edited file cannot reach a builder; a file that will not parse is
    # ignored as a whole and the defaults stand, so the window still opens. A nested section
    # (tones, careers) merges key by key, so one changed tone keeps the other tones' defaults.
    theme = {}
    for section, values in LU_UI_THEME_DEFAULTS.items():
        theme[section] = dict(values)
    if raw is None:
        raw = globals().get('LU_UI_THEME_JSON', '')
    if raw:
        try:
            loaded = _theme_value(json.loads(raw))
        except Exception:
            loaded = None
        if isinstance(loaded, dict):
            for section in LU_UI_THEME_DEFAULTS:
                values = loaded.get(section)
                if not isinstance(values, dict):
                    continue
                for key in values:
                    if key not in theme[section]:
                        continue
                    if isinstance(theme[section][key], dict):
                        if isinstance(values[key], dict):
                            merged = dict(theme[section][key])
                            for inner in values[key]:
                                if inner in merged:
                                    merged[inner] = values[key][inner]
                            theme[section][key] = merged
                    else:
                        theme[section][key] = values[key]
    return theme


def make_widget_kit(kit):
    # The carbonui names the builders draw with, imported here as make_corp_window() imported
    # them. Everything else they use (window.py's text helpers and colours, corpWindow.py's
    # plain helpers) resolves as a module global when they run.
    import carbonui
    from carbonui import uiconst as C
    from carbonui.primitives.container import Container
    from carbonui.primitives.containerAutoSize import ContainerAutoSize
    from carbonui.primitives.frame import Frame
    from carbonui.primitives.sprite import Sprite
    from carbonui.primitives.vectorarc import VectorArc
    from carbonui.control.button import Button
    from carbonui.button.const import ButtonVariant
    from eve.client.script.ui.control.eveLabel import EveLabelMedium as _EveLabelMedium
    from eve.client.script.ui.control.eveLabel import EveLabelLarge as _EveLabelLarge
    COMPACT = carbonui.Density.COMPACT
    text = kit['text']
    Clickable = kit['Clickable']
    # theme.json over the current values: the builders below use these names, so the theme
    # reaches every widget the kit draws without a change to the pages' call sites.
    theme = lu_ui_theme()
    colors = theme['colors']
    fonts = theme['fonts']
    spacing = theme['spacing']
    CIRCLE = theme['icons']['circle']
    TEXT = colors['text']
    DIM = colors['dim']
    FAINT = colors['faint']
    GOOD = colors['good']
    BAD = colors['bad']
    CORP_ACCENT = colors['accent']
    IDLE_RGBA = tuple(colors['idle_rgba'])
    ACCENT_RGBA = tuple(colors['accent_rgba'])
    CORP_ASIDE_RGBA = tuple(colors['aside_rgba'])
    CORP_CARD_RGBA = tuple(colors['card_rgba'])
    CORP_FIELD_RGBA = tuple(colors['field_rgba'])
    CORP_GOOD_RGBA = tuple(colors['good_rgba'])
    CORP_LINE_RGBA = tuple(colors['line_rgba'])
    CORP_LINE2_RGBA = tuple(colors['line2_rgba'])
    CORP_RAISE_RGBA = tuple(colors['raise_rgba'])
    CORP_TRACK_RGBA = tuple(colors['track_rgba'])
    CORP_TONES = dict((tone, (value[0], tuple(value[1]))) for tone, value in colors['tones'].items())
    CORP_CAREER_RGBA = dict((career, tuple(value)) for career, value in colors['careers'].items())
    _FONTS = {'EveLabelMedium': _EveLabelMedium, 'EveLabelLarge': _EveLabelLarge}
    EveLabelMedium = _FONTS.get(fonts['label'], _EveLabelMedium)
    EveLabelLarge = _FONTS.get(fonts['large'], _EveLabelLarge)
    CARD_PADDING = tuple(spacing['card_padding'])
    CARD_GAP = spacing['card_gap']
    CARD_TITLE_HEIGHT = spacing['card_title_height']
    CARD_TITLE_GAP = spacing['card_title_gap']
    CHIP_HEIGHT = spacing['chip_height']
    KPI_HEIGHT = spacing['kpi_height']

    def tone_hex(tone):
        return CORP_TONES.get(tone, (TEXT, IDLE_RGBA))[0]

    def tone_rgba(tone):
        return CORP_TONES.get(tone, (TEXT, IDLE_RGBA))[1]

    def career_rgba(role):
        return CORP_CAREER_RGBA.get(role, IDLE_RGBA)

    def caps(value):
        return dim(escape(value).upper())

    def line_under(parent):
        Container(parent=parent, align=C.TOBOTTOM, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)

    def stack(parent, padTop=0, padBottom=0, **attributes):
        attributes.setdefault('state', C.UI_PICKCHILDREN)
        return ContainerAutoSize(parent=parent, align=C.TOTOP, alignMode=C.TOTOP, padTop=padTop,
                                 padBottom=padBottom, **attributes)

    def card(parent, title=None, more=None, badge=None, more_click=None, rgba=CORP_CARD_RGBA, padTop=0,
             padBottom=CARD_GAP, border=CORP_LINE_RGBA):
        outer = stack(parent, padTop=padTop, padBottom=padBottom, bgColor=rgba)
        Frame(parent=outer, color=border, state=C.UI_DISABLED)
        inner = stack(outer, padding=CARD_PADDING)
        inner.lu_head = None
        if title:
            head = Container(parent=inner, align=C.TOTOP, height=CARD_TITLE_HEIGHT, padBottom=CARD_TITLE_GAP,
                             state=C.UI_PICKCHILDREN)
            if more:
                link(head, more, more_click, align=C.TORIGHT)
            text(head, caps(title), align=C.TOLEFT, padTop=4)
            if badge:
                pin(head, lambda holder: chip(holder, badge[0], tone=badge[1], align=C.CENTERLEFT), padLeft=8)
            inner.lu_head = head
        return inner

    def pin(parent, build, align=C.TOLEFT, padLeft=0, padRight=0):
        holder = Container(parent=parent, align=align, width=10, padLeft=padLeft, padRight=padRight,
                           state=C.UI_PICKCHILDREN)
        widget = build(holder)
        holder.width = max(1, widget.width)
        return widget

    def actions(parent, entries, align=C.TORIGHT, padLeft=8, padRight=0):
        holder = Container(parent=parent, align=align, width=10, padLeft=padLeft, padRight=padRight,
                           state=C.UI_PICKCHILDREN)
        line = Container(parent=holder, align=C.CENTERRIGHT, width=10, height=24, state=C.UI_PICKCHILDREN)
        widgets = [button(line, align=C.TORIGHT, padRight=0 if index == 0 else 6, **entry)
                   for index, entry in enumerate(reversed(entries))]
        width = sum(widget.width for widget in widgets) + 6 * max(0, len(widgets) - 1)
        line.width = max(1, width)
        holder.width = max(1, width)
        return holder

    def link(parent, value, func, align=C.TOLEFT, **attributes):
        if func is None:
            return text(parent, dim(value), align=align, **attributes)
        holder = Clickable(parent=parent, align=align, width=10, onClick=func, **attributes)
        label = text(holder, colored(CORP_ACCENT, value), align=C.CENTERLEFT)
        holder.width = label.textwidth + 2
        return holder

    def chip(parent, value, tone=None, rgba=None, align=C.TOLEFT, height=CHIP_HEIGHT, on_click=None, on=False, padLeft=0,
             padRight=0, dot=None, color=None):
        color = color or (tone_hex(tone) if tone else (CORP_ACCENT if on else DIM))
        back = faded(tone_rgba(tone), 0.14) if tone else (faded(ACCENT_RGBA, 0.14) if on else CORP_RAISE_RGBA)
        if rgba is not None:
            back = rgba
        attributes = dict(parent=parent, align=align, width=10, height=height, bgColor=back, padLeft=padLeft,
                          padRight=padRight)
        if on_click is not None:
            holder = Clickable(onClick=on_click, hoverColor=faded(ACCENT_RGBA, 0.22), **attributes)
        else:
            holder = Container(state=C.UI_DISABLED, **attributes)
        left = 7
        if dot is not None:
            Sprite(parent=holder, align=C.CENTERLEFT, left=7, width=7, height=7, texturePath=CIRCLE, color=dot,
                   state=C.UI_DISABLED)
            left = 17
        label = text(holder, colored(color, value), align=C.CENTERLEFT, left=left)
        holder.width = label.textwidth + left + 7 + padLeft + padRight
        return holder

    def square(parent, rgba, size=8, align=C.TOLEFT, padRight=6):
        holder = Container(parent=parent, align=align, width=size, padRight=padRight, state=C.UI_DISABLED)
        Container(parent=holder, align=C.CENTERLEFT, width=size, height=size, bgColor=rgba, state=C.UI_DISABLED)
        return holder

    def career_tag(parent, role, title, align=C.TOLEFT, rgba=None, **attributes):
        holder = Container(parent=parent, align=align, width=10, state=C.UI_DISABLED, **attributes)
        Container(parent=holder, align=C.CENTERLEFT, width=8, height=8, bgColor=rgba or career_rgba(role),
                  state=C.UI_DISABLED)
        label = text(holder, '<b>%s</b>' % escape(title), align=C.CENTERLEFT, left=14)
        holder.width = label.textwidth + 16
        return holder

    def row(parent, height, padTop=0, padBottom=0):
        return Container(parent=parent, align=C.TOTOP, height=height, padTop=padTop, padBottom=padBottom,
                         state=C.UI_PICKCHILDREN)

    def rest_cell(parent, value):
        holder = Container(parent=parent, align=C.TOALL, padLeft=10, clipChildren=True, state=C.UI_DISABLED)
        text(holder, value, align=C.CENTERLEFT, maxLines=1)
        return holder

    def pair(parent, key, value=None):
        line = row(parent, 26)
        Container(parent=line, align=C.TOTOP, height=1, bgColor=CORP_LINE_RGBA, state=C.UI_DISABLED)
        text(line, dim(key), align=C.CENTERLEFT, maxLines=1)
        if value is not None:
            text(line, value, align=C.CENTERRIGHT, maxLines=1)
        return line

    def kpi(parent, caption, value, small=None, tone=None, align=C.TOLEFT_PROP, width=0.25, padLeft=0, padRight=6,
            height=KPI_HEIGHT):
        box = Container(parent=parent, align=align, width=width, height=height, padLeft=padLeft, padRight=padRight,
                        bgColor=CORP_CARD_RGBA, state=C.UI_DISABLED)
        Frame(parent=box, color=faded(tone_rgba(tone), 0.35) if tone else CORP_LINE_RGBA, state=C.UI_DISABLED)
        text(box, caps(caption), align=C.TOTOP, padLeft=10, padTop=6, maxLines=1)
        shown = '<b>%s</b>' % value
        if tone:
            shown = colored(tone_hex(tone), shown)
        if small:
            shown += '  ' + dim(small)
        text(box, shown, EveLabelMedium, align=C.TOTOP, padLeft=10, padTop=1, maxLines=1)
        return box

    def button(parent, label, func, args=(), enabled=True, primary=False, ghost=False, danger=False,
               align=C.TOLEFT, padRight=6, hint=None):
        variant = ButtonVariant.PRIMARY if primary else ButtonVariant.GHOST if ghost else ButtonVariant.NORMAL
        shown = colored(BAD, label) if danger else label
        widget = Button(parent=parent, align=align, padRight=padRight, label=shown, func=func, args=args,
                        variant=variant, density=COMPACT)
        if hint:
            widget.hint = hint
        if not enabled:
            widget.enabled = False
        return widget

    def button_row(parent, entries, padTop=8, align=C.TOLEFT):
        holder = row(parent, 24, padTop=padTop)
        for entry in entries:
            button(holder, align=align, **entry)
        return holder

    def hint_box(parent, value, padTop=8):
        holder = stack(parent, padTop=padTop, bgColor=faded(ACCENT_RGBA, 0.06))
        Frame(parent=holder, color=faded(ACCENT_RGBA, 0.3), state=C.UI_DISABLED)
        text(holder, dim(value), align=C.TOTOP, padding=(10, 8, 10, 8))
        return holder

    def empty(parent, title, sub):
        holder = stack(parent, padTop=10, padBottom=10)
        text(holder, '<b>%s</b>' % escape(title), EveLabelMedium, align=C.TOTOP, padLeft=4)
        text(holder, dim(sub), align=C.TOTOP, padLeft=4, padTop=2)
        return holder

    def segmented(parent, options, current, on_pick, enabled=True, align=C.TOLEFT, padLeft=0, padRight=0):
        holder = Container(parent=parent, align=align, width=10, height=24, padLeft=padLeft, padRight=padRight,
                           bgColor=CORP_FIELD_RGBA, state=C.UI_PICKCHILDREN)
        Frame(parent=holder, color=CORP_LINE2_RGBA, state=C.UI_DISABLED)
        total = 4
        for label, value in options:
            on = value == current
            clickable = enabled and not on
            attributes = dict(parent=holder, align=C.TOLEFT, width=10, padding=(2, 2, 0, 2),
                              bgColor=faded(ACCENT_RGBA, 0.14) if on else (0.0, 0.0, 0.0, 0.0))
            if clickable:
                part = Clickable(onClick=lambda value=value: on_pick(value), hoverColor=CORP_RAISE_RGBA, **attributes)
            else:
                part = Container(state=C.UI_DISABLED, **attributes)
            if on:
                Frame(parent=part, color=faded(ACCENT_RGBA, 0.45), state=C.UI_DISABLED)
            color = CORP_ACCENT if on else (DIM if enabled else FAINT)
            label_widget = text(part, colored(color, '<b>%s</b>' % escape(label)), align=C.CENTER)
            part.width = label_widget.textwidth + 20
            total += part.width + 2
        holder.width = total
        return holder

    def switch(parent, on, on_toggle, enabled=True, align=C.TORIGHT, padLeft=0, padRight=0):
        attributes = dict(parent=parent, align=align, width=34, height=18, padLeft=padLeft, padRight=padRight,
                          bgColor=CORP_GOOD_RGBA if on else CORP_TRACK_RGBA)
        if enabled:
            holder = Clickable(onClick=lambda: on_toggle(not on), **attributes)
        else:
            holder = Container(state=C.UI_DISABLED, opacity=0.5, **attributes)
        Container(parent=holder, align=C.TOPLEFT, left=18 if on else 2, top=2, width=14, height=14,
                  bgColor=(0.02, 0.08, 0.04, 1.0) if on else (0.55, 0.60, 0.66, 1.0), state=C.UI_DISABLED)
        return holder

    def status_pill(parent, on, align=C.TORIGHT, padRight=8):
        return chip(parent, 'On' if on else 'Off', tone='good' if on else 'off', align=align, padRight=padRight)

    def ladder_glyph(parent, skills, rgba, align=C.TOLEFT, member=None):
        states = corp_ladder_states(skills, member)
        holder = Container(parent=parent, align=align, width=max(10, len(states) * 15), state=C.UI_DISABLED)
        for index, (_, state, _, flown) in enumerate(states):
            if index:
                Container(parent=holder, align=C.CENTERLEFT, left=index * 15 - 6, width=6, height=1,
                          bgColor=(0.23, 0.28, 0.34, 1.0), state=C.UI_DISABLED)
            color = rgba if state == 'met' else (faded(rgba, 0.4) if state == 'next' else (0.23, 0.28, 0.34, 1.0))
            if flown and member is not None and 'flyingRungID' in member:
                Sprite(parent=holder, align=C.CENTERLEFT, left=index * 15 + 1, width=7, height=7, texturePath=CIRCLE,
                       color=color, state=C.UI_DISABLED)
                Sprite(parent=holder, align=C.CENTERLEFT, left=index * 15, width=9, height=9, texturePath=CIRCLE,
                       color=(0.04, 0.07, 0.10, 1.0), state=C.UI_DISABLED)
                Sprite(parent=holder, align=C.CENTERLEFT, left=index * 15 - 2, width=13, height=13, texturePath=CIRCLE,
                       color=(0.85, 0.90, 0.95, 1.0), state=C.UI_DISABLED)
                continue
            Sprite(parent=holder, align=C.CENTERLEFT, left=index * 15, width=9, height=9, texturePath=CIRCLE,
                   color=color, state=C.UI_DISABLED)
        return holder

    def strip(parent, parts, height=10, padTop=0, padBottom=0):
        holder = row(parent, height, padTop=padTop, padBottom=padBottom)
        total = float(sum(weight for weight, _ in parts)) or 1.0
        for weight, rgba in parts:
            if weight > 0:
                Container(parent=holder, align=C.TOLEFT_PROP, width=weight / total, bgColor=rgba, padRight=2,
                          state=C.UI_DISABLED)
        return holder

    def column_chart(parent, series, rgba, height=120, padTop=0):
        top = max([value for _, value in series] + [1.0])
        chart = row(parent, height, padTop=padTop)
        Container(parent=chart, align=C.TOBOTTOM, height=1, bgColor=CORP_LINE2_RGBA, state=C.UI_DISABLED)
        room = height - 22
        share = 1.0 / max(1, len(series))
        for index, (_, value) in enumerate(series):
            column = Container(parent=chart, align=C.TOLEFT_PROP, width=share, state=C.UI_DISABLED)
            bar_height = max(1, int(round(room * value / top))) if value > 0 else 0
            width = 34 if len(series) <= 8 else 22 if len(series) <= 12 else 12
            if bar_height:
                Container(parent=column, align=C.CENTERBOTTOM, width=width, height=bar_height,
                          bgColor=faded(rgba, 0.55) if index == len(series) - 1 else rgba, state=C.UI_DISABLED)
            if len(series) <= 12 or value >= top:
                text(column, dim(format_isk(value)), align=C.CENTERBOTTOM, top=bar_height + 4)
        axis = row(parent, 16, padTop=4)
        step = 1 if len(series) <= 8 else 2 if len(series) <= 12 else 4
        for index, (label, _) in enumerate(series):
            column = Container(parent=axis, align=C.TOLEFT_PROP, width=share, state=C.UI_DISABLED)
            if index % step == 0 or index == len(series) - 1:
                text(column, faint(escape(label)), align=C.CENTERTOP)
        return chart

    def gauge(parent, score, tier):
        import math
        holder = Container(parent=parent, align=C.TOLEFT, width=112, height=134, state=C.UI_DISABLED)
        # 12 o'clock as a positive angle (0 = 3 o'clock, clockwise), like the angles the zoom view's arcs use.
        start = 1.5 * math.pi
        fraction = max(0.0, min(1.0, float(score) / 100.0))
        if fraction > 0:
            full_turn = 2 * math.pi
            end = start + full_turn * fraction
            VectorArc(parent=holder, align=C.TOPLEFT, left=56, top=56, radius=50, lineWidth=10,
                      lineColor=ACCENT_RGBA, fill=False, startAngle=start,
                      endAngle=min(full_turn, end), state=C.UI_DISABLED)
            if end > full_turn:
                VectorArc(parent=holder, align=C.TOPLEFT, left=56, top=56, radius=50, lineWidth=10,
                          lineColor=ACCENT_RGBA, fill=False, startAngle=0,
                          endAngle=end - full_turn, state=C.UI_DISABLED)
        # The first-created child draws on top in this client, so the track arc goes last.
        VectorArc(parent=holder, align=C.TOPLEFT, left=56, top=56, radius=50, lineWidth=10,
                  lineColor=CORP_TRACK_RGBA, fill=False, startAngle=0, endAngle=2 * math.pi, state=C.UI_DISABLED)
        ring_box = Container(parent=holder, align=C.TOPLEFT, width=112, height=112, state=C.UI_DISABLED)
        text(ring_box, '<b>%d</b>' % int(score), EveLabelLarge, align=C.CENTER)
        text(holder, colored(CORP_ACCENT, '<b>%s</b>' % escape(tier or '')), align=C.CENTERTOP, top=114)
        return holder

    def disc(parent, size, rgba, left=0, top=0, align=C.TOPLEFT):
        return Sprite(parent=parent, align=align, left=left, top=top, width=size, height=size, texturePath=CIRCLE,
                      color=rgba, state=C.UI_DISABLED)

    def big_ladder(parent, skills, rgba, member=None):
        states = corp_ladder_states(skills, member)
        if not states:
            text(parent, dim('No ladder: the server has no reference data.'), align=C.TOTOP)
            return
        target = (skills or {}).get('nextRung') or {}
        holder = row(parent, 62, padTop=4)
        share = 1.0 / len(states)
        limit = max(4, int(250 / len(states) / 6.5))
        nodes = Container(parent=holder, align=C.TOALL, state=C.UI_DISABLED)
        rails = Container(parent=holder, align=C.TOALL, state=C.UI_DISABLED)
        grey = (0.23, 0.28, 0.34, 1.0)
        for index, (label, state, rung, flying) in enumerate(states):
            column = Container(parent=nodes, align=C.TOLEFT_PROP, width=share, state=C.UI_DISABLED)
            node = Container(parent=column, align=C.CENTERTOP, width=24, height=24, state=C.UI_DISABLED)
            number = str(corp_step_number(rung, index))
            if state == 'met':
                text(node, colored('0xff04121c', '<b>%s</b>' % number), align=C.CENTER)
                disc(node, 24, rgba)
            else:
                text(node, ('<b>%s</b>' % number) if state == 'next' else dim(number), align=C.CENTER)
                disc(node, 20, CORP_ASIDE_RGBA, left=2, top=2)
                disc(node, 24, rgba if state == 'next' else grey)
            note, tone = corp_step_note(rung, state, flying, target)
            hull = rung.get('hullName') or corp_step_name(rung) or label
            names = Container(parent=column, align=C.TOALL, padTop=28, padLeft=1, padRight=1, state=C.UI_DISABLED)
            text(names, '<b>%s</b>' % escape(corp_short(hull, limit)), align=C.CENTERTOP, maxLines=1)
            if note:
                text(names, colored(BAD, note) if tone == 'bad' else colored(GOOD, note) if tone == 'good' else faint(note),
                     align=C.CENTERTOP, top=14, maxLines=1)
        width = 1.0 - share
        met = len([state for _, state, _, _ in states if state in ('met', 'next')])
        track = Container(parent=rails, align=C.TOTOP, height=2, padTop=11, state=C.UI_DISABLED)
        Container(parent=track, align=C.TOLEFT_PROP, width=share / 2, state=C.UI_DISABLED)
        line_box = Container(parent=track, align=C.TOLEFT_PROP, width=width, bgColor=(0.23, 0.28, 0.34, 1.0),
                             state=C.UI_DISABLED)
        if met > 1:
            Container(parent=line_box, align=C.TOLEFT_PROP, width=float(met - 1) / max(1, len(states) - 1),
                      bgColor=rgba, state=C.UI_DISABLED)
    return {
        'tone_hex': tone_hex,
        'tone_rgba': tone_rgba,
        'career_rgba': career_rgba,
        'caps': caps,
        'line_under': line_under,
        'stack': stack,
        'card': card,
        'pin': pin,
        'actions': actions,
        'link': link,
        'chip': chip,
        'square': square,
        'career_tag': career_tag,
        'row': row,
        'rest_cell': rest_cell,
        'pair': pair,
        'kpi': kpi,
        'button': button,
        'button_row': button_row,
        'hint_box': hint_box,
        'empty': empty,
        'segmented': segmented,
        'switch': switch,
        'status_pill': status_pill,
        'ladder_glyph': ladder_glyph,
        'strip': strip,
        'column_chart': column_chart,
        'gauge': gauge,
        'disc': disc,
        'big_ladder': big_ladder,
    }


# ---------------------------------------------------------------------------
# P2 of the owner's UI framework request: a page can be drawn from a layout file
# instead of its Python page.
#
# A layout is JSON, shipped beside this file as layouts/<name>.json and sent at login as
# LU_UI_LAYOUTS_JSON: one object, keyed '<page>.<tab>'. It lists blocks; a block's type names
# a component the page registers (one function that draws one widget group), and its fields
# bind data by dotted path into the dict the window already fetched (GetCorp). Values are a
# literal, a path, a call of a few builtins or of a page function, a list, or a template
# string with {expressions}. The page supplies its own functions (bottleneck, ...) and
# components. The pilot page keeps its components in corpWindow.py; a P4 page whose host file
# is at its size cap registers its components here instead (LU_UI_PAGE_COMPONENTS, below).
#
# A layout is checked before anything is drawn (unknown block type, unknown function, bad
# expression or template), and a missing or broken file leaves the page's own code drawing,
# as before. Layout text is ASCII, like this file.

LAYOUT_BUILTINS = ('len', 'count', 'count_any', 'if')

try:
    _LAYOUT_TEXT = (str, unicode)
except NameError:
    _LAYOUT_TEXT = (str,)

_LAYOUT_ASTS = {}


class LuUiLayoutError(Exception):
    pass


def _layout_len(value):
    try:
        return len(value or [])
    except TypeError:
        return 0


def _layout_count(items, field, value):
    total = 0
    for item in items or []:
        if isinstance(item, dict) and item.get(field) == value:
            total += 1
    return total


def _layout_count_any(items, field, values):
    total = 0
    for item in items or []:
        if isinstance(item, dict) and item.get(field) in (values or []):
            total += 1
    return total


def _layout_if(condition, then=None, otherwise=None):
    # if(condition, value) is the one conditional a binding needs: the window's KPIs use it
    # to give a figure its tone only while the figure is not zero.
    return then if condition else otherwise


_LAYOUT_BUILTIN_FUNCTIONS = {
    'len': _layout_len,
    'count': _layout_count,
    'count_any': _layout_count_any,
    'if': _layout_if,
}


def _layout_tokens(text):
    tokens = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char in ' \t\r\n':
            index += 1
            continue
        if char in '\'"':
            quote = char
            index += 1
            value = []
            while True:
                if index >= length:
                    raise LuUiLayoutError('unterminated string in %r' % (text,))
                char = text[index]
                if char == '\\':
                    index += 1
                    if index >= length:
                        raise LuUiLayoutError('unterminated escape in %r' % (text,))
                    value.append(text[index])
                    index += 1
                    continue
                if char == quote:
                    index += 1
                    break
                value.append(char)
                index += 1
            tokens.append(('str', ''.join(value)))
            continue
        if char.isdigit() or (char == '-' and index + 1 < length and text[index + 1].isdigit()):
            start = index
            index += 1
            while index < length and (text[index].isdigit() or text[index] == '.'):
                index += 1
            piece = text[start:index]
            tokens.append(('num', float(piece) if '.' in piece else int(piece)))
            continue
        if char.isalpha() or char == '_':
            start = index
            index += 1
            while index < length and (text[index].isalnum() or text[index] == '_'):
                index += 1
            tokens.append(('name', text[start:index]))
            continue
        two = text[index:index + 2]
        if two in ('==', '!='):
            tokens.append(('op', two))
            index += 2
            continue
        if char in '(),.[]':
            tokens.append(('op', char))
            index += 1
            continue
        raise LuUiLayoutError('unexpected %r in %r' % (char, text))
    return tokens


class _LayoutReader(object):
    def __init__(self, tokens):
        self.tokens = tokens
        self.index = 0

    def peek(self):
        return self.tokens[self.index] if self.index < len(self.tokens) else None

    def take(self):
        token = self.peek()
        if token is None:
            raise LuUiLayoutError('expression ends early')
        self.index += 1
        return token

    def accept(self, op):
        token = self.peek()
        if token is not None and token[0] == 'op' and token[1] == op:
            self.index += 1
            return True
        return False

    def parse(self):
        node = self.comparison()
        if self.peek() is not None:
            raise LuUiLayoutError('trailing tokens in an expression')
        return node

    def comparison(self):
        left = self.term()
        token = self.peek()
        if token is not None and token[0] == 'op' and token[1] in ('==', '!='):
            self.index += 1
            return ('cmp', token[1], left, self.term())
        return left

    def term(self):
        kind, value = self.take()
        if kind in ('str', 'num'):
            return ('lit', value)
        if kind == 'name':
            if value in ('true', 'True'):
                return ('lit', True)
            if value in ('false', 'False'):
                return ('lit', False)
            if value in ('none', 'None', 'null'):
                return ('lit', None)
            if self.accept('('):
                args = []
                if not self.accept(')'):
                    while True:
                        args.append(self.comparison())
                        if self.accept(')'):
                            break
                        if not self.accept(','):
                            raise LuUiLayoutError('expected , or ) in an expression')
                return ('call', value, args)
            path = [value]
            while self.accept('.'):
                kind, part = self.take()
                if kind != 'name':
                    raise LuUiLayoutError('a path segment is not a name')
                path.append(part)
            return ('path', '.'.join(path))
        if kind == 'op' and value == '[':
            items = []
            if not self.accept(']'):
                while True:
                    items.append(self.comparison())
                    if self.accept(']'):
                        break
                    if not self.accept(','):
                        raise LuUiLayoutError('expected , or ] in an expression')
            return ('list', items)
        if kind == 'op' and value == '(':
            node = self.comparison()
            if not self.accept(')'):
                raise LuUiLayoutError('expected ) in an expression')
            return node
        raise LuUiLayoutError('unexpected %r in an expression' % (value,))


def _layout_ast(text):
    node = _LAYOUT_ASTS.get(text)
    if node is None:
        node = _LayoutReader(_layout_tokens(text)).parse()
        _LAYOUT_ASTS[text] = node
    return node


def _layout_path(scope, path):
    parts = path.split('.')
    value = scope.get(parts[0])
    for part in parts[1:]:
        if isinstance(value, dict):
            value = value.get(part)
        else:
            return None
    return value


def _layout_run(node, scope, functions):
    kind = node[0]
    if kind == 'lit':
        return node[1]
    if kind == 'path':
        return _layout_path(scope, node[1])
    if kind == 'list':
        return [_layout_run(item, scope, functions) for item in node[1]]
    if kind == 'cmp':
        left = _layout_run(node[2], scope, functions)
        right = _layout_run(node[3], scope, functions)
        return (left == right) if node[1] == '==' else (left != right)
    if kind == 'call':
        name = node[1]
        function = functions.get(name)
        if function is None:
            function = _LAYOUT_BUILTIN_FUNCTIONS.get(name)
        if function is None:
            raise LuUiLayoutError('unknown function %r' % (name,))
        return function(*[_layout_run(item, scope, functions) for item in node[2]])
    raise LuUiLayoutError('bad expression')


def lu_ui_eval(expression, scope, functions=None):
    if not isinstance(expression, _LAYOUT_TEXT):
        return expression
    return _layout_run(_layout_ast(expression), scope or {}, functions or {})


def _layout_template_parts(text):
    parts = []
    index = 0
    length = len(text)
    while index < length:
        start = text.find('{', index)
        if start < 0:
            parts.append(('text', text[index:]))
            break
        if start > index:
            parts.append(('text', text[index:start]))
        end = text.find('}', start + 1)
        if end < 0:
            raise LuUiLayoutError('unclosed { in %r' % (text,))
        source = text[start + 1:end].strip()
        if not source:
            raise LuUiLayoutError('empty {} in %r' % (text,))
        parts.append(('expr', source))
        index = end + 1
    return parts


def lu_ui_template(value, scope, functions=None):
    # A string is a template: {expression} is replaced by its value. A string that is one
    # expression and nothing else keeps the value's type (a count stays a number, a tone can
    # stay None); any other string is text.
    if not isinstance(value, _LAYOUT_TEXT):
        return value
    parts = _layout_template_parts(value)
    if len(parts) == 1 and parts[0][0] == 'expr':
        return lu_ui_eval(parts[0][1], scope, functions)
    pieces = []
    for kind, piece in parts:
        if kind == 'text':
            pieces.append(piece)
        else:
            result = lu_ui_eval(piece, scope, functions)
            pieces.append('' if result is None else str(result))
    return ''.join(pieces)


def lu_ui_layouts(raw=None):
    # The delivered layouts, keyed '<page>.<tab>'. A value that is not a layout object with a
    # string page and tab and a blocks list is dropped, so a hand-edited file cannot reach
    # the window; an unreadable payload leaves every page on its own code.
    layouts = {}
    if raw is None:
        raw = globals().get('LU_UI_LAYOUTS_JSON', '')
    if not raw:
        return layouts
    try:
        loaded = _theme_value(json.loads(raw))
    except Exception:
        return layouts
    if not isinstance(loaded, dict):
        return layouts
    for key in loaded:
        layout = loaded[key]
        if not isinstance(layout, dict):
            continue
        if not isinstance(layout.get('page'), _LAYOUT_TEXT) or not isinstance(layout.get('tab'), _LAYOUT_TEXT):
            continue
        if not isinstance(layout.get('blocks'), list):
            continue
        if key != '%s.%s' % (layout.get('page'), layout.get('tab')):
            continue
        layouts[key] = layout
    return layouts


def _layout_expression_problem(expression, names):
    if not isinstance(expression, _LAYOUT_TEXT):
        return 'an expression is not a string'
    try:
        node = _layout_ast(expression)
        return _layout_node_problem(node, names)
    except Exception as error:
        # Every failure of an expression is a reason to fall back, never a reason to raise: a
        # token that cannot become a number ("{1.2.3}" -> float ValueError) or a depth the
        # parser never expected. A hand-edited layout must not take the page's draw down.
        return str(error)


def _layout_node_problem(node, names):
    kind = node[0]
    if kind in ('lit', 'path'):
        return None
    if kind == 'list':
        for item in node[1]:
            problem = _layout_node_problem(item, names)
            if problem:
                return problem
        return None
    if kind == 'cmp':
        problem = _layout_node_problem(node[2], names)
        if problem:
            return problem
        return _layout_node_problem(node[3], names)
    if kind == 'call':
        if node[1] not in names:
            return 'unknown function %r' % (node[1],)
        for item in node[2]:
            problem = _layout_node_problem(item, names)
            if problem:
                return problem
        return None
    return 'bad expression'


def _layout_template_problem(template, names):
    try:
        parts = _layout_template_parts(template)
    except Exception as error:
        # As for an expression: a template the parser cannot read is a fallback, not a crash.
        return str(error)
    for kind, piece in parts:
        if kind == 'expr':
            problem = _layout_expression_problem(piece, names)
            if problem:
                return problem
    return None


def _layout_problem(value, components, names):
    # Walks the layout as data: a dict carrying a type is a block, any other string holding
    # braces is a template. This covers items, columns and the page-specific child lists a
    # component may declare, without a schema per component.
    if isinstance(value, dict):
        kind = value.get('type')
        if kind is not None:
            if not isinstance(kind, _LAYOUT_TEXT):
                return 'a block type is not a string'
            if kind == 'repeat':
                if 'in' not in value:
                    return 'a repeat block has no in'
                if not isinstance(value.get('blocks'), list):
                    return 'a repeat block has no blocks list'
            elif kind not in components:
                return 'unknown block type %r' % (kind,)
        for key in value:
            item = value[key]
            if key in ('when', 'unless', 'in'):
                problem = _layout_expression_problem(item, names)
                if problem:
                    return problem
                continue
            if key == 'type':
                continue
            if isinstance(item, _LAYOUT_TEXT):
                if '{' in item:
                    problem = _layout_template_problem(item, names)
                    if problem:
                        return problem
            elif isinstance(item, (list, dict)):
                problem = _layout_problem(item, components, names)
                if problem:
                    return problem
        return None
    if isinstance(value, (list, tuple)):
        for item in value:
            problem = _layout_problem(item, components, names)
            if problem:
                return problem
        return None
    return None


def lu_ui_layout_problem(layout, components, functions=None):
    # None when the layout can be drawn; else a short reason. Called before a block is drawn,
    # so an unknown type, an unknown function or a bad expression falls back to the page's
    # own code instead of half a page.
    if not isinstance(layout, dict):
        return 'layout is not an object'
    blocks = layout.get('blocks')
    if not isinstance(blocks, list):
        return 'layout has no blocks list'
    names = set((functions or {}).keys()).union(LAYOUT_BUILTINS)
    return _layout_problem(blocks, components, names)


def lu_ui_render(blocks, parent, scope, context):
    # Draws blocks into parent. context: components (type -> draw(parent, block, scope,
    # context)) and functions (name -> callable) the page supplied. repeat binds an item
    # under its 'as' name; when/unless skip a block; a component draws its own children.
    components = context.get('components') or {}
    functions = context.get('functions') or {}
    for block in blocks or []:
        if not isinstance(block, dict):
            raise LuUiLayoutError('a block is not an object')
        if 'when' in block and not lu_ui_eval(block.get('when'), scope, functions):
            continue
        if 'unless' in block and lu_ui_eval(block.get('unless'), scope, functions):
            continue
        kind = block.get('type')
        if kind == 'repeat':
            items = lu_ui_eval(block.get('in'), scope, functions)
            if items is None:
                continue
            if not isinstance(items, (list, tuple)):
                raise LuUiLayoutError('repeat over a value that is not a list')
            name = block.get('as') or 'item'
            position = 0
            for item in items:
                inner = dict(scope)
                inner[name] = item
                # P4: the item's place in the list, so a component can style the first row
                # differently (the Centers page rows, layouts/centers.main.json).
                inner['index'] = position
                lu_ui_render(block.get('blocks') or [], parent, inner, context)
                position += 1
            continue
        draw = components.get(kind)
        if draw is None:
            raise LuUiLayoutError('no component for %r' % (kind,))
        draw(parent, block, scope, context)


# ---------------------------------------------------------------------------
# P4 of the owner's UI framework request: page components a layout names but the page's own
# file does not hold. A page module registers its block types here (lu_ui_page_components()
# merges them into DrawLayoutPage), so a migrated page is drawn from layouts/<page>.<tab>.json
# without growing corpWindow.py past its size tripwire. Each builder gets
# (window, parent, block, scope, context): window is the CorpView drawing the page.
#
# lu_ui_centers_components(env) builds the Centers page's blocks. env carries the builders
# make_corp_window bound (text, Clickable, container, row, stack, pin, actions, chip, card,
# button, switch, link, line_under, caps, font, tone_hex, raise_rgba, C); everything
# page-specific (corp_center_rows, CORP_CENTER_ROLES, ...) resolves as a module global when a
# component runs because lu_ui_pages.py and corpWindow.py ride in the Corp page chunk, which is
# evaluated after this file into the same client module.

LU_UI_PAGE_COMPONENTS = {}


def lu_ui_page_component(kind, window):
    builder = LU_UI_PAGE_COMPONENTS.get(kind)
    if builder is None:
        raise LuUiLayoutError('no page component for %r' % (kind,))
    def draw(parent, block, scope, context, builder=builder, window=window):
        return builder(window, parent, block, scope, context)
    return draw


def lu_ui_page_components(window):
    components = {}
    for kind in LU_UI_PAGE_COMPONENTS:
        components[kind] = lu_ui_page_component(kind, window)
    return components
