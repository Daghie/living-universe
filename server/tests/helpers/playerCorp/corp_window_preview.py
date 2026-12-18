# Draws ONE LU Corp window page without a client and writes it as a text dump and an SVG
# image, so the page can be compared with a window mock-up without starting the EVE client.
# It reuses corp_window_render.py's stand-in carbonui widgets, the corpWindow.py it draws and
# the mock GetCorp JSON the render harness takes; nothing here runs in the game.
#
#   python3 -I server/tests/helpers/playerCorp/corp_window_preview.py \
#       [--corp MOCK.json] [--view production:goals] [--size large] \
#       [--layout FILE | --layouts-dir DIR | --no-layouts] \
#       [--out DIR] [--name NAME] [--window window.py] [--corp-window corpWindow.py]
#
# --corp is a GetCorp reply ({"corp": {...}}) or the corp dict itself, as the render
# harness's payload files; with none, the render harness's built-in sample is used. The mock
# that was drawn is written beside the dumps as NAME.mock.json.
#
# The SVG is a SCHEMATIC: widgets are placed with the aligns, sizes and paddings the page
# passes (a small stand-in for carbonui's layout), so it shows order, grouping, wording and
# rough proportions. It is not a pixel-accurate client screenshot; the client's real layout
# (and the owner's visual gate) still decides the look.
#
# Exit 0 = the page drew and the dumps were written; 1 = the page reported problems (the
# dumps are still written); 2 = bad arguments. ASCII only.

import argparse
import html
import io
import json
import os
import re
import sys
import time
import traceback
import xml.sax.saxutils

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import corp_window_render as renderer  # noqa: E402

CHAR_WIDTH = 6          # the renderer's stand-in label width: 6 points a letter
LINE_HEIGHT = 16        # one EveLabelMedium line, in points
TEXT_COLOR = '#dbe5ee'
SIDE_COLOR = '#6d7c8c'
COLOR_TAG = re.compile(r'<color=(0x[0-9a-fA-F]{8})>')


# ---------------------------------------------------------------------------
# Stand-in widgets that remember which attributes the page passed. The renderer's Widget
# keeps defaults (width=10, height=10) that look the same as a real 10: the layout below
# needs to tell "the page set a width" from "carbonui would measure it", so every widget
# built here records the names of its keyword attributes in lu_given.

class PreviewWidget(renderer.Widget):
    def __init__(self, *args, **attributes):
        self.lu_given = frozenset(attributes)
        renderer.Widget.__init__(self, *args, **attributes)


def preview_class(base_class):
    class Preview(base_class):
        def __init__(self, *args, **attributes):
            self.lu_given = frozenset(attributes)
            base_class.__init__(self, *args, **attributes)
    Preview.__name__ = base_class.__name__
    return Preview


PREVIEW_TYPES = (
    'Container', 'ContainerAutoSize', 'Frame', 'Sprite', 'VectorArc', 'ScrollContainer', 'Button',
    'Slider', 'Combo', 'SingleLineEditInteger', 'SingleLineEditText', 'MenuData', 'Window',
)
PREVIEW_WIDGET = preview_class(renderer.Widget)


def install_preview_modules():
    # The renderer installs the stand-in carbonui/eve modules; swap each widget class for one
    # of its subclasses that remembers what it was given. make_corp_window imports them by
    # name at call time, so the swap reaches every widget the window builds.
    renderer.install_modules()
    replacements = {}
    for name in PREVIEW_TYPES:
        for module_name, module in list(sys.modules.items()):
            if not hasattr(module, name):
                continue
            value = getattr(module, name)
            if not isinstance(value, type) or not issubclass(value, renderer.Widget) or value is renderer.Widget:
                continue
            if value not in replacements:
                replacements[value] = preview_class(value)
            setattr(module, name, replacements[value])


def make_kit(calls, said):
    def text(parent, value, *args, **attributes):
        label = PREVIEW_WIDGET(parent=parent, **attributes)
        label.text = value
        label.textwidth = CHAR_WIDTH * len(renderer.TAGS.sub('', value or ''))
        return label

    def remote(method, payload=None, *args, **kwargs):
        calls.append((method, payload))
        if method == 'GetCorp':
            return {'success': True, 'corp': renderer.CURRENT['corp']}
        call = (payload or {}).get('method') if method == 'CorpCall' else method
        if call in renderer.REPLIES:
            return {'success': True, 'ok': True,
                    'data': renderer.REPLIES[call](payload.get('payload') if method == 'CorpCall' else payload)}
        return {'success': True, 'ok': True, 'data': {}}

    owner = type('Owner', (), {'usable': lambda self: True, 'open_command': lambda self, *args: None})()
    return {'sm': renderer.Widget(), 'owner': owner, 'say': said.append, 'remote': remote, 'text': text,
            'bar': lambda *args, **kwargs: renderer.Widget(),
            'Clickable': preview_class(renderer.Widget), 'NeocomButton': preview_class(renderer.Widget)}


# ---------------------------------------------------------------------------
# A small stand-in for carbonui's align layout: enough of it to place the Corp pages the way
# their aligns, widths, heights, paddings and pads read on screen.

def num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def given(widget):
    return widget.__dict__.get('lu_given') or frozenset()


def attr(widget, name, default=None):
    # Widget.__getattr__ answers a lambda for a missing name; geometry wants the default.
    return widget.__dict__.get(name, default)


def align_of(widget):
    value = widget.__dict__.get('align')
    if value is None and type(widget).__name__ == 'Frame':
        # A Frame() with no align fills its parent (borders and card outlines).
        return 'TOALL'
    return value or 'TOPLEFT'


def children_of(widget):
    return [child for child in widget.__dict__.get('children') or [] if not child.__dict__.get('destroyed')]


def padding_of(widget):
    value = attr(widget, 'padding')
    if isinstance(value, (tuple, list)) and len(value) == 4:
        return [float(part or 0) for part in value]
    if num(value):
        return [float(value)] * 4
    return [0.0, 0.0, 0.0, 0.0]


def plain_text(value):
    if not isinstance(value, str):
        return ''
    return html.unescape(renderer.TAGS.sub('', value))


def tone_of(widget):
    match = COLOR_TAG.search(attr(widget, 'text') or '')
    if match:
        return '#' + match.group(1)[4:10].lower()
    return hex_color(attr(widget, 'color'))


def filled(text, width, max_lines=None):
    step = max(1, int(float(width) // CHAR_WIDTH))
    lines = []
    for part in text.split('\n'):
        pieces = [part[start:start + step] for start in range(0, len(part), step)]
        lines.extend(pieces or [''])
    if max_lines:
        lines = lines[:int(max_lines)]
    return lines or ['']


def line_count(text, width, max_lines=None):
    return len(filled(text, width, max_lines))


def width_of(widget, box, label):
    value = attr(widget, 'width')
    if 'width' in given(widget) and num(value):
        if isinstance(value, float) and 0 < value <= 1:
            return max(1.0, box['w'] * value)
        if value > 0:
            return float(value)
    if label:
        align = align_of(widget)
        if align in ('TOTOP', 'TOALL', 'TOBOTTOM', 'TOPLEFT', 'BOTTOMLEFT', None):
            return max(1.0, box['w'])
        return min(float(attr(widget, 'textwidth') or CHAR_WIDTH * len(label)), max(1.0, box['w']))
    return max(0.0, box['w'])


def height_of(widget, box, label):
    value = attr(widget, 'height')
    if 'height' in given(widget) and num(value):
        if isinstance(value, float) and 0 < value <= 1:
            return max(1.0, box['h'] * value)
        if value > 0:
            return float(value)
    if label:
        return float(LINE_HEIGHT * line_count(label, max(CHAR_WIDTH, box['w']),
                                               attr(widget, 'maxLines')))
    return 0.0


def stack_height(widget, box):
    # Auto height: the TOTOP/TOBOTTOM children one over the other, with their pads, inside
    # the widget's own padding.
    pad = padding_of(widget)
    content_w = max(0.0, box['w'] - pad[0] - pad[2])
    total = pad[1] + pad[3]
    inner = {'x': 0.0, 'y': 0.0, 'w': content_w, 'h': 0.0}
    for child in children_of(widget):
        align = align_of(child)
        if align not in ('TOTOP', 'TOBOTTOM', 'TOPLEFT', 'BOTTOMLEFT'):
            continue
        label = plain_text(attr(child, 'text'))
        child_w = width_of(child, inner, label)
        child_box = {'x': 0.0, 'y': 0.0, 'w': child_w, 'h': box['h']}
        height = height_of(child, child_box, label)
        if not height and children_of(child):
            height = stack_height(child, child_box)
        total += height + float(attr(child, 'padTop') or 0) + float(attr(child, 'padBottom') or 0)
    return total


def layout(widget, box, depth, rows):
    label = plain_text(attr(widget, 'text'))
    rows.append((depth, widget, dict(box), label))
    pad = padding_of(widget)
    content = {'x': box['x'] + pad[0], 'y': box['y'] + pad[1],
               'w': max(0.0, box['w'] - pad[0] - pad[2]), 'h': max(0.0, box['h'] - pad[1] - pad[3])}
    children = children_of(widget)
    # Place children in draw order, as carbonui does: TOTOP/TOTBOTTOM move the top/bottom
    # cursor, TOLEFT/TORIGHT move the left/right cursor, and a TOALL child fills whatever is
    # left when its turn comes. So a card's Frame (made first) covers the whole card, a page
    # body made after the tabs starts below them, and the sidebar starts below the header.
    left_x = content['x']
    right_x = content['x'] + content['w']
    top_y = content['y']
    bottom_y = content['y'] + content['h']
    for child in children:
        align = align_of(child)
        child_label = plain_text(attr(child, 'text'))
        child_w = width_of(child, content, child_label)
        child_box = {'x': content['x'], 'y': content['y'], 'w': child_w, 'h': content['h']}
        child_h = height_of(child, child_box, child_label)
        if not child_h and child_label:
            child_h = float(LINE_HEIGHT)
        if not child_h and children_of(child):
            child_h = stack_height(child, child_box)
        pad_left = float(attr(child, 'padLeft') or 0)
        pad_right = float(attr(child, 'padRight') or 0)
        pad_top = float(attr(child, 'padTop') or 0)
        pad_bottom = float(attr(child, 'padBottom') or 0)
        offset_left = float(attr(child, 'left') or 0)
        offset_top = float(attr(child, 'top') or 0)
        if align in ('TOALL',):
            rect = {'x': left_x + pad_left, 'y': top_y + pad_top,
                    'w': max(0.0, right_x - left_x - pad_left - pad_right),
                    'h': max(0.0, bottom_y - top_y - pad_top - pad_bottom)}
        elif align in ('TOLEFT', 'TOLEFT_PROP'):
            rect = {'x': left_x + pad_left, 'y': top_y + pad_top, 'w': child_w,
                    'h': max(0.0, bottom_y - top_y - pad_top - pad_bottom)}
            left_x += child_w + pad_left + pad_right
        elif align in ('TORIGHT', 'TORIGHT_PROP'):
            right_x -= child_w + pad_left + pad_right
            rect = {'x': right_x + pad_left, 'y': top_y + pad_top, 'w': child_w,
                    'h': max(0.0, bottom_y - top_y - pad_top - pad_bottom)}
        elif align in ('CENTERLEFT',):
            rect = {'x': content['x'] + pad_left + offset_left,
                    'y': top_y + (bottom_y - top_y - child_h) / 2.0 + offset_top,
                    'w': child_w, 'h': child_h}
        elif align in ('CENTERRIGHT',):
            rect = {'x': right_x - child_w - pad_right - offset_left,
                    'y': top_y + (bottom_y - top_y - child_h) / 2.0 + offset_top, 'w': child_w, 'h': child_h}
        elif align in ('CENTER',):
            rect = {'x': content['x'] + (content['w'] - child_w) / 2.0,
                    'y': top_y + (bottom_y - top_y - child_h) / 2.0, 'w': child_w, 'h': child_h}
        elif align in ('CENTERTOP', 'TOMID'):
            rect = {'x': content['x'] + (content['w'] - child_w) / 2.0, 'y': top_y + pad_top + offset_top,
                    'w': child_w, 'h': child_h}
        elif align in ('TOBOTTOM', 'BOTTOMLEFT'):
            bottom_y -= child_h + pad_bottom
            rect = {'x': content['x'] + pad_left, 'y': bottom_y + pad_top + offset_top,
                    'w': max(child_w, content['w'] - pad_left - pad_right), 'h': child_h}
            bottom_y -= pad_top
        else:  # TOTOP, TOPLEFT and anything else: top-down in draw order
            y = top_y + pad_top + offset_top
            rect = {'x': content['x'] + pad_left + offset_left, 'y': y,
                    'w': max(child_w, content['w'] - pad_left - pad_right),
                    'h': child_h}
            top_y = y + child_h + pad_bottom
        layout(child, rect, depth + 1, rows)


# ---------------------------------------------------------------------------
# Dumps.

def hex_color(value, default=None):
    # The client writes colours 0xAARRGGBB: the last six digits are the RGB.
    if isinstance(value, str) and value.startswith('0x') and len(value) == 10:
        return '#' + value[4:10].lower()
    if isinstance(value, (tuple, list)) and len(value) >= 3:
        parts = []
        for part in value[:3]:
            try:
                parts.append(max(0, min(255, int(round(float(part) * 255)))))
            except (TypeError, ValueError):
                return default
        return '#%02x%02x%02x' % tuple(parts)
    return default


def alpha_of(value):
    if isinstance(value, (tuple, list)) and len(value) >= 4:
        try:
            return max(0.0, min(1.0, float(value[3])))
        except (TypeError, ValueError):
            return 1.0
    return 1.0


def box_words(box):
    return '@%d,%d %dx%d' % (round(box['x']), round(box['y']), round(box['w']), round(box['h']))


def dump_text(rows):
    lines = []
    for depth, widget, box, label in rows:
        parts = ['%s%s %s' % ('  ' * depth, type(widget).__name__, box_words(box))]
        align = align_of(widget)
        if align:
            parts.append('align=%s' % align)
        color = tone_of(widget)
        if color:
            parts.append('color=%s' % color)
        back = hex_color(attr(widget, 'bgColor'))
        if back:
            parts.append('bg=%s' % back)
        if label:
            parts.append('text=%s' % json.dumps(label))
        lines.append(' '.join(parts))
    return lines


def svg_document(rows, width, height):
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d">'
           % (width, height, width, height),
           '<rect x="0" y="0" width="%d" height="%d" fill="#0b1118"/>' % (width, height)]
    for _, widget, box, label in rows:
        name = type(widget).__name__
        back = hex_color(attr(widget, 'bgColor'))
        stroke = hex_color(attr(widget, 'color'))
        if back:
            out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s" fill-opacity="%.2f"/>'
                       % (box['x'], box['y'], box['w'], box['h'], back, alpha_of(attr(widget, 'bgColor'))))
        if name == 'Frame':
            out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="none" stroke="%s"/>'
                       % (box['x'], box['y'], max(0.5, box['w']), max(0.5, box['h']), stroke or SIDE_COLOR))
        elif name == 'Sprite':
            out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s"/>'
                       % (box['x'], box['y'], max(0.5, box['w']), max(0.5, box['h']), stroke or SIDE_COLOR))
        if label:
            color = tone_of(widget) or TEXT_COLOR
            for index, line in enumerate(filled(label, max(CHAR_WIDTH, box['w']), attr(widget, 'maxLines'))):
                out.append('<text x="%.1f" y="%.1f" font-family="monospace" font-size="10" fill="%s">%s</text>'
                           % (box['x'] + 1, box['y'] + 12 + index * LINE_HEIGHT, color,
                              xml.sax.saxutils.escape(line)))
    out.append('</svg>')
    return '\n'.join(out) + '\n'


# ---------------------------------------------------------------------------
# Drawing one view.

def apply_view(controller, view, corp):
    kind, _, key = view.partition(':')
    if kind == 'page':
        controller.page = key
    elif kind == 'production':
        controller.page = 'production'
        controller.production_tab = key
    elif kind == 'queue':
        controller.page = 'queue'
        controller.queue_tab = key or 'orders'
        controller.queue_board = None
        controller.queue_message = None
    elif kind == 'blockers':
        controller.page = 'production'
        controller.production_tab = 'blockers'
        controller.blocker_group = key
    elif kind == 'settings':
        controller.page = 'settings'
        controller.settings_topic = key
    elif kind == 'member':
        controller.page = 'members'
        members = (corp or {}).get('members') or []
        controller.selected = members[0].get('characterID') if members else None
        controller.member_tab = key
    elif kind == 'programs':
        controller.page = 'programs'
        # 'programs' keeps the edit cards open (what the P4d preview drew); 'programs:summary'
        # draws the page as it opens, both cards closed.
        controller.program_edit = set() if key == 'summary' else set(['buyback', 'srp'])
    elif kind == 'size':
        controller.size_class = key
        controller.page = 'production'
        controller.production_tab = 'goals'
    elif kind:
        controller.page = kind
    return kind


def draw_view(source, path, corp, view, size_class, window_path=None):
    problems = []
    scope = renderer.base_scope(window_path, path)
    exec(compile(source, path, 'exec'), scope)
    calls, said = [], []
    controller = scope['make_corp_window'](make_kit(calls, said))
    renderer.CURRENT['corp'] = corp
    controller.open()
    controller.corp = corp
    if not view.startswith('size:') and size_class:
        controller.size_class = size_class
    apply_view(controller, view, corp)
    # Record what DrawLayoutPage decided: a true call means the page was drawn from a layout
    # file; false means the page's own code drew it (missing, broken or refused layout).
    seen = []
    view_class = type(controller.view)
    original = view_class.DrawLayoutPage

    def watched(self, key, parent, scope, restore=None):
        applied = original(self, key, parent, scope, restore)
        seen.append((key, applied))
        return applied

    view_class.DrawLayoutPage = watched
    try:
        renderer.Widget.callbacks = []
        controller.view.Render()
        renderer.run_tasks(problems, view)
        renderer.Widget.callbacks = []
        controller.view.Render()
        renderer.run_tasks(problems, view)
    except Exception:
        problems.append('%s draw: %s' % (view, traceback.format_exc()))
    finally:
        view_class.DrawLayoutPage = original
    return controller, seen, problems


SIZES = {'large': (1180, 760), 'medium': (1000, 660), 'small': (800, 560)}


def load_corp(path):
    if not path:
        return renderer.sample_corp(), 'sample'
    with io.open(path, encoding='utf-8') as handle:
        data = json.load(handle)
    if isinstance(data, dict) and isinstance(data.get('corp'), dict):
        return data['corp'], os.path.basename(path)
    return data, os.path.basename(path)


def configure_layouts(args):
    os.environ.pop('LU_LAYOUTS_JSON', None)
    os.environ.pop('LU_LAYOUTS_DIR', None)
    if args.layout:
        with io.open(args.layout, encoding='utf-8') as handle:
            layout = json.load(handle)
        key = '%s.%s' % (layout.get('page'), layout.get('tab'))
        os.environ['LU_LAYOUTS_JSON'] = json.dumps({key: layout})
        return 'file:%s' % os.path.basename(args.layout)
    if args.layouts_dir:
        os.environ['LU_LAYOUTS_DIR'] = args.layouts_dir
        return 'dir:%s' % os.path.basename(os.path.abspath(args.layouts_dir))
    if args.no_layouts:
        os.environ['LU_LAYOUTS_JSON'] = '{}'
        return 'none'
    return 'client'


def main(argv=None):
    # LU_PREVIEW_NOW (epoch seconds) pins the clock the page draws "Since <n>d ago" from, so a
    # dump compared with a fixture does not change with the day it is drawn.
    if os.environ.get('LU_PREVIEW_NOW'):
        pinned = float(os.environ['LU_PREVIEW_NOW'])
        time.time = lambda: pinned
    parser = argparse.ArgumentParser(description='Draw one LU Corp window page to a text dump and an SVG.')
    parser.add_argument('--corp', help='mock GetCorp JSON (a reply {"corp": ...} or the corp dict)')
    parser.add_argument('--job-board', help='a GetJobBoard reply the page reads instead of the built-in sample')
    parser.add_argument('--member-detail',
                        help='a GetMemberDetail reply the member tabs read instead of the built-in sample')
    parser.add_argument('--corp-window', default=renderer.DEFAULT_PATH, help='the corpWindow.py to draw')
    parser.add_argument('--window', default=os.environ.get('LU_WINDOW_PY'),
                        help='the window.py corpWindow.py is joined to')
    parser.add_argument('--view', default='production:goals', help='page, production:TAB, member:TAB, ...')
    parser.add_argument('--size', default='large', choices=sorted(SIZES))
    parser.add_argument('--width', type=int, help='window width in points (default: from --size)')
    parser.add_argument('--height', type=int, help='window height in points (default: from --size)')
    parser.add_argument('--layout', help='one layout JSON file to draw instead of the client folder\'s')
    parser.add_argument('--layouts-dir', help='a folder of layout JSON files instead of the client folder')
    parser.add_argument('--no-layouts', action='store_true',
                        help="draw with no layout files (the page's own code)")
    parser.add_argument('--out', default='.', help='folder for NAME.txt, NAME.svg and NAME.mock.json')
    parser.add_argument('--name', help='artifact base name (default: the view, ":" replaced)')
    args = parser.parse_args(argv)

    install_preview_modules()
    corp, mock_name = load_corp(args.corp)
    if args.job_board:
        with io.open(args.job_board, encoding='utf-8') as handle:
            board = json.load(handle)
        renderer.REPLIES['GetJobBoard'] = lambda payload: board
    if args.member_detail:
        with io.open(args.member_detail, encoding='utf-8') as handle:
            detail = json.load(handle)
        renderer.REPLIES['GetMemberDetail'] = lambda payload: detail
    layout_source = configure_layouts(args)
    with io.open(args.corp_window, encoding='utf-8') as handle:
        source = handle.read()
    controller, seen, problems = draw_view(source, args.corp_window, corp, args.view, args.size, args.window)
    width = args.width or SIZES[args.size][0]
    height = args.height or SIZES[args.size][1]
    rows = []
    layout(controller.view.window.content, {'x': 0.0, 'y': 0.0, 'w': float(width), 'h': float(height)}, 0, rows)
    texts = len([row for row in rows if row[3]])
    name = args.name or args.view.replace(':', '-')
    if not os.path.isdir(args.out):
        os.makedirs(args.out)
    text_path = os.path.join(args.out, name + '.txt')
    svg_path = os.path.join(args.out, name + '.svg')
    mock_path = os.path.join(args.out, name + '.mock.json')
    with io.open(text_path, 'w', encoding='utf-8') as handle:
        handle.write(u'\n'.join(dump_text(rows)) + u'\n')
    with io.open(svg_path, 'w', encoding='utf-8') as handle:
        handle.write(svg_document(rows, width, height))
    with io.open(mock_path, 'w', encoding='utf-8') as handle:
        handle.write(json.dumps(corp, indent=2, sort_keys=True) + u'\n')

    if seen:
        key, applied = seen[-1]
        layout_words = '%s %s' % (key, 'applied' if applied else 'fallback')
    elif controller.view.layouts:
        layout_words = 'none (the page draws its own code)'
    else:
        layout_words = 'none (no layout files loaded)'
    print('view: %s' % args.view)
    print('size: %s %dx%d' % (args.size, width, height))
    print('corp: %s' % mock_name)
    print('layouts: %s' % layout_source)
    print('layout: %s' % layout_words)
    print('nodes: %d' % len(rows))
    print('texts: %d' % texts)
    print('problems: %d' % len(problems))
    for problem in problems:
        lines = problem.splitlines()
        print('FAIL %s' % (lines[-1] if lines else problem))
    print('wrote: %s' % text_path)
    print('wrote: %s' % svg_path)
    print('wrote: %s' % mock_path)
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
